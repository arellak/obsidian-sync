import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHUNK_MAX_BYTES, CHUNK_MIN_BYTES, cutPoints } from "../src/sync/chunker.ts";
import { encodeText, sha256Hex } from "../src/sync/hash.ts";
import type { HttpFn } from "../src/sync/types.ts";
import { clean, createAccount, fetchHttp, startServer, type Account, type Device, type TestServer } from "./helpers.ts";

/** Repeatable pseudo-random numbers. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

/** A note of roughly `bytes` bytes that no two calls with different seeds share any line of. */
function prose(seed: number, bytes: number): string {
  const next = random(seed);
  let text = "";
  while (text.length < bytes) text += `- ${next().toString(36)} ${next().toString(36)} ${next().toString(36)}\n`;
  return text;
}

function binary(seed: number, bytes: number): Uint8Array<ArrayBuffer> {
  const next = random(seed);
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) out[i] = next() >>> 24;
  return out;
}

function insertAt(text: string, fraction: number, addition: string): string {
  const at = text.indexOf("\n", Math.floor(text.length * fraction)) + 1;
  return text.slice(0, at) + addition + text.slice(at);
}

describe("chunker", () => {
  const chunksOf = (data: Uint8Array) => {
    let start = 0;
    return cutPoints(data).map((end) => {
      const chunk = data.subarray(start, end);
      start = end;
      return chunk;
    });
  };

  it("covers the data completely with chunks of bounded size", () => {
    const data = binary(1, 1_000_000);
    const cuts = cutPoints(data);
    expect(cuts.at(-1)).toBe(data.length);
    const sizes = cuts.map((end, index) => end - (cuts[index - 1] ?? 0));
    for (const size of sizes.slice(0, -1)) {
      expect(size).toBeGreaterThanOrEqual(CHUNK_MIN_BYTES);
      expect(size).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
    }
    expect(sizes.at(-1)).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
    // Around 20 KiB on average.
    expect(sizes.length).toBeGreaterThan(30);
    expect(sizes.length).toBeLessThan(90);
  });

  it("handles the edge cases", () => {
    expect(cutPoints(new Uint8Array(0))).toEqual([]);
    expect(cutPoints(new Uint8Array(1))).toEqual([1]);
    expect(cutPoints(new Uint8Array(CHUNK_MIN_BYTES))).toEqual([CHUNK_MIN_BYTES]);
    // Data without any variation never produces a natural cut.
    expect(cutPoints(new Uint8Array(CHUNK_MAX_BYTES * 2 + 5))).toEqual([CHUNK_MAX_BYTES, CHUNK_MAX_BYTES * 2, CHUNK_MAX_BYTES * 2 + 5]);
  });

  it("gives the same cuts every time", () => {
    const data = binary(2, 300_000);
    expect(cutPoints(data)).toEqual(cutPoints(data.slice()));
    // The format of encrypted vaults depends on these exact positions.
    expect(cutPoints(binary(7, 200_000)).slice(0, 4)).toMatchInlineSnapshot(`
      [
        22181,
        42001,
        51567,
        73819,
      ]
    `);
  });

  it("keeps the chunks around an edit unchanged", async () => {
    const before = binary(3, 800_000);
    const after = new Uint8Array(before.length + 10);
    after.set(before.subarray(0, 400_000));
    after.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 400_000);
    after.set(before.subarray(400_000), 400_010);

    const hashes = async (data: Uint8Array) =>
      Promise.all(chunksOf(data).map((chunk) => sha256Hex(chunk.slice() as Uint8Array<ArrayBuffer>)));
    const old = new Set(await hashes(before));
    const fresh = (await hashes(after)).filter((hash) => !old.has(hash));
    // Everything shifted by ten bytes, yet only the chunks at the edit are new.
    expect(old.size).toBeGreaterThan(25);
    expect(fresh.length).toBeLessThanOrEqual(3);
  });
});

/** HTTP that keeps count of the file content going up and coming down. */
function metered(transform?: (url: string, body: ArrayBuffer) => ArrayBuffer) {
  const meter = {
    up: 0,
    down: 0,
    requests: [] as string[],
    reset() {
      meter.up = 0;
      meter.down = 0;
      meter.requests = [];
    },
    http: (async (request) => {
      const response = await fetchHttp(request);
      const route = request.url.replace(/^.*\/api\/vaults\/[^/]+/, "").replace(/[0-9a-f]{64}/, ":hash");
      meter.requests.push(`${request.method} ${route}`);
      if (request.body instanceof ArrayBuffer) meter.up += request.body.byteLength;
      if (request.method === "GET" && route === "/blobs/:hash") {
        meter.down += response.body.byteLength;
        if (transform) return { status: response.status, body: transform(request.url, response.body) };
      }
      return response;
    }) as HttpFn,
  };
  return meter;
}

describe.each([
  { kind: "a plain vault", encrypted: false },
  { kind: "an encrypted vault", encrypted: true },
])("transferring only what changed, in $kind", ({ encrypted }) => {
  const SIZE = 400_000;
  let server: TestServer;
  let account: Account;
  let laptop: Device;
  let phone: Device;
  let laptopNet: ReturnType<typeof metered>;
  let phoneNet: ReturnType<typeof metered>;

  beforeEach(async () => {
    server = await startServer();
    account = await createAccount(server, "alice", { encrypted });
    laptopNet = metered();
    phoneNet = metered();
    laptop = await account.device("laptop", {}, laptopNet.http);
    phone = await account.device("phone", {}, phoneNet.http);
  });
  afterEach(async () => {
    await server.close();
  });

  const storedBytes = () =>
    server.app.ctx.db.get<{ bytes: number }>("SELECT COALESCE(SUM(size), 0) AS bytes FROM blobs WHERE chunks = 0")!.bytes;

  it("uploads and downloads only the changed part of a large note", async () => {
    const original = prose(1, SIZE);
    laptop.fs.set("Journal.md", original);
    laptop.fs.set("small.md", "a small note");
    clean(await laptop.sync());
    // The first upload is the whole file, sent in few requests.
    expect(laptopNet.up).toBeGreaterThan(SIZE);
    expect(laptopNet.up).toBeLessThan(SIZE * 1.1);
    expect(laptopNet.requests.filter((request) => request === "POST /blobs/pack")).toHaveLength(1);

    clean(await phone.sync());
    expect(phone.fs.text("Journal.md")).toBe(original);
    expect(phoneNet.down).toBeGreaterThan(SIZE);
    // A file the device has no version of comes down in one request.
    expect(phoneNet.requests.filter((request) => request === "GET /blobs/:hash")).toHaveLength(2);

    laptopNet.reset();
    phoneNet.reset();
    const edited = insertAt(original, 0.5, "- a line added in the middle of the note\n");
    laptop.fs.set("Journal.md", edited);
    expect(clean(await laptop.sync())).toMatchObject({ uploaded: 1 });
    expect(laptopNet.up).toBeGreaterThan(0);
    expect(laptopNet.up).toBeLessThan(SIZE / 4);

    expect(clean(await phone.sync())).toMatchObject({ downloaded: 1 });
    expect(phone.fs.text("Journal.md")).toBe(edited);
    expect(phoneNet.down).toBeGreaterThan(0);
    expect(phoneNet.down).toBeLessThan(SIZE / 4);

    // And back again, with an edit at the very start and one at the very end.
    laptopNet.reset();
    phoneNet.reset();
    const again = `- new first line\n${edited}- new last line\n`;
    phone.fs.set("Journal.md", again);
    clean(await phone.sync());
    clean(await laptop.sync());
    expect(laptop.fs.text("Journal.md")).toBe(again);
    expect(phoneNet.up).toBeLessThan(SIZE / 3);
    expect(laptopNet.down).toBeLessThan(SIZE / 3);
  });

  it("stores a new version at the cost of what changed", async () => {
    const original = prose(2, SIZE);
    laptop.fs.set("Journal.md", original);
    clean(await laptop.sync());
    const before = storedBytes();
    expect(before).toBeGreaterThanOrEqual(SIZE);

    laptop.fs.set("Journal.md", insertAt(original, 0.3, "- one more line\n"));
    clean(await laptop.sync());
    // Both versions are kept (history), but they share almost everything.
    expect(storedBytes() - before).toBeLessThan(SIZE / 4);
    const history = await laptop.api.history(account.vaultId, await account.codec.encodePath("Journal.md"));
    expect(history.versions).toHaveLength(2);
  });

  it("does not send anything for a small note twice, or for a moved large file", async () => {
    const original = prose(3, SIZE);
    laptop.fs.set("Inbox/Journal.md", original);
    clean(await laptop.sync());
    laptopNet.reset();
    laptop.fs.rename("Inbox/Journal.md", "Archive/Journal.md");
    expect(clean(await laptop.sync())).toMatchObject({ uploaded: 1, deletedRemote: 1 });
    expect(laptopNet.up).toBe(0);
    clean(await phone.sync());
    expect(phone.fs.snapshot()).toEqual({ "Archive/Journal.md": original });
  });

  it("transfers small files in a single request each", async () => {
    laptop.fs.set("a.md", prose(4, 20_000));
    laptop.fs.set("b.md", "tiny");
    clean(await laptop.sync());
    expect(laptopNet.requests.filter((request) => request.includes("/blobs"))).toEqual([
      "POST /blobs/check",
      "PUT /blobs/:hash",
      "PUT /blobs/:hash",
    ]);
    clean(await phone.sync());
    expect(phoneNet.requests.filter((request) => request.includes("/blobs"))).toEqual(["GET /blobs/:hash", "GET /blobs/:hash"]);
  });

  it("handles large binary files", async () => {
    const data = binary(5, SIZE);
    laptop.fs.set("photo.raw", data.buffer);
    clean(await laptop.sync());
    clean(await phone.sync());
    expect(new Uint8Array(phone.fs.files.get("photo.raw")!.data)).toEqual(data);

    const patched = data.slice();
    patched.set([9, 9, 9, 9], 123_456);
    laptopNet.reset();
    phoneNet.reset();
    laptop.fs.set("photo.raw", patched.buffer);
    clean(await laptop.sync());
    clean(await phone.sync());
    expect(new Uint8Array(phone.fs.files.get("photo.raw")!.data)).toEqual(patched);
    expect(laptopNet.up).toBeLessThan(SIZE / 4);
    expect(phoneNet.down).toBeLessThan(SIZE / 4);
  });

  it("works together with devices and servers that transfer whole files", async () => {
    // A device that does not use chunks (an older plugin, or one told the server cannot).
    const old = await account.device("old tablet", { chunks: false });
    const original = prose(6, SIZE);
    laptop.fs.set("Journal.md", original);
    clean(await laptop.sync());
    clean(await old.sync());
    expect(old.fs.text("Journal.md")).toBe(original);

    const edited = insertAt(original, 0.7, "- written on the old tablet\n");
    old.fs.set("Journal.md", edited);
    clean(await old.sync());
    clean(await laptop.sync());
    clean(await phone.sync());
    expect(laptop.fs.text("Journal.md")).toBe(edited);
    expect(phone.fs.text("Journal.md")).toBe(edited);

    const final = insertAt(edited, 0.2, "- and edited on the phone again\n");
    phone.fs.set("Journal.md", final);
    clean(await phone.sync());
    clean(await old.sync());
    expect(old.fs.text("Journal.md")).toBe(final);
  });

  it("falls back to the whole file when the pieces do not add up", async () => {
    // Every chunk arrives damaged; only whole files come through intact.
    const damaged = metered((_url, body) => {
      if (body.byteLength > 200_000) return body;
      const copy = new Uint8Array(body.slice(0));
      if (copy.length > 0) copy[copy.length >> 1]! ^= 0xff;
      return copy.buffer;
    });
    const tablet = await account.device("tablet", {}, damaged.http);
    const original = prose(7, SIZE);
    laptop.fs.set("Journal.md", original);
    clean(await laptop.sync());
    clean(await tablet.sync());

    const edited = insertAt(original, 0.5, "- changed\n");
    laptop.fs.set("Journal.md", edited);
    clean(await laptop.sync());
    damaged.reset();
    expect(clean(await tablet.sync())).toMatchObject({ downloaded: 1 });
    expect(tablet.fs.text("Journal.md")).toBe(edited);
    expect(damaged.down).toBeGreaterThan(SIZE);
  });

  it("merges concurrent edits of a large note", async () => {
    const original = prose(1, SIZE);
    laptop.fs.set("Journal.md", original);
    clean(await laptop.sync());
    clean(await phone.sync());

    laptop.fs.set("Journal.md", insertAt(original, 0.2, "- from the laptop\n"));
    phone.fs.set("Journal.md", insertAt(original, 0.8, "- from the phone\n"));
    clean(await laptop.sync());
    phoneNet.reset();
    expect(await phone.sync()).toMatchObject({ merged: 1, conflicts: [], errors: [] });
    clean(await laptop.sync());

    const expected = insertAt(insertAt(original, 0.8, "- from the phone\n"), 0.2, "- from the laptop\n");
    expect(phone.fs.text("Journal.md")).toBe(expected);
    expect(laptop.fs.text("Journal.md")).toBe(expected);
    // Fetching the other device's version, the common ancestor, and sending the result: all partial.
    expect(phoneNet.down).toBeLessThan(SIZE / 2);
    expect(phoneNet.up).toBeLessThan(SIZE / 2);
  });

  it("keeps large files identical through many edits on two devices", async () => {
    const next = random(99);
    let text = prose(9, 250_000);
    laptop.fs.set("big.md", text);
    laptop.fs.set("blob.bin", binary(10, 150_000).buffer);
    clean(await laptop.sync());
    clean(await phone.sync());

    for (let round = 0; round < 12; round++) {
      const [writer, reader] = round % 2 === 0 ? [laptop, phone] : [phone, laptop];
      const at = (next() % 1000) / 1000;
      text = next() % 3 === 0 ? text.slice(0, Math.floor(text.length * at)) + text.slice(Math.floor(text.length * at) + 500) : insertAt(text, at, prose(next(), 300));
      writer.fs.set("big.md", text);
      const bytes = new Uint8Array(writer.fs.files.get("blob.bin")!.data.slice(0));
      bytes[next() % bytes.length] = next() & 0xff;
      writer.fs.set("blob.bin", bytes.buffer);

      clean(await writer.sync());
      clean(await reader.sync());
      expect(reader.fs.text("big.md")).toBe(text);
      expect(new Uint8Array(reader.fs.files.get("blob.bin")!.data)).toEqual(bytes);
    }
    // Twelve versions of each file are in the history, at a fraction of twelve times their size.
    expect(storedBytes()).toBeLessThan(12 * 400_000 * 0.4);
    expect(encodeText(text).byteLength).toBeGreaterThan(200_000);
  });
});
