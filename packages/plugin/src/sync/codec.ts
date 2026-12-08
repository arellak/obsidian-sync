import { cutPoints } from "./chunker.ts";
import { sha256Hex } from "./hash.ts";

/** A file's content in the form the server stores it. */
export interface Encoded {
  /** SHA-256 of `blob`: the content's identity on the server. */
  hash: string;
  blob: ArrayBuffer;
  /** End offsets of the chunks `blob` can be stored as. Their content is stable across small edits of the file. */
  cuts: number[];
}

/**
 * Translates between a vault as it is on this device and as it is on the
 * server. For a plain vault the two are the same. For an end-to-end encrypted
 * vault, everything that leaves the device goes through here and comes out
 * unreadable: file content and file paths.
 */
export interface VaultCodec {
  /** Fingerprint of the vault key, sent with every request. Null for plain vaults. */
  readonly keyId: string | null;

  /** The hash `encode` would give this content. */
  hash(data: ArrayBuffer): Promise<string>;
  encode(data: ArrayBuffer): Promise<Encoded>;
  /** Reverses `encode`. Throws when the content was not produced with this vault's key. */
  decode(blob: ArrayBuffer): Promise<ArrayBuffer>;
  /** Upper bound for the stored size of content with this many bytes. */
  storedSize(size: number): number;

  /** A reason why this (otherwise valid) path cannot be stored, or null. */
  pathProblem(path: string): string | null;
  encodePath(path: string): Promise<string>;
  /** Reverses `encodePath`. Throws when the name was not produced with this vault's key. */
  decodePath(stored: string): Promise<string>;
  /** See `ChangeRequest.pathKey`. Undefined for plain vaults, where the server derives it. */
  foldKey(path: string): Promise<string | undefined>;
}

export const plainCodec: VaultCodec = {
  keyId: null,
  hash: (data) => sha256Hex(data),
  encode: async (data) => ({ hash: await sha256Hex(data), blob: data, cuts: cutPoints(new Uint8Array(data)) }),
  decode: async (blob) => blob,
  storedSize: (size) => size,
  pathProblem: () => null,
  encodePath: async (path) => path,
  decodePath: async (stored) => stored,
  foldKey: async () => undefined,
};
