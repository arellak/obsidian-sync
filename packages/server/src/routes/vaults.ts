import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { KEY_ID_HEADER, type VaultEncryption, type VaultInfo } from "@vault-sync/shared";
import type { AppContext } from "../context.ts";
import type { VaultRow } from "../db.ts";
import { HttpError, parse } from "../errors.ts";
import { createVaultSchema, vaultParamsSchema } from "../schemas.ts";

const MAX_VAULTS_PER_USER = 50;

/**
 * Loads the vault named in the URL, but only if it belongs to the caller.
 * Every vault-scoped route goes through this, so a vault id that belongs to
 * another user behaves exactly like one that does not exist.
 */
export function requireVault(ctx: AppContext, request: FastifyRequest): VaultRow {
  const { vaultId } = parse(vaultParamsSchema, request.params, "vault id");
  const vault = ctx.db.get<VaultRow>(
    "SELECT * FROM vaults WHERE id = ? AND user_id = ?",
    vaultId,
    request.auth.userId,
  );
  if (!vault) throw new HttpError(404, "vault_not_found", "No such vault");

  // Both sides must agree on whether, and with which key, the vault is
  // encrypted. Otherwise a device would upload readable files into an
  // encrypted vault, or fill a vault with content its other devices cannot open.
  const keyId = request.headers[KEY_ID_HEADER];
  if (vault.key_id !== null) {
    if (keyId === undefined) {
      throw new HttpError(
        409,
        "encryption_required",
        "This vault is end-to-end encrypted. Update the sync plugin on this device and enter the vault's passphrase.",
      );
    }
    if (keyId !== vault.key_id) {
      throw new HttpError(409, "encryption_mismatch", "This device holds a different encryption key than the vault uses");
    }
  } else if (keyId !== undefined) {
    throw new HttpError(409, "encryption_mismatch", "This vault is not end-to-end encrypted");
  }
  return vault;
}

function encryptionOf(row: VaultRow): VaultEncryption | null {
  return row.encryption === null ? null : (JSON.parse(row.encryption) as VaultEncryption);
}

export function registerVaultRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db } = ctx;

  app.get("/api/vaults", async (request): Promise<{ vaults: VaultInfo[] }> => {
    const rows = db.all<VaultRow & { file_count: number; total_size: number }>(
      `SELECT v.*,
              (SELECT COUNT(*) FROM files f WHERE f.vault_id = v.id AND f.deleted = 0) AS file_count,
              (SELECT COALESCE(SUM(f.size), 0) FROM files f WHERE f.vault_id = v.id AND f.deleted = 0) AS total_size
       FROM vaults v WHERE v.user_id = ? ORDER BY v.name COLLATE NOCASE`,
      request.auth.userId,
    );
    return {
      vaults: rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        seq: row.seq,
        fileCount: row.file_count,
        totalSize: row.total_size,
        encryption: encryptionOf(row),
      })),
    };
  });

  app.post("/api/vaults", async (request, reply): Promise<VaultInfo> => {
    const body = parse(createVaultSchema, request.body);
    const { userId } = request.auth;
    const id = randomUUID();
    const createdAt = Date.now();
    db.transaction(() => {
      const count = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM vaults WHERE user_id = ?", userId)!.n;
      if (count >= MAX_VAULTS_PER_USER) {
        throw new HttpError(409, "too_many_vaults", `An account can have at most ${MAX_VAULTS_PER_USER} vaults`);
      }
      if (db.get("SELECT 1 FROM vaults WHERE user_id = ? AND name = ?", userId, body.name)) {
        throw new HttpError(409, "vault_exists", "You already have a vault with that name");
      }
      db.run(
        "INSERT INTO vaults (id, user_id, name, seq, created_at, encryption, key_id) VALUES (?, ?, ?, 0, ?, ?, ?)",
        id,
        userId,
        body.name,
        createdAt,
        body.encryption ? JSON.stringify(body.encryption) : null,
        body.encryption?.keyId ?? null,
      );
    });
    reply.code(201);
    return { id, name: body.name, createdAt, seq: 0, fileCount: 0, totalSize: 0, encryption: body.encryption ?? null };
  });
}
