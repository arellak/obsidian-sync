import type { BlobStore } from "./blobstore.ts";
import type { Config } from "./config.ts";
import type { Database } from "./db.ts";

export interface GcResult {
  versions: number;
  blobs: number;
  devices: number;
}

/** Uploaded content that no commit has referenced is kept this long (an upload may still be in progress). */
export const ORPHAN_BLOB_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Prunes old history, unreferenced content and expired sessions.
 *
 * Runs synchronously from start to finish. Because the server is single
 * threaded, no upload or commit can observe a half-finished collection.
 */
export function runGc(
  db: Database,
  blobs: BlobStore,
  config: Config,
  now = Date.now(),
  orphanGraceMs = ORPHAN_BLOB_GRACE_MS,
): GcResult {
  const result: GcResult = { versions: 0, blobs: 0, devices: 0 };

  result.devices = db.run("DELETE FROM devices WHERE last_seen_at < ?", now - config.sessionTtlMs);

  const orphans = db.transaction(() => {
    // Superseded versions past the retention window. The current version of a
    // path (the one mirrored in `files`) is never pruned.
    result.versions = db.run(
      `DELETE FROM versions
       WHERE created_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM files f WHERE f.vault_id = versions.vault_id AND f.seq = versions.seq
         )`,
      now - config.historyRetentionMs,
    );
    // Content stored in chunks goes first: its chunks only become
    // unreferenced once it is gone. It has no file of its own on disk.
    db.run(
      `DELETE FROM blobs
       WHERE chunks > 0 AND created_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM versions v WHERE v.vault_id = blobs.vault_id AND v.hash = blobs.hash
         )`,
      now - orphanGraceMs,
    );
    const unreferenced = db.all<{ vault_id: string; hash: string }>(
      `SELECT b.vault_id, b.hash FROM blobs b
       WHERE b.chunks = 0 AND b.created_at < ?
         AND NOT EXISTS (
           SELECT 1 FROM versions v WHERE v.vault_id = b.vault_id AND v.hash = b.hash
         )
         AND NOT EXISTS (
           SELECT 1 FROM blob_chunks c WHERE c.vault_id = b.vault_id AND c.chunk_hash = b.hash
         )`,
      now - orphanGraceMs,
    );
    for (const blob of unreferenced) {
      db.run("DELETE FROM blobs WHERE vault_id = ? AND hash = ?", blob.vault_id, blob.hash);
    }
    return unreferenced;
  });

  for (const blob of orphans) blobs.removeSync(blob.vault_id, blob.hash);
  result.blobs = orphans.length;

  // Content directories of vaults that no longer exist (deleted users or vaults).
  for (const vaultId of blobs.listVaultDirsSync()) {
    if (!db.get("SELECT 1 FROM vaults WHERE id = ?", vaultId)) blobs.removeVaultSync(vaultId);
  }

  return result;
}
