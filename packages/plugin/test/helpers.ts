import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildApp, type App } from "@vault-sync/server/app";
import type { Config } from "@vault-sync/server/config";
import { ApiClient } from "../src/sync/api.ts";
import { plainCodec, type VaultCodec } from "../src/sync/codec.ts";
import { createCipher, createVaultKey } from "../src/sync/crypto.ts";
import { SyncEngine, type EngineOptions, type SyncOptions, type SyncResult } from "../src/sync/engine.ts";
import { decodeText, encodeText } from "../src/sync/hash.ts";
import type { FileStat, HttpFn, LocalFs, StateStore } from "../src/sync/types.ts";

export const INVITE = "test-invite-code-123";
export const PASSWORD = "correct horse battery";
export const PASSPHRASE = "a passphrase only the devices know";

export interface TestServer {
  app: App;
  url: string;
  close(): Promise<void>;
}

export async function startServer(overrides: Partial<Config> = {}): Promise<TestServer> {
  const dataDir = await mkdtemp(join(tmpdir(), "vault-sync-plugin-test-"));
  const app = await buildApp({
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
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  return {
    app,
    url: `http://127.0.0.1:${port}`,
    async close() {
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

/** The plugin uses Obsidian's `requestUrl`; tests use fetch behind the same interface. */
export const fetchHttp: HttpFn = async (request) => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
  });
  return { status: response.status, body: await response.arrayBuffer() };
};

/** An in-memory vault folder. */
export class MemoryFs implements LocalFs {
  readonly files = new Map<string, { data: ArrayBuffer; mtime: number }>();
  readonly busy = new Set<string>();
  readonly removed: string[] = [];
  /** Called before every write; lets a test simulate edits that race with the sync. */
  beforeWrite: ((path: string) => void) | null = null;
  private clock = 1_700_000_000_000;

  private tick(): number {
    this.clock += 1000;
    return this.clock;
  }

  /** Simulates the user creating or editing a file. */
  set(path: string, content: string | ArrayBuffer): void {
    const data = typeof content === "string" ? encodeText(content) : content;
    this.files.set(path, { data, mtime: this.tick() });
  }

  /** Simulates the user deleting a file. */
  delete(path: string): void {
    this.files.delete(path);
  }

  rename(from: string, to: string): void {
    const file = this.files.get(from);
    if (!file) throw new Error(`no such file: ${from}`);
    this.files.delete(from);
    this.files.set(to, file);
  }

  text(path: string): string | undefined {
    const file = this.files.get(path);
    return file ? (decodeText(file.data) ?? "<binary>") : undefined;
  }

  paths(): string[] {
    return [...this.files.keys()].sort();
  }

  /** All files as { path: text }, for comparing two devices. */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const path of this.paths()) out[path] = this.text(path)!;
    return out;
  }

  async list(): Promise<FileStat[]> {
    return [...this.files.entries()].map(([path, file]) => ({ path, size: file.data.byteLength, mtime: file.mtime }));
  }

  async stat(path: string): Promise<FileStat | null> {
    const file = this.files.get(path);
    return file ? { path, size: file.data.byteLength, mtime: file.mtime } : null;
  }

  async read(path: string): Promise<ArrayBuffer> {
    const file = this.files.get(path);
    if (!file) throw new Error(`ENOENT: ${path}`);
    return file.data.slice(0);
  }

  async write(path: string, data: ArrayBuffer, mtime: number): Promise<FileStat> {
    this.beforeWrite?.(path);
    this.files.set(path, { data: data.slice(0), mtime });
    return { path, size: data.byteLength, mtime };
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
    this.removed.push(path);
  }

  isBusy(path: string): boolean {
    return this.busy.has(path);
  }
}

export class MemoryStore implements StateStore {
  /** Kept as JSON to prove the state survives serialization. */
  json: string | null = null;
  saves = 0;

  async load(): Promise<unknown> {
    return this.json === null ? null : JSON.parse(this.json);
  }

  async save(state: unknown): Promise<void> {
    this.json = JSON.stringify(state);
    this.saves += 1;
  }
}

export interface Device {
  name: string;
  fs: MemoryFs;
  store: MemoryStore;
  api: ApiClient;
  engine: SyncEngine;
  token: string;
  sync(options?: SyncOptions): Promise<SyncResult>;
}

export interface Account {
  username: string;
  vaultId: string;
  /** The vault key, for accounts created with `encrypted`. */
  key: Uint8Array | null;
  codec: VaultCodec;
  device(name: string, options?: Partial<EngineOptions>, http?: HttpFn): Promise<Device>;
}

/** Registers a user with one vault and hands out simulated devices signed in to it. */
export async function createAccount(
  server: TestServer,
  username = "alice",
  options: { encrypted?: boolean } = {},
): Promise<Account> {
  const admin = new ApiClient(fetchHttp, () => server.url, () => adminToken);
  let adminToken: string | null = null;
  adminToken = (await admin.register(username, PASSWORD, "setup", INVITE)).token;
  // The lowest work factor the server accepts; the tests do not need to be slow.
  const made = options.encrypted ? await createVaultKey(PASSPHRASE, 100_000) : null;
  const vault = await admin.createVault("Notes", made?.encryption);
  const codec = made ? await createCipher(made.key) : plainCodec;

  return {
    username,
    vaultId: vault.id,
    key: made?.key ?? null,
    codec,
    async device(name, options = {}, http = fetchHttp) {
      const session = await admin.login(username, PASSWORD, name);
      const api = new ApiClient(http, () => server.url, () => session.token, () => codec.keyId);
      const fs = new MemoryFs();
      const store = new MemoryStore();
      const engine = new SyncEngine({
        api,
        fs,
        store,
        vaultId: vault.id,
        deviceName: name,
        maxFileSize: 1024 * 1024,
        codec,
        chunks: true,
        now: () => new Date(2026, 0, 2, 3, 4, 5).getTime(),
        ...options,
      });
      return { name, fs, store, api, engine, token: session.token, sync: (o) => engine.sync(o) };
    },
  };
}

/** Asserts a sync finished without loose ends. */
export function clean(result: SyncResult): SyncResult {
  const problems = { errors: result.errors, deferred: result.deferred, skipped: result.skipped, blocked: result.blockedDeletes, incomplete: result.incomplete };
  const hasProblems = result.errors.length || result.deferred.length || result.skipped.length || result.blockedDeletes.length || result.incomplete;
  if (hasProblems) throw new Error(`sync was not clean: ${JSON.stringify(problems)}`);
  return result;
}
