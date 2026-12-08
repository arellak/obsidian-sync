import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import {
  MAX_PACK_BYTES,
  pathKey,
  type AssembleResponse,
  type BlobCheckResponse,
  type BlobChunk,
  type BlobChunksResponse,
  type ChangeResult,
  type ChangesResponse,
  type CommitResponse,
  type HistoryResponse,
  type PackResponse,
  type RemoteEntry,
} from "@vault-sync/shared";
import type { AppContext } from "../context.ts";
import type { BlobRow, FileRow, VersionRow } from "../db.ts";
import { HttpError, parse } from "../errors.ts";
import {
  assembleSchema,
  blobCheckSchema,
  blobParamsSchema,
  changesQuerySchema,
  commitSchema,
  historyQuerySchema,
} from "../schemas.ts";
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

/** Reads a request body into memory, refusing anything beyond `limit` bytes. */
async function readBody(body: Readable, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of body as AsyncIterable<Buffer>) {
    size += part.length;
    if (size > limit) throw new HttpError(413, "pack_too_large", `A chunk upload can be at most ${limit} bytes`);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export function registerSyncRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, blobs, hub, config } = ctx;

  const findBlob = (vaultId: string, hash: string) =>
    db.get<BlobRow>("SELECT * FROM blobs WHERE vault_id = ? AND hash = ?", vaultId, hash);

  /** Hashes of the chunks a blob is stored as, in order. */
  const chunksOf = (vaultId: string, hash: string) =>
    db
      .all<{ chunk_hash: string }>("SELECT chunk_hash FROM blob_chunks WHERE vault_id = ? AND hash = ? ORDER BY idx", vaultId, hash)
      .map((row) => row.chunk_hash);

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
    const existing = findBlob(vault.id, hash);
    const usedBefore = existing ? 0 : storageUsed(request.auth.userId);
    if (!existing && config.maxUserStorage > 0 && usedBefore + declaredSize > config.maxUserStorage) {
      throw new HttpError(413, "quota_exceeded", "Storage quota exceeded");
    }

    const body = request.body instanceof Readable ? request.body : Readable.from([]);
    if (existing && existing.chunks > 0) {
      // Already stored in chunks; a second copy as one file would only cost space.
      let received = 0;
      for await (const part of body as AsyncIterable<Buffer>) {
        received += part.length;
        if (received > config.maxFileSize) {
          throw new HttpError(413, "file_too_large", `File is larger than the limit of ${config.maxFileSize} bytes`);
        }
      }
      return { hash, size: existing.size };
    }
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
    const blob = findBlob(vault.id, hash);
    if (!blob) throw new HttpError(404, "blob_not_found", "No such content in this vault");
    return reply
      .header("content-type", "application/octet-stream")
      .header("content-length", blob.size)
      .header("cache-control", "private, no-store")
      .send(blob.chunks > 0 ? blobs.readAll(vault.id, chunksOf(vault.id, hash)) : blobs.read(vault.id, hash));
  });

  /**
   * How a content is cut into chunks. A device that still has an older version
   * of the file compares this with its own chunks and fetches only the new ones.
   */
  app.get("/api/vaults/:vaultId/blobs/:hash/chunks", async (request): Promise<BlobChunksResponse> => {
    const vault = requireVault(ctx, request);
    const { hash } = parse(blobParamsSchema, request.params, "blob address");
    if (!findBlob(vault.id, hash)) throw new HttpError(404, "blob_not_found", "No such content in this vault");
    const chunks = db.all<BlobChunk>(
      `SELECT c.chunk_hash AS hash, b.size FROM blob_chunks c
       JOIN blobs b ON b.vault_id = c.vault_id AND b.hash = c.chunk_hash
       WHERE c.vault_id = ? AND c.hash = ? ORDER BY c.idx`,
      vault.id,
      hash,
    );
    return { chunks };
  });

  /**
   * Stores several chunks in one request. The body is a sequence of frames,
   * each a 4-byte big-endian length followed by that many bytes. Every frame
   * becomes content addressed by its own SHA-256, which the reply lists.
   */
  app.post("/api/vaults/:vaultId/blobs/pack", async (request): Promise<PackResponse> => {
    const vault = requireVault(ctx, request);
    const body = request.body instanceof Readable ? request.body : Readable.from([]);
    const data = await readBody(body, MAX_PACK_BYTES);

    const frames: Buffer[] = [];
    for (let offset = 0; offset < data.length; ) {
      if (offset + 4 > data.length) throw new HttpError(400, "invalid_pack", "The chunk upload is cut off");
      const length = data.readUInt32BE(offset);
      offset += 4;
      if (length > config.maxFileSize) {
        throw new HttpError(413, "file_too_large", `File is larger than the limit of ${config.maxFileSize} bytes`);
      }
      if (offset + length > data.length) throw new HttpError(400, "invalid_pack", "The chunk upload is cut off");
      frames.push(data.subarray(offset, offset + length));
      offset += length;
    }
    if (frames.length === 0) throw new HttpError(400, "invalid_pack", "The chunk upload is empty");

    const stored: BlobChunk[] = [];
    for (const frame of frames) {
      const hash = createHash("sha256").update(frame).digest("hex");
      if (!findBlob(vault.id, hash)) {
        if (config.maxUserStorage > 0 && storageUsed(request.auth.userId) + frame.length > config.maxUserStorage) {
          throw new HttpError(413, "quota_exceeded", "Storage quota exceeded");
        }
        await blobs.writeBuffer(vault.id, hash, frame);
        db.run(
          "INSERT OR IGNORE INTO blobs (vault_id, hash, size, created_at) VALUES (?, ?, ?, ?)",
          vault.id,
          hash,
          frame.length,
          Date.now(),
        );
      }
      stored.push({ hash, size: frame.length });
    }
    return { chunks: stored };
  });

  /**
   * Registers a content as the concatenation of chunks the vault already
   * stores. A new version of a file then only costs the chunks that changed.
   * Names the chunks that are still missing instead, if there are any.
   */
  app.post("/api/vaults/:vaultId/blobs/:hash/assemble", async (request): Promise<AssembleResponse> => {
    const vault = requireVault(ctx, request);
    const { hash } = parse(blobParamsSchema, request.params, "blob address");
    const { chunks } = parse(assembleSchema, request.body);

    const existing = findBlob(vault.id, hash);
    if (existing) return { status: "ok", size: existing.size };

    // A chunk must be stored whole itself; chunks of chunks are not a thing.
    const unique = [...new Set(chunks)];
    const sizes = new Map<string, number>();
    const findMissing = () => {
      sizes.clear();
      for (const chunk of unique) {
        const row = findBlob(vault.id, chunk);
        if (row && row.chunks === 0) sizes.set(chunk, row.size);
      }
      return unique.filter((chunk) => !sizes.has(chunk));
    };
    let missing = findMissing();
    if (missing.length > 0) return { status: "missing", missing };

    let size = 0;
    for (const chunk of chunks) size += sizes.get(chunk)!;
    if (size > config.maxFileSize) {
      throw new HttpError(413, "file_too_large", `File is larger than the limit of ${config.maxFileSize} bytes`);
    }

    // The same guarantee as for a plain upload: content is what its hash says.
    const hasher = createHash("sha256");
    try {
      for await (const part of blobs.readAll(vault.id, chunks)) hasher.update(part as Buffer);
    } catch (err) {
      // A chunk can be pruned while we read, when nothing referenced it yet.
      missing = findMissing();
      if (missing.length > 0) return { status: "missing", missing };
      throw err;
    }
    if (hasher.digest("hex") !== hash) {
      throw new HttpError(422, "hash_mismatch", "The chunks do not add up to the declared SHA-256 hash");
    }

    return db.transaction((): AssembleResponse => {
      missing = findMissing();
      if (missing.length > 0) return { status: "missing", missing };
      const inserted = db.run(
        "INSERT OR IGNORE INTO blobs (vault_id, hash, size, created_at, chunks) VALUES (?, ?, ?, ?, ?)",
        vault.id,
        hash,
        size,
        Date.now(),
        chunks.length,
      );
      if (inserted > 0) {
        chunks.forEach((chunk, index) => {
          db.run("INSERT INTO blob_chunks (vault_id, hash, idx, chunk_hash) VALUES (?, ?, ?, ?)", vault.id, hash, index, chunk);
        });
      }
      return { status: "ok", size };
    });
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

    // Paths of an encrypted vault are opaque here, so the device supplies the
    // key under which names that differ only by case collide.
    const encrypted = vault.key_id !== null;
    for (const change of changes) {
      if (change.op === "put" && (change.pathKey !== undefined) !== encrypted) {
        throw new HttpError(
          400,
          "invalid_request",
          encrypted ? "Changes to an encrypted vault must carry a pathKey" : "pathKey is only used in encrypted vaults",
        );
      }
    }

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
          const key = change.pathKey ?? pathKey(change.path);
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
               path_key = excluded.path_key, seq = excluded.seq, deleted = 0, hash = excluded.hash, size = excluded.size,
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
      // Content stored in chunks takes no space beyond its chunks.
      `SELECT COALESCE(SUM(b.size), 0) AS used FROM blobs b JOIN vaults v ON v.id = b.vault_id
       WHERE v.user_id = ? AND b.chunks = 0`,
      userId,
    )!.used;
  }
}
