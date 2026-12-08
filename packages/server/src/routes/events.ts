import type { FastifyInstance } from "fastify";
import {
  WS_CLOSE_BAD_REQUEST,
  WS_CLOSE_NOT_FOUND,
  WS_CLOSE_UNAUTHORIZED,
  type ServerEvent,
} from "@vault-sync/shared";
import type { AppContext } from "../context.ts";
import type { VaultRow } from "../db.ts";
import { idSchema } from "../schemas.ts";

const AUTH_TIMEOUT_MS = 10_000;

/**
 * Live notifications: `GET /api/vaults/:vaultId/events` (WebSocket).
 *
 * Browsers cannot set headers on a WebSocket, and a token in the URL would end
 * up in access logs. So the connection starts unauthenticated and must send
 * `{"type":"auth","token":"..."}` as its first message. Nothing is sent to the
 * client, and nothing else is accepted from it, before that succeeds.
 */
export function registerEventRoutes(app: FastifyInstance, ctx: AppContext): void {
  const { db, auth, hub } = ctx;

  app.get("/api/vaults/:vaultId/events", { websocket: true }, (socket, request) => {
    let unsubscribe: (() => void) | null = null;
    const timeout = setTimeout(() => socket.close(WS_CLOSE_UNAUTHORIZED, "authentication timeout"), AUTH_TIMEOUT_MS);

    socket.on("message", (raw) => {
      if (unsubscribe) return; // Already authenticated; clients have nothing else to say.

      let message: unknown;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        socket.close(WS_CLOSE_BAD_REQUEST, "invalid message");
        return;
      }
      const token =
        typeof message === "object" && message !== null && (message as { type?: unknown }).type === "auth"
          ? (message as { token?: unknown }).token
          : null;
      const session = auth.verifyToken(token);
      if (!session) {
        socket.close(WS_CLOSE_UNAUTHORIZED, "unauthorized");
        return;
      }
      const vaultId = idSchema.safeParse((request.params as { vaultId?: unknown }).vaultId);
      const vault = vaultId.success
        ? db.get<VaultRow>("SELECT * FROM vaults WHERE id = ? AND user_id = ?", vaultId.data, session.userId)
        : undefined;
      if (!vault) {
        socket.close(WS_CLOSE_NOT_FOUND, "no such vault");
        return;
      }

      clearTimeout(timeout);
      unsubscribe = hub.add({ socket, vaultId: vault.id, userId: session.userId, deviceId: session.deviceId });
      const ready: ServerEvent = { type: "ready", seq: vault.seq };
      socket.send(JSON.stringify(ready));
    });

    const cleanup = () => {
      clearTimeout(timeout);
      unsubscribe?.();
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  });
}
