import {
  MAX_BLOB_CHUNKS,
  MAX_COMMIT_CHANGES,
  validateVaultPath,
  type ChangeRequest,
  type ChangeResult,
  type RemoteEntry,
} from "@vault-sync/shared";
import { ApiError, NetworkError, type ApiClient } from "./api.ts";
import { plainCodec, type Encoded, type VaultCodec } from "./codec.ts";
import { decide, type Action } from "./decide.ts";
import { decodeText, encodeText, sha256Hex } from "./hash.ts";
import { MAX_MERGE_BYTES, isMergeablePath, mergeText } from "./merge.ts";
import { deserializeState, emptyState, serializeState, type PathState, type RemoteInfo, type SyncState } from "./state.ts";
import type { FileStat, LocalFs, StateStore } from "./types.ts";

export interface SyncProgress {
  phase: "checking" | "scanning" | "transferring";
  done: number;
  total: number;
}

export interface EngineOptions {
  api: ApiClient;
  fs: LocalFs;
  store: StateStore;
  vaultId: string;
  /** Used in the names of conflict copies. */
  deviceName: string;
  isIgnored?: (path: string) => boolean;
  /** Files larger than this are not synced (the server's limit). */
  maxFileSize?: number;
  /** Merge concurrent edits to text files line by line instead of keeping two copies. */
  mergeText?: boolean;
  /** How content and paths are stored on the server. Defaults to as they are; an encrypted vault passes its cipher. */
  codec?: VaultCodec;
  /** The server can store content in chunks, so only the changed parts of larger files are transferred. */
  chunks?: boolean;
  concurrency?: number;
  onProgress?: (progress: SyncProgress) => void;
  now?: () => number;
}

export interface SyncOptions {
  /**
   * What to do when a large share of the vault has disappeared locally:
   *  - "block" (default): leave those files alone and report them in `blockedDeletes`
   *  - "allow": delete them on the server
   *  - "restore": download them again
   */
  massDelete?: "block" | "allow" | "restore";
}

export interface SyncResult {
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  merged: number;
  /** Conflicts resolved by keeping both versions: `copy` holds this device's version. */
  conflicts: Array<{ path: string; copy: string }>;
  /** Files that cannot be synced as they are (invalid name, too large, ...). */
  skipped: Array<{ path: string; reason: string }>;
  /** Files that failed this time. */
  errors: Array<{ path: string; message: string }>;
  /** Files left for the next run because they changed while syncing. */
  deferred: Array<{ path: string; reason: string }>;
  /** Local deletions held back by the mass-deletion safeguard. */
  blockedDeletes: string[];
  /** True when the run ended with known work left; another sync should follow soon. */
  incomplete: boolean;
  rounds: number;
}

export class SyncAbortedError extends Error {
  constructor() {
    super("Sync was cancelled");
    this.name = "SyncAbortedError";
  }
}

/** The file is in use or changed under our feet; it is picked up by the next sync. */
class DeferredError extends Error {}

interface Plan {
  path: string;
  action: Action | "none";
  stat: FileStat | null;
  localHash: string | null;
}

const MAX_ROUNDS = 5;
const UPLOAD_BATCH = 100;
/** The mass-deletion safeguard triggers at this many deletions, if they are also this share of the synced files. */
const MASS_DELETE_MIN = 10;
const MASS_DELETE_FRACTION = 0.3;
/** Smaller files are transferred in one piece: the extra requests would cost more than they save. */
const CHUNKED_MIN_BYTES = 64 * 1024;
/** Chunks are uploaded together in requests of about this size. */
const PACK_BYTES = 4 * 1024 * 1024;
/** When more chunks than this are new, the file is downloaded in one piece instead. */
const MAX_CHUNK_FETCHES = 64;

function toRemoteInfo(entry: RemoteEntry): RemoteInfo {
  return { seq: entry.seq, hash: entry.deleted ? null : entry.hash, size: entry.size, mtime: entry.mtime };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Errors that concern the whole sync, not one file: offline, signed out, server trouble. */
function isFatal(err: unknown): boolean {
  if (err instanceof SyncAbortedError || err instanceof NetworkError) return true;
  if (err instanceof ApiError) {
    if (err.status === 401 || err.status === 403 || err.status === 429 || err.status >= 500) return true;
    return ["vault_not_found", "quota_exceeded", "encryption_required", "encryption_mismatch"].includes(err.code);
  }
  return false;
}

async function pool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed = false;
  const run = async () => {
    while (!failed && next < items.length) {
      const item = items[next++]!;
      try {
        await worker(item);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Cuts `blob` at the given end offsets, without copying. */
function slices(blob: ArrayBuffer, cuts: number[]): Array<Uint8Array<ArrayBuffer>> {
  let start = 0;
  return cuts.map((end) => {
    const part = new Uint8Array(blob, start, end - start);
    start = end;
    return part;
  });
}

function sameStat(a: FileStat | null, b: FileStat | null): boolean {
  if (a === null || b === null) return a === b;
  return a.size === b.size && a.mtime === b.mtime;
}

/**
 * Two-way sync between a local folder and one vault on the server.
 *
 * Each run: fetch what changed on the server, look at what changed locally,
 * compare both against the last synced state, and transfer the difference.
 * See `decide` for the per-file rules.
 */
export class SyncEngine {
  private readonly api: ApiClient;
  private readonly fs: LocalFs;
  private readonly store: StateStore;
  private readonly vaultId: string;
  private readonly deviceName: string;
  private readonly isIgnored: (path: string) => boolean;
  private readonly maxFileSize: number;
  private readonly mergeTextFiles: boolean;
  private readonly codec: VaultCodec;
  private readonly chunks: boolean;
  private readonly concurrency: number;
  private readonly onProgress: (progress: SyncProgress) => void;
  private readonly now: () => number;
  private running = false;
  private aborted = false;
  /** Server entries of this run whose name could not be decrypted. */
  private unreadable = 0;

  constructor(options: EngineOptions) {
    this.api = options.api;
    this.fs = options.fs;
    this.store = options.store;
    this.vaultId = options.vaultId;
    this.deviceName = options.deviceName;
    this.isIgnored = options.isIgnored ?? (() => false);
    this.maxFileSize = options.maxFileSize ?? Number.MAX_SAFE_INTEGER;
    this.mergeTextFiles = options.mergeText ?? true;
    this.codec = options.codec ?? plainCodec;
    this.chunks = options.chunks ?? false;
    this.concurrency = options.concurrency ?? 4;
    this.onProgress = options.onProgress ?? (() => {});
    this.now = options.now ?? Date.now;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Stops the current run at the next safe point. Already transferred files stay transferred. */
  abort(): void {
    if (this.running) this.aborted = true;
  }

  async sync(options: SyncOptions = {}): Promise<SyncResult> {
    if (this.running) throw new Error("A sync is already running");
    this.running = true;
    this.aborted = false;
    this.unreadable = 0;
    const result: SyncResult = {
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      merged: 0,
      conflicts: [],
      skipped: [],
      errors: [],
      deferred: [],
      blockedDeletes: [],
      incomplete: false,
      rounds: 0,
    };
    let state: SyncState | null = null;
    try {
      state = deserializeState(await this.store.load(), this.vaultId);
      for (let round = 1; round <= MAX_ROUNDS; round++) {
        result.rounds = round;
        await this.pull(state);
        const again = await this.reconcile(state, result, options.massDelete ?? "block");
        await this.save(state);
        result.incomplete = again;
        if (!again) break;
      }
      return result;
    } catch (err) {
      // Keep the progress made so far; the next run continues from here.
      if (state) await this.save(state).catch(() => {});
      throw err;
    } finally {
      this.running = false;
    }
  }

  private save(state: SyncState): Promise<void> {
    return this.store.save(serializeState(state));
  }

  private checkAborted(): void {
    if (this.aborted) throw new SyncAbortedError();
  }

  private entry(state: SyncState, path: string): PathState {
    let entry = state.files.get(path);
    if (!entry) {
      entry = {};
      state.files.set(path, entry);
    }
    return entry;
  }

  /** Brings `state.remote` up to date with the server. */
  private async pull(state: SyncState): Promise<void> {
    this.onProgress({ phase: "checking", done: 0, total: 0 });
    for (;;) {
      this.checkAborted();
      const page = await this.api.changes(this.vaultId, state.cursor);
      if (page.latestSeq < state.cursor) {
        // The server is behind what we remember (restored from a backup, or
        // the vault was recreated). Our memory is worthless: forget it and
        // compare everything by content. Differences then surface as
        // conflicts instead of being overwritten.
        const fresh = emptyState(this.vaultId);
        state.cursor = fresh.cursor;
        state.files = fresh.files;
        this.unreadable = 0;
        continue;
      }
      for (const remote of page.entries) {
        let path: string;
        try {
          path = await this.codec.decodePath(remote.path);
        } catch {
          // Not written with this vault's key. It cannot be one of our files, so it is left alone.
          this.unreadable += 1;
          continue;
        }
        this.entry(state, path).remote = toRemoteInfo(remote);
      }
      state.cursor = page.cursor;
      if (!page.more) break;
    }
    await this.save(state);
  }

  /** Compares local files, last synced state and server state, then transfers. Returns true when another round is needed. */
  private async reconcile(state: SyncState, result: SyncResult, massDelete: "block" | "allow" | "restore"): Promise<boolean> {
    result.skipped = [];
    result.errors = [];
    result.deferred = [];
    result.blockedDeletes = [];
    if (this.unreadable > 0) {
      result.errors.push({
        path: `${this.unreadable} file${this.unreadable === 1 ? "" : "s"} on the server`,
        message: "the name cannot be decrypted with this vault's key",
      });
    }

    const local = new Map<string, FileStat>();
    for (const stat of await this.fs.list()) {
      if (!this.isIgnored(stat.path)) local.set(stat.path, stat);
    }

    // Ignored and invalid paths are left out entirely, on both sides. They must
    // never look like "deleted locally".
    const candidates: string[] = [];
    for (const path of new Set([...local.keys(), ...state.files.keys()])) {
      if (this.isIgnored(path)) continue;
      const problem = validateVaultPath(path) ?? this.codec.pathProblem(path);
      if (problem) {
        if (local.has(path)) result.skipped.push({ path, reason: problem });
        continue;
      }
      candidates.push(path);
    }

    const plans: Plan[] = [];
    let tracked = 0;
    let scanned = 0;
    for (const path of candidates) {
      this.checkAborted();
      scanned += 1;
      if (scanned % 50 === 0) this.onProgress({ phase: "scanning", done: scanned, total: candidates.length });

      const known = state.files.get(path);
      const stat = local.get(path) ?? null;
      if (known?.base) tracked += 1;

      let localHash: string | null = null;
      if (stat) {
        if (this.codec.storedSize(stat.size) > this.maxFileSize) {
          result.skipped.push({ path, reason: "file is larger than the server accepts" });
          continue;
        }
        const base = known?.base;
        if (base && base.size === stat.size && base.mtime === stat.mtime) {
          localHash = base.hash;
        } else {
          try {
            localHash = await this.codec.hash(await this.fs.read(path));
          } catch (err) {
            result.errors.push({ path, message: `could not read file: ${describe(err)}` });
            continue;
          }
        }
      }
      const action = decide(localHash, known?.base?.hash ?? null, known?.remote?.hash ?? null);
      plans.push({ path, action, stat, localHash });
    }

    // Safeguard: a large part of the vault vanished locally. That is more often
    // an accident (wrong folder, half-restored backup) than an intention.
    const deletions = plans.filter((plan) => plan.action === "push_delete");
    if (deletions.length >= MASS_DELETE_MIN && deletions.length > tracked * MASS_DELETE_FRACTION) {
      if (massDelete === "block") {
        result.blockedDeletes = deletions.map((plan) => plan.path);
        for (const plan of deletions) plan.action = "none";
      } else if (massDelete === "restore") {
        for (const plan of deletions) {
          delete this.entry(state, plan.path).base;
          plan.action = "pull_put";
        }
      }
    }

    const of = (action: Action) => plans.filter((plan) => plan.action === action);
    const work = plans.filter((plan) => plan.action !== "synced" && plan.action !== "none");
    let done = 0;
    const tick = () => {
      done += 1;
      this.onProgress({ phase: "transferring", done, total: work.length });
    };
    if (work.length > 0) this.onProgress({ phase: "transferring", done: 0, total: work.length });

    for (const plan of of("synced")) this.markSynced(state, plan);

    let again = false;

    // Deletions first, so a rename that only changes letter case cannot remove
    // the freshly written file on case-insensitive file systems.
    for (const plan of of("pull_delete")) {
      await this.attempt(plan, result, async () => {
        await this.ensureUnchanged(plan);
        await this.fs.remove(plan.path);
        delete this.entry(state, plan.path).base;
        result.deletedLocal += 1;
      });
      tick();
    }

    await pool(of("pull_put"), this.concurrency, async (plan) => {
      await this.attempt(plan, result, () => this.download(state, plan, result));
      tick();
    });

    const taken = new Set<string>();
    const isTaken = (path: string) =>
      taken.has(path) || local.has(path) || (state.files.get(path)?.remote?.hash ?? null) !== null;
    for (const plan of of("conflict")) {
      const resolved = await this.attempt(plan, result, async () => {
        const copy = await this.resolveConflict(state, plan, result, isTaken);
        if (copy) taken.add(copy);
      });
      // A resolved conflict leaves something to upload: the merged text or the conflict copy.
      if (resolved) again = true;
      tick();
    }

    const pushDeletes = of("push_delete");
    for (const batch of chunks(pushDeletes, MAX_COMMIT_CHANGES)) {
      this.checkAborted();
      const changes: ChangeRequest[] = batch.map((plan) => ({
        op: "delete",
        path: plan.path,
        baseSeq: state.files.get(plan.path)?.remote?.seq ?? 0,
      }));
      if (this.applyResults(state, batch, await this.commit(changes), result)) again = true;
      batch.forEach(tick);
    }

    for (const batch of chunks(of("push_put"), UPLOAD_BATCH)) {
      this.checkAborted();
      const missing = await this.api.checkBlobs(this.vaultId, [...new Set(batch.map((plan) => plan.localHash!))]);
      const uploads = new Map<string, Promise<void>>();
      const ready = new Set<Plan>();
      await pool(batch, this.concurrency, async (plan) => {
        const hash = plan.localHash!;
        let ok = true;
        if (missing.has(hash)) {
          ok = await this.attempt(plan, result, () => {
            // Identical files in one batch share a single upload.
            let upload = uploads.get(hash);
            if (!upload) {
              upload = this.upload(plan);
              uploads.set(hash, upload);
            }
            return upload;
          });
        }
        if (ok) ready.add(plan);
        else tick();
      });
      const committed = batch.filter((plan) => ready.has(plan));
      if (committed.length === 0) continue;
      const changes: ChangeRequest[] = committed.map((plan) => ({
        op: "put",
        path: plan.path,
        hash: plan.localHash!,
        mtime: Math.max(0, Math.round(plan.stat!.mtime)),
        baseSeq: state.files.get(plan.path)?.remote?.seq ?? 0,
      }));
      if (this.applyResults(state, committed, await this.commit(changes), result)) again = true;
      committed.forEach(tick);
      await this.save(state); // Checkpoint, so an interrupted first sync does not start over.
    }

    return again;
  }

  /**
   * Runs one file's work. A problem with a single file is recorded and does
   * not stop the others; problems with the connection or account do.
   */
  private async attempt(plan: Plan, result: SyncResult, work: () => Promise<void>): Promise<boolean> {
    this.checkAborted();
    try {
      await work();
      return true;
    } catch (err) {
      if (err instanceof DeferredError) {
        result.deferred.push({ path: plan.path, reason: err.message });
        return false;
      }
      if (isFatal(err)) throw err;
      result.errors.push({ path: plan.path, message: describe(err) });
      return false;
    }
  }

  private markSynced(state: SyncState, plan: Plan): void {
    if (plan.stat && plan.localHash) {
      this.entry(state, plan.path).base = { hash: plan.localHash, size: plan.stat.size, mtime: plan.stat.mtime };
      return;
    }
    const entry = state.files.get(plan.path);
    if (!entry) return;
    delete entry.base;
    if (!entry.remote) state.files.delete(plan.path);
  }

  /** Refuses to touch a file that is being edited or changed since it was scanned. */
  private async ensureUnchanged(plan: Plan): Promise<void> {
    if (this.fs.isBusy?.(plan.path)) throw new DeferredError("file is being edited");
    if (!sameStat(await this.fs.stat(plan.path), plan.stat)) throw new DeferredError("file changed during sync");
  }

  /**
   * Sends changes to the server under the names it knows the paths by, and
   * translates its answer back.
   */
  private async commit(changes: ChangeRequest[]): Promise<ChangeResult[]> {
    const sent = await Promise.all(
      changes.map(async (change): Promise<ChangeRequest> => {
        const path = await this.codec.encodePath(change.path);
        if (change.op === "delete") return { ...change, path };
        const pathKey = await this.codec.foldKey(change.path);
        return pathKey === undefined ? { ...change, path } : { ...change, path, pathKey };
      }),
    );
    const reply = await this.api.commit(this.vaultId, sent);
    return Promise.all(
      reply.results.map(async (outcome, index): Promise<ChangeResult> => {
        const path = changes[index]?.path;
        // Not the answer to this change. `applyResults` reports it.
        if (path === undefined || outcome.path !== sent[index]!.path) return outcome;
        switch (outcome.status) {
          case "ok":
            return { ...outcome, path, entry: outcome.entry && { ...outcome.entry, path } };
          case "conflict":
            return { ...outcome, path, current: outcome.current && { ...outcome.current, path } };
          case "case_conflict":
            return {
              ...outcome,
              path,
              conflictsWith: await this.codec.decodePath(outcome.conflictsWith).catch(() => "another file"),
            };
          default:
            return { ...outcome, path };
        }
      }),
    );
  }

  /**
   * Fetches content from the server, checks it and returns it as it belongs
   * on disk. `local` is content this device has that is probably similar (the
   * file's current version); what the two have in common is not downloaded.
   */
  private async fetchVerified(hash: string, local?: ArrayBuffer): Promise<ArrayBuffer> {
    if (local) {
      const patched = await this.fetchChanged(hash, local);
      if (patched && (await sha256Hex(patched)) === hash) return this.codec.decode(patched);
    }
    const data = await this.api.downloadBlob(this.vaultId, hash);
    if ((await sha256Hex(data)) !== hash) {
      throw new Error("downloaded content failed its integrity check");
    }
    return this.codec.decode(data);
  }

  /**
   * Builds the stored form of `hash` from the chunks of `local` plus the
   * chunks only the server has. Returns null when that is not possible or not
   * worth it; the caller then downloads everything. The result is unverified.
   */
  private async fetchChanged(hash: string, local: ArrayBuffer): Promise<ArrayBuffer | null> {
    if (!this.chunks || local.byteLength < CHUNKED_MIN_BYTES) return null;
    try {
      const manifest = await this.api.blobChunks(this.vaultId, hash);
      if (manifest.length < 2) return null;

      const mine = await this.codec.encode(local);
      const have = new Map<string, Uint8Array>();
      for (const part of slices(mine.blob, mine.cuts)) have.set(await sha256Hex(part), part);

      const wanted = new Map<string, number>();
      let total = 0;
      let wantedBytes = 0;
      for (const chunk of manifest) {
        total += chunk.size;
        if (have.has(chunk.hash) || wanted.has(chunk.hash)) continue;
        wanted.set(chunk.hash, chunk.size);
        wantedBytes += chunk.size;
      }
      if (wanted.size > MAX_CHUNK_FETCHES || wantedBytes * 2 > total) return null;

      const fetched = new Map<string, Uint8Array>();
      await pool([...wanted.keys()], this.concurrency, async (chunk) => {
        this.checkAborted();
        fetched.set(chunk, new Uint8Array(await this.api.downloadBlob(this.vaultId, chunk)));
      });

      const out = new Uint8Array(total);
      let offset = 0;
      for (const chunk of manifest) {
        const part = have.get(chunk.hash) ?? fetched.get(chunk.hash)!;
        if (part.length !== chunk.size) return null;
        out.set(part, offset);
        offset += part.length;
      }
      return out.buffer;
    } catch (err) {
      if (isFatal(err)) throw err;
      return null; // Saving transfer is optional; the plain download still works.
    }
  }

  /** The file's current content, when it is large enough for a partial download to pay off. */
  private async localCopy(plan: Plan): Promise<ArrayBuffer | undefined> {
    if (!this.chunks || !plan.stat || plan.stat.size < CHUNKED_MIN_BYTES) return undefined;
    try {
      return await this.fs.read(plan.path);
    } catch {
      return undefined;
    }
  }

  private async download(state: SyncState, plan: Plan, result: SyncResult): Promise<void> {
    const entry = this.entry(state, plan.path);
    const remote = entry.remote!;
    if (remote.size > this.maxFileSize) {
      result.skipped.push({ path: plan.path, reason: "file is larger than this device accepts" });
      return;
    }
    const data = await this.fetchVerified(remote.hash!, await this.localCopy(plan));
    await this.ensureUnchanged(plan);
    const stat = await this.fs.write(plan.path, data, remote.mtime);
    entry.base = { hash: remote.hash!, size: stat.size, mtime: stat.mtime };
    result.downloaded += 1;
  }

  private async upload(plan: Plan): Promise<void> {
    const encoded = await this.codec.encode(await this.fs.read(plan.path));
    if (encoded.hash !== plan.localHash) throw new DeferredError("file changed during sync");
    if (await this.uploadChunks(encoded)) return;
    await this.api.uploadBlob(this.vaultId, encoded.hash, encoded.blob);
  }

  /**
   * Stores content as a sequence of chunks, uploading only those the server
   * does not have yet. After a small edit of a large file that is a small
   * part of it. Returns false when the content has to go up in one piece.
   */
  private async uploadChunks(encoded: Encoded): Promise<boolean> {
    const { hash, blob, cuts } = encoded;
    if (!this.chunks || blob.byteLength < CHUNKED_MIN_BYTES || cuts.length < 2 || cuts.length > MAX_BLOB_CHUNKS) return false;
    try {
      const parts = new Map<string, Uint8Array>();
      const order: string[] = [];
      for (const part of slices(blob, cuts)) {
        const partHash = await sha256Hex(part);
        parts.set(partHash, part);
        order.push(partHash);
      }

      const first = await this.api.assemble(this.vaultId, hash, order);
      if (first.status === "ok") return true;

      let pack: Uint8Array[] = [];
      let packBytes = 0;
      const flush = async () => {
        this.checkAborted();
        if (pack.length > 0) await this.api.uploadPack(this.vaultId, pack);
        pack = [];
        packBytes = 0;
      };
      for (const missing of first.missing) {
        const part = parts.get(missing);
        if (!part) return false;
        if (packBytes + part.length > PACK_BYTES) await flush();
        pack.push(part);
        packBytes += part.length;
      }
      await flush();

      return (await this.api.assemble(this.vaultId, hash, order)).status === "ok";
    } catch (err) {
      if (isFatal(err)) throw err;
      return false; // Saving transfer is optional; the plain upload still works.
    }
  }

  /**
   * Both sides changed the same file. Text files are merged when the edits do
   * not overlap. Otherwise both versions are kept: the server's version stays
   * at the original path and this device's version is saved next to it.
   * Returns the path of the conflict copy, if one was created.
   */
  private async resolveConflict(
    state: SyncState,
    plan: Plan,
    result: SyncResult,
    isTaken: (path: string) => boolean,
  ): Promise<string | null> {
    const entry = this.entry(state, plan.path);
    const remote = entry.remote!;
    const localData = await this.fs.read(plan.path);
    if ((await this.codec.hash(localData)) !== plan.localHash) throw new DeferredError("file changed during sync");
    const remoteData = await this.fetchVerified(remote.hash!, localData);

    const merged = await this.tryMerge(plan.path, entry, localData, remoteData);
    if (merged !== null) {
      const mergedData = encodeText(merged);
      const mergedHash = await this.codec.hash(mergedData);
      await this.ensureUnchanged(plan);
      if (mergedHash === remote.hash) {
        // The server already contains everything we had.
        const stat = await this.fs.write(plan.path, remoteData, remote.mtime);
        entry.base = { hash: remote.hash, size: stat.size, mtime: stat.mtime };
      } else {
        if (mergedHash !== plan.localHash) await this.fs.write(plan.path, mergedData, this.now());
        // We now build on the server's version. The unknown stat makes the next
        // round re-read the file and upload the merged result.
        entry.base = { hash: remote.hash!, size: -1, mtime: -1 };
      }
      result.merged += 1;
      return null;
    }

    const copy = this.conflictCopyPath(plan.path, isTaken);
    await this.ensureUnchanged(plan);
    // Save our version first; only then replace the original.
    await this.fs.write(copy, localData, plan.stat!.mtime);
    const stat = await this.fs.write(plan.path, remoteData, remote.mtime);
    entry.base = { hash: remote.hash!, size: stat.size, mtime: stat.mtime };
    result.conflicts.push({ path: plan.path, copy });
    return copy;
  }

  private async tryMerge(path: string, entry: PathState, localData: ArrayBuffer, remoteData: ArrayBuffer): Promise<string | null> {
    if (!this.mergeTextFiles || !entry.base || !isMergeablePath(path)) return null;
    if (localData.byteLength > MAX_MERGE_BYTES || remoteData.byteLength > MAX_MERGE_BYTES) return null;
    let baseData: ArrayBuffer;
    try {
      baseData = await this.fetchVerified(entry.base.hash, localData);
    } catch (err) {
      if (isFatal(err)) throw err;
      return null; // The common ancestor is no longer stored on the server.
    }
    const local = decodeText(localData);
    const base = decodeText(baseData);
    const remote = decodeText(remoteData);
    if (local === null || base === null || remote === null) return null;
    return mergeText(local, base, remote);
  }

  private conflictCopyPath(path: string, isTaken: (path: string) => boolean): string {
    const slash = path.lastIndexOf("/");
    const dir = path.slice(0, slash + 1);
    const name = path.slice(slash + 1);
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";

    const date = new Date(this.now());
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp =
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
      `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
    const device = this.deviceName.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, "-").trim().slice(0, 40) || "device";

    for (let n = 1; ; n++) {
      const suffix = n === 1 ? "" : ` ${n}`;
      const candidate = `${dir}${stem} (conflict ${device} ${stamp}${suffix})${ext}`.normalize("NFC");
      if (!isTaken(candidate)) return candidate;
    }
  }

  /** Records what the server said about each committed change. Returns true when something needs another round. */
  private applyResults(state: SyncState, plans: Plan[], results: ChangeResult[], result: SyncResult): boolean {
    let again = false;
    plans.forEach((plan, index) => {
      const outcome = results[index];
      const entry = this.entry(state, plan.path);
      if (!outcome || outcome.path !== plan.path) {
        result.errors.push({ path: plan.path, message: "server sent an unexpected reply" });
        return;
      }
      switch (outcome.status) {
        case "ok":
          if (outcome.entry) entry.remote = toRemoteInfo(outcome.entry);
          if (plan.action === "push_put") {
            entry.base = { hash: plan.localHash!, size: plan.stat!.size, mtime: plan.stat!.mtime };
            result.uploaded += 1;
          } else {
            delete entry.base;
            result.deletedRemote += 1;
          }
          break;
        case "conflict":
          // Another device was faster. Take note of its version and decide again.
          if (outcome.current) entry.remote = toRemoteInfo(outcome.current);
          else delete entry.remote;
          again = true;
          break;
        case "missing_blob":
          again = true;
          break;
        case "case_conflict":
          result.skipped.push({
            path: plan.path,
            reason: `"${outcome.conflictsWith}" already exists and differs only in upper/lower case`,
          });
          break;
      }
      if (!entry.base && !entry.remote) state.files.delete(plan.path);
    });
    return again;
  }
}
