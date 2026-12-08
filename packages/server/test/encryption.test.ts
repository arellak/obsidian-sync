import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { VaultEncryption } from "@vault-sync/shared";
import { Database } from "../src/db.ts";
import { Client, sha256, startServer, type TestServer } from "./helpers.ts";

/**
 * The server's part in end-to-end encryption is small: it keeps what devices
 * need to unlock a vault, and it keeps devices that do not know the vault's
 * key from writing to it. The cryptography itself is tested with the plugin.
 */

const KEY_ID = "0123456789abcdef0123456789abcdef";
const ENCRYPTION: VaultEncryption = {
  version: 1,
  kdf: { name: "PBKDF2-SHA256", iterations: 600_000, salt: "c2FsdHNhbHRzYWx0c2FsdA" },
  wrappedKey: "d3JhcHBlZC1rZXktd3JhcHBlZC1rZXktd3JhcHBlZC1rZXktd3JhcHBlZC1rZXktd3JhcHBlZC1rZXk",
  keyId: KEY_ID,
};
const KEYED = { "x-vault-key-id": KEY_ID };
const FOLD_A = "a".repeat(64);
const FOLD_B = "b".repeat(64);

let server: TestServer;
let alice: Client;
let vaultId: string;

beforeEach(async () => {
  server = await startServer();
  alice = new Client(server.url);
  await alice.register("alice");
  const reply = await alice.post("/api/vaults", { name: "Secret", encryption: ENCRYPTION });
  expect(reply.status).toBe(201);
  vaultId = reply.body.id;
});
afterEach(async () => {
  await server.close();
});

async function upload(content: string): Promise<string> {
  const hash = sha256(content);
  const reply = await alice.request("PUT", `/api/vaults/${vaultId}/blobs/${hash}`, new TextEncoder().encode(content), KEYED);
  expect(reply.status).toBe(201);
  return hash;
}

const commit = (changes: unknown[], headers: Record<string, string> = KEYED) =>
  alice.request("POST", `/api/vaults/${vaultId}/commit`, { changes }, headers);

describe("encrypted vaults", () => {
  it("hands the unlock information back to the vault's devices", async () => {
    await alice.createVault("Plain");
    const list = await alice.get("/api/vaults");
    expect(list.body.vaults.map((vault: any) => [vault.name, vault.encryption])).toEqual([
      ["Plain", null],
      ["Secret", ENCRYPTION],
    ]);
  });

  it("validates the unlock information", async () => {
    const attempt = (change: Record<string, unknown>) =>
      alice.post("/api/vaults", { name: "Another", encryption: { ...ENCRYPTION, ...change } });
    expect((await attempt({ version: 2 })).status).toBe(400);
    expect((await attempt({ keyId: "short" })).status).toBe(400);
    expect((await attempt({ wrappedKey: "not base64 !" })).status).toBe(400);
    expect((await attempt({ kdf: { ...ENCRYPTION.kdf, iterations: 1000 } })).status).toBe(400);
    expect((await attempt({ kdf: { ...ENCRYPTION.kdf, name: "MD5" } })).status).toBe(400);
    expect((await attempt({ extra: true })).status).toBe(400);
    expect((await attempt({})).status).toBe(201);
  });

  it("turns away devices that do not know the vault is encrypted", async () => {
    const hash = await upload("ciphertext");
    await commit([{ op: "put", path: "bmFtZQ", hash, mtime: 1, baseSeq: 0, pathKey: FOLD_A }]);

    // What a plugin from before encryption would send. It must not read garbage or write readable files.
    const attempts = [
      await alice.get(`/api/vaults/${vaultId}/changes`),
      await alice.get(`/api/vaults/${vaultId}/blobs/${hash}`),
      await alice.get(`/api/vaults/${vaultId}/blobs/${hash}/chunks`),
      await alice.get(`/api/vaults/${vaultId}/history?path=bmFtZQ`),
      await alice.post(`/api/vaults/${vaultId}/blobs/check`, { hashes: [hash] }),
      await alice.post(`/api/vaults/${vaultId}/blobs/${hash}/assemble`, { chunks: [hash] }),
      await alice.request("POST", `/api/vaults/${vaultId}/blobs/pack`, new Uint8Array([0, 0, 0, 1, 65])),
      await alice.request("PUT", `/api/vaults/${vaultId}/blobs/${sha256("plain")}`, new TextEncoder().encode("plain")),
      await alice.post(`/api/vaults/${vaultId}/commit`, { changes: [{ op: "put", path: "Diary.md", hash, mtime: 1, baseSeq: 0 }] }),
    ];
    for (const reply of attempts) {
      expect(reply.status).toBe(409);
      expect(reply.body.error.code).toBe("encryption_required");
      expect(reply.body.error.message).toContain("end-to-end encrypted");
    }
    const changes = await alice.request("GET", `/api/vaults/${vaultId}/changes`, undefined, KEYED);
    expect(changes.body.entries.map((entry: any) => entry.path)).toEqual(["bmFtZQ"]);
  });

  it("turns away devices that hold a different key", async () => {
    const other = { "x-vault-key-id": "f".repeat(32) };
    const reply = await alice.request("GET", `/api/vaults/${vaultId}/changes`, undefined, other);
    expect(reply.status).toBe(409);
    expect(reply.body.error.code).toBe("encryption_mismatch");

    // ...and devices that would send encrypted data to a plain vault.
    const plain = await alice.createVault("Plain");
    const mixed = await alice.request("GET", `/api/vaults/${plain.id}/changes`, undefined, KEYED);
    expect(mixed.status).toBe(409);
    expect(mixed.body.error.code).toBe("encryption_mismatch");
    expect((await alice.get(`/api/vaults/${plain.id}/changes`)).status).toBe(200);
  });

  it("does not leak another user's encrypted vault", async () => {
    const bob = new Client(server.url);
    await bob.register("bob");
    for (const headers of [{}, KEYED]) {
      const reply = await bob.request("GET", `/api/vaults/${vaultId}/changes`, undefined, headers);
      expect(reply.status).toBe(404);
      expect(reply.body.error.code).toBe("vault_not_found");
    }
  });

  it("detects names that differ only by case through the device's key for them", async () => {
    const hash = await upload("ciphertext");
    const put = (path: string, pathKey: string | undefined, baseSeq = 0) =>
      commit([{ op: "put", path, hash, mtime: 1, baseSeq, ...(pathKey ? { pathKey } : {}) }]);

    expect((await put("Tm90ZQ", FOLD_A)).body.results[0].status).toBe("ok");
    // A different encrypted name that the device says is the same file name in another case.
    expect((await put("bm90ZQ", FOLD_A)).body.results[0]).toEqual({
      path: "bm90ZQ",
      status: "case_conflict",
      conflictsWith: "Tm90ZQ",
    });
    expect((await put("b3RoZXI", FOLD_B)).body.results[0].status).toBe("ok");

    // A rename that only changes case: delete, then put under the same key.
    await commit([{ op: "delete", path: "Tm90ZQ", baseSeq: 1 }]);
    expect((await put("bm90ZQ", FOLD_A)).body.results[0].status).toBe("ok");

    // Without the key the server could not tell, so it insists on it.
    const missing = await put("eA", undefined);
    expect(missing.status).toBe(400);
    expect(missing.body.error.message).toContain("pathKey");
  });

  it("does not accept a path key in a plain vault", async () => {
    const plain = await alice.createVault("Plain");
    const hash = await alice.upload(plain.id, "text");
    const reply = await alice.post(`/api/vaults/${plain.id}/commit`, {
      changes: [{ op: "put", path: "a.md", hash, mtime: 1, baseSeq: 0, pathKey: FOLD_A }],
    });
    expect(reply.status).toBe(400);
  });

  it("still notifies live connections, which carry no file data", async () => {
    const socket = new WebSocket(`${server.url.replace("http", "ws")}/api/vaults/${vaultId}/events`);
    const messages: any[] = [];
    socket.addEventListener("message", (event) => messages.push(JSON.parse(String(event.data))));
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    socket.send(JSON.stringify({ type: "auth", token: alice.token }));
    const hash = await upload("ciphertext");
    await commit([{ op: "put", path: "bmFtZQ", hash, mtime: 1, baseSeq: 0, pathKey: FOLD_A }]);
    for (let i = 0; i < 100 && messages.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    socket.close();
    expect(messages.map((message) => message.type)).toEqual(["ready", "changed"]);
  });
});

describe("upgrading a server", () => {
  it("leaves existing vaults and their files as they are", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vault-sync-upgrade-"));
    try {
      const file = join(dir, "old.db");
      // The schema as it was before encryption and chunks, with data in it.
      const old = new DatabaseSync(file);
      old.exec(`
        CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
        CREATE TABLE devices (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL) STRICT;
        CREATE TABLE vaults (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, UNIQUE (user_id, name)) STRICT;
        CREATE TABLE blobs (vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE, hash TEXT NOT NULL, size INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (vault_id, hash)) STRICT, WITHOUT ROWID;
        CREATE TABLE files (vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE, path TEXT NOT NULL, path_key TEXT NOT NULL, seq INTEGER NOT NULL, deleted INTEGER NOT NULL, hash TEXT, size INTEGER NOT NULL, mtime INTEGER NOT NULL, device_id TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (vault_id, path)) STRICT, WITHOUT ROWID;
        CREATE TABLE versions (vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE, seq INTEGER NOT NULL, path TEXT NOT NULL, deleted INTEGER NOT NULL, hash TEXT, size INTEGER NOT NULL, mtime INTEGER NOT NULL, device_id TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (vault_id, seq)) STRICT, WITHOUT ROWID;
        INSERT INTO users VALUES ('u1', 'alice', 'hash', 1);
        INSERT INTO vaults VALUES ('v1', 'u1', 'Notes', 1, 1);
        INSERT INTO blobs VALUES ('v1', '${sha256("note")}', 4, 1);
        INSERT INTO files VALUES ('v1', 'Note.md', 'note.md', 1, 0, '${sha256("note")}', 4, 1, NULL, 1);
        INSERT INTO versions VALUES ('v1', 1, 'Note.md', 0, '${sha256("note")}', 4, 1, NULL, 1);
        PRAGMA user_version = 1;
      `);
      old.close();

      const db = new Database(file);
      expect(db.get("SELECT * FROM vaults")).toEqual({
        id: "v1",
        user_id: "u1",
        name: "Notes",
        seq: 1,
        created_at: 1,
        encryption: null,
        key_id: null,
      });
      expect(db.get("SELECT * FROM blobs")).toMatchObject({ hash: sha256("note"), size: 4, chunks: 0 });
      expect(db.get("SELECT path, hash FROM files")).toEqual({ path: "Note.md", hash: sha256("note") });
      expect(db.all("SELECT * FROM blob_chunks")).toEqual([]);
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
