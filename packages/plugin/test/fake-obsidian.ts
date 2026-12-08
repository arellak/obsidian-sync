/**
 * A stand-in for the `obsidian` module, just big enough to run the plugin's
 * non-visual code in tests. It models the parts of Obsidian's behaviour the
 * plugin depends on:
 *
 *  - the Vault API only knows non-hidden files; dot-folders such as the
 *    settings folder are reachable through the adapter only
 *  - creating a file or folder fails when its parent folder is missing or the
 *    target already exists
 *  - vault changes emit create / modify / delete events
 *
 * Dialogs and the settings screen are inert stubs.
 */

const g = globalThis as Record<string, unknown>;
g.window ??= globalThis;
g.document ??= { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };

export const notices: string[] = [];

export class Notice {
  constructor(message: string) {
    notices.push(message);
  }
}

export const Platform = {
  isIosApp: false,
  isAndroidApp: false,
  isPhone: false,
  isMacOS: true,
  isWin: false,
  isLinux: false,
};

export async function requestUrl(params: {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  contentType?: string;
  body?: string | ArrayBuffer;
}): Promise<{ status: number; arrayBuffer: ArrayBuffer }> {
  const headers = { ...params.headers };
  if (params.contentType) headers["content-type"] = params.contentType;
  const response = await fetch(params.url, { method: params.method ?? "GET", headers, body: params.body });
  return { status: response.status, arrayBuffer: await response.arrayBuffer() };
}

export class TAbstractFile {
  path = "";
  name = "";
  parent: TFolder | null = null;
}

export class TFile extends TAbstractFile {
  stat = { size: 0, mtime: 0, ctime: 0 };
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
  isRoot(): boolean {
    return this.path === "/";
  }
}

interface Stored {
  data: ArrayBuffer;
  mtime: number;
}

function isHidden(path: string): boolean {
  return path.startsWith(".") || path.includes("/.");
}

function parentPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

class FakeAdapter {
  private readonly vault: FakeVault;
  constructor(vault: FakeVault) {
    this.vault = vault;
  }

  async exists(path: string): Promise<boolean> {
    return this.vault.disk.has(path) || this.vault.dirs.has(path);
  }

  async stat(path: string): Promise<{ type: "file" | "folder"; size: number; mtime: number; ctime: number } | null> {
    const file = this.vault.disk.get(path);
    if (file) return { type: "file", size: file.data.byteLength, mtime: file.mtime, ctime: file.mtime };
    return this.vault.dirs.has(path) ? { type: "folder", size: 0, mtime: 0, ctime: 0 } : null;
  }

  async list(dir: string): Promise<{ files: string[]; folders: string[] }> {
    if (!this.vault.dirs.has(dir)) throw new Error(`ENOENT: ${dir}`);
    const inDir = (path: string) => parentPath(path) === dir;
    return {
      files: [...this.vault.disk.keys()].filter(inDir),
      folders: [...this.vault.dirs].filter((d) => d !== dir && inDir(d)),
    };
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const file = this.vault.disk.get(path);
    if (!file) throw new Error(`ENOENT: ${path}`);
    return file.data.slice(0);
  }

  async read(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readBinary(path));
  }

  async writeBinary(path: string, data: ArrayBuffer, options?: { mtime?: number }): Promise<void> {
    const parent = parentPath(path);
    if (parent !== "" && !this.vault.dirs.has(parent)) throw new Error(`ENOENT: no such directory ${parent}`);
    this.vault.store(path, data, options?.mtime);
  }

  async write(path: string, data: string, options?: { mtime?: number }): Promise<void> {
    const bytes = new TextEncoder().encode(data);
    await this.writeBinary(path, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, options);
  }

  async mkdir(path: string): Promise<void> {
    const parent = parentPath(path);
    if (parent !== "" && !this.vault.dirs.has(parent)) throw new Error(`ENOENT: no such directory ${parent}`);
    this.vault.dirs.add(path);
  }

  async remove(path: string): Promise<void> {
    if (!this.vault.disk.has(path)) throw new Error(`ENOENT: ${path}`);
    this.vault.unstore(path);
  }

  async trashLocal(path: string): Promise<void> {
    await this.remove(path);
  }
}

export class FakeVault {
  readonly configDir = ".obsidian";
  /** Everything "on disk", hidden files included. */
  readonly disk = new Map<string, Stored>();
  readonly dirs = new Set<string>([".obsidian"]);
  readonly adapter = new FakeAdapter(this);
  readonly trashed: string[] = [];
  private readonly index = new Map<string, TFile>();
  private readonly folders = new Map<string, TFolder>();
  private readonly listeners = new Map<string, Array<(file: TAbstractFile) => void>>();
  private readonly root = Object.assign(new TFolder(), { path: "/", name: "" });
  private clock = 1_700_000_000_000;
  private readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  getName(): string {
    return this.name;
  }

  on(event: string, callback: (file: TAbstractFile) => void): { event: string } {
    const list = this.listeners.get(event) ?? [];
    list.push(callback);
    this.listeners.set(event, list);
    return { event };
  }

  private emit(event: string, file: TAbstractFile): void {
    for (const listener of this.listeners.get(event) ?? []) listener(file);
  }

  private folderFor(path: string): TFolder {
    if (path === "") return this.root;
    let folder = this.folders.get(path);
    if (!folder) {
      folder = Object.assign(new TFolder(), { path, name: path.slice(path.lastIndexOf("/") + 1) });
      folder.parent = this.folderFor(parentPath(path));
      folder.parent.children.push(folder);
      this.folders.set(path, folder);
    }
    return folder;
  }

  /** Writes to "disk" and keeps the Vault index in step, as Obsidian's file watcher would. */
  store(path: string, data: ArrayBuffer, mtime?: number): void {
    this.clock += 1000;
    const stored = { data: data.slice(0), mtime: mtime ?? this.clock };
    const existed = this.disk.has(path);
    this.disk.set(path, stored);
    if (isHidden(path)) return;
    let file = this.index.get(path);
    if (!file) {
      file = Object.assign(new TFile(), { path, name: path.slice(path.lastIndexOf("/") + 1) });
      file.parent = this.folderFor(parentPath(path));
      file.parent.children.push(file);
      this.index.set(path, file);
    }
    file.stat = { size: stored.data.byteLength, mtime: stored.mtime, ctime: stored.mtime };
    this.emit(existed ? "modify" : "create", file);
  }

  unstore(path: string): void {
    this.disk.delete(path);
    const file = this.index.get(path);
    if (!file) return;
    this.index.delete(path);
    if (file.parent) file.parent.children = file.parent.children.filter((child) => child !== file);
    this.emit("delete", file);
  }

  // ---- helpers for tests: what the user does in the app or on disk

  userWrite(path: string, text: string): void {
    let dir = parentPath(path);
    const missing: string[] = [];
    while (dir !== "" && !this.dirs.has(dir)) {
      missing.unshift(dir);
      dir = parentPath(dir);
    }
    for (const d of missing) {
      this.dirs.add(d);
      if (!isHidden(d)) this.folderFor(d);
    }
    const bytes = new TextEncoder().encode(text);
    this.store(path, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  }

  userDelete(path: string): void {
    this.unstore(path);
  }

  text(path: string): string | undefined {
    const file = this.disk.get(path);
    return file ? new TextDecoder().decode(file.data) : undefined;
  }

  paths(): string[] {
    return [...this.disk.keys()].sort();
  }

  // ---- the Vault API used by the plugin

  getFiles(): TFile[] {
    return [...this.index.values()];
  }

  getFileByPath(path: string): TFile | null {
    return this.index.get(path) ?? null;
  }

  getFolderByPath(path: string): TFolder | null {
    return this.folders.get(path) ?? null;
  }

  getAbstractFileByPath(path: string): TAbstractFile | null {
    return this.index.get(path) ?? this.folders.get(path) ?? null;
  }

  async readBinary(file: TFile): Promise<ArrayBuffer> {
    return this.adapter.readBinary(file.path);
  }

  async createBinary(path: string, data: ArrayBuffer, options?: { mtime?: number }): Promise<TFile> {
    if (this.disk.has(path)) throw new Error("File already exists.");
    const parent = parentPath(path);
    if (parent !== "" && !this.dirs.has(parent)) throw new Error(`ENOENT: no such directory ${parent}`);
    this.store(path, data, options?.mtime);
    return this.index.get(path)!;
  }

  async modifyBinary(file: TFile, data: ArrayBuffer, options?: { mtime?: number }): Promise<void> {
    if (!this.disk.has(file.path)) throw new Error(`ENOENT: ${file.path}`);
    this.store(file.path, data, options?.mtime);
  }

  async createFolder(path: string): Promise<TFolder> {
    if (this.dirs.has(path)) throw new Error("Folder already exists.");
    const parent = parentPath(path);
    if (parent !== "" && !this.dirs.has(parent)) throw new Error(`ENOENT: no such directory ${parent}`);
    this.dirs.add(path);
    return this.folderFor(path);
  }

  async delete(target: TAbstractFile): Promise<void> {
    if (target instanceof TFolder) {
      if (target.children.length > 0) throw new Error("Folder is not empty");
      this.dirs.delete(target.path);
      this.folders.delete(target.path);
      if (target.parent) target.parent.children = target.parent.children.filter((child) => child !== target);
      return;
    }
    this.unstore(target.path);
  }
}

class FakeElement {
  text = "";
  readonly classes = new Set<string>();
  readonly attributes = new Map<string, string>();
  addClass(name: string): void {
    this.classes.add(name);
  }
  toggleClass(name: string, on: boolean): void {
    if (on) this.classes.add(name);
    else this.classes.delete(name);
  }
  setText(text: string): void {
    this.text = text;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
}

export class FakeApp {
  readonly vault: FakeVault;
  readonly secrets = new Map<string, string>();
  readonly secretStorage = {
    setSecret: (id: string, secret: string) => {
      if (!/^[a-z0-9-]+$/.test(id)) throw new Error("invalid secret id");
      this.secrets.set(id, secret);
    },
    getSecret: (id: string) => this.secrets.get(id) ?? null,
    listSecrets: () => [...this.secrets.keys()],
  };
  readonly fileManager = {
    trashFile: async (file: TAbstractFile) => {
      this.vault.trashed.push(file.path);
      await this.vault.delete(file);
      return true;
    },
  };
  readonly workspace = {
    onLayoutReady: (callback: () => void) => callback(),
    on: (event: string) => ({ event }),
    getActiveFile: () => null,
  };

  constructor(vaultName: string) {
    this.vault = new FakeVault(vaultName);
  }
}

export class Plugin {
  app: FakeApp;
  manifest: { id: string; dir?: string };
  statusBar = new FakeElement();
  private readonly cleanups: Array<() => void> = [];

  constructor(app: FakeApp, manifest: { id: string; dir?: string }) {
    this.app = app;
    this.manifest = manifest;
  }

  addStatusBarItem(): FakeElement {
    return this.statusBar;
  }
  addRibbonIcon(): FakeElement {
    return new FakeElement();
  }
  addSettingTab(): void {}
  addCommand(): void {}
  registerEvent(): void {}
  registerDomEvent(): void {}
  register(cleanup: () => void): void {
    this.cleanups.push(cleanup);
  }

  private get dataPath(): string {
    return `${this.manifest.dir}/data.json`;
  }

  async loadData(): Promise<unknown> {
    const text = this.app.vault.text(this.dataPath);
    return text === undefined ? null : JSON.parse(text);
  }

  async saveData(data: unknown): Promise<void> {
    this.app.vault.userWrite(this.dataPath, JSON.stringify(data));
  }

  /** What Obsidian does when the plugin is disabled or the app closes. */
  unload(): void {
    (this as unknown as { onunload(): void }).onunload();
    for (const cleanup of this.cleanups) cleanup();
  }
}

export class Modal {
  app: unknown;
  contentEl = {};
  constructor(app: unknown) {
    this.app = app;
  }
  open(): void {}
  close(): void {}
  setTitle(): this {
    return this;
  }
}

export class PluginSettingTab {
  app: unknown;
  containerEl = {};
  constructor(app: unknown) {
    this.app = app;
  }
}

export class Setting {}
