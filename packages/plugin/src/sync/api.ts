import {
  KEY_ID_HEADER,
  PROTOCOL_VERSION,
  SERVER_NAME,
  type ApiErrorBody,
  type AssembleResponse,
  type BlobCheckResponse,
  type BlobChunk,
  type BlobChunksResponse,
  type ChangeRequest,
  type ChangesResponse,
  type CommitResponse,
  type DeviceInfo,
  type HistoryResponse,
  type MeResponse,
  type PackResponse,
  type ServerInfo,
  type SessionResponse,
  type VaultEncryption,
  type VaultInfo,
} from "@vault-sync/shared";
import type { HttpFn } from "./types.ts";

/** The server answered with an error status. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }

  /** The device token is missing, revoked or expired; the user has to sign in again. */
  get isUnauthorized(): boolean {
    return this.status === 401;
  }
}

/** The server could not be reached at all (offline, DNS, TLS, timeout). */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/**
 * Accepts what people type ("sync.example.com/", "HTTP://nas:8787") and
 * returns a clean base URL, or "" when it is not a usable http(s) address.
 */
export function normalizeServerUrl(input: string): string {
  let url = input.trim();
  if (url === "") return "";
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    if (parsed.username || parsed.password) return ""; // Credentials do not belong in the address.
    return (parsed.origin + parsed.pathname).replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/** True when credentials would travel unencrypted over a network. */
export function isInsecureUrl(serverUrl: string): boolean {
  const match = /^http:\/\/(\[[^\]]+\]|[^/:]+)/i.exec(serverUrl);
  if (!match) return false;
  const host = match[1]!.toLowerCase();
  return !(host === "localhost" || host === "127.0.0.1" || host === "[::1]");
}

export function eventsUrl(serverUrl: string, vaultId: string): string {
  return `${serverUrl.replace(/^http/i, "ws")}/api/vaults/${vaultId}/events`;
}

export class ApiClient {
  private readonly http: HttpFn;
  private readonly getBaseUrl: () => string;
  private readonly getToken: () => string | null;
  private readonly getKeyId: (vaultId: string) => string | null;

  /**
   * `getKeyId` names the key of an end-to-end encrypted vault (null for plain
   * vaults). It accompanies every request about that vault's files, and the
   * server refuses the request if it does not fit the vault.
   */
  constructor(
    http: HttpFn,
    getBaseUrl: () => string,
    getToken: () => string | null,
    getKeyId: (vaultId: string) => string | null = () => null,
  ) {
    this.http = http;
    this.getBaseUrl = getBaseUrl;
    this.getToken = getToken;
    this.getKeyId = getKeyId;
  }

  private async send(
    method: string,
    path: string,
    body?: unknown,
    options: { auth?: boolean; vault?: string } = {},
  ): Promise<ArrayBuffer> {
    const base = this.getBaseUrl();
    if (!base) throw new NetworkError("No server address configured");
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.auth !== false) {
      const token = this.getToken();
      if (!token) throw new ApiError(401, "unauthorized", "Not signed in");
      headers.authorization = `Bearer ${token}`;
    }
    const keyId = options.vault ? this.getKeyId(options.vault) : null;
    if (keyId) headers[KEY_ID_HEADER] = keyId;
    let payload: string | ArrayBuffer | undefined;
    if (body instanceof ArrayBuffer) {
      headers["content-type"] = "application/octet-stream";
      payload = body;
    } else if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }

    let response;
    try {
      response = await this.http({ url: base + path, method, headers, body: payload });
    } catch (err) {
      if (err instanceof NetworkError) throw err;
      throw new NetworkError(err instanceof Error ? err.message : String(err));
    }
    if (response.status >= 200 && response.status < 300) return response.body;

    let code = "http_error";
    let message = `Server answered with status ${response.status}`;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(response.body)) as ApiErrorBody;
      if (typeof parsed?.error?.code === "string") code = parsed.error.code;
      if (typeof parsed?.error?.message === "string") message = parsed.error.message;
    } catch {
      // Not a response from our server (for example a proxy's error page).
    }
    throw new ApiError(response.status, code, message);
  }

  private async json<T>(method: string, path: string, body?: unknown, options?: { auth?: boolean; vault?: string }): Promise<T> {
    const data = await this.send(method, path, body, options);
    try {
      return JSON.parse(new TextDecoder().decode(data)) as T;
    } catch {
      throw new ApiError(502, "bad_response", "The server sent an unreadable response. Is the address correct?");
    }
  }

  /** Confirms the address points at a compatible sync server. */
  async info(): Promise<ServerInfo> {
    const info = await this.json<ServerInfo>("GET", "/api/info", undefined, { auth: false });
    if (info?.name !== SERVER_NAME) {
      throw new ApiError(502, "bad_response", "That address does not look like a vault sync server");
    }
    if (info.protocol !== PROTOCOL_VERSION) {
      throw new ApiError(
        502,
        "protocol_mismatch",
        `Server speaks protocol ${info.protocol}, this plugin speaks ${PROTOCOL_VERSION}. Update whichever is older.`,
      );
    }
    return info;
  }

  login(username: string, password: string, deviceName: string): Promise<SessionResponse> {
    return this.json("POST", "/api/auth/login", { username, password, deviceName }, { auth: false });
  }

  register(username: string, password: string, deviceName: string, inviteCode: string): Promise<SessionResponse> {
    return this.json("POST", "/api/auth/register", { username, password, deviceName, inviteCode }, { auth: false });
  }

  me(): Promise<MeResponse> {
    return this.json("GET", "/api/auth/me");
  }

  async logout(): Promise<void> {
    await this.send("POST", "/api/auth/logout", {});
  }

  async listDevices(): Promise<DeviceInfo[]> {
    return (await this.json<{ devices: DeviceInfo[] }>("GET", "/api/devices")).devices;
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.send("DELETE", `/api/devices/${deviceId}`);
  }

  async listVaults(): Promise<VaultInfo[]> {
    return (await this.json<{ vaults: VaultInfo[] }>("GET", "/api/vaults")).vaults;
  }

  /** With `encryption`, the vault is end-to-end encrypted from the start. That cannot be changed later. */
  createVault(name: string, encryption?: VaultEncryption): Promise<VaultInfo> {
    return this.json("POST", "/api/vaults", encryption ? { name, encryption } : { name });
  }

  changes(vaultId: string, since: number): Promise<ChangesResponse> {
    return this.json("GET", `/api/vaults/${vaultId}/changes?since=${since}`, undefined, { vault: vaultId });
  }

  async checkBlobs(vaultId: string, hashes: string[]): Promise<Set<string>> {
    const reply = await this.json<BlobCheckResponse>("POST", `/api/vaults/${vaultId}/blobs/check`, { hashes }, { vault: vaultId });
    return new Set(reply.missing);
  }

  async uploadBlob(vaultId: string, hash: string, data: ArrayBuffer): Promise<void> {
    await this.send("PUT", `/api/vaults/${vaultId}/blobs/${hash}`, data, { vault: vaultId });
  }

  downloadBlob(vaultId: string, hash: string): Promise<ArrayBuffer> {
    return this.send("GET", `/api/vaults/${vaultId}/blobs/${hash}`, undefined, { vault: vaultId });
  }

  /** The chunks a content is stored as. Empty when the server keeps it in one piece. */
  async blobChunks(vaultId: string, hash: string): Promise<BlobChunk[]> {
    const reply = await this.json<BlobChunksResponse>("GET", `/api/vaults/${vaultId}/blobs/${hash}/chunks`, undefined, {
      vault: vaultId,
    });
    return reply.chunks;
  }

  /** Uploads several chunks in one request. Returns what the server stored, in the same order. */
  async uploadPack(vaultId: string, chunks: Uint8Array[]): Promise<BlobChunk[]> {
    const pack = new Uint8Array(chunks.reduce((sum, chunk) => sum + 4 + chunk.length, 0));
    const view = new DataView(pack.buffer);
    let offset = 0;
    for (const chunk of chunks) {
      view.setUint32(offset, chunk.length);
      pack.set(chunk, offset + 4);
      offset += 4 + chunk.length;
    }
    const reply = await this.json<PackResponse>("POST", `/api/vaults/${vaultId}/blobs/pack`, pack.buffer, { vault: vaultId });
    return reply.chunks;
  }

  /** Declares the content `hash` to be these chunks, one after the other. */
  assemble(vaultId: string, hash: string, chunks: string[]): Promise<AssembleResponse> {
    return this.json("POST", `/api/vaults/${vaultId}/blobs/${hash}/assemble`, { chunks }, { vault: vaultId });
  }

  commit(vaultId: string, changes: ChangeRequest[]): Promise<CommitResponse> {
    return this.json("POST", `/api/vaults/${vaultId}/commit`, { changes }, { vault: vaultId });
  }

  history(vaultId: string, path: string): Promise<HistoryResponse> {
    return this.json("GET", `/api/vaults/${vaultId}/history?path=${encodeURIComponent(path)}`, undefined, { vault: vaultId });
  }
}
