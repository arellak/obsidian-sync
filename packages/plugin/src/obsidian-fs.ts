import { TFile, type App } from "obsidian";
import type { FileStat, LocalFs, StateStore } from "./sync/types.ts";

/** How long after a keystroke a note counts as "being edited". Obsidian saves about two seconds after typing stops. */
const EDIT_QUIET_MS = 5_000;
/** How long the sync remembers what it wrote to a path, to recognise the vault events it caused itself. */
const OWN_CHANGE_MS = 10_000;

/** What the sync itself last did to a path. */
type OwnChange =
  | { state: "busy"; until: number }
  | { state: "written"; size: number; mtime: number; until: number }
  | { state: "removed"; until: number };

export function isHiddenPath(path: string): boolean {
  return path.startsWith(".") || path.includes("/.");
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

export interface ObsidianFsOptions {
  /** Whether the settings folder (themes, plugins, hotkeys, ...) takes part in syncing. */
  syncConfigDir: () => boolean;
  isIgnored: (path: string) => boolean;
}

/**
 * The vault as the sync engine sees it.
 *
 * Normal files go through Obsidian's Vault API, so the file explorer, open
 * editors and the link index stay consistent and deletions honour the user's
 * trash setting. The settings folder is invisible to that API and is handled
 * through the low-level adapter instead.
 */
export class ObsidianFs implements LocalFs {
  private readonly app: App;
  private readonly options: ObsidianFsOptions;
  private readonly lastEdit = new Map<string, number>();
  private readonly ownChanges = new Map<string, OwnChange>();
  /** Canonical (NFC) path -> path as stored on disk, for the rare file whose name is not NFC-normalized. */
  private aliases = new Map<string, string>();

  constructor(app: App, options: ObsidianFsOptions) {
    this.app = app;
    this.options = options;
  }

  /** Records a keystroke in a note. */
  noteEdit(path: string): void {
    this.lastEdit.set(path, Date.now());
  }

  /**
   * True when a vault event was caused by the sync itself rather than the user.
   * Pass the file's stat for create/modify events and null for delete events.
   * The check is exact: if the user edits or deletes a file right after the
   * sync wrote it, the stat no longer matches and the event counts as theirs.
   */
  isOwnChange(path: string, stat: { size: number; mtime: number } | null): boolean {
    const own = this.ownChanges.get(path);
    if (!own || own.until <= Date.now()) return false;
    if (own.state === "busy") return true;
    if (stat === null) return own.state === "removed";
    return own.state === "written" && own.size === stat.size && own.mtime === Math.round(stat.mtime);
  }

  isBusy(path: string): boolean {
    const edited = this.lastEdit.get(this.real(path));
    return edited !== undefined && Date.now() - edited < EDIT_QUIET_MS;
  }

  async list(): Promise<FileStat[]> {
    const out: FileStat[] = [];
    const aliases = new Map<string, string>();
    const add = (path: string, size: number, mtime: number) => {
      const canonical = path.normalize("NFC");
      if (canonical !== path) aliases.set(canonical, path);
      out.push({ path: canonical, size, mtime: Math.round(mtime) });
    };

    for (const file of this.app.vault.getFiles()) {
      add(file.path, file.stat.size, file.stat.mtime);
    }
    if (this.options.syncConfigDir()) {
      await this.walkHidden(this.app.vault.configDir, add);
    }
    this.aliases = aliases;
    this.prune();
    return out;
  }

  private async walkHidden(dir: string, add: (path: string, size: number, mtime: number) => void): Promise<void> {
    const adapter = this.app.vault.adapter;
    let listed;
    try {
      listed = await adapter.list(dir);
    } catch {
      return; // The folder does not exist (yet).
    }
    for (const path of listed.files) {
      if (this.options.isIgnored(path)) continue;
      const stat = await adapter.stat(path);
      if (stat?.type === "file") add(path, stat.size, stat.mtime);
    }
    for (const folder of listed.folders) {
      // Skip ignored folders without descending; plugin folders can be large.
      if (this.options.isIgnored(`${folder}/`)) continue;
      await this.walkHidden(folder, add);
    }
  }

  async stat(path: string): Promise<FileStat | null> {
    const real = this.real(path);
    if (!isHiddenPath(real)) {
      const file = this.app.vault.getFileByPath(real);
      if (file) return { path, size: file.stat.size, mtime: Math.round(file.stat.mtime) };
    }
    const stat = await this.app.vault.adapter.stat(real);
    return stat?.type === "file" ? { path, size: stat.size, mtime: Math.round(stat.mtime) } : null;
  }

  async read(path: string): Promise<ArrayBuffer> {
    const real = this.real(path);
    if (!isHiddenPath(real)) {
      const file = this.app.vault.getFileByPath(real);
      if (file) return this.app.vault.readBinary(file);
    }
    return this.app.vault.adapter.readBinary(real);
  }

  async write(path: string, data: ArrayBuffer, mtime: number): Promise<FileStat> {
    const real = this.real(path);
    const until = Date.now() + OWN_CHANGE_MS;
    this.ownChanges.set(real, { state: "busy", until });
    try {
      await this.writeFile(real, data, mtime);
      const stat = await this.stat(path);
      if (!stat) throw new Error("file is missing after writing it");
      this.ownChanges.set(real, { state: "written", size: stat.size, mtime: stat.mtime, until });
      return stat;
    } catch (err) {
      this.ownChanges.delete(real);
      throw err;
    }
  }

  private async writeFile(real: string, data: ArrayBuffer, mtime: number): Promise<void> {
    const { vault } = this.app;
    if (isHiddenPath(real)) {
      await this.mkdirHidden(parentOf(real));
      await vault.adapter.writeBinary(real, data, { mtime });
    } else {
      const existing = vault.getAbstractFileByPath(real);
      if (existing instanceof TFile) {
        await vault.modifyBinary(existing, data, { mtime });
      } else if (existing) {
        throw new Error("a folder with the same name is in the way");
      } else {
        await this.ensureFolder(parentOf(real));
        try {
          await vault.createBinary(real, data, { mtime });
        } catch (err) {
          // The file is on disk but Obsidian has not indexed it yet.
          if (!(await vault.adapter.exists(real))) throw err;
          await vault.adapter.writeBinary(real, data, { mtime });
        }
      }
    }
  }

  async remove(path: string): Promise<void> {
    const real = this.real(path);
    const until = Date.now() + OWN_CHANGE_MS;
    this.ownChanges.set(real, { state: "busy", until });
    try {
      await this.removeFile(real);
      this.ownChanges.set(real, { state: "removed", until });
    } catch (err) {
      this.ownChanges.delete(real);
      throw err;
    }
  }

  private async removeFile(real: string): Promise<void> {
    const { vault } = this.app;
    if (isHiddenPath(real)) {
      if (await vault.adapter.exists(real)) await vault.adapter.remove(real);
      return;
    }
    const file = vault.getFileByPath(real);
    if (!file) {
      if (await vault.adapter.exists(real)) await vault.adapter.trashLocal(real);
      return;
    }
    let folder = file.parent;
    // Goes to the system trash, Obsidian's .trash folder, or is deleted for
    // good, according to the user's "Deleted files" setting.
    await this.app.fileManager.trashFile(file);

    // Folders are not synced as such; remove the ones this deletion emptied so
    // a moved folder does not leave an empty shell behind.
    while (folder && !folder.isRoot() && folder.children.length === 0) {
      const parent = folder.parent;
      try {
        await vault.delete(folder);
      } catch {
        break;
      }
      folder = parent;
    }
  }

  private real(path: string): string {
    return this.aliases.get(path) ?? path;
  }

  private prune(): void {
    const now = Date.now();
    for (const [path, own] of this.ownChanges) if (own.until <= now) this.ownChanges.delete(path);
    for (const [path, at] of this.lastEdit) if (now - at > EDIT_QUIET_MS) this.lastEdit.delete(path);
  }

  private async ensureFolder(folder: string): Promise<void> {
    if (folder === "") return;
    const { vault } = this.app;
    let current = "";
    for (const segment of folder.split("/")) {
      current = current === "" ? segment : `${current}/${segment}`;
      if (vault.getFolderByPath(current)) continue;
      try {
        await vault.createFolder(current);
      } catch (err) {
        // Several downloads may create the same folder at once.
        if (!vault.getFolderByPath(current) && !(await vault.adapter.exists(current))) throw err;
      }
    }
  }

  private async mkdirHidden(folder: string): Promise<void> {
    if (folder === "") return;
    const { adapter } = this.app.vault;
    let current = "";
    for (const segment of folder.split("/")) {
      current = current === "" ? segment : `${current}/${segment}`;
      if (await adapter.exists(current)) continue;
      try {
        await adapter.mkdir(current);
      } catch (err) {
        if (!(await adapter.exists(current))) throw err;
      }
    }
  }
}

/**
 * Keeps the sync state in a file inside the plugin's own folder. That folder
 * is never synced, so every device has its own state.
 */
export class FileStateStore implements StateStore {
  private readonly app: App;
  private readonly path: string;
  private lastWritten: string | null = null;

  constructor(app: App, path: string) {
    this.app = app;
    this.path = path;
  }

  async load(): Promise<unknown> {
    const { adapter } = this.app.vault;
    try {
      if (!(await adapter.exists(this.path))) return null;
      const text = await adapter.read(this.path);
      this.lastWritten = text;
      return JSON.parse(text);
    } catch {
      return null; // Unreadable state is the same as none: everything is compared by content again.
    }
  }

  async save(state: unknown): Promise<void> {
    const text = JSON.stringify(state);
    if (text === this.lastWritten) return;
    await this.app.vault.adapter.write(this.path, text);
    this.lastWritten = text;
  }

  async clear(): Promise<void> {
    this.lastWritten = null;
    const { adapter } = this.app.vault;
    if (await adapter.exists(this.path)) await adapter.remove(this.path);
  }
}
