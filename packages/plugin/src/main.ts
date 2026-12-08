import { Notice, Plugin, TFile, type SecretStorage, type TAbstractFile } from "obsidian";
import { DetailsModal, HistoryModal, LoginModal, MassDeleteModal, type LoginInput } from "./modals.ts";
import { FileStateStore, ObsidianFs, isHiddenPath } from "./obsidian-fs.ts";
import { obsidianHttp } from "./obsidian-http.ts";
import { VaultSyncSettingTab } from "./settings-tab.ts";
import { DEFAULT_DATA, formatTime, type PluginData } from "./settings.ts";
import { ApiClient, ApiError, NetworkError, eventsUrl, normalizeServerUrl } from "./sync/api.ts";
import { SyncAbortedError, SyncEngine, type SyncOptions, type SyncResult } from "./sync/engine.ts";
import { createIgnore, parseIgnorePatterns } from "./sync/ignore.ts";
import { LiveConnection } from "./sync/live.ts";

/** Wait this long after a local change before syncing, so a burst of saves becomes one sync. */
const LOCAL_CHANGE_DELAY_MS = 3_000;
/** ...but never postpone longer than this while changes keep coming. */
const LOCAL_CHANGE_MAX_WAIT_MS = 30_000;
const REMOTE_CHANGE_DELAY_MS = 500;
const RETRY_BASE_MS = 15_000;
const RETRY_MAX_MS = 5 * 60_000;

export type SyncStatus =
  | { kind: "setup" }
  | { kind: "idle" }
  | { kind: "paused" }
  | { kind: "syncing"; detail: string }
  | { kind: "offline"; message: string }
  | { kind: "error"; message: string };

export default class VaultSyncPlugin extends Plugin {
  data: PluginData = { ...DEFAULT_DATA };
  api!: ApiClient;
  fs!: ObsidianFs;
  status: SyncStatus = { kind: "setup" };
  lastResult: SyncResult | null = null;
  lastSyncAt: number | null = null;
  /** Lets the settings screen refresh when the status changes. */
  onStatusChange: (() => void) | null = null;

  private store!: FileStateStore;
  private live!: LiveConnection;
  private engine: SyncEngine | null = null;
  private ignore: (path: string) => boolean = () => false;
  private token: string | null = null;
  private statusBarEl: HTMLElement | null = null;
  private started = false;
  private running = false;
  private rerun = false;
  private failures = 0;
  private timer: number | null = null;
  private timerDueAt = 0;
  private timerIsLocal = false;
  private firstLocalChangeAt: number | null = null;
  private intervalId: number | null = null;
  private massDeletePrompted = false;

  override async onload(): Promise<void> {
    this.data = { ...DEFAULT_DATA, ...((await this.loadData()) as Partial<PluginData> | null) };
    this.token = this.readToken();

    this.api = new ApiClient(obsidianHttp, () => this.data.serverUrl, () => this.token);
    this.fs = new ObsidianFs(this.app, {
      syncConfigDir: () => this.data.syncConfigDir,
      isIgnored: (path) => this.ignore(path),
    });
    this.store = new FileStateStore(this.app, `${this.pluginDir}/sync-state.json`);
    this.live = new LiveConnection({
      url: () => (this.isReady ? eventsUrl(this.data.serverUrl, this.data.vaultId) : null),
      token: () => this.token,
      onChange: (event) => {
        // Our own commits are announced too; they need no reaction.
        if (event.reconnected || event.deviceId !== this.data.deviceId) this.requestSync(REMOTE_CHANGE_DELAY_MS);
      },
    });

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass("vault-sync-status");
    this.registerDomEvent(this.statusBarEl, "click", () => new DetailsModal(this.app, this).open());
    this.addRibbonIcon("refresh-cw", "Sync vault now", () => void this.runSync({ manual: true }));
    this.addSettingTab(new VaultSyncSettingTab(this.app, this));

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => void this.runSync({ manual: true }),
    });
    this.addCommand({
      id: "show-status",
      name: "Show sync status",
      callback: () => new DetailsModal(this.app, this).open(),
    });
    this.addCommand({
      id: "file-history",
      name: "Show version history of the current file",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isReady) return false;
        if (!checking) new HistoryModal(this.app, this, file.path).open();
        return true;
      },
    });

    this.renderStatus();
    // The vault's file list is empty until the layout is ready. Syncing before
    // that would make every file look deleted.
    this.app.workspace.onLayoutReady(() => this.start());
  }

  override onunload(): void {
    this.started = false;
    this.clearTimer();
    this.engine?.abort();
    this.live?.stop();
  }

  private start(): void {
    this.started = true;
    const { vault } = this.app;
    this.registerEvent(vault.on("create", (file) => this.onLocalChange(file, "write")));
    this.registerEvent(vault.on("modify", (file) => this.onLocalChange(file, "write")));
    this.registerEvent(vault.on("delete", (file) => this.onLocalChange(file, "delete")));
    this.registerEvent(vault.on("rename", (file) => this.onLocalChange(file, "rename")));
    this.registerEvent(
      this.app.workspace.on("editor-change", (_editor, info) => {
        if (info.file) this.fs.noteEdit(info.file.path);
      }),
    );
    this.registerDomEvent(window, "online", () => this.onResume());
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") this.onResume();
    });
    this.register(() => {
      if (this.intervalId !== null) window.clearInterval(this.intervalId);
    });
    this.reconfigure();
    if (this.isReady) void this.refreshServerInfo();
  }

  // ---------------------------------------------------------------- settings

  get pluginDir(): string {
    return this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
  }

  get isSignedIn(): boolean {
    return this.token !== null && this.data.serverUrl !== "";
  }

  /** Signed in and linked to a vault on the server. */
  get isReady(): boolean {
    return this.isSignedIn && this.data.vaultId !== "";
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.data);
  }

  /** Call after changing anything in `data` that affects syncing. */
  async applySettings(): Promise<void> {
    await this.saveSettings();
    this.reconfigure();
  }

  private reconfigure(): void {
    if (!this.started) return;
    this.engine?.abort();
    this.engine = null;
    this.ignore = this.buildIgnore();

    if (this.intervalId !== null) window.clearInterval(this.intervalId);
    this.intervalId = null;

    if (!this.isReady) {
      this.live.stop();
      this.clearTimer();
      this.setStatus({ kind: "setup" });
      return;
    }

    this.engine = new SyncEngine({
      api: this.api,
      fs: this.fs,
      store: this.store,
      vaultId: this.data.vaultId,
      deviceName: this.data.deviceName,
      isIgnored: (path) => this.ignore(path),
      maxFileSize: this.data.maxFileSize,
      mergeText: this.data.mergeConflicts,
      onProgress: (progress) => {
        if (!this.running) return;
        const detail =
          progress.phase === "checking"
            ? "checking"
            : progress.phase === "scanning"
              ? `scanning ${progress.done}/${progress.total}`
              : `${progress.done}/${progress.total}`;
        this.setStatus({ kind: "syncing", detail });
      },
    });

    if (!this.data.autoSync) {
      this.live.stop();
      this.clearTimer();
      if (!this.running) this.setStatus({ kind: "paused" });
      return;
    }
    const minutes = Math.max(1, this.data.intervalMinutes);
    this.intervalId = window.setInterval(() => this.requestSync(0), minutes * 60_000);
    this.live.restart();
    if (!this.running) this.setStatus({ kind: "idle" });
    this.requestSync(1_000);
  }

  private buildIgnore(): (path: string) => boolean {
    const configDir = this.app.vault.configDir;
    const ownDir = `${this.pluginDir}/`;
    const user = createIgnore(parseIgnorePatterns(this.data.ignorePatterns));
    // Per-device layout and caches, and things that only bloat plugin folders.
    const noise = createIgnore([
      `/${configDir}/workspace*.json`,
      `/${configDir}/cache/`,
      ".git/",
      "node_modules/",
      ".DS_Store",
    ]);
    return (path) => {
      if (isHiddenPath(path)) {
        // Hidden files only sync as part of the settings folder, and only if enabled.
        if (!this.data.syncConfigDir) return true;
        if (!path.startsWith(`${configDir}/`)) return true;
        // This plugin's own folder holds this device's identity and sync state.
        if (path.startsWith(ownDir) || noise(path)) return true;
      }
      return user(path);
    };
  }

  // ------------------------------------------------------------------ account

  private get secrets(): SecretStorage | null {
    const storage = (this.app as { secretStorage?: SecretStorage }).secretStorage;
    return storage && typeof storage.setSecret === "function" && typeof storage.getSecret === "function" ? storage : null;
  }

  private readToken(): string | null {
    if (this.data.tokenSecretId && this.secrets) {
      try {
        const secret = this.secrets.getSecret(this.data.tokenSecretId);
        if (secret) return secret;
      } catch {
        // Fall through to the fallback.
      }
    }
    return this.data.tokenFallback || null;
  }

  private async storeToken(token: string | null): Promise<void> {
    this.token = token;
    let stored = false;
    if (this.secrets) {
      try {
        if (!this.data.tokenSecretId) {
          const random = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, "0"));
          this.data.tokenSecretId = `vault-sync-token-${random.join("")}`;
        }
        this.secrets.setSecret(this.data.tokenSecretId, token ?? "");
        stored = true;
      } catch (err) {
        console.warn("Vault Sync: secret storage unavailable, keeping the token in plugin data", err);
      }
    }
    this.data.tokenFallback = stored ? "" : (token ?? "");
    await this.saveSettings();
  }

  /** Verifies the server, signs in (or creates the account) and remembers the device token. */
  async signIn(input: LoginInput): Promise<void> {
    const serverUrl = normalizeServerUrl(input.serverUrl);
    if (!serverUrl) throw new Error("Enter the address of your sync server");
    const probe = new ApiClient(obsidianHttp, () => serverUrl, () => null);
    const info = await probe.info();
    const session = input.createAccount
      ? await probe.register(input.username, input.password, input.deviceName, input.inviteCode)
      : await probe.login(input.username, input.password, input.deviceName);

    const sameAccount = this.data.serverUrl === serverUrl && this.data.username.toLowerCase() === session.user.username.toLowerCase();
    if (!sameAccount) {
      this.data.vaultId = "";
      this.data.vaultName = "";
    }
    this.data.serverUrl = serverUrl;
    this.data.username = session.user.username;
    this.data.deviceId = session.device.id;
    this.data.deviceName = session.device.name;
    this.data.maxFileSize = info.maxFileSize;
    this.failures = 0;
    await this.storeToken(session.token);
    this.reconfigure();
  }

  async signOut(): Promise<void> {
    this.engine?.abort();
    try {
      await this.api.logout();
    } catch {
      // Offline or already revoked; the local token is dropped either way.
    }
    await this.storeToken(null);
    this.reconfigure();
  }

  /** Connects this local vault to a vault on the server. */
  async linkVault(vaultId: string, vaultName: string): Promise<void> {
    if (vaultId !== this.data.vaultId) await this.store.clear();
    this.data.vaultId = vaultId;
    this.data.vaultName = vaultName;
    this.massDeletePrompted = false;
    await this.applySettings();
  }

  private async refreshServerInfo(): Promise<void> {
    try {
      const info = await this.api.info();
      if (info.maxFileSize !== this.data.maxFileSize) {
        this.data.maxFileSize = info.maxFileSize;
        await this.applySettings();
      }
    } catch {
      // Not reachable right now; the stored limit stays in effect.
    }
  }

  private async handleSignedOut(): Promise<void> {
    await this.storeToken(null);
    this.reconfigure();
    new Notice("Vault Sync: this device was signed out. Sign in again in the plugin settings.", 15_000);
  }

  // ------------------------------------------------------------------ syncing

  private onLocalChange(file: TAbstractFile, kind: "write" | "delete" | "rename"): void {
    if (!this.data.autoSync || !this.engine) return;
    if (file instanceof TFile) {
      if (this.ignore(file.path)) return;
      // Files the sync just wrote or removed fire events too; those are not news.
      if (kind !== "rename" && this.fs.isOwnChange(file.path, kind === "delete" ? null : file.stat)) return;
    } else if (kind === "write") {
      return; // A new, still empty folder: nothing to sync.
    }
    const now = Date.now();
    this.firstLocalChangeAt ??= now;
    const latest = this.firstLocalChangeAt + LOCAL_CHANGE_MAX_WAIT_MS;
    this.requestSync(Math.max(0, Math.min(LOCAL_CHANGE_DELAY_MS, latest - now)), true);
  }

  private onResume(): void {
    if (!this.data.autoSync || !this.isReady) return;
    if (!this.live.isConnected) this.live.restart();
    this.requestSync(REMOTE_CHANGE_DELAY_MS);
  }

  /**
   * Schedules a sync. The earliest request wins, except that a new local
   * change may push back a sync that is only pending because of earlier
   * local changes (so typing does not cause a sync per save).
   */
  requestSync(delayMs: number, localChange = false): void {
    if (!this.started || !this.engine) return;
    const dueAt = Date.now() + delayMs;
    if (this.timer !== null) {
      const postpone = localChange && this.timerIsLocal;
      if (!postpone && this.timerDueAt <= dueAt) return;
      window.clearTimeout(this.timer);
    }
    this.timerDueAt = dueAt;
    this.timerIsLocal = localChange;
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.runSync();
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  async runSync(options: { manual?: boolean; massDelete?: SyncOptions["massDelete"] } = {}): Promise<void> {
    const { manual = false, massDelete } = options;
    if (!this.started) return;
    if (!this.engine) {
      if (manual) new Notice("Vault Sync is not set up yet. Open the plugin settings to sign in.");
      return;
    }
    if (this.running) {
      this.rerun = true;
      if (manual) new Notice("A sync is already running.");
      return;
    }

    const engine = this.engine;
    this.running = true;
    this.firstLocalChangeAt = null;
    this.setStatus({ kind: "syncing", detail: "checking" });
    try {
      const result = await engine.sync({ massDelete });
      this.failures = 0;
      this.lastResult = result;
      this.lastSyncAt = Date.now();
      this.setStatus(this.data.autoSync ? { kind: "idle" } : { kind: "paused" });
      this.afterSync(result, manual);
    } catch (err) {
      await this.onSyncFailure(err, manual);
    } finally {
      this.running = false;
      if (this.rerun) {
        this.rerun = false;
        this.requestSync(1_000);
      }
    }
  }

  private afterSync(result: SyncResult, manual: boolean): void {
    for (const conflict of result.conflicts) {
      new Notice(
        `Vault Sync: "${conflict.path}" was changed on two devices. Your version was saved as "${conflict.copy}".`,
        20_000,
      );
    }
    if (result.blockedDeletes.length > 0 && (manual || !this.massDeletePrompted)) {
      this.massDeletePrompted = true;
      new MassDeleteModal(this.app, result.blockedDeletes, (choice) => {
        this.massDeletePrompted = false;
        void this.runSync({ manual: true, massDelete: choice });
      }).open();
    }
    if (result.blockedDeletes.length === 0) this.massDeletePrompted = false;

    if (manual) new Notice(`Vault Sync: ${summarize(result)}`);
    if (this.data.autoSync && (result.incomplete || result.deferred.length > 0)) this.requestSync(10_000);
  }

  private async onSyncFailure(err: unknown, manual: boolean): Promise<void> {
    if (err instanceof SyncAbortedError) {
      if (this.isReady) this.setStatus(this.data.autoSync ? { kind: "idle" } : { kind: "paused" });
      return;
    }
    if (err instanceof ApiError && err.isUnauthorized) {
      await this.handleSignedOut();
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof NetworkError) {
      this.setStatus({ kind: "offline", message });
      if (manual) new Notice(`Vault Sync: cannot reach the server (${message}).`);
    } else {
      this.setStatus({ kind: "error", message });
      console.error("Vault Sync: sync failed", err);
      if (manual || this.failures === 0) new Notice(`Vault Sync failed: ${message}`, 10_000);
    }
    this.failures += 1;
    if (this.data.autoSync) {
      this.requestSync(Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (this.failures - 1)));
    }
  }

  // ------------------------------------------------------------------- status

  private setStatus(status: SyncStatus): void {
    this.status = status;
    this.renderStatus();
    this.onStatusChange?.();
  }

  /** One line describing the current state, for the status bar tooltip and the status dialog. */
  describeStatus(): string {
    const status = this.status;
    switch (status.kind) {
      case "setup":
        return this.isSignedIn ? "Choose a vault in the plugin settings" : "Not signed in";
      case "syncing":
        return `Syncing (${status.detail})`;
      case "offline":
        return `Server not reachable: ${status.message}`;
      case "error":
        return `Last sync failed: ${status.message}`;
      case "paused":
      case "idle": {
        const prefix = status.kind === "paused" ? "Automatic sync is off. " : "";
        if (!this.lastSyncAt || !this.lastResult) return `${prefix}Not synced yet in this session`;
        return `${prefix}Last synced ${formatTime(this.lastSyncAt)}: ${summarize(this.lastResult)}`;
      }
    }
  }

  private renderStatus(): void {
    if (!this.statusBarEl) return;
    const issues = this.lastResult ? this.lastResult.errors.length + this.lastResult.skipped.length : 0;
    let text: string;
    switch (this.status.kind) {
      case "setup":
        text = "Sync: not set up";
        break;
      case "syncing":
        text = `Sync: ${this.status.detail}`;
        break;
      case "offline":
        text = "Sync: offline";
        break;
      case "error":
        text = "Sync: error";
        break;
      case "paused":
        text = "Sync: paused";
        break;
      case "idle":
        text = issues > 0 ? `Sync: ${issues} issue${issues === 1 ? "" : "s"}` : "Sync: up to date";
        break;
    }
    this.statusBarEl.setText(text);
    this.statusBarEl.setAttribute("aria-label", this.describeStatus());
    this.statusBarEl.toggleClass("vault-sync-problem", this.status.kind === "error" || this.status.kind === "offline" || issues > 0);
  }
}

export function summarize(result: SyncResult): string {
  const parts: string[] = [];
  const add = (count: number, label: string) => {
    if (count > 0) parts.push(`${count} ${label}`);
  };
  add(result.uploaded, "uploaded");
  add(result.downloaded, "downloaded");
  add(result.deletedRemote, "deleted on server");
  add(result.deletedLocal, "deleted here");
  add(result.merged, "merged");
  add(result.conflicts.length, result.conflicts.length === 1 ? "conflict" : "conflicts");
  add(result.errors.length, result.errors.length === 1 ? "error" : "errors");
  add(result.skipped.length, "skipped");
  add(result.blockedDeletes.length, "deletions awaiting confirmation");
  return parts.length > 0 ? parts.join(", ") : "everything is up to date";
}
