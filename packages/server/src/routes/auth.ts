import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { DeviceInfo, MeResponse, SessionResponse } from "@vault-sync/shared";
import { WS_CLOSE_UNAUTHORIZED } from "@vault-sync/shared";
import { secretsEqual } from "../auth.ts";
import type { AppContext } from "../context.ts";
import type { DeviceRow, UserRow } from "../db.ts";
import { HttpError, parse } from "../errors.ts";
import { getDummyHash, hashPassword, verifyPassword } from "../passwords.ts";
import { changePasswordSchema, deviceParamsSchema, loginSchema, registerSchema } from "../schemas.ts";

/** Routes that do not require a token. Brute-force attempts are rate limited per IP address. */
export function registerPublicAuthRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, auth, config } = ctx;
  const limited = {
    config: { rateLimit: { max: config.authRateLimitPerMinute, timeWindow: 60_000 } },
  };

  app.post("/api/auth/register", limited, async (request, reply): Promise<SessionResponse> => {
    if (!config.inviteCode) {
      throw new HttpError(403, "registration_closed", "Sign-up is disabled on this server. Ask the admin for an account.");
    }
    const body = parse(registerSchema, request.body);
    if (!secretsEqual(body.inviteCode, config.inviteCode)) {
      throw new HttpError(403, "invalid_invite_code", "The invite code is not valid");
    }
    const passwordHash = await hashPassword(body.password);
    const userId = randomUUID();
    const session = db.transaction(() => {
      if (db.get("SELECT 1 FROM users WHERE username = ?", body.username)) {
        throw new HttpError(409, "username_taken", "That username is already in use");
      }
      db.run(
        "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)",
        userId,
        body.username,
        passwordHash,
        Date.now(),
      );
      return auth.createDevice(userId, body.deviceName);
    });
    request.log.info({ userId, username: body.username }, "user registered");
    reply.code(201);
    return { ...session, user: { id: userId, username: body.username } };
  });

  app.post("/api/auth/login", limited, async (request): Promise<SessionResponse> => {
    const body = parse(loginSchema, request.body);
    const user = db.get<UserRow>("SELECT * FROM users WHERE username = ?", body.username);
    // Always do the expensive comparison, so unknown usernames are not faster to reject.
    const valid = await verifyPassword(body.password, user?.password_hash ?? (await getDummyHash()));
    if (!user || !valid) {
      request.log.warn({ username: body.username, ip: request.ip }, "failed login");
      throw new HttpError(401, "invalid_credentials", "Wrong username or password");
    }
    const session = auth.createDevice(user.id, body.deviceName);
    request.log.info({ userId: user.id, deviceId: session.device.id }, "device signed in");
    return { ...session, user: { id: user.id, username: user.username } };
  });
}

/** Routes for a signed-in device. `request.auth` is populated by the caller's hook. */
export function registerAccountRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, hub, config } = ctx;

  app.get("/api/auth/me", async (request): Promise<MeResponse> => {
    const { userId, username, deviceId, deviceName } = request.auth;
    return { user: { id: userId, username }, device: { id: deviceId, name: deviceName } };
  });

  app.post("/api/auth/logout", async (request, reply) => {
    const { deviceId } = request.auth;
    db.run("DELETE FROM devices WHERE id = ?", deviceId);
    hub.disconnect((s) => s.deviceId === deviceId, WS_CLOSE_UNAUTHORIZED, "signed out");
    return reply.code(204).send();
  });

  app.post(
    "/api/auth/password",
    { config: { rateLimit: { max: config.authRateLimitPerMinute, timeWindow: 60_000 } } },
    async (request, reply) => {
      const body = parse(changePasswordSchema, request.body);
      const { userId, deviceId } = request.auth;
      const user = db.get<UserRow>("SELECT * FROM users WHERE id = ?", userId);
      if (!user || !(await verifyPassword(body.currentPassword, user.password_hash))) {
        throw new HttpError(403, "invalid_credentials", "The current password is wrong");
      }
      const passwordHash = await hashPassword(body.newPassword);
      db.transaction(() => {
        db.run("UPDATE users SET password_hash = ? WHERE id = ?", passwordHash, userId);
        // A password change signs out every other device.
        db.run("DELETE FROM devices WHERE user_id = ? AND id <> ?", userId, deviceId);
      });
      hub.disconnect(
        (s) => s.userId === userId && s.deviceId !== deviceId,
        WS_CLOSE_UNAUTHORIZED,
        "password changed",
      );
      request.log.info({ userId }, "password changed");
      return reply.code(204).send();
    },
  );

  app.get("/api/devices", async (request): Promise<{ devices: DeviceInfo[] }> => {
    const rows = db.all<DeviceRow>(
      "SELECT * FROM devices WHERE user_id = ? ORDER BY last_seen_at DESC",
      request.auth.userId,
    );
    return {
      devices: rows.map((row) => ({
        id: row.id,
        name: row.name,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        current: row.id === request.auth.deviceId,
      })),
    };
  });

  app.delete("/api/devices/:deviceId", async (request, reply) => {
    const { deviceId } = parse(deviceParamsSchema, request.params, "device id");
    // Scoped to the caller's own devices; someone else's device id is simply "not found".
    const removed = db.run("DELETE FROM devices WHERE id = ? AND user_id = ?", deviceId, request.auth.userId);
    if (removed === 0) throw new HttpError(404, "device_not_found", "No such device");
    hub.disconnect((s) => s.deviceId === deviceId, WS_CLOSE_UNAUTHORIZED, "device revoked");
    return reply.code(204).send();
  });
}
