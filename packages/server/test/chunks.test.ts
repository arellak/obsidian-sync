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

const bytes = (text: string) => new TextEncoder().encode(text);

/** The body of a pack upload: every chunk preceded by its length. */
function pack(...chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + 4 + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    new DataView(out.buffer).setUint32(offset, chunk.length);
    out.set(chunk, offset + 4);
    offset += 4 + chunk.length;
  }
  return out;
}

const uploadPack = (client: Client, vault: string, ...chunks: string[]) =>
  client.request("POST", `/api/vaults/${vault}/blobs/pack`, pack(...chunks.map(bytes)));
const assemble = (client: Client, vault: string, content: string, chunks: string[]) =>
  client.post(`/api/vaults/${vault}/blobs/${sha256(content)}/assemble`, { chunks: chunks.map((chunk) => sha256(chunk)) });

describe("content stored in chunks", () => {
  it("announces the ability", async () => {
    expect((await alice.get("/api/info")).body.features).toEqual(["chunks", "encryption"]);
  });

  it("stores the chunks of a pack under their own hashes", async () => {
    const reply = await uploadPack(alice, vaultId, "first ", "second ", "");
    expect(reply.status).toBe(200);
    expect(reply.body.chunks).toEqual([
      { hash: sha256("first "), size: 6 },
      { hash: sha256("second "), size: 7 },
      { hash: sha256(""), size: 0 },
    ]);
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("second ")}`)).body).toBe("second ");
  });

  it("rejects malformed packs", async () => {
    const send = (body: Uint8Array) => alice.request("POST", `/api/vaults/${vaultId}/blobs/pack`, body);
    expect((await send(new Uint8Array(0))).body.error.code).toBe("invalid_pack");
    expect((await send(new Uint8Array([0, 0]))).body.error.code).toBe("invalid_pack");
    expect((await send(pack(bytes("whole")).subarray(0, 6))).body.error.code).toBe("invalid_pack");
    // A length that claims more than the server accepts for a file.
    expect((await send(new Uint8Array([0xff, 0xff, 0xff, 0xff, 1]))).status).toBe(413);
    expect((await alice.post(`/api/vaults/${vaultId}/blobs/pack`, { not: "binary" })).status).toBe(400);
  });

  it("assembles content from chunks and serves it like any other content", async () => {
    const parts = ["The quick brown fox ", "jumps over ", "the lazy dog."];
    const content = parts.join("");

    // Nothing uploaded yet: the server says what it needs.
    const first = await assemble(alice, vaultId, content, parts);
    expect(first.body).toEqual({ status: "missing", missing: parts.map((part) => sha256(part)) });

    await uploadPack(alice, vaultId, ...parts);
    expect((await assemble(alice, vaultId, content, parts)).body).toEqual({ status: "ok", size: content.length });
    // Asking again changes nothing.
    expect((await assemble(alice, vaultId, content, parts)).body).toEqual({ status: "ok", size: content.length });

    const download = await alice.get(`/api/vaults/${vaultId}/blobs/${sha256(content)}`);
    expect(download.status).toBe(200);
    expect(download.body).toBe(content);
    expect(download.headers.get("content-length")).toBe(String(content.length));

    const listing = await alice.get(`/api/vaults/${vaultId}/blobs/${sha256(content)}/chunks`);
    expect(listing.body.chunks).toEqual(parts.map((part) => ({ hash: sha256(part), size: part.length })));

    const check = await alice.post(`/api/vaults/${vaultId}/blobs/check`, { hashes: [sha256(content)] });
    expect(check.body.missing).toEqual([]);

    const commit = await alice.commit(vaultId, [{ op: "put", path: "fox.md", hash: sha256(content), mtime: 1, baseSeq: 0 }]);
    expect(commit.results[0]).toMatchObject({ status: "ok", entry: { size: content.length } });
  });

  it("reuses chunks between versions, so a new version only costs what changed", async () => {
    await uploadPack(alice, vaultId, "intro ", "body v1 ", "outro");
    await assemble(alice, vaultId, "intro body v1 outro", ["intro ", "body v1 ", "outro"]);

    const next = await assemble(alice, vaultId, "intro body v2 outro", ["intro ", "body v2 ", "outro"]);
    expect(next.body).toEqual({ status: "missing", missing: [sha256("body v2 ")] });
    await uploadPack(alice, vaultId, "body v2 ");
    expect((await assemble(alice, vaultId, "intro body v2 outro", ["intro ", "body v2 ", "outro"])).body.status).toBe("ok");
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("intro body v2 outro")}`)).body).toBe("intro body v2 outro");
  });

  it("allows the same chunk several times in one content", async () => {
    await uploadPack(alice, vaultId, "ab", "-");
    expect((await assemble(alice, vaultId, "ab-ab-ab", ["ab", "-", "ab", "-", "ab"])).body.status).toBe("ok");
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("ab-ab-ab")}`)).body).toBe("ab-ab-ab");
  });

  it("rejects chunks that do not add up to the declared content", async () => {
    await uploadPack(alice, vaultId, "one", "two");
    const wrong = await assemble(alice, vaultId, "onetwo", ["two", "one"]);
    expect(wrong.status).toBe(422);
    expect(wrong.body.error.code).toBe("hash_mismatch");
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("onetwo")}`)).status).toBe(404);

    expect((await alice.post(`/api/vaults/${vaultId}/blobs/${sha256("x")}/assemble`, { chunks: [] })).status).toBe(400);
    expect((await alice.post(`/api/vaults/${vaultId}/blobs/${sha256("x")}/assemble`, { chunks: ["nope"] })).status).toBe(400);
  });

  it("does not build content out of chunked content", async () => {
    await uploadPack(alice, vaultId, "a", "b");
    await assemble(alice, vaultId, "ab", ["a", "b"]);
    const nested = await assemble(alice, vaultId, "abab", ["ab", "ab"]);
    expect(nested.body).toEqual({ status: "missing", missing: [sha256("ab")] });
  });

  it("applies the file size limit to assembled content", async () => {
    const half = "x".repeat(600 * 1024);
    await uploadPack(alice, vaultId, half);
    const reply = await assemble(alice, vaultId, half + half, [half, half]);
    expect(reply.status).toBe(413);
    expect(reply.body.error.code).toBe("file_too_large");
  });

  it("keeps a second, whole upload of chunked content from taking space", async () => {
    await uploadPack(alice, vaultId, "left ", "right");
    await assemble(alice, vaultId, "left right", ["left ", "right"]);
    await alice.upload(vaultId, "left right");
    expect(existsSync(server.app.ctx.blobs.pathFor(vaultId, sha256("left right")))).toBe(false);
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("left right")}`)).body).toBe("left right");
  });

  it("counts chunked content once towards the quota", async () => {
    const small = await startServer({ maxUserStorage: 1000 });
    try {
      const client = new Client(small.url);
      await client.register("carol");
      const vault = (await client.createVault()).id;
      const a = "a".repeat(400);
      const b = "b".repeat(400);
      await uploadPack(client, vault, a, b);
      // 800 of 1000 bytes are used. Assembling them, in any arrangement, uses no more.
      expect((await assemble(client, vault, a + b, [a, b])).body.status).toBe("ok");
      expect((await assemble(client, vault, b + a, [b, a])).body.status).toBe("ok");
      // A new version that shares a chunk only needs room for the new one.
      const c = "c".repeat(150);
      expect((await uploadPack(client, vault, c)).status).toBe(200);
      expect((await assemble(client, vault, a + c, [a, c])).body.status).toBe("ok");

      const full = await uploadPack(client, vault, "d".repeat(100));
      expect(full.status).toBe(413);
      expect(full.body.error.code).toBe("quota_exceeded");
    } finally {
      await small.close();
    }
  });

  it("is separate per vault and per user", async () => {
    await uploadPack(alice, vaultId, "mine ", "only");
    await assemble(alice, vaultId, "mine only", ["mine ", "only"]);

    const other = (await alice.createVault("Other")).id;
    expect((await assemble(alice, other, "mine only", ["mine ", "only"])).body.status).toBe("missing");
    expect((await alice.get(`/api/vaults/${other}/blobs/${sha256("mine only")}/chunks`)).status).toBe(404);

    const bob = new Client(server.url);
    await bob.register("bob");
    for (const reply of [
      await uploadPack(bob, vaultId, "x"),
      await assemble(bob, vaultId, "mine only", ["mine ", "only"]),
      await bob.get(`/api/vaults/${vaultId}/blobs/${sha256("mine only")}/chunks`),
    ]) {
      expect(reply.status).toBe(404);
      expect(reply.body.error.code).toBe("vault_not_found");
    }
  });

  it("prunes chunks only when no stored version needs them any more", async () => {
    const { db, blobs, config } = server.app.ctx;
    const put = async (content: string, parts: string[], baseSeq: number) => {
      await uploadPack(alice, vaultId, ...parts);
      await assemble(alice, vaultId, content, parts);
      await alice.commit(vaultId, [{ op: "put", path: "note.md", hash: sha256(content), mtime: 1, baseSeq }]);
    };
    await put("shared old", ["shared ", "old"], 0);
    await put("shared new", ["shared ", "new"], 1);
    // Uploaded and assembled, but never committed.
    await uploadPack(alice, vaultId, "stray ", "upload");
    await assemble(alice, vaultId, "stray upload", ["stray ", "upload"]);

    expect(runGc(db, blobs, config)).toEqual({ versions: 0, blobs: 0, devices: 0 });

    const later = Date.now() + config.historyRetentionMs + 60_000;
    const result = runGc(db, blobs, { ...config, sessionTtlMs: Number.MAX_SAFE_INTEGER }, later);
    // The first version is gone, and with it the chunks nothing else uses.
    expect(result).toEqual({ versions: 1, blobs: 3, devices: 0 });

    const stored = (content: string) => existsSync(blobs.pathFor(vaultId, sha256(content)));
    expect([stored("old"), stored("stray "), stored("upload")]).toEqual([false, false, false]);
    expect([stored("shared "), stored("new")]).toEqual([true, true]);
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("shared old")}`)).status).toBe(404);
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("stray upload")}`)).status).toBe(404);
    expect((await alice.get(`/api/vaults/${vaultId}/blobs/${sha256("shared new")}`)).body).toBe("shared new");
    expect(db.all("SELECT * FROM blob_chunks WHERE vault_id = ?", vaultId)).toHaveLength(2);
  });
});
