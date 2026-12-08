import { resolve } from "node:path";
import { z } from "zod";

export interface Config {
  host: string;
  port: number;
  dataDir: string;
  /** When set, accounts can be created through the API by presenting this code. */
  inviteCode: string | null;
  maxFileSize: number;
  /** Total bytes a single user may store across all vaults. 0 disables the limit. */
  maxUserStorage: number;
  /** A device token expires after this long without being used. */
  sessionTtlMs: number;
  /** Superseded file versions are kept this long before being pruned. */
  historyRetentionMs: number;
  /** Attempts per minute and per IP address on login, registration and password change. */
  authRateLimitPerMinute: number;
  trustProxy: boolean;
  /** On shutdown, requests in flight get this long to finish before their connections are dropped. */
  shutdownGraceMs: number;
  logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
}

const MB = 1024 * 1024;
const DAY = 24 * 60 * 60 * 1000;

const envSchema = z.object({
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().min(0).max(65535).default(8787),
  DATA_DIR: z.string().min(1).default("./data"),
  INVITE_CODE: z
    .string()
    .min(12, "INVITE_CODE must be at least 12 characters, it is the only thing protecting sign-up")
    .max(256)
    .optional(),
  MAX_FILE_SIZE_MB: z.coerce.number().positive().max(4096).default(100),
  MAX_USER_STORAGE_MB: z.coerce.number().min(0).default(0),
  SESSION_TTL_DAYS: z.coerce.number().positive().default(90),
  HISTORY_RETENTION_DAYS: z.coerce.number().min(0).default(30),
  AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(10),
  TRUST_PROXY: z.enum(["true", "false", "1", "0"]).optional(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export class ConfigError extends Error {}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  // Treat empty variables ("FOO=") as unset so defaults apply.
  const cleaned: Record<string, string> = {};
  for (const key of Object.keys(envSchema.shape)) {
    const value = env[key];
    if (value !== undefined && value.trim() !== "") cleaned[key] = value.trim();
  }
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `  ${issue.path.join(".")}: ${issue.message}`);
    throw new ConfigError(`Invalid configuration:\n${problems.join("\n")}`);
  }
  const e = parsed.data;
  return {
    host: e.HOST,
    port: e.PORT,
    dataDir: resolve(e.DATA_DIR),
    inviteCode: e.INVITE_CODE ?? null,
    maxFileSize: Math.floor(e.MAX_FILE_SIZE_MB * MB),
    maxUserStorage: Math.floor(e.MAX_USER_STORAGE_MB * MB),
    sessionTtlMs: e.SESSION_TTL_DAYS * DAY,
    historyRetentionMs: e.HISTORY_RETENTION_DAYS * DAY,
    authRateLimitPerMinute: e.AUTH_RATE_LIMIT_PER_MINUTE,
    trustProxy: e.TRUST_PROXY === "true" || e.TRUST_PROXY === "1",
    shutdownGraceMs: 5_000,
    logLevel: e.LOG_LEVEL,
  };
}
