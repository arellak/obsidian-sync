import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { Config } from "./config.ts";
import type { Database, DeviceRow } from "./db.ts";
import { HttpError } from "./errors.ts";

export interface AuthContext {
  userId: string;
  username: string;
  deviceId: string;
  deviceName: string;
}

declare module "fastify" {
  interface FastifyRequest {
    /** Set by `requireAuth` on every protected route. */
    auth: AuthContext;
  }
}

const TOKEN_PREFIX = "vs_";
const TOKEN_PATTERN = /^vs_[A-Za-z0-9_-]{43}$/;
/** `last_seen_at` is refreshed at most this often to avoid a write per request. */
const TOUCH_INTERVAL_MS = 60_000;

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Compares two secrets without leaking where they differ or how long they are. */
export function secretsEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

/**
 * Device sessions. Signing in creates a device with its own random 256-bit
 * token; the server keeps only the token's hash, so a leaked database cannot
 * be used to impersonate a device. Each device can be revoked on its own.
 */
export class AuthService {
  private readonly db: Database;
  private readonly config: Config;

  constructor(db: Database, config: Config) {
    this.db = db;
    this.config = config;
  }

  createDevice(userId: string, name: string, now = Date.now()): { token: string; device: { id: string; name: string } } {
    const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
    const id = randomUUID();
    this.db.run(
      "INSERT INTO devices (id, user_id, name, token_hash, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      userId,
      name,
      hashToken(token),
      now,
      now,
    );
    return { token, device: { id, name } };
  }

  verifyToken(token: unknown, now = Date.now()): AuthContext | null {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
    const row = this.db.get<DeviceRow & { username: string }>(
      `SELECT d.*, u.username FROM devices d JOIN users u ON u.id = d.user_id WHERE d.token_hash = ?`,
      hashToken(token),
    );
    if (!row) return null;
    if (now - row.last_seen_at > this.config.sessionTtlMs) {
      this.db.run("DELETE FROM devices WHERE id = ?", row.id);
      return null;
    }
    if (now - row.last_seen_at > TOUCH_INTERVAL_MS) {
      this.db.run("UPDATE devices SET last_seen_at = ? WHERE id = ?", now, row.id);
    }
    return { userId: row.user_id, username: row.username, deviceId: row.id, deviceName: row.name };
  }

  /** Fastify `onRequest` hook: rejects the request unless it carries a valid device token. */
  requireAuth = async (request: FastifyRequest): Promise<void> => {
    const header = request.headers.authorization;
    const token = header?.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : null;
    const auth = this.verifyToken(token);
    if (!auth) {
      throw new HttpError(401, "unauthorized", "Missing, invalid or expired device token");
    }
    request.auth = auth;
  };
}
