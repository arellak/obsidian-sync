import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import {
  pathKey,
  type BlobCheckResponse,
  type ChangeResult,
  type ChangesResponse,
  type CommitResponse,
  type HistoryResponse,
  type RemoteEntry,
} from "@vault-sync/shared";
import type { AppContext } from "../context.ts";
import type { FileRow, VersionRow } from "../db.ts";
import { HttpError, parse } from "../errors.ts";
import { blobCheckSchema, blobParamsSchema, changesQuerySchema, commitSchema, historyQuerySchema } from "../schemas.ts";
import { requireVault } from "./vaults.ts";

function toEntry(row: FileRow): RemoteEntry {
  return {
    path: row.path,
    seq: row.seq,
    deleted: row.deleted === 1,
    hash: row.hash,
    size: row.size,
    mtime: row.mtime,
    deviceId: row.device_id,
    updatedAt: row.updated_at,
  };
}

export function registerSyncRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, blobs, hub, config } = ctx;

  // Uploads are streamed straight to disk instead of being buffered in memory.
  app.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));

  /** Everything that changed after the client's cursor, oldest first. */
  app.get("/api/vaults/:vaultId/changes", async (request): Promise<ChangesResponse> => {
    const vault = requireVault(ctx, request);
    const { since, limit } = parse(changesQuerySchema, request.query, "query");
    const rows = db.all<FileRow>(
      "SELECT * FROM files WHERE vault_id = ? AND seq > ? ORDER BY seq LIMIT ?",
      vault.id,
      since,
      limit + 1,
    );
    const more = rows.length > limit;
    const page = more ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      entries: page.map(toEntry),
      cursor: last ? last.seq : Math.min(since, vault.seq),
      more,
      latestSeq: vault.seq,
    };
  });

  /** Which of these contents does the server still need? Lets clients skip redundant uploads. */
  app.post("/api/vaults/:vaultId/blobs/check", async (request): Promise<BlobCheckResponse> => {
    const vault = requireVault(ctx, request);
    const { hashes } = parse(blobCheckSchema, request.body);
    const missing = hashes.filter(
      (hash) => !db.get("SELECT 1 FROM blobs WHERE vault_id = ? AND hash = ?", vault.id, hash),
    );
    return { missing: [...new Set(missing)] };
  });

  app.put("/api/vaults/:vaultId/blobs/:hash", async (request, reply) => {
    const vault = requireVault(ctx, request);
    const { hash } = parse(blobParamsSchema, request.params, "blob address");

    const declared = Number(request.headers["content-length"]);
    const declaredSize = Number.isFinite(declared) ? declared : 0;
    if (declaredSize > config.maxFileSize) {
      throw new HttpError(413, "file_too_large", `File is larger than the limit of ${config.maxFileSize} bytes`);
    }
    const existing = db.get<{ size: number }>("SELECT size FROM blobs WHERE vault_id = ? AND hash = ?", vault.id, hash);
    const usedBefore = existing ? 0 : storageUsed(request.auth.userId);
    if (!existing && config.maxUserStorage > 0 && usedBefore + declaredSize > config.maxUserStorage) {
      throw new HttpError(413, "quota_exceeded", "Storage quota exceeded");
    }

    const body = request.body instanceof Readable ? request.body : Readable.from([]);
    const size = await blobs.write(vault.id, hash, body, config.maxFileSize);

    if (!existing) {
      // Re-check with the real size, the declared length may have been missing.
      if (config.maxUserStorage > 0 && storageUsed(request.auth.userId) + size > config.maxUserStorage) {
        if (!db.get("SELECT 1 FROM blobs WHERE vault_id = ? AND hash = ?", vault.id, hash)) {
          blobs.removeSync(vault.id, hash);
        }
        throw new HttpError(413, "quota_exceeded", "Storage quota exceeded");
      }
      db.run(
        "INSERT OR IGNORE INTO blobs (vault_id, hash, size, created_at) VALUES (?, ?, ?, ?)",
        vault.id,
        hash,
        size,
        Date.now(),
      );
    }
    reply.code(existing ? 200 : 201);
    return { hash, size };
  });

  app.get("/api/vaults/:vaultId/blobs/:hash", async (request, reply) => {
    const vault = requireVault(ctx, request);
    const { hash } = parse(blobParamsSchema, request.params, "blob address");
    const blob = db.get<{ size: number }>("SELECT size FROM blobs WHERE vault_id = ? AND hash = ?", vault.id, hash);
    if (!blob) throw new HttpError(404, "blob_not_found", "No such content in this vault");
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-length", blob.size)
      .header("cache-control", "private, no-store")
      .send(blobs.read(vault.id, hash));
  });

  /**
   * Applies a batch of changes. Each change is judged on its own, so one
   * conflicting file does not hold back the rest; the whole batch is one
   * database transaction.
   */
  app.post("/api/vaults/:vaultId/commit", async (request): Promise<CommitResponse> => {
    const vault = requireVault(ctx, request);
    const { changes } = parse(commitSchema, request.body);
    const { deviceId } = request.auth;
    const now = Date.now();

    const outcome = db.transaction(() => {
      const startSeq = db.get<{ seq: number }>("SELECT seq FROM vaults WHERE id = ?", vault.id)!.seq;
      let seq = startSeq;
      const results: ChangeResult[] = [];

      for (const change of changes) {
        const current = db.get<FileRow>("SELECT * FROM files WHERE vault_id = ? AND path = ?", vault.id, change.path);

        // The client must have seen the latest version of this path.
        if (change.baseSeq !== (current?.seq ?? 0)) {
          results.push({ path: change.path, status: "conflict", current: current ? toEntry(current) : null });
          continue;
        }

        if (change.op === "delete") {
          if (!current || current.deleted === 1) {
            results.push({ path: change.path, status: "ok", entry: current ? toEntry(current) : null });
            continue;
          }
          seq += 1;
          db.run(
            `UPDATE files SET seq = ?, deleted = 1, hash = NULL, size = 0, mtime = ?, device_id = ?, updated_at = ?
             WHERE vault_id = ? AND path = ?`,
            seq, now, deviceId, now, vault.id, change.path,
          );
          db.run(
            `INSERT INTO versions (vault_id, seq, path, deleted, hash, size, mtime, device_id, created_at)
             VALUES (?, ?, ?, 1, NULL, 0, ?, ?, ?)`,
            vault.id, seq, change.path, now, deviceId, now,
          );
        } else {
          if (current && current.deleted === 0 && current.hash === change.hash) {
            results.push({ path: change.path, status: "ok", entry: toEntry(current) });
            continue;
          }
          const blob = db.get<{ size: number }>(
            "SELECT size FROM blobs WHERE vault_id = ? AND hash = ?",
            vault.id,
            change.hash,
          );
          if (!blob) {
            results.push({ path: change.path, status: "missing_blob" });
            continue;
          }
          const key = pathKey(change.path);
          const clash = db.get<{ path: string }>(
            "SELECT path FROM files WHERE vault_id = ? AND path_key = ? AND deleted = 0 AND path <> ? LIMIT 1",
            vault.id,
            key,
            change.path,
          );
          if (clash) {
            results.push({ path: change.path, status: "case_conflict", conflictsWith: clash.path });
            continue;
          }
          seq += 1;
          db.run(
            `INSERT INTO files (vault_id, path, path_key, seq, deleted, hash, size, mtime, device_id, updated_at)
             VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
             ON CONFLICT (vault_id, path) DO UPDATE SET
               seq = excluded.seq, deleted = 0, hash = excluded.hash, size = excluded.size,
               mtime = excluded.mtime, device_id = excluded.device_id, updated_at = excluded.updated_at`,
            vault.id, change.path, key, seq, change.hash, blob.size, change.mtime, deviceId, now,
          );
          db.run(
            `INSERT INTO versions (vault_id, seq, path, deleted, hash, size, mtime, device_id, created_at)
             VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`,
            vault.id, seq, change.path, change.hash, blob.size, change.mtime, deviceId, now,
          );
        }
        const updated = db.get<FileRow>("SELECT * FROM files WHERE vault_id = ? AND path = ?", vault.id, change.path)!;
        results.push({ path: change.path, status: "ok", entry: toEntry(updated) });
      }

      if (seq !== startSeq) db.run("UPDATE vaults SET seq = ? WHERE id = ?", seq, vault.id);
      return { results, seq, changed: seq !== startSeq };
    });

    if (outcome.changed) hub.publish(vault.id, { type: "changed", seq: outcome.seq, deviceId });
    return { results: outcome.results, latestSeq: outcome.seq };
  });

  /** Stored versions of one path, newest first. Any of them can be fetched by hash to restore it. */
  app.get("/api/vaults/:vaultId/history", async (request): Promise<HistoryResponse> => {
    const vault = requireVault(ctx, request);
    const { path, limit } = parse(historyQuerySchema, request.query, "query");
    const rows = db.all<VersionRow>(
      `SELECT v.seq, v.path, v.deleted, v.hash, v.size, v.mtime, v.device_id, v.created_at, d.name AS device_name
       FROM versions v LEFT JOIN devices d ON d.id = v.device_id
       WHERE v.vault_id = ? AND v.path = ? ORDER BY v.seq DESC LIMIT ?`,
      vault.id,
      path,
      limit,
    );
    return {
      versions: rows.map((row) => ({
        seq: row.seq,
        deleted: row.deleted === 1,
        hash: row.hash,
        size: row.size,
        mtime: row.mtime,
        deviceId: row.device_id,
        deviceName: row.device_name,
        createdAt: row.created_at,
      })),
    };
  });

  function storageUsed(userId: string): number {
    return db.get<{ used: number }>(
      `SELECT COALESCE(SUM(b.size), 0) AS used FROM blobs b JOIN vaults v ON v.id = b.vault_id WHERE v.user_id = ?`,
      userId,
    )!.used;
  }
}
