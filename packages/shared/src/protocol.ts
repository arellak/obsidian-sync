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

export interface VaultInfo {
  id: string;
  name: string;
  createdAt: number;
  seq: number;
  fileCount: number;
  totalSize: number;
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
  | { op: "put"; path: string; hash: string; mtime: number; baseSeq: number }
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
