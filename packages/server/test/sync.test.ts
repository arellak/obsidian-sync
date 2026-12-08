import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runGc } from "../src/gc.ts";
import { Client, sha256, startServer, type TestServer } from "./helpers.ts";

let server: TestServer;
let alice: Client;
let vaultId: string;

beforeEach(async () => {
  server = await startServer();
  alice = new Client(server.url);
  await alice.register("alice");
  vaultId = (await alice.createVault("Notes")).id;
});
afterEach(async () => {
  await server.close();
});

describe("vaults", () => {
  it("creates and lists vaults per user", async () => {
    await alice.createVault("Work");
    const list = await alice.get("/api/vaults");
    expect(list.body.vaults.map((v: any) => v.name)).toEqual(["Notes", "Work"]);
    const duplicate = await alice.post("/api/vaults", { name: "Notes" });
    expect(duplicate.status).toBe(409);
    expect((await alice.post("/api/vaults", { name: "" })).status).toBe(400);
    expect((await alice.post("/api/vaults", { name: "x".repeat(101) })).status).toBe(400);
  });

  it("isolates users from each other", async () => {
    await alice.put(vaultId, "secret.md", "alice's secret");
    const hash = sha256("alice's secret");

    const bob = new Client(server.url);
    await bob.register("bob");
    expect((await bob.get("/api/vaults")).body.vaults).toEqual([]);

    const attempts = [
      await bob.get(`/api/vaults/${vaultId}/changes`),
      await bob.get(`/api/vaults/${vaultId}/blobs/${hash}`),
      await bob.get(`/api/vaults/${vaultId}/history?path=secret.md`),
      await bob.post(`/api/vaults/${vaultId}/blobs/check`, { hashes: [hash] }),
      await bob.post(`/api/vaults/${vaultId}/commit`, { changes: [{ op: "delete", path: "secret.md", baseSeq: 1 }] }),
      await bob.request("PUT", `/api/vaults/${vaultId}/blobs/${sha256("x")}`, new TextEncoder().encode("x")),
    ];
    for (const reply of attempts) {
      expect(reply.status).toBe(404);
      expect(reply.body.error.code).toBe("vault_not_found");
    }
    // Alice's file is untouched.
    const changes = await alice.get(`/api/vaults/${vaultId}/changes`);
    expect(changes.body.entries).toHaveLength(1);
    expect(changes.body.entries[0].deleted).toBe(false);
  });

  it("rejects malformed vault ids", async () => {
    expect((await alice.get("/api/vaults/not-a-uuid/changes")).status).toBe(400);
    expect((await alice.get("/api/vaults/..%2F..%2Fetc/changes")).status).toBe(400);
  });
});

describe("blobs", () => {
  it("stores content and serves it back", async () => {
    const hash = await alice.upload(vaultId, "hello world");
    const reply = await alice.get(`/api/vaults/${vaultId}/blobs/${hash}`);
    expect(reply.status).toBe(200);
    expect(reply.body).toBe("hello world");
    expect(reply.headers.get("content-type")).toBe("application/octet-stream");
  });

  it("stores empty files", async () => {
    const hash = await alice.upload(vaultId, "");
    expect(hash).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    const result = await alice.commit(vaultId, [{ op: "put", path: "empty.md", hash, mtime: 1, baseSeq: 0 }]);
    expect(result.results[0]).toMatchObject({ status: "ok", entry: { size: 0 } });
    const reply = await alice.get(`/api/vaults/${vaultId}/blobs/${hash}`);
    expect(reply.status).toBe(200);
    expect(reply.body).toBe(null);
  });

  it("rejects content that does not match its hash", async () => {
    const wrongHash = sha256("something else");
    const reply = await alice.request("PUT", `/api/vaults/${vaultId}/blobs/${wrongHash}`, new TextEncoder().encode("tampered"));
    expect(reply.status).toBe(422);
    expect(reply.body.error.code).toBe("hash_mismatch");
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${wrongHash}`)).status).toBe(404);
    expect(existsSync(server.app.ctx.blobs.pathFor(vaultId, wrongHash))).toBe(false);
  });

  it("rejects malformed hashes", async () => {
    for (const hash of ["abc", "Z".repeat(64), "A".repeat(64), "a".repeat(65)]) {
      const reply = await alice.request("PUT", `/api/vaults/${vaultId}/blobs/${hash}`, new Uint8Array(1));
      expect(reply.status).toBe(400);
    }
  });

  it("rejects files over the size limit", async () => {
    const big = new Uint8Array(server.config.maxFileSize + 1);
    const reply = await alice.request("PUT", `/api/vaults/${vaultId}/blobs/${sha256(big)}`, big);
    expect(reply.status).toBe(413);
    expect(reply.body.error.code).toBe("file_too_large");
  });

  it("enforces the storage quota per user", async () => {
    const small = await startServer({ maxUserStorage: 1000 });
    try {
      const client = new Client(small.url);
      await client.register("carol");
      const vault = await client.createVault();
      await client.upload(vault.id, "a".repeat(600));
      const data = new TextEncoder().encode("b".repeat(600));
      const reply = await client.request("PUT", `/api/vaults/${vault.id}/blobs/${sha256(data)}`, data);
      expect(reply.status).toBe(413);
      expect(reply.body.error.code).toBe("quota_exceeded");
      // Re-uploading content that is already stored does not count twice.
      await client.upload(vault.id, "a".repeat(600));
    } finally {
      await small.close();
    }
  });

  it("reports which contents are missing", async () => {
    const present = await alice.upload(vaultId, "present");
    const absent = sha256("absent");
    const reply = await alice.post(`/api/vaults/${vaultId}/blobs/check`, { hashes: [present, absent, absent] });
    expect(reply.body.missing).toEqual([absent]);
  });

  it("keeps content separate per vault", async () => {
    const hash = await alice.upload(vaultId, "only in Notes");
    const other = await alice.createVault("Other");
    expect((await alice.get(`/api/vaults/${other.id}/blobs/${hash}`)).status).toBe(404);
    const result = await alice.commit(other.id, [{ op: "put", path: "a.md", hash, mtime: 1, baseSeq: 0 }]);
    expect(result.results[0]!.status).toBe("missing_blob");
  });
});

describe("commit", () => {
  it("accepts a new file and reports it in the change feed", async () => {
    const result = await alice.put(vaultId, "Folder/Note.md", "v1");
    expect(result).toMatchObject({ status: "ok", entry: { path: "Folder/Note.md", seq: 1, deleted: false, size: 2 } });
    const changes = await alice.get(`/api/vaults/${vaultId}/changes?since=0`);
    expect(changes.body).toMatchObject({ cursor: 1, more: false, latestSeq: 1 });
    expect(changes.body.entries[0]).toMatchObject({ path: "Folder/Note.md", hash: sha256("v1"), seq: 1 });
    expect((await alice.get(`/api/vaults/${vaultId}/changes?since=1`)).body.entries).toEqual([]);
  });

  it("rejects an update based on a stale version", async () => {
    await alice.put(vaultId, "note.md", "v1");
    expect((await alice.put(vaultId, "note.md", "v2", 1)).status).toBe("ok");

    // A second device still believes version 1 is current.
    const stale = await alice.put(vaultId, "note.md", "v2 from another device", 1);
    expect(stale).toMatchObject({ status: "conflict", current: { seq: 2, hash: sha256("v2") } });

    // A device that never saw the file cannot overwrite it either.
    const blind = await alice.put(vaultId, "note.md", "blind write", 0);
    expect(blind.status).toBe("conflict");

    const changes = await alice.get(`/api/vaults/${vaultId}/changes`);
    expect(changes.body.entries).toHaveLength(1);
    expect(changes.body.entries[0].hash).toBe(sha256("v2"));
  });

  it("judges each change in a batch on its own", async () => {
    await alice.put(vaultId, "a.md", "a1");
    const hashB = await alice.upload(vaultId, "b1");
    const { results, latestSeq } = await alice.commit(vaultId, [
      { op: "put", path: "a.md", hash: hashB, mtime: 1, baseSeq: 0 },
      { op: "put", path: "b.md", hash: hashB, mtime: 1, baseSeq: 0 },
      { op: "put", path: "c.md", hash: sha256("never uploaded"), mtime: 1, baseSeq: 0 },
    ]);
    expect(results.map((r) => r.status)).toEqual(["conflict", "ok", "missing_blob"]);
    expect(latestSeq).toBe(2);
  });

  it("deletes with a tombstone and allows re-creation", async () => {
    await alice.put(vaultId, "note.md", "v1");
    const stale = await alice.commit(vaultId, [{ op: "delete", path: "note.md", baseSeq: 0 }]);
    expect(stale.results[0]!.status).toBe("conflict");

    const deleted = await alice.commit(vaultId, [{ op: "delete", path: "note.md", baseSeq: 1 }]);
    expect(deleted.results[0]).toMatchObject({ status: "ok", entry: { deleted: true, hash: null, seq: 2 } });

    // Deleting again is a harmless no-op that does not create a new version.
    const again = await alice.commit(vaultId, [{ op: "delete", path: "note.md", baseSeq: 2 }]);
    expect(again.results[0]).toMatchObject({ status: "ok", entry: { seq: 2 } });
    expect(again.latestSeq).toBe(2);

    const recreated = await alice.put(vaultId, "note.md", "v3", 2);
    expect(recreated).toMatchObject({ status: "ok", entry: { deleted: false, seq: 3 } });
  });

  it("treats an identical re-commit as a no-op", async () => {
    await alice.put(vaultId, "note.md", "same");
    const again = await alice.put(vaultId, "note.md", "same", 1);
    expect(again).toMatchObject({ status: "ok", entry: { seq: 1 } });
  });

  it("refuses paths that differ only by case, but allows a case-only rename", async () => {
    await alice.put(vaultId, "Note.md", "one");
    const clash = await alice.put(vaultId, "note.md", "two");
    expect(clash).toMatchObject({ status: "case_conflict", conflictsWith: "Note.md" });

    const hash = await alice.upload(vaultId, "one");
    const rename = await alice.commit(vaultId, [
      { op: "delete", path: "Note.md", baseSeq: 1 },
      { op: "put", path: "note.md", hash, mtime: 1, baseSeq: 0 },
    ]);
    expect(rename.results.map((r) => r.status)).toEqual(["ok", "ok"]);
  });

  it.each([
    ["path traversal", { path: "../outside.md" }],
    ["nested traversal", { path: "a/../../b.md" }],
    ["absolute path", { path: "/etc/passwd" }],
    ["backslash", { path: "a\\b.md" }],
    ["empty path", { path: "" }],
    ["trailing slash", { path: "folder/" }],
    ["control character", { path: "a\u0000b.md" }],
    ["newline", { path: "a\nb.md" }],
    ["too long", { path: "a".repeat(1025) }],
    ["decomposed unicode", { path: "café.md" }],
    ["bad hash", { hash: "xyz" }],
    ["negative mtime", { mtime: -1 }],
    ["fractional mtime", { mtime: 1.5 }],
    ["negative base", { baseSeq: -1 }],
    ["unknown op", { op: "rename" }],
    ["extra field", { owner: "mallory" }],
  ])("validates changes: %s", async (_name, patch) => {
    const hash = await alice.upload(vaultId, "content");
    const change = { op: "put", path: "ok.md", hash, mtime: 1, baseSeq: 0, ...patch };
    const reply = await alice.post(`/api/vaults/${vaultId}/commit`, { changes: [change] });
    expect(reply.status).toBe(400);
    expect(reply.body.error.code).toBe("invalid_request");
    expect((await alice.get(`/api/vaults/${vaultId}/changes`)).body.entries).toEqual([]);
  });

  it("validates the batch itself", async () => {
    expect((await alice.post(`/api/vaults/${vaultId}/commit`, { changes: [] })).status).toBe(400);
    expect((await alice.post(`/api/vaults/${vaultId}/commit`, {})).status).toBe(400);
    const many = Array.from({ length: 501 }, (_, i) => ({ op: "delete", path: `f${i}.md`, baseSeq: 0 }));
    expect((await alice.post(`/api/vaults/${vaultId}/commit`, { changes: many })).status).toBe(400);
  });

  it("accepts unusual but legitimate file names", async () => {
    for (const path of ["Ünïcödé/日本語 ノート.md", "dots.in.name.tar.gz", ".obsidian/app.json", "a b/c (1) [x] #tag.md", "__proto__", "constructor/prototype.md"]) {
      expect((await alice.put(vaultId, path, `content of ${path}`)).status).toBe("ok");
    }
    const changes = await alice.get(`/api/vaults/${vaultId}/changes`);
    expect(changes.body.entries).toHaveLength(6);
  });
});

describe("change feed", () => {
  it("pages through changes in order and only reports the latest state per path", async () => {
    for (let i = 0; i < 5; i++) await alice.put(vaultId, `n${i}.md`, `c${i}`);
    await alice.put(vaultId, "n0.md", "updated", 1); // seq 6 replaces seq 1

    const first = await alice.get(`/api/vaults/${vaultId}/changes?since=0&limit=2`);
    expect(first.body.entries.map((e: any) => e.seq)).toEqual([2, 3]);
    expect(first.body).toMatchObject({ cursor: 3, more: true });
    const second = await alice.get(`/api/vaults/${vaultId}/changes?since=3&limit=2`);
    expect(second.body.entries.map((e: any) => e.seq)).toEqual([4, 5]);
    expect(second.body.more).toBe(true);
    const third = await alice.get(`/api/vaults/${vaultId}/changes?since=5&limit=2`);
    expect(third.body.entries.map((e: any) => e.path)).toEqual(["n0.md"]);
    expect(third.body).toMatchObject({ cursor: 6, more: false, latestSeq: 6 });
  });

  it("validates query parameters", async () => {
    expect((await alice.get(`/api/vaults/${vaultId}/changes?since=-1`)).status).toBe(400);
    expect((await alice.get(`/api/vaults/${vaultId}/changes?since=abc`)).status).toBe(400);
    expect((await alice.get(`/api/vaults/${vaultId}/changes?limit=0`)).status).toBe(400);
    expect((await alice.get(`/api/vaults/${vaultId}/changes?limit=100000`)).status).toBe(400);
  });

  it("tells a client whose cursor is ahead that the vault was reset", async () => {
    await alice.put(vaultId, "a.md", "a");
    const reply = await alice.get(`/api/vaults/${vaultId}/changes?since=50`);
    expect(reply.body).toMatchObject({ entries: [], latestSeq: 1, cursor: 1 });
  });
});

describe("history and garbage collection", () => {
  it("keeps previous versions retrievable", async () => {
    await alice.put(vaultId, "note.md", "v1");
    await alice.put(vaultId, "note.md", "v2", 1);
    await alice.commit(vaultId, [{ op: "delete", path: "note.md", baseSeq: 2 }]);

    const history = await alice.get(`/api/vaults/${vaultId}/history?path=note.md`);
    expect(history.body.versions.map((v: any) => [v.seq, v.deleted, v.hash])).toEqual([
      [3, true, null],
      [2, false, sha256("v2")],
      [1, false, sha256("v1")],
    ]);
    expect(history.body.versions[1].deviceName).toBe("test device");
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("v1")}`)).body).toBe("v1");
    expect((await alice.get(`/api/vaults/${vaultId}/history?path=..%2Fx`)).status).toBe(400);
  });

  it("prunes old versions and unreferenced content, never the current version", async () => {
    const { db, blobs, config } = server.app.ctx;
    await alice.put(vaultId, "note.md", "v1");
    await alice.put(vaultId, "note.md", "v2", 1);
    await alice.put(vaultId, "kept.md", "kept");
    const orphan = await alice.upload(vaultId, "uploaded but never committed");

    // Nothing is old enough yet.
    expect(runGc(db, blobs, config)).toEqual({ versions: 0, blobs: 0, devices: 0 });

    const later = Date.now() + config.historyRetentionMs + 60_000;
    const result = runGc(db, blobs, { ...config, sessionTtlMs: Number.MAX_SAFE_INTEGER }, later);
    expect(result).toEqual({ versions: 1, blobs: 2, devices: 0 });

    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("v1")}`)).status).toBe(404);
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${orphan}`)).status).toBe(404);
    expect(existsSync(blobs.pathFor(vaultId, sha256("v1")))).toBe(false);
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("v2")}`)).body).toBe("v2");
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("kept")}`)).body).toBe("kept");
    const history = await alice.get(`/api/vaults/${vaultId}/history?path=note.md`);
    expect(history.body.versions.map((v: any) => v.seq)).toEqual([2]);
  });

  it("removes expired devices", async () => {
    const { db, blobs, config } = server.app.ctx;
    const result = runGc(db, blobs, config, Date.now() + config.sessionTtlMs + 60_000);
    expect(result.devices).toBe(1);
    expect((await alice.get("/api/auth/me")).status).toBe(401);
  });
});
