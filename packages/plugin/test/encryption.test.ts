import { createDecipheriv, createHmac, hkdfSync, pbkdf2Sync } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_PATH_BYTES, validateVaultPath } from "@vault-sync/shared";
import { ApiClient, ApiError } from "../src/sync/api.ts";
import { plainCodec, type VaultCodec } from "../src/sync/codec.ts";
import {
  DecryptError,
  WrongPassphraseError,
  createCipher,
  createVaultKey,
  fromBase64Url,
  toBase64Url,
  unlockVaultKey,
} from "../src/sync/crypto.ts";
import { decodeText, encodeText, sha256Hex } from "../src/sync/hash.ts";
import type { HttpFn } from "../src/sync/types.ts";
import { PASSPHRASE, clean, createAccount, fetchHttp, startServer, type Account, type Device, type TestServer } from "./helpers.ts";

const ITERATIONS = 100_000;

function bytes(length: number, seed = 1): ArrayBuffer {
  const out = new Uint8Array(length);
  let state = seed;
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out.buffer;
}

function includes(haystack: Uint8Array, needle: string): boolean {
  return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).includes(needle);
}

describe("vault key and passphrase", () => {
  it("unlocks the vault key with the passphrase, and only with it", async () => {
    const { key, encryption } = await createVaultKey("correct horse battery staple", ITERATIONS);
    expect(key).toHaveLength(32);
    expect(encryption).toMatchObject({ version: 1, kdf: { name: "PBKDF2-SHA256", iterations: ITERATIONS } });
    expect(encryption.keyId).toMatch(/^[0-9a-f]{32}$/);
    // What the server stores reveals neither the key nor the passphrase.
    expect(JSON.stringify(encryption)).not.toContain(toBase64Url(key));
    expect(JSON.stringify(encryption)).not.toContain("horse");

    expect(await unlockVaultKey("correct horse battery staple", encryption)).toEqual(key);
    await expect(unlockVaultKey("correct horse battery stapler", encryption)).rejects.toBeInstanceOf(WrongPassphraseError);
    await expect(unlockVaultKey("", encryption)).rejects.toBeInstanceOf(WrongPassphraseError);
  });

  it("uses a strong work factor by default", async () => {
    const { encryption } = await createVaultKey("correct horse battery staple");
    expect(encryption.kdf.iterations).toBeGreaterThanOrEqual(600_000);
  });

  it("makes a different key and salt for every vault", async () => {
    const a = await createVaultKey("the same passphrase", ITERATIONS);
    const b = await createVaultKey("the same passphrase", ITERATIONS);
    expect(a.key).not.toEqual(b.key);
    expect(a.encryption.kdf.salt).not.toBe(b.encryption.kdf.salt);
    expect(a.encryption.wrappedKey).not.toBe(b.encryption.wrappedKey);
    expect(a.encryption.keyId).not.toBe(b.encryption.keyId);
  });

  it("accepts the passphrase however the keyboard composed its characters", async () => {
    const { key, encryption } = await createVaultKey("café au lait ①", ITERATIONS);
    expect(await unlockVaultKey("café au lait 1", encryption)).toEqual(key);
  });

  it("does not trust what the server says about the encryption", async () => {
    const { encryption } = await createVaultKey(PASSPHRASE, ITERATIONS);
    const tampered = fromBase64Url(encryption.wrappedKey);
    tampered[20]! ^= 1;
    await expect(unlockVaultKey(PASSPHRASE, { ...encryption, wrappedKey: toBase64Url(tampered) })).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );
    // A work factor of next to nothing, an unknown scheme, a fingerprint of another key.
    await expect(unlockVaultKey(PASSPHRASE, { ...encryption, kdf: { ...encryption.kdf, iterations: 1 } })).rejects.toThrow("Update the plugin");
    await expect(unlockVaultKey(PASSPHRASE, { ...encryption, version: 2 as 1 })).rejects.toThrow("Update the plugin");
    await expect(unlockVaultKey(PASSPHRASE, { ...encryption, keyId: "0".repeat(32) })).rejects.toThrow("inconsistent");
    await expect(unlockVaultKey(PASSPHRASE, null as never)).rejects.toThrow("Update the plugin");
  });
});

describe("cipher", () => {
  let cipher: VaultCodec;
  let other: VaultCodec;
  beforeEach(async () => {
    cipher = await createCipher(new Uint8Array(32).fill(7));
    other = await createCipher(new Uint8Array(32).fill(8));
  });

  it.each([0, 1, 100, 4096, 4097, 70_000, 300_000])("encrypts and decrypts %d bytes", async (length) => {
    const data = bytes(length);
    const encoded = await cipher.encode(data);
    expect(new Uint8Array(await cipher.decode(encoded.blob))).toEqual(new Uint8Array(data));
    expect(encoded.hash).toBe(await sha256Hex(encoded.blob));
    expect(await cipher.hash(data)).toBe(encoded.hash);
    expect(encoded.cuts.at(-1)).toBe(encoded.blob.byteLength);
    expect(encoded.blob.byteLength).toBeLessThanOrEqual(cipher.storedSize(length));
    expect(encoded.blob.byteLength).toBeGreaterThan(length);
  });

  it("keeps its format", async () => {
    // Every device must produce exactly these bytes, now and after updates.
    // Otherwise each one sees all files of an encrypted vault as changed.
    expect(cipher.keyId).toMatchInlineSnapshot(`"60b634b9df17ed90c6fb0ba6e0d20485"`);
    expect((await cipher.encode(bytes(100_000))).hash).toMatchInlineSnapshot(`"51614a974f926ba9511a2f11a3311d22dda9edf5355b58969d5848eeeff7e330"`);
    expect((await cipher.encode(new ArrayBuffer(0))).hash).toMatchInlineSnapshot(`"665d61e473e60568b0d2d503eba08e6d538e3255e06a2a5be852f668f1815b20"`);
    expect(await cipher.encodePath("Projects/2026/Plan.md")).toMatchInlineSnapshot(`"UXn-MidThMADlUdgVMyboy1TcyeG90bsiAGJR4hBwJP3BQM45oVIMCNI31RB_SaGAQ"`);
    expect(await cipher.foldKey("Projects/2026/Plan.md")).toMatchInlineSnapshot(`"78353e975309ab5cabebda521558389095fdbe72e3d953882121fe52e10e88b6"`);
  });

  it("is what the documentation says it is, checked with an independent implementation", async () => {
    // Node's own crypto, not the Web Crypto code the plugin uses.
    const passphrase = "correct horse battery staple";
    const { key, encryption } = await createVaultKey(passphrase, ITERATIONS);
    const subkey = (purpose: string) => Buffer.from(hkdfSync("sha256", key, new Uint8Array(0), `vault-sync v1 ${purpose}`, 32));
    const hmac = (purpose: string, data: Uint8Array) => createHmac("sha256", subkey(purpose)).update(data).digest();
    const gcmOpen = (aesKey: Uint8Array, sealed: Uint8Array, aad?: string) => {
      const decipher = createDecipheriv("aes-256-gcm", aesKey, sealed.subarray(0, 12));
      if (aad) decipher.setAAD(Buffer.from(aad));
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      return Buffer.concat([decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final()]);
    };

    // The vault key, unwrapped from what the server stores.
    const wrapping = pbkdf2Sync(passphrase, fromBase64Url(encryption.kdf.salt), ITERATIONS, 32, "sha256");
    expect(gcmOpen(wrapping, fromBase64Url(encryption.wrappedKey), "vault-sync v1 vault key")).toEqual(Buffer.from(key));
    expect(encryption.keyId).toBe(subkey("key id").subarray(0, 16).toString("hex"));

    // A file: header with the file's HMAC, then one frame per piece.
    const vault = await createCipher(key);
    const plain = Buffer.from(bytes(150_000, 3));
    const blob = Buffer.from((await vault.encode(plain.buffer.slice(plain.byteOffset, plain.byteOffset + plain.length) as ArrayBuffer)).blob);
    expect(blob.subarray(0, 4).toString("latin1")).toBe("VSE1");
    expect(blob.subarray(4, 36)).toEqual(hmac("content mac", plain));
    const pieces: Buffer[] = [];
    for (let offset = 36; offset < blob.length; ) {
      const length = blob.readUInt32BE(offset);
      const frame = blob.subarray(offset + 4, offset + 4 + length);
      const piece = gcmOpen(subkey("content"), frame);
      expect(frame.subarray(0, 12)).toEqual(hmac("content nonce", piece).subarray(0, 12));
      pieces.push(piece);
      offset += 4 + length;
    }
    expect(pieces.length).toBeGreaterThan(3);
    expect(Buffer.concat(pieces)).toEqual(plain);

    // A path.
    const sealed = fromBase64Url(await vault.encodePath("Diary/Ünïcödé.md"));
    expect(gcmOpen(subkey("path"), sealed).toString("utf8")).toBe("Diary/Ünïcödé.md");
    expect(Buffer.from(sealed.subarray(0, 12))).toEqual(hmac("path nonce", Buffer.from("Diary/Ünïcödé.md")).subarray(0, 12));
    expect(await vault.foldKey("Diary/Ünïcödé.md")).toBe(hmac("path fold", Buffer.from("diary/ünïcödé.md")).toString("hex"));
  });

  it("produces nothing readable", async () => {
    const secret = "the launch codes are 0000 ".repeat(1000);
    const { blob } = await cipher.encode(encodeText(secret));
    expect(includes(new Uint8Array(blob), "launch")).toBe(false);
    expect(decodeText(blob)).toBeNull();
  });

  it("always encrypts the same content the same way, so unchanged files are recognized", async () => {
    const data = bytes(200_000);
    const again = await createCipher(new Uint8Array(32).fill(7));
    expect((await again.encode(data)).hash).toBe((await cipher.encode(data)).hash);
    expect((await other.encode(data)).hash).not.toBe((await cipher.encode(data)).hash);
    expect(again.keyId).toBe(cipher.keyId);
    expect(other.keyId).not.toBe(cipher.keyId);
  });

  it("keeps most encrypted chunks when a file changes a little", async () => {
    const before = new Uint8Array(bytes(500_000));
    const after = new Uint8Array(before.length + 3);
    after.set(before.subarray(0, 250_000));
    after.set([1, 2, 3], 250_000);
    after.set(before.subarray(250_000), 250_003);

    const chunkHashes = async (data: Uint8Array) => {
      const { blob, cuts } = await cipher.encode(data.buffer as ArrayBuffer);
      return Promise.all(cuts.map((end, index) => sha256Hex(blob.slice(cuts[index - 1] ?? 0, end))));
    };
    const old = new Set(await chunkHashes(before));
    const fresh = (await chunkHashes(after)).filter((hash) => !old.has(hash));
    expect(old.size).toBeGreaterThan(15);
    // The header (it authenticates the whole file) and the chunks at the edit.
    expect(fresh.length).toBeLessThanOrEqual(4);
  });

  it("refuses content that was made with another key or altered", async () => {
    const { blob } = await cipher.encode(bytes(150_000));
    await expect(other.decode(blob)).rejects.toBeInstanceOf(DecryptError);
    await expect(cipher.decode(encodeText("just some plain text that is long enough to parse"))).rejects.toBeInstanceOf(DecryptError);
    await expect(cipher.decode(new ArrayBuffer(0))).rejects.toBeInstanceOf(DecryptError);
    await expect(cipher.decode(blob.slice(0, blob.byteLength - 1))).rejects.toBeInstanceOf(DecryptError);

    for (const position of [0, 10, 40, 60, blob.byteLength - 1]) {
      const altered = new Uint8Array(blob.slice(0));
      altered[position]! ^= 1;
      await expect(cipher.decode(altered.buffer)).rejects.toBeInstanceOf(DecryptError);
    }
  });

  it("refuses files pieced together from genuine chunks", async () => {
    const a = await cipher.encode(bytes(150_000, 1));
    const b = await cipher.encode(bytes(150_000, 2));
    const parts = (encoded: typeof a) => encoded.cuts.map((end, index) => new Uint8Array(encoded.blob.slice(encoded.cuts[index - 1] ?? 0, end)));
    const join = (chunks: Uint8Array[]) => {
      const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
      }
      return out.buffer;
    };
    const [header, first, second, ...rest] = parts(a);
    expect(rest.length).toBeGreaterThan(0);
    // Sanity check: the untouched sequence is fine.
    await cipher.decode(join([header!, first!, second!, ...rest]));

    const attempts = [
      [header!, second!, first!, ...rest], // reordered
      [header!, first!, ...rest], // one dropped
      [header!, first!, first!, second!, ...rest], // one repeated
      [header!, first!, second!], // cut short
      [header!, ...parts(b).slice(1)], // another file's chunks
      [header!, first!, parts(b)[2]!, ...rest], // one chunk swapped for another file's
    ];
    for (const attempt of attempts) await expect(cipher.decode(join(attempt))).rejects.toBeInstanceOf(DecryptError);
  });

  it("turns paths into opaque names the server accepts", async () => {
    const paths = ["Diary.md", "Projects/2026/Plan.md", "日本語/ノート.md", "__proto__", "a", "x".repeat(700)];
    const seen = new Set<string>();
    for (const path of paths) {
      const stored = await cipher.encodePath(path);
      expect(validateVaultPath(stored)).toBeNull();
      expect(stored).toMatch(/^[A-Za-z0-9_-]+$/);
      if (path.length > 3) expect(stored).not.toContain(path);
      expect(await cipher.decodePath(stored)).toBe(path);
      // One path, one name: every device addresses the file the same way.
      expect(await cipher.encodePath(path)).toBe(stored);
      expect(await other.encodePath(path)).not.toBe(stored);
      seen.add(stored);
    }
    expect(seen.size).toBe(paths.length);
    // Folder structure is not visible either.
    expect(await cipher.encodePath("Projects/2026/Plan.md")).not.toContain("/");
    expect((await cipher.encodePath("Projects/a.md")).slice(0, 8)).not.toBe((await cipher.encodePath("Projects/b.md")).slice(0, 8));
  });

  it("knows which paths are too long to encrypt", async () => {
    expect(cipher.pathProblem("x".repeat(740))).toBeNull();
    expect((await cipher.encodePath("x".repeat(740))).length).toBeLessThanOrEqual(MAX_PATH_BYTES);
    expect(cipher.pathProblem("x".repeat(741))).toContain("encrypted vault");
    expect(cipher.pathProblem("é".repeat(371))).toContain("encrypted vault");
    expect(plainCodec.pathProblem("x".repeat(1000))).toBeNull();
  });

  it("refuses names that were made with another key or altered", async () => {
    const stored = await cipher.encodePath("Diary.md");
    await expect(other.decodePath(stored)).rejects.toBeInstanceOf(DecryptError);
    await expect(cipher.decodePath("Diary.md")).rejects.toBeInstanceOf(DecryptError);
    await expect(cipher.decodePath("")).rejects.toBeInstanceOf(DecryptError);
    await expect(cipher.decodePath("abc")).rejects.toBeInstanceOf(DecryptError);
    const altered = stored.slice(0, -2) + (stored.endsWith("A") ? "BB" : "AA");
    await expect(cipher.decodePath(altered)).rejects.toBeInstanceOf(DecryptError);
  });

  it("gives names that differ only by case the same key, without revealing them", async () => {
    const key = await cipher.foldKey("Notes/Read Me.md");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(await cipher.foldKey("notes/READ ME.md")).toBe(key);
    expect(await cipher.foldKey("Notes/Read Me 2.md")).not.toBe(key);
    expect(await other.foldKey("Notes/Read Me.md")).not.toBe(key);
    expect(await plainCodec.foldKey("Notes/Read Me.md")).toBeUndefined();
  });

  it("converts binary values to and from text", () => {
    for (const length of [0, 1, 2, 3, 31, 32, 100_000]) {
      const data = new Uint8Array(bytes(length));
      expect(fromBase64Url(toBase64Url(data))).toEqual(data);
    }
    expect(toBase64Url(new Uint8Array([251, 255, 254]))).toBe("-__-");
    expect(() => fromBase64Url("a+b/")).toThrow();
    expect(() => fromBase64Url("a")).toThrow();
  });
});

describe("syncing an encrypted vault", () => {
  let server: TestServer;
  let account: Account;
  let laptop: Device;
  let phone: Device;

  beforeEach(async () => {
    server = await startServer();
    account = await createAccount(server, "alice", { encrypted: true });
    laptop = await account.device("laptop");
    phone = await account.device("phone");
  });
  afterEach(async () => {
    await server.close();
  });

  async function settle(...devices: Device[]): Promise<void> {
    for (let pass = 0; pass < 6; pass++) {
      let moved = 0;
      for (const device of devices) {
        const r = clean(await device.sync());
        moved += r.uploaded + r.downloaded + r.deletedLocal + r.deletedRemote + r.merged + r.conflicts.length;
      }
      if (moved === 0) return;
    }
    throw new Error("devices did not settle");
  }

  /** Everything the server has on disk: database, its journal, and all stored content. */
  async function serverData(): Promise<Uint8Array[]> {
    const out: Uint8Array[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else out.push(await readFile(path));
      }
    };
    await walk(server.app.ctx.config.dataDir);
    return out;
  }

  it("syncs files, folders, edits, renames and deletions like any vault", async () => {
    laptop.fs.set("Welcome.md", "# Welcome");
    laptop.fs.set("Projects/2026/Plan.md", "the plan");
    laptop.fs.set("日本語/ノート.md", "こんにちは");
    laptop.fs.set("Attachments/pixel.png", new Uint8Array([137, 80, 78, 71, 0, 255]).buffer);
    laptop.fs.set("empty.md", "");
    expect(clean(await laptop.sync())).toMatchObject({ uploaded: 5, rounds: 1 });
    expect(clean(await phone.sync())).toMatchObject({ downloaded: 5 });
    expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());
    expect(new Uint8Array(phone.fs.files.get("Attachments/pixel.png")!.data)).toEqual(new Uint8Array([137, 80, 78, 71, 0, 255]));
    expect(phone.fs.files.get("Welcome.md")!.mtime).toBe(laptop.fs.files.get("Welcome.md")!.mtime);

    phone.fs.set("Welcome.md", "# Welcome\n\nedited on the phone");
    phone.fs.rename("Projects/2026/Plan.md", "Archive/Plan.md");
    phone.fs.delete("empty.md");
    await settle(phone, laptop);
    expect(laptop.fs.snapshot()).toEqual(phone.fs.snapshot());
    expect(laptop.fs.paths()).toEqual(["Archive/Plan.md", "Attachments/pixel.png", "Welcome.md", "日本語/ノート.md"]);

    // Nothing left to do, and nothing is re-read or re-sent.
    for (const device of [laptop, phone]) {
      expect(clean(await device.sync())).toMatchObject({ uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0 });
    }
  });

  it("leaves nothing readable on the server: not content, not file names, not folders", async () => {
    laptop.fs.set("Therapy/Session notes.md", "My innermost thoughts. ".repeat(50));
    laptop.fs.set("Finances/Passwords.md", "hunter2 is the bank password\n".repeat(5000));
    await settle(laptop, phone);
    laptop.fs.set("Therapy/Session notes.md", "Edited innermost thoughts.");
    laptop.fs.rename("Finances/Passwords.md", "Finances/Old passwords.md");
    await settle(laptop, phone);
    expect(phone.fs.text("Therapy/Session notes.md")).toBe("Edited innermost thoughts.");

    const files = await serverData();
    expect(files.length).toBeGreaterThan(3);
    for (const marker of ["innermost", "hunter2", "Therapy", "Session", "Finances", "asswords", PASSPHRASE]) {
      for (const file of files) expect(includes(file, marker)).toBe(false);
    }
    // The vault key itself is not there either, in any encoding used.
    const key = account.key!;
    for (const file of files) {
      expect(includes(file, toBase64Url(key))).toBe(false);
      expect(file.includes(key as never)).toBe(false);
    }

    // What the API hands out is equally opaque.
    const changes = await laptop.api.changes(account.vaultId, 0);
    for (const entry of changes.entries) expect(entry.path).toMatch(/^[A-Za-z0-9_-]{30,}$/);
  });

  it("merges concurrent edits and keeps real conflicts as two files", async () => {
    const note = "# Shopping\n\n- milk\n- bread\n\n# Todo\n\n- call mum\n";
    laptop.fs.set("list.md", note);
    laptop.fs.set("same.md", "line\n");
    await settle(laptop, phone);

    laptop.fs.set("list.md", note.replace("- bread", "- bread\n- cheese"));
    phone.fs.set("list.md", note.replace("- call mum", "- call mum\n- pay rent"));
    laptop.fs.set("same.md", "laptop's line\n");
    phone.fs.set("same.md", "phone's line\n");
    clean(await laptop.sync());
    const result = await phone.sync();
    expect(result).toMatchObject({ merged: 1, errors: [] });
    expect(result.conflicts).toEqual([{ path: "same.md", copy: "same (conflict phone 2026-01-02 030405).md" }]);
    await settle(laptop, phone);

    expect(laptop.fs.snapshot()).toEqual(phone.fs.snapshot());
    expect(laptop.fs.text("list.md")).toBe("# Shopping\n\n- milk\n- bread\n- cheese\n\n# Todo\n\n- call mum\n- pay rent\n");
    expect(laptop.fs.text("same.md")).toBe("laptop's line\n");
    expect(laptop.fs.text("same (conflict phone 2026-01-02 030405).md")).toBe("phone's line\n");
  });

  it("moves files without uploading their content again", async () => {
    const uploads: string[] = [];
    const watched = await account.device("desktop", {}, async (request) => {
      if (request.body instanceof ArrayBuffer) uploads.push(request.url);
      return fetchHttp(request);
    });
    watched.fs.set("Inbox/photo.jpg", "pretend this is a large photo");
    watched.fs.set("Inbox/copy of photo.jpg", "pretend this is a large photo");
    await settle(watched);
    expect(uploads).toHaveLength(1); // Identical files are stored once.
    watched.fs.rename("Inbox/photo.jpg", "Archive/photo.jpg");
    expect(clean(await watched.sync())).toMatchObject({ uploaded: 1, deletedRemote: 1 });
    expect(uploads).toHaveLength(1);
    await settle(phone);
    expect(phone.fs.paths()).toEqual(["Archive/photo.jpg", "Inbox/copy of photo.jpg"]);
  });

  it("reports names that differ only by case, by their real name", async () => {
    laptop.fs.set("Readme.md", "one");
    phone.fs.set("README.md", "two");
    clean(await laptop.sync());
    const result = await phone.sync();
    expect(result.skipped).toEqual([{ path: "README.md", reason: '"Readme.md" already exists and differs only in upper/lower case' }]);
    expect(phone.fs.text("README.md")).toBe("two");

    // A rename that only changes case goes through.
    laptop.fs.rename("Readme.md", "ReadMe.md");
    await settle(laptop);
    const tablet = await account.device("tablet");
    await settle(tablet);
    expect(tablet.fs.paths()).toEqual(["ReadMe.md"]);
  });

  it("recognizes its files again after losing its sync state, without re-uploading", async () => {
    laptop.fs.set("a.md", "alpha");
    laptop.fs.set("b.md", "beta");
    await settle(laptop, phone);
    phone.store.json = null;
    phone.fs.set("c.md", "gamma");
    expect(clean(await phone.sync())).toMatchObject({ uploaded: 1, downloaded: 0, conflicts: [] });
  });

  it("keeps history readable for the vault's devices", async () => {
    laptop.fs.set("note.md", "first version");
    clean(await laptop.sync());
    laptop.fs.set("note.md", "second version");
    clean(await laptop.sync());

    const stored = await account.codec.encodePath("note.md");
    const { versions } = await phone.api.history(account.vaultId, stored);
    expect(versions).toHaveLength(2);
    const oldest = await phone.api.downloadBlob(account.vaultId, versions[1]!.hash!);
    expect(decodeText(oldest)).toBeNull();
    expect(decodeText(await account.codec.decode(oldest))).toBe("first version");
  });

  it("skips paths too long to encrypt, without treating them as deleted", async () => {
    const long = `${"deep/".repeat(140)}note.md`; // 707 + ... bytes: fine in a plain vault
    const tooLong = `${"deeper/".repeat(110)}note.md`;
    expect(validateVaultPath(tooLong)).toBeNull();
    laptop.fs.set(long, "fits");
    laptop.fs.set(tooLong, "does not fit");
    const result = await laptop.sync();
    expect(result.uploaded).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.reason).toContain("encrypted vault");
    expect((await laptop.sync()).deletedRemote).toBe(0);
    clean(await phone.sync());
    expect(phone.fs.paths()).toEqual([long]);
  });

  it("is closed to a device that does not have the key", async () => {
    laptop.fs.set("secret.md", "secret");
    clean(await laptop.sync());

    // A plugin from before encryption existed, or one that was never given the passphrase.
    const session = await new ApiClient(fetchHttp, () => server.url, () => null).login(account.username, "correct horse battery", "old phone");
    const api = new ApiClient(fetchHttp, () => server.url, () => session.token);
    const unaware = await account.device("unaware", { api, codec: plainCodec });
    unaware.fs.set("mine.md", "would be uploaded in the clear");
    const failure = await unaware.sync().catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ApiError);
    expect((failure as ApiError).code).toBe("encryption_required");
    expect(unaware.fs.paths()).toEqual(["mine.md"]);

    // A device with some other key.
    const wrong = await createCipher(new Uint8Array(32).fill(1));
    const wrongApi = new ApiClient(fetchHttp, () => server.url, () => session.token, () => wrong.keyId);
    const stranger = await account.device("stranger", { api: wrongApi, codec: wrong });
    stranger.fs.set("mine.md", "would be unreadable for the others");
    const mismatch = await stranger.sync().catch((err: unknown) => err);
    expect((mismatch as ApiError).code).toBe("encryption_mismatch");

    for (const file of await serverData()) expect(includes(file, "in the clear")).toBe(false);
    expect((await laptop.api.changes(account.vaultId, 0)).entries).toHaveLength(1);
  });

  it("leaves alone, and reports, what a misbehaving server slips in", async () => {
    laptop.fs.set("real.md", "real");
    clean(await laptop.sync());

    // Content the server made up, under a name it made up, and under a genuine name.
    const fake = encodeText("VSE1 this was never encrypted by a device of this vault ...........");
    const fakeHash = await sha256Hex(fake);
    await laptop.api.uploadBlob(account.vaultId, fakeHash, fake);
    const commit = await laptop.api.commit(account.vaultId, [
      { op: "put", path: "bm90LWEtcmVhbC1lbmNyeXB0ZWQtbmFtZS1hdC1hbGwtanVzdC1ub2lzZQ", hash: fakeHash, mtime: 1, baseSeq: 0, pathKey: "a".repeat(64) },
      { op: "put", path: await account.codec.encodePath("planted.md"), hash: fakeHash, mtime: 1, baseSeq: 0, pathKey: "b".repeat(64) },
    ]);
    expect(commit.results.map((r) => r.status)).toEqual(["ok", "ok"]);

    const result = await phone.sync();
    expect(result.downloaded).toBe(1);
    expect(phone.fs.snapshot()).toEqual({ "real.md": "real" });
    expect(result.errors).toEqual([
      { path: "1 file on the server", message: "the name cannot be decrypted with this vault's key" },
      { path: "planted.md", message: "cannot be decrypted with this vault's key" },
    ]);
  });

  it("detects content swapped between files only as far as the files are whole", async () => {
    // Documented limit: the server can serve one genuine file in place of
    // another (or an older version). It cannot make up or alter content.
    const swapping: HttpFn = async (request) => {
      const response = await fetchHttp(request);
      if (request.method === "GET" && /\/blobs\/[0-9a-f]{64}$/.test(request.url)) {
        const altered = new Uint8Array(response.body.slice(0));
        altered[altered.length - 1]! ^= 1;
        return { status: 200, body: altered.buffer };
      }
      return response;
    };
    laptop.fs.set("a.md", "content");
    clean(await laptop.sync());
    const victim = await account.device("tablet", {}, swapping);
    const result = await victim.sync();
    expect(result.downloaded).toBe(0);
    expect(result.errors.map((e) => e.path)).toEqual(["a.md"]);
    expect(victim.fs.paths()).toEqual([]);
  });
});
