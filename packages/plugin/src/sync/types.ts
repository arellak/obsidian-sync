/**
 * The sync engine talks to the outside world only through these interfaces.
 * The plugin implements them on top of Obsidian; the tests implement them in
 * memory and with `fetch`.
 */

export interface FileStat {
  /** Vault-relative path with forward slashes. */
  path: string;
  size: number;
  /** Milliseconds since the epoch. */
  mtime: number;
}

export interface LocalFs {
  /** Every file that should be considered for syncing. */
  list(): Promise<FileStat[]>;
  stat(path: string): Promise<FileStat | null>;
  read(path: string): Promise<ArrayBuffer>;
  /** Creates or replaces a file (and missing parent folders). Returns the resulting stat. */
  write(path: string, data: ArrayBuffer, mtime: number): Promise<FileStat>;
  remove(path: string): Promise<void>;
  /** True while the user is actively editing the file, so it should not be replaced right now. */
  isBusy?(path: string): boolean;
}

export interface StateStore {
  load(): Promise<unknown>;
  save(state: unknown): Promise<void>;
}

export interface HttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string | ArrayBuffer;
}

export interface HttpResponse {
  status: number;
  body: ArrayBuffer;
}

/** Performs one HTTP request. Must resolve for any HTTP status and reject only when the server is unreachable. */
export type HttpFn = (request: HttpRequest) => Promise<HttpResponse>;
