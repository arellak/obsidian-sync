import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChangeRequest, CommitResponse, SessionResponse, VaultInfo } from "@vault-sync/shared";
import { buildApp, type App } from "../src/app.ts";
import type { Config } from "../src/config.ts";

export const INVITE = "test-invite-code-123";
export const PASSWORD = "correct horse battery";

export interface TestServer {
  app: App;
  url: string;
  config: Config;
  close(): Promise<void>;
}

export async function startServer(overrides: Partial<Config> = {}): Promise<TestServer> {
  const dataDir = await mkdtemp(join(tmpdir(), "vault-sync-test-"));
  const config: Config = {
    host: "127.0.0.1",
    port: 0,
    dataDir,
    inviteCode: INVITE,
    maxFileSize: 1024 * 1024,
    maxUserStorage: 0,
    sessionTtlMs: 90 * 24 * 60 * 60 * 1000,
    historyRetentionMs: 30 * 24 * 60 * 60 * 1000,
    authRateLimitPerMinute: 1000,
    trustProxy: false,
    shutdownGraceMs: 0,
    logLevel: "silent",
    ...overrides,
  };
  const app = await buildApp(config);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return {
    app,
    url: `http://127.0.0.1:${port}`,
    config,
    async close() {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export interface Reply<T = any> {
  status: number;
  body: T;
  headers: Headers;
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Minimal HTTP client for one device. */
export class Client {
  readonly url: string;
  token: string | null;

  constructor(url: string, token: string | null = null) {
    this.url = url;
    this.token = token;
  }

  async request<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply<T>> {
    const init: RequestInit = { method, headers: { ...headers } };
    const h = init.headers as Record<string, string>;
    if (this.token) h.authorization = `Bearer ${this.token}`;
    if (body instanceof Uint8Array) {
      h["content-type"] ??= "application/octet-stream";
      init.body = body as unknown as RequestInit["body"];
    } else if (body !== undefined) {
      h["content-type"] ??= "application/json";
      init.body = typeof body === "string" ? body : JSON.stringify(body);
    }
    const response = await fetch(this.url + path, init);
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text === "" ? null : JSON.parse(text);
    } catch {
      // Not JSON (a blob download); keep the text.
    }
    return { status: response.status, body: parsed as T, headers: response.headers };
  }

  get<T = any>(path: string) {
    return this.request<T>("GET", path);
  }
  post<T = any>(path: string, body?: unknown) {
    return this.request<T>("POST", path, body);
  }

  async register(username: string, deviceName = "test device"): Promise<SessionResponse> {
    const reply = await this.post<SessionResponse>("/api/auth/register", {
      username,
      password: PASSWORD,
      deviceName,
      inviteCode: INVITE,
    });
    if (reply.status !== 201) throw new Error(`register failed: ${JSON.stringify(reply.body)}`);
    this.token = reply.body.token;
    return reply.body;
  }

  async login(username: string, deviceName = "second device"): Promise<SessionResponse> {
    const reply = await this.post<SessionResponse>("/api/auth/login", { username, password: PASSWORD, deviceName });
    if (reply.status !== 200) throw new Error(`login failed: ${JSON.stringify(reply.body)}`);
    this.token = reply.body.token;
    return reply.body;
  }

  async createVault(name = "Notes"): Promise<VaultInfo> {
    const reply = await this.post<VaultInfo>("/api/vaults", { name });
    if (reply.status !== 201) throw new Error(`create vault failed: ${JSON.stringify(reply.body)}`);
    return reply.body;
  }

  async upload(vaultId: string, content: string | Uint8Array): Promise<string> {
    const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
    const hash = sha256(data);
    const reply = await this.request("PUT", `/api/vaults/${vaultId}/blobs/${hash}`, data);
    if (reply.status !== 200 && reply.status !== 201) throw new Error(`upload failed: ${JSON.stringify(reply.body)}`);
    return hash;
  }

  async commit(vaultId: string, changes: ChangeRequest[]): Promise<CommitResponse> {
    const reply = await this.post<CommitResponse>(`/api/vaults/${vaultId}/commit`, { changes });
    if (reply.status !== 200) throw new Error(`commit failed: ${JSON.stringify(reply.body)}`);
    return reply.body;
  }

  /** Uploads content and commits it to `path` in one step. */
  async put(vaultId: string, path: string, content: string, baseSeq = 0) {
    const hash = await this.upload(vaultId, content);
    const { results } = await this.commit(vaultId, [{ op: "put", path, hash, mtime: 1_700_000_000_000, baseSeq }]);
    return results[0]!;
  }
}
