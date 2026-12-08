import { BASE64URL_PATTERN, MAX_PATH_BYTES, MIN_KDF_ITERATIONS, pathKey, type VaultEncryption } from "@vault-sync/shared";
import { CHUNK_MIN_BYTES, cutPoints } from "./chunker.ts";
import type { Encoded, VaultCodec } from "./codec.ts";
import { sha256Hex } from "./hash.ts";

/**
 * End-to-end encryption of a vault. Uses only Web Crypto, which Obsidian has
 * on desktop and mobile.
 *
 * Keys
 *   passphrase --PBKDF2-SHA256--> wrapping key --AES-256-GCM--> vault key
 *   vault key  --HKDF-SHA256----> separate keys for content, paths, ...
 *
 * The vault key is random and never changes. The server stores it only in
 * wrapped (encrypted) form, together with the salt; a device unwraps it once
 * with the passphrase and keeps it locally. The passphrase itself is not
 * stored anywhere and is never sent.
 *
 * Content
 *   "VSE1" | HMAC-SHA256(file) | frame, frame, ...
 *   frame = length (4 bytes) | nonce (12) | AES-256-GCM(piece) incl. tag (16)
 *
 * The file is cut into pieces by `cutPoints` and each piece becomes one frame.
 * The nonce is derived from the piece with a secret key, so the same piece
 * always encrypts to the same frame. That is what lets the server store and
 * transfer only the frames that changed, without being able to read any. It
 * also means the server can tell that two pieces (or files) are identical,
 * which it otherwise could not. The HMAC over the whole file guards against
 * frames being reordered, dropped or mixed between files.
 *
 * Paths
 *   base64url( nonce (12) | AES-256-GCM(path) incl. tag (16) )
 *
 * The whole path is one unit, so folder structure is hidden too. The nonce is
 * derived from the path, because one path must always map to one name on the
 * server.
 */

export const KDF_ITERATIONS = 600_000;
const MAX_KDF_ITERATIONS = 100_000_000;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAC_BYTES = 32;
const MAGIC = new Uint8Array([0x56, 0x53, 0x45, 0x31]); // "VSE1"
const HEADER_BYTES = MAGIC.length + MAC_BYTES;
const FRAME_OVERHEAD = 4 + NONCE_BYTES + TAG_BYTES;
/** Pieces of one file encrypted at the same time. Bounds the memory a large file needs. */
const BATCH = 32;
/** Longest path whose encrypted name still fits the server's limit. */
const MAX_PLAIN_PATH_BYTES = Math.floor((MAX_PATH_BYTES * 3) / 4) - NONCE_BYTES - TAG_BYTES;

type Bytes = Uint8Array<ArrayBuffer>;

/** The data was not encrypted with this vault's key, or was altered. */
export class DecryptError extends Error {
  constructor(message = "cannot be decrypted with this vault's key") {
    super(message);
    this.name = "DecryptError";
  }
}

export class WrongPassphraseError extends Error {
  constructor() {
    super("That is not the passphrase of this vault");
    this.name = "WrongPassphraseError";
  }
}

const subtle = (): SubtleCrypto => crypto.subtle;
const utf8 = (text: string): Bytes => new TextEncoder().encode(text) as Bytes;

function concat(...parts: Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(text: string): Bytes {
  if (text === "") return new Uint8Array(0);
  if (!BASE64URL_PATTERN.test(text) || text.length % 4 === 1) throw new Error("not base64url");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

// ------------------------------------------------------------ passphrase

const WRAP_CONTEXT = utf8("vault-sync v1 vault key");

async function wrappingKey(passphrase: string, salt: Bytes, iterations: number): Promise<CryptoKey> {
  // NFKC, so the same passphrase typed on different keyboards and systems gives the same bytes.
  const material = await subtle().importKey("raw", utf8(passphrase.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Makes the key for a new encrypted vault. `encryption` goes to the server,
 * `key` stays on the device.
 */
export async function createVaultKey(
  passphrase: string,
  iterations = KDF_ITERATIONS,
): Promise<{ key: Uint8Array; encryption: VaultEncryption }> {
  const key = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const wrapped = await subtle().encrypt(
    { name: "AES-GCM", iv: nonce, additionalData: WRAP_CONTEXT },
    await wrappingKey(passphrase, salt, iterations),
    key,
  );
  return {
    key,
    encryption: {
      version: 1,
      kdf: { name: "PBKDF2-SHA256", iterations, salt: toBase64Url(salt) },
      wrappedKey: toBase64Url(concat(nonce, new Uint8Array(wrapped))),
      keyId: (await createCipher(key)).keyId!,
    },
  };
}

/** Recovers the vault key with the passphrase. Throws `WrongPassphraseError` when it does not fit. */
export async function unlockVaultKey(passphrase: string, encryption: VaultEncryption): Promise<Uint8Array> {
  const kdf = encryption?.kdf;
  let salt: Bytes;
  let wrapped: Bytes;
  try {
    if (encryption.version !== 1 || kdf.name !== "PBKDF2-SHA256") throw new Error("unknown format");
    // The server chooses what it sends here. Refuse work factors that are absurdly low or high.
    if (!Number.isInteger(kdf.iterations) || kdf.iterations < MIN_KDF_ITERATIONS || kdf.iterations > MAX_KDF_ITERATIONS) {
      throw new Error("unusable work factor");
    }
    salt = fromBase64Url(kdf.salt);
    wrapped = fromBase64Url(encryption.wrappedKey);
    if (wrapped.length !== NONCE_BYTES + KEY_BYTES + TAG_BYTES) throw new Error("unexpected key size");
  } catch {
    throw new Error("This vault is encrypted in a way this version of the plugin does not understand. Update the plugin.");
  }

  let key: Uint8Array;
  try {
    key = new Uint8Array(
      await subtle().decrypt(
        { name: "AES-GCM", iv: wrapped.subarray(0, NONCE_BYTES), additionalData: WRAP_CONTEXT },
        await wrappingKey(passphrase, salt, kdf.iterations),
        wrapped.subarray(NONCE_BYTES),
      ),
    );
  } catch {
    throw new WrongPassphraseError();
  }
  if ((await createCipher(key)).keyId !== encryption.keyId) {
    throw new Error("The server's information about this vault's encryption is inconsistent");
  }
  return key;
}

// ---------------------------------------------------------------- cipher

/** Builds the codec of an encrypted vault from its 32-byte vault key. */
export async function createCipher(vaultKey: Uint8Array): Promise<VaultCodec> {
  if (vaultKey.length !== KEY_BYTES) throw new Error("invalid vault key");
  const master = await subtle().importKey("raw", vaultKey as Bytes, "HKDF", false, ["deriveBits"]);
  const derive = async (purpose: string): Promise<Bytes> =>
    new Uint8Array(
      await subtle().deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(`vault-sync v1 ${purpose}`) },
        master,
        KEY_BYTES * 8,
      ),
    );
  const aesKey = async (purpose: string) =>
    subtle().importKey("raw", await derive(purpose), "AES-GCM", false, ["encrypt", "decrypt"]);
  const macKey = async (purpose: string) =>
    subtle().importKey("raw", await derive(purpose), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

  const keyId = toHex((await derive("key id")).subarray(0, 16));
  const contentKey = await aesKey("content");
  const contentNonceKey = await macKey("content nonce");
  const contentMacKey = await macKey("content mac");
  const pathEncKey = await aesKey("path");
  const pathNonceKey = await macKey("path nonce");
  const pathFoldKey = await macKey("path fold");

  const mac = async (key: CryptoKey, data: Uint8Array): Promise<Bytes> =>
    new Uint8Array(await subtle().sign("HMAC", key, data as Bytes));
  /** Encrypts with a nonce derived from the plaintext. Returns nonce | ciphertext | tag. */
  const seal = async (key: CryptoKey, nonceKey: CryptoKey, plain: Uint8Array): Promise<Bytes> => {
    const nonce = (await mac(nonceKey, plain)).subarray(0, NONCE_BYTES);
    const sealed = await subtle().encrypt({ name: "AES-GCM", iv: nonce }, key, plain as Bytes);
    return concat(nonce, new Uint8Array(sealed));
  };
  const open = async (key: CryptoKey, sealed: Uint8Array): Promise<Bytes> => {
    if (sealed.length < NONCE_BYTES + TAG_BYTES) throw new DecryptError();
    try {
      return new Uint8Array(
        await subtle().decrypt(
          { name: "AES-GCM", iv: sealed.subarray(0, NONCE_BYTES) as Bytes },
          key,
          sealed.subarray(NONCE_BYTES) as Bytes,
        ),
      );
    } catch {
      throw new DecryptError();
    }
  };

  const encode = async (data: ArrayBuffer): Promise<Encoded> => {
    const plain = new Uint8Array(data);
    const ends = cutPoints(plain);
    // Every piece grows by the same amount, so each frame's place is known in advance.
    const frameAt = (index: number) => HEADER_BYTES + (index === 0 ? 0 : ends[index - 1]!) + index * FRAME_OVERHEAD;
    const out = new Uint8Array(HEADER_BYTES + plain.length + ends.length * FRAME_OVERHEAD);
    const view = new DataView(out.buffer);
    out.set(MAGIC, 0);
    out.set(await mac(contentMacKey, plain), MAGIC.length);
    for (let first = 0; first < ends.length; first += BATCH) {
      await Promise.all(
        ends.slice(first, first + BATCH).map(async (end, step) => {
          const index = first + step;
          const frame = await seal(contentKey, contentNonceKey, plain.subarray(index === 0 ? 0 : ends[index - 1]!, end));
          view.setUint32(frameAt(index), frame.length);
          out.set(frame, frameAt(index) + 4);
        }),
      );
    }
    // The header is a chunk of its own: it changes with every edit, the frames mostly do not.
    const cuts = [HEADER_BYTES, ...ends.map((_, index) => frameAt(index + 1))];
    return { hash: await sha256Hex(out.buffer), blob: out.buffer, cuts };
  };

  const decode = async (blob: ArrayBuffer): Promise<ArrayBuffer> => {
    const bytes = new Uint8Array(blob);
    if (bytes.length < HEADER_BYTES || !equal(bytes.subarray(0, MAGIC.length), MAGIC)) throw new DecryptError();
    const view = new DataView(blob);
    const frames: Array<{ sealed: Uint8Array; at: number }> = [];
    let size = 0;
    for (let offset = HEADER_BYTES; offset < bytes.length; ) {
      if (offset + 4 > bytes.length) throw new DecryptError();
      const length = view.getUint32(offset);
      offset += 4;
      if (length < NONCE_BYTES + TAG_BYTES || offset + length > bytes.length) throw new DecryptError();
      frames.push({ sealed: bytes.subarray(offset, offset + length), at: size });
      size += length - NONCE_BYTES - TAG_BYTES;
      offset += length;
    }
    const plain = new Uint8Array(size);
    for (let first = 0; first < frames.length; first += BATCH) {
      await Promise.all(
        frames.slice(first, first + BATCH).map(async (frame) => plain.set(await open(contentKey, frame.sealed), frame.at)),
      );
    }
    const expected = bytes.subarray(MAGIC.length, HEADER_BYTES) as Bytes;
    if (!(await subtle().verify("HMAC", contentMacKey, expected, plain))) throw new DecryptError();
    return plain.buffer;
  };

  return {
    keyId,
    hash: async (data) => (await encode(data)).hash,
    encode,
    decode,
    storedSize: (size) => size + HEADER_BYTES + FRAME_OVERHEAD * (Math.floor(size / CHUNK_MIN_BYTES) + 1),

    pathProblem: (path) =>
      utf8(path).length > MAX_PLAIN_PATH_BYTES
        ? `path is longer than ${MAX_PLAIN_PATH_BYTES} bytes, the limit in an encrypted vault`
        : null,
    encodePath: async (path) => toBase64Url(await seal(pathEncKey, pathNonceKey, utf8(path))),
    decodePath: async (stored) => {
      let sealed: Bytes;
      try {
        sealed = fromBase64Url(stored);
      } catch {
        throw new DecryptError();
      }
      const plain = await open(pathEncKey, sealed);
      // One path has exactly one valid name. Anything else could show up as a second file with the same path.
      const nonce = (await mac(pathNonceKey, plain)).subarray(0, NONCE_BYTES);
      if (!equal(nonce, sealed.subarray(0, NONCE_BYTES))) throw new DecryptError();
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(plain);
      } catch {
        throw new DecryptError();
      }
    },
    foldKey: async (path) => toHex(await mac(pathFoldKey, utf8(pathKey(path)))),
  };
}
