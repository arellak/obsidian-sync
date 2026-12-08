/**
 * Wire protocol between the plugin and the server.
 *
 * Model: every vault has a monotonically increasing sequence number. Each
 * accepted change (file written or deleted) gets the next number. A client
 * remembers the last number it has seen (its cursor) and asks for everything
 * newer. A change is only accepted when the client proves it has seen the
 * latest version of that path (`baseSeq`), so two devices can never silently
 * overwrite each other.
 */

export const PROTOCOL_VERSION = 1;
export const SERVER_NAME = "vault-sync";
export const API_PREFIX = "/api";

export const HASH_PATTERN = /^[0-9a-f]{64}$/;
export const MAX_COMMIT_CHANGES = 500;
export const MAX_BLOB_CHECK = 1000;
export const MAX_CHANGES_PAGE = 1000;
/** A file's content can be stored as at most this many chunks; larger files are stored whole. */
export const MAX_BLOB_CHUNKS = 20_000;
/** Largest body of one chunk upload (`POST .../blobs/pack`). */
export const MAX_PACK_BYTES = 16 * 1024 * 1024;

/**
 * Sent with every request to an end-to-end encrypted vault, and never to a
 * plain one. The server refuses requests where it does not match the vault,
 * so a device that does not know about the encryption (or holds another key)
 * cannot mix unencrypted or unreadable data into the vault.
 */
export const KEY_ID_HEADER = "x-vault-key-id";
export const KEY_ID_PATTERN = /^[0-9a-f]{32}$/;
/** Unpadded base64url, the encoding of all binary values in JSON bodies. */
export const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
export const MIN_KDF_ITERATIONS = 100_000;

/**
 * Optional abilities on top of the base protocol. Servers that predate them
 * send no list; clients then simply do not use them.
 *  - "chunks": content can be stored in chunks, so only changed parts of a file travel
 *  - "encryption": vaults can be end-to-end encrypted
 */
export type ServerFeature = "chunks" | "encryption";

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface ServerInfo {
  name: typeof SERVER_NAME;
  version: string;
  protocol: number;
  /** "invite": accounts can be created with an invite code. "closed": only by the server admin. */
  registration: "invite" | "closed";
  maxFileSize: number;
  features?: ServerFeature[];
}

export interface UserInfo {
  id: string;
  username: string;
}

export interface DeviceInfo {
  id: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  current: boolean;
}

export interface SessionResponse {
  /** Bearer token for this device. Shown once; the server only stores a hash. */
  token: string;
  user: UserInfo;
  device: { id: string; name: string };
}

export interface MeResponse {
  user: UserInfo;
  device: { id: string; name: string };
}

export interface LoginRequest {
  username: string;
  password: string;
  deviceName: string;
}

export interface RegisterRequest extends LoginRequest {
  inviteCode: string;
}

export interface ChangePasswordRequest {
  currentPassword: string;
  newPassword: string;
}

/**
 * What a device needs to unlock an end-to-end encrypted vault with its
 * passphrase. Stored by the server but useless to it: the vault key inside
 * `wrappedKey` is encrypted with a key derived from the passphrase, which the
 * server never sees. Binary values are unpadded base64url.
 */
export interface VaultEncryption {
  version: 1;
  kdf: { name: "PBKDF2-SHA256"; iterations: number; salt: string };
  /** The random vault key, encrypted (AES-256-GCM) with the passphrase-derived key. */
  wrappedKey: string;
  /** Public fingerprint of the vault key; see `KEY_ID_HEADER`. */
  keyId: string;
}

export interface VaultInfo {
  id: string;
  name: string;
  createdAt: number;
  seq: number;
  fileCount: number;
  totalSize: number;
  /** Set for end-to-end encrypted vaults. Fixed when the vault is created. */
  encryption?: VaultEncryption | null;
}

export interface CreateVaultRequest {
  name: string;
  encryption?: VaultEncryption;
}

/** Server's current state of one path. A deleted path keeps a tombstone entry. */
export interface RemoteEntry {
  path: string;
  seq: number;
  deleted: boolean;
  /** SHA-256 of the content, lowercase hex. Null for tombstones. */
  hash: string | null;
  size: number;
  /** File modification time, milliseconds since the epoch. */
  mtime: number;
  deviceId: string | null;
  updatedAt: number;
}

export interface ChangesResponse {
  entries: RemoteEntry[];
  /** Pass this as `since` on the next request. */
  cursor: number;
  more: boolean;
  /** Current sequence number of the vault. Lower than the client's cursor means the server was reset. */
  latestSeq: number;
}

export type ChangeRequest =
  | {
      op: "put";
      path: string;
      hash: string;
      mtime: number;
      baseSeq: number;
      /**
       * Encrypted vaults only, and required there: a keyed hash of the
       * case-folded real path. The server cannot fold the case of an encrypted
       * path itself, so it uses this to detect names that differ only by case.
       */
      pathKey?: string;
    }
  | { op: "delete"; path: string; baseSeq: number };

export type ChangeResult =
  | { path: string; status: "ok"; entry: RemoteEntry | null }
  /** The path changed on the server since `baseSeq`. `current` is the server's entry. */
  | { path: string; status: "conflict"; current: RemoteEntry | null }
  /** The content for `hash` has not been uploaded. */
  | { path: string; status: "missing_blob" }
  /** Another file exists whose path differs only by letter case. */
  | { path: string; status: "case_conflict"; conflictsWith: string };

export interface CommitRequest {
  changes: ChangeRequest[];
}

export interface CommitResponse {
  results: ChangeResult[];
  latestSeq: number;
}

export interface BlobCheckRequest {
  hashes: string[];
}

export interface BlobCheckResponse {
  missing: string[];
}

export interface BlobChunk {
  hash: string;
  size: number;
}

/**
 * Declares that the content `hash` is the concatenation of these chunks, each
 * of which is content the vault already stores under its own hash.
 */
export interface AssembleRequest {
  chunks: string[];
}

export type AssembleResponse =
  | { status: "ok"; size: number }
  /** These chunks have to be uploaded first. */
  | { status: "missing"; missing: string[] };

/** The chunks a content is stored as, in order. Empty when it is stored whole. */
export interface BlobChunksResponse {
  chunks: BlobChunk[];
}

/** What the server stored from one pack upload, in the order sent. */
export interface PackResponse {
  chunks: BlobChunk[];
}

export interface FileVersion {
  seq: number;
  deleted: boolean;
  hash: string | null;
  size: number;
  mtime: number;
  deviceId: string | null;
  deviceName: string | null;
  createdAt: number;
}

export interface HistoryResponse {
  versions: FileVersion[];
}

/** Messages on the live-update WebSocket (`/api/vaults/:id/events`). */
export type ClientEvent = { type: "auth"; token: string };
export type ServerEvent =
  | { type: "ready"; seq: number }
  | { type: "changed"; seq: number; deviceId: string | null }
  | { type: "ping" };

export const WS_CLOSE_UNAUTHORIZED = 4401;
export const WS_CLOSE_NOT_FOUND = 4404;
export const WS_CLOSE_BAD_REQUEST = 4400;
