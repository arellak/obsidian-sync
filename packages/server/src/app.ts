import { mkdirSync } from "node:fs";
import { join } from "node:path";
import rateLimit from "@fastify/rate-limit";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { PROTOCOL_VERSION, SERVER_NAME, type ApiErrorBody, type ServerInfo } from "@vault-sync/shared";
import { AuthService } from "./auth.ts";
import { BlobStore } from "./blobstore.ts";
import type { Config } from "./config.ts";
import type { AppContext } from "./context.ts";
import { Database, DATABASE_FILE } from "./db.ts";
import { HttpError } from "./errors.ts";
import { runGc } from "./gc.ts";
import { Hub } from "./hub.ts";
import { registerAccountRoutes, registerPublicAuthRoutes } from "./routes/auth.ts";
import { registerEventRoutes } from "./routes/events.ts";
import { registerSyncRoutes } from "./routes/sync.ts";
import { registerVaultRoutes } from "./routes/vaults.ts";
import { VERSION } from "./version.ts";

const GC_INTERVAL_MS = 6 * 60 * 60 * 1000;
const JSON_BODY_LIMIT = 2 * 1024 * 1024;

export type App = FastifyInstance & { ctx: AppContext };

export async function buildApp(config: Config): Promise<App> {
  mkdirSync(config.dataDir, { recursive: true });
  const db = new Database(join(config.dataDir, DATABASE_FILE));
  const blobs = new BlobStore(config.dataDir);
  const hub = new Hub();
  const auth = new AuthService(db, config);
  const ctx: AppContext = { config, db, blobs, auth, hub, version: VERSION };

  const app = Fastify({
    logger: config.logLevel === "silent" ? false : { level: config.logLevel },
    trustProxy: config.trustProxy,
    bodyLimit: JSON_BODY_LIMIT,
  });
  app.decorate("ctx", ctx);

  app.setErrorHandler((error: unknown, request, reply) => {
    const body = (code: string, message: string, details?: unknown): ApiErrorBody => ({
      error: details === undefined ? { code, message } : { code, message, details },
    });
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send(body(error.code, error.message, error.details));
    }
    const err = error as { statusCode?: number; code?: string; message?: string };
    const status = typeof err.statusCode === "number" ? err.statusCode : 500;
    if (status === 429) {
      return reply.code(429).send(body("rate_limited", "Too many attempts. Wait a minute and try again."));
    }
    if (status >= 400 && status < 500) {
      // Malformed JSON, unsupported content type, oversized body and the like.
      return reply.code(status).send(body("bad_request", err.message ?? "Bad request"));
    }
    request.log.error({ err: error }, "unhandled error");
    return reply.code(500).send(body("internal_error", "Internal server error"));
  });

  app.setNotFoundHandler((_request, reply) => {
    const body: ApiErrorBody = { error: { code: "not_found", message: "No such endpoint" } };
    return reply.code(404).send(body);
  });

  app.addHook("onSend", async (_request, reply) => {
    reply.header("x-content-type-options", "nosniff");
  });

  // Be forgiving about how clients say "no body": some HTTP stacks attach a
  // content type to requests that have none. An empty body is simply no body;
  // real JSON still goes through Fastify's parser, which rejects "__proto__" keys.
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (request, body, done) => {
    if (body === "") done(null, undefined);
    else parseJson(request, body as string, done);
  });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
    if (body.length === 0) done(null, undefined);
    else done(new HttpError(415, "unsupported_media_type", "Send JSON, or application/octet-stream for file content"));
  });

  await app.register(rateLimit, { global: false });
  await app.register(websocket, { options: { maxPayload: 4096 } });

  app.get("/api/health", async () => ({ status: "ok" }));

  app.get("/api/info", async (): Promise<ServerInfo> => ({
    name: SERVER_NAME,
    version: VERSION,
    protocol: PROTOCOL_VERSION,
    registration: config.inviteCode ? "invite" : "closed",
    maxFileSize: config.maxFileSize,
    features: ["chunks", "encryption"],
  }));

  registerPublicAuthRoutes(app, ctx);
  registerEventRoutes(app, ctx);

  // Everything below requires a valid device token. The check runs before the
  // request body is read, so unauthenticated uploads are rejected immediately.
  await app.register(async (scope) => {
    scope.addHook("onRequest", auth.requireAuth);
    registerAccountRoutes(scope, ctx);
    registerVaultRoutes(scope, ctx);
    registerSyncRoutes(scope, ctx);
  });

  const collect = () => {
    try {
      const result = runGc(db, blobs, config);
      if (result.versions || result.blobs || result.devices) app.log.info(result, "garbage collection");
    } catch (err) {
      app.log.error({ err }, "garbage collection failed");
    }
  };
  const gcTimer = setInterval(collect, GC_INTERVAL_MS);
  gcTimer.unref();
  app.addHook("onReady", async () => collect());

  // Shutdown must not hang on a stalled upload or a lingering keep-alive
  // connection. Requests in flight get a grace period, then are cut off; every
  // operation is safe to retry, and clients do.
  let forceClose: NodeJS.Timeout | undefined;
  app.addHook("preClose", async () => {
    forceClose = setTimeout(() => app.server.closeAllConnections(), config.shutdownGraceMs);
  });

  app.addHook("onClose", async () => {
    clearTimeout(forceClose);
    clearInterval(gcTimer);
    hub.close();
    db.close();
  });

  return app as unknown as App;
}
