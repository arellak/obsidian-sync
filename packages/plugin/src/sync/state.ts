/**
 * What a device remembers between syncs. Stored locally, never uploaded.
 */

/** The version this device last had in sync, plus the file's stat at that moment. */
export interface BaseInfo {
  hash: string;
  /**
   * Size and mtime of the local file when it was last known to have `hash`.
   * While they still match, the file is assumed unchanged and is not re-read.
   * -1 forces a re-read.
   */
  size: number;
  mtime: number;
}

/** The server's latest known version of a path. `hash` is null for a deleted path. */
export interface RemoteInfo {
  seq: number;
  hash: string | null;
  size: number;
  mtime: number;
}

export interface PathState {
  base?: BaseInfo;
  remote?: RemoteInfo;
}

export interface SyncState {
  vaultId: string;
  /** Sequence number up to which server changes have been fetched. */
  cursor: number;
  /** A Map, not an object: file names like "__proto__" are legal. */
  files: Map<string, PathState>;
}

const STATE_VERSION = 1;

interface SerializedState {
  version: number;
  vaultId: string;
  cursor: number;
  files: Array<[string, PathState]>;
}

export function emptyState(vaultId: string): SyncState {
  return { vaultId, cursor: 0, files: new Map() };
}

export function serializeState(state: SyncState): SerializedState {
  return {
    version: STATE_VERSION,
    vaultId: state.vaultId,
    cursor: state.cursor,
    files: [...state.files.entries()],
  };
}

function isBase(value: unknown): value is BaseInfo {
  const v = value as BaseInfo;
  return typeof v === "object" && v !== null && typeof v.hash === "string" && typeof v.size === "number" && typeof v.mtime === "number";
}

function isRemote(value: unknown): value is RemoteInfo {
  const v = value as RemoteInfo;
  return (
    typeof v === "object" &&
    v !== null &&
    typeof v.seq === "number" &&
    (typeof v.hash === "string" || v.hash === null) &&
    typeof v.size === "number" &&
    typeof v.mtime === "number"
  );
}

/**
 * Restores saved state. Anything unreadable, or state that belongs to a
 * different server vault, yields a fresh state: the next sync then compares
 * every file by content, which is slow but always safe.
 */
export function deserializeState(raw: unknown, vaultId: string): SyncState {
  const state = emptyState(vaultId);
  const saved = raw as SerializedState | null | undefined;
  if (
    typeof saved !== "object" ||
    saved === null ||
    saved.version !== STATE_VERSION ||
    saved.vaultId !== vaultId ||
    !Number.isSafeInteger(saved.cursor) ||
    saved.cursor < 0 ||
    !Array.isArray(saved.files)
  ) {
    return state;
  }
  for (const item of saved.files) {
    if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "object" || item[1] === null) {
      return emptyState(vaultId);
    }
    const entry: PathState = {};
    if (item[1].base !== undefined) {
      if (!isBase(item[1].base)) return emptyState(vaultId);
      entry.base = { hash: item[1].base.hash, size: item[1].base.size, mtime: item[1].base.mtime };
    }
    if (item[1].remote !== undefined) {
      if (!isRemote(item[1].remote)) return emptyState(vaultId);
      const r = item[1].remote;
      entry.remote = { seq: r.seq, hash: r.hash, size: r.size, mtime: r.mtime };
    }
    state.files.set(item[0], entry);
  }
  state.cursor = saved.cursor;
  return state;
}
