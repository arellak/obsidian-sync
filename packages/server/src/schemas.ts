import { z } from "zod";
import {
  BASE64URL_PATTERN,
  HASH_PATTERN,
  KEY_ID_PATTERN,
  MAX_BLOB_CHECK,
  MAX_BLOB_CHUNKS,
  MAX_CHANGES_PAGE,
  MAX_COMMIT_CHANGES,
  MIN_KDF_ITERATIONS,
  validateVaultPath,
} from "@vault-sync/shared";

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const label = (what: string, max: number) =>
  z
    .string()
    .trim()
    .min(1, `${what} is required`)
    .max(max, `${what} must be at most ${max} characters`)
    .refine((value) => !CONTROL_CHARS.test(value), `${what} contains control characters`);

export const usernameSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.-]{3,32}$/, "username must be 3-32 characters: letters, digits, dot, dash, underscore");

/** Policy for new passwords. Sign-in only checks the upper bound. */
export const newPasswordSchema = z
  .string()
  .min(10, "password must be at least 10 characters")
  .max(1024, "password is too long");

export const deviceNameSchema = label("device name", 64);
export const vaultNameSchema = label("vault name", 100);

export const loginSchema = z.strictObject({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(1024),
  deviceName: deviceNameSchema,
});

export const registerSchema = z.strictObject({
  username: usernameSchema,
  password: newPasswordSchema,
  deviceName: deviceNameSchema,
  inviteCode: z.string().min(1).max(256),
});

export const changePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(1024),
  newPassword: newPasswordSchema,
});

const base64url = (min: number, max: number) => z.string().min(min).max(max).regex(BASE64URL_PATTERN, "must be base64url");

export const keyIdSchema = z.string().regex(KEY_ID_PATTERN, "must be a key id");

/** The server only stores this for the vault's devices; it cannot use it. See `VaultEncryption`. */
export const vaultEncryptionSchema = z.strictObject({
  version: z.literal(1),
  kdf: z.strictObject({
    name: z.literal("PBKDF2-SHA256"),
    iterations: z.number().int().min(MIN_KDF_ITERATIONS).max(100_000_000),
    salt: base64url(22, 86),
  }),
  wrappedKey: base64url(40, 200),
  keyId: keyIdSchema,
});

export const createVaultSchema = z.strictObject({
  name: vaultNameSchema,
  encryption: vaultEncryptionSchema.optional(),
});

export const idSchema = z.uuid();
export const vaultParamsSchema = z.object({ vaultId: idSchema });
export const deviceParamsSchema = z.object({ deviceId: idSchema });

export const hashSchema = z.string().regex(HASH_PATTERN, "must be a lowercase hex SHA-256 digest");
export const blobParamsSchema = z.object({ vaultId: idSchema, hash: hashSchema });

export const pathSchema = z.string().superRefine((value, ctx) => {
  const problem = validateVaultPath(value);
  if (problem) ctx.addIssue({ code: "custom", message: problem });
});

const seqSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Milliseconds since the epoch, within the range a JavaScript Date can represent. */
const mtimeSchema = z.number().int().min(0).max(8_640_000_000_000_000);

export const commitSchema = z.strictObject({
  changes: z
    .array(
      z.discriminatedUnion("op", [
        z.strictObject({
          op: z.literal("put"),
          path: pathSchema,
          hash: hashSchema,
          mtime: mtimeSchema,
          baseSeq: seqSchema,
          pathKey: hashSchema.optional(),
        }),
        z.strictObject({
          op: z.literal("delete"),
          path: pathSchema,
          baseSeq: seqSchema,
        }),
      ]),
    )
    .min(1)
    .max(MAX_COMMIT_CHANGES),
});

export const blobCheckSchema = z.strictObject({
  hashes: z.array(hashSchema).max(MAX_BLOB_CHECK),
});

export const assembleSchema = z.strictObject({
  chunks: z.array(hashSchema).min(1).max(MAX_BLOB_CHUNKS),
});

export const changesQuerySchema = z.object({
  since: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.coerce.number().int().min(1).max(MAX_CHANGES_PAGE).default(MAX_CHANGES_PAGE),
});

export const historyQuerySchema = z.object({
  path: pathSchema,
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
