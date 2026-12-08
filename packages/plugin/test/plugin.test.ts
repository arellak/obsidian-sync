import { afterEach, beforeEach, describe, expect, it } from "vitest";
import VaultSyncPlugin from "../src/main.ts";
import { FakeApp, notices } from "./fake-obsidian.ts";
import { INVITE, PASSWORD, startServer, type TestServer } from "./helpers.ts";

/**
 * Runs the real plugin class (lifecycle, sign-in, token storage, ignore
 * rules, Obsidian file access, automatic triggers) against a simulated
 * Obsidian app and a real server.
 */

const PLUGIN_ID = "selfhosted-vault-sync";
const PLUGIN_DIR = `.obsidian/plugins/${PLUGIN_ID}`;

let server: TestServer;
const plugins: VaultSyncPlugin[] = [];

beforeEach(async () => {
  server = await startServer();
  notices.length = 0;
});
afterEach(async () => {
  for (const plugin of plugins.splice(0)) (plugin as unknown as { unload(): void }).unload();
  await server.close();
});

interface Installed {
  app: FakeApp;
  plugin: VaultSyncPlugin;
}

async function install(vaultName: string, app = new FakeApp(vaultName)): Promise<Installed> {
  const plugin = new VaultSyncPlugin(app as never, { id: PLUGIN_ID, dir: PLUGIN_DIR } as never);
  plugins.push(plugin);
  await plugin.onload();
  return { app, plugin };
}

async function signIn(plugin: VaultSyncPlugin, deviceName: string, createAccount = false): Promise<void> {
  await plugin.signIn({
    serverUrl: server.url.replace("http://", "HTTP://") + "/",
    username: "alice",
    password: PASSWORD,
    deviceName,
    createAccount,
    inviteCode: INVITE,
  });
}

/** Sets up two devices signed in to the same account and vault, with automatic sync off. */
async function pair(): Promise<{ laptop: Installed; phone: Installed }> {
  const laptop = await install("Notes");
  laptop.plugin.data.autoSync = false;
  await signIn(laptop.plugin, "laptop", true);
  const vault = await laptop.plugin.api.createVault("Notes");
  await laptop.plugin.linkVault(vault.id, vault.name);

  const phone = await install("Notes");
  phone.plugin.data.autoSync = false;
  await signIn(phone.plugin, "phone");
  await phone.plugin.linkVault(vault.id, vault.name);
  return { laptop, phone };
}

async function until(condition: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function visible(app: FakeApp): string[] {
  return app.vault.paths().filter((path) => !path.startsWith("."));
}

describe("plugin", () => {
  it("starts unconfigured and explains what is missing", async () => {
    const { plugin } = await install("Notes");
    expect(plugin.isSignedIn).toBe(false);
    expect(plugin.status).toEqual({ kind: "setup" });
    expect(plugin.describeStatus()).toBe("Not signed in");
    await plugin.runSync({ manual: true });
    expect(notices.at(-1)).toContain("not set up");
  });

  it("refuses to sign in to something that is not a sync server", async () => {
    const { plugin } = await install("Notes");
    await expect(
      plugin.signIn({ serverUrl: `${server.url}/api/nope`, username: "alice", password: PASSWORD, deviceName: "x", createAccount: false, inviteCode: "" }),
    ).rejects.toThrow();
    await expect(
      plugin.signIn({ serverUrl: server.url, username: "alice", password: "wrong password", deviceName: "x", createAccount: false, inviteCode: "" }),
    ).rejects.toThrow("Wrong username or password");
    expect(plugin.isSignedIn).toBe(false);
  });

  it("keeps the device token out of the vault", async () => {
    const { app, plugin } = await install("Notes");
    await signIn(plugin, "laptop", true);
    expect(plugin.isSignedIn).toBe(true);
    expect(plugin.data.serverUrl).toBe(server.url);
    expect(plugin.describeStatus()).toContain("Choose a vault");

    const [token] = [...app.secrets.values()];
    expect(token).toMatch(/^vs_/);
    for (const path of app.vault.paths()) {
      expect(app.vault.text(path)).not.toContain(token);
      expect(app.vault.text(path)).not.toContain(PASSWORD);
    }
  });

  it("stays signed in across restarts", async () => {
    const first = await install("Notes");
    first.plugin.data.autoSync = false;
    await signIn(first.plugin, "laptop", true);
    const vault = await first.plugin.api.createVault("Notes");
    await first.plugin.linkVault(vault.id, vault.name);
    first.app.vault.userWrite("a.md", "a");
    await first.plugin.runSync();
    (first.plugin as unknown as { unload(): void }).unload();

    const second = await install("Notes", first.app);
    expect(second.plugin.isReady).toBe(true);
    first.app.vault.userWrite("b.md", "b");
    await second.plugin.runSync();
    expect(second.plugin.lastResult).toMatchObject({ uploaded: 1, downloaded: 0, errors: [] });
  });

  it("syncs notes between two devices through the Obsidian file API", async () => {
    const { laptop, phone } = await pair();
    laptop.app.vault.userWrite("Welcome.md", "# Welcome");
    laptop.app.vault.userWrite("Projects/2026/Plan.md", "the plan");
    laptop.app.vault.userWrite("Projects/2026/Budget.md", "numbers");

    await laptop.plugin.runSync();
    expect(laptop.plugin.lastResult).toMatchObject({ uploaded: 3, errors: [], skipped: [] });
    expect(laptop.plugin.status).toEqual({ kind: "paused" });

    await phone.plugin.runSync();
    expect(phone.plugin.lastResult).toMatchObject({ downloaded: 3, errors: [] });
    expect(visible(phone.app)).toEqual(["Projects/2026/Budget.md", "Projects/2026/Plan.md", "Welcome.md"]);
    expect(phone.app.vault.text("Projects/2026/Plan.md")).toBe("the plan");
    // The files are known to Obsidian itself, not just present on disk.
    expect(phone.app.vault.getFileByPath("Projects/2026/Plan.md")).not.toBeNull();

    // A second run finds nothing to do and re-reads nothing.
    await phone.plugin.runSync();
    expect(phone.plugin.lastResult).toMatchObject({ uploaded: 0, downloaded: 0 });

    phone.app.vault.userWrite("Welcome.md", "# Welcome\n\nedited on the phone");
    await phone.plugin.runSync();
    await laptop.plugin.runSync();
    expect(laptop.app.vault.text("Welcome.md")).toBe("# Welcome\n\nedited on the phone");
  });

  it("sends remote deletions to the trash and tidies emptied folders", async () => {
    const { laptop, phone } = await pair();
    laptop.app.vault.userWrite("Projects/2026/Plan.md", "the plan");
    laptop.app.vault.userWrite("keep.md", "keep");
    await laptop.plugin.runSync();
    await phone.plugin.runSync();

    laptop.app.vault.userDelete("Projects/2026/Plan.md");
    await laptop.plugin.runSync();
    await phone.plugin.runSync();

    expect(phone.app.vault.trashed).toEqual(["Projects/2026/Plan.md"]);
    expect(visible(phone.app)).toEqual(["keep.md"]);
    expect(phone.app.vault.getFolderByPath("Projects/2026")).toBeNull();
    expect(phone.app.vault.getFolderByPath("Projects")).toBeNull();
  });

  it("leaves the settings folder alone unless asked to sync it", async () => {
    const { laptop, phone } = await pair();
    laptop.app.vault.userWrite("note.md", "note");
    laptop.app.vault.userWrite(".obsidian/app.json", '{"theme":"dark"}');
    await laptop.plugin.runSync();
    await phone.plugin.runSync();
    expect(phone.app.vault.text(".obsidian/app.json")).toBeUndefined();
    expect(laptop.plugin.lastResult).toMatchObject({ uploaded: 1 });
  });

  it("syncs settings and plugins when enabled, but never device-specific files", async () => {
    const { laptop, phone } = await pair();
    for (const side of [laptop, phone]) {
      side.plugin.data.syncConfigDir = true;
      await side.plugin.applySettings();
    }
    laptop.app.vault.userWrite(".obsidian/app.json", '{"theme":"dark"}');
    laptop.app.vault.userWrite(".obsidian/plugins/calendar/main.js", "calendar plugin code");
    laptop.app.vault.userWrite(".obsidian/plugins/calendar/.git/HEAD", "ref: refs/heads/main");
    laptop.app.vault.userWrite(".obsidian/workspace.json", '{"laptop":"layout"}');
    laptop.app.vault.userWrite(".obsidian/workspace-mobile.json", "{}");
    laptop.app.vault.userWrite(".trash/old.md", "deleted note");
    laptop.app.vault.userWrite(".hidden/notes.md", "not part of the vault as Obsidian sees it");
    phone.app.vault.userWrite(".obsidian/workspace.json", '{"phone":"layout"}');

    await laptop.plugin.runSync();
    expect(laptop.plugin.lastResult).toMatchObject({ uploaded: 2, errors: [] });
    await phone.plugin.runSync();
    expect(phone.plugin.lastResult).toMatchObject({ downloaded: 2, uploaded: 0, errors: [] });

    expect(phone.app.vault.text(".obsidian/app.json")).toBe('{"theme":"dark"}');
    expect(phone.app.vault.text(".obsidian/plugins/calendar/main.js")).toBe("calendar plugin code");
    expect(phone.app.vault.text(".obsidian/plugins/calendar/.git/HEAD")).toBeUndefined();
    expect(phone.app.vault.text(".obsidian/workspace.json")).toBe('{"phone":"layout"}');
    expect(phone.app.vault.text(".trash/old.md")).toBeUndefined();

    // Each device keeps its own identity: plugin data and sync state never travel.
    const laptopData = JSON.parse(laptop.app.vault.text(`${PLUGIN_DIR}/data.json`)!);
    const phoneData = JSON.parse(phone.app.vault.text(`${PLUGIN_DIR}/data.json`)!);
    expect(laptopData.deviceName).toBe("laptop");
    expect(phoneData.deviceName).toBe("phone");
    const remote = await laptop.plugin.api.changes(laptop.plugin.data.vaultId, 0);
    expect(remote.entries.map((entry) => entry.path).sort()).toEqual([".obsidian/app.json", ".obsidian/plugins/calendar/main.js"]);

    // Changing a setting on the phone flows back.
    phone.app.vault.userWrite(".obsidian/app.json", '{"theme":"light"}');
    await phone.plugin.runSync();
    await laptop.plugin.runSync();
    expect(laptop.app.vault.text(".obsidian/app.json")).toBe('{"theme":"light"}');
  });

  it("applies the user's ignore rules", async () => {
    const { laptop, phone } = await pair();
    laptop.plugin.data.ignorePatterns = "Private/\n*.mp4";
    await laptop.plugin.applySettings();
    laptop.app.vault.userWrite("Private/diary.md", "secret");
    laptop.app.vault.userWrite("clip.mp4", "video");
    laptop.app.vault.userWrite("public.md", "public");
    await laptop.plugin.runSync();
    await phone.plugin.runSync();
    expect(visible(phone.app)).toEqual(["public.md"]);
  });

  it("signs the device out when its token is revoked elsewhere", async () => {
    const { laptop, phone } = await pair();
    const devices = await laptop.plugin.api.listDevices();
    await laptop.plugin.api.revokeDevice(devices.find((device) => device.name === "phone")!.id);

    phone.app.vault.userWrite("a.md", "a");
    await phone.plugin.runSync({ manual: true });
    expect(phone.plugin.isSignedIn).toBe(false);
    expect(phone.plugin.status).toEqual({ kind: "setup" });
    expect(notices.some((notice) => notice.includes("signed out"))).toBe(true);
    expect([...phone.app.secrets.values()]).toEqual([""]);
    // Nothing was lost locally.
    expect(phone.app.vault.text("a.md")).toBe("a");
  });

  it("reports an unreachable server and recovers", async () => {
    const { laptop } = await pair();
    laptop.app.vault.userWrite("a.md", "a");
    const realUrl = laptop.plugin.data.serverUrl;
    laptop.plugin.data.serverUrl = "http://127.0.0.1:9";
    await laptop.plugin.runSync({ manual: true });
    expect(laptop.plugin.status.kind).toBe("offline");
    expect(notices.at(-1)).toContain("cannot reach the server");

    laptop.plugin.data.serverUrl = realUrl;
    await laptop.plugin.runSync();
    expect(laptop.plugin.status.kind).toBe("paused");
    expect(laptop.plugin.lastResult).toMatchObject({ uploaded: 1 });
  });

  it("forgets the old sync state when linked to a different vault", async () => {
    const { laptop } = await pair();
    laptop.app.vault.userWrite("a.md", "a");
    await laptop.plugin.runSync();

    const other = await laptop.plugin.api.createVault("Other");
    await laptop.plugin.linkVault(other.id, other.name);
    await laptop.plugin.runSync();
    // The file is uploaded to the new vault, not treated as already synced or deleted.
    expect(laptop.plugin.lastResult).toMatchObject({ uploaded: 1, deletedLocal: 0, deletedRemote: 0 });
    expect(laptop.app.vault.text("a.md")).toBe("a");
  });

  it("creates an end-to-end encrypted vault and unlocks it on a second device with the passphrase", async () => {
    const passphrase = "four random words here";
    const laptop = await install("Notes");
    laptop.plugin.data.autoSync = false;
    await signIn(laptop.plugin, "laptop", true);
    expect(laptop.plugin.hasFeature("encryption")).toBe(true);
    await expect(laptop.plugin.createVault("Short", "too short")).rejects.toThrow("at least 12 characters");

    const created = await laptop.plugin.createVault("Notes", passphrase);
    expect(created.encryption).toMatchObject({ version: 1 });
    expect(laptop.plugin.isEncrypted).toBe(true);
    expect(laptop.plugin.isReady).toBe(true);
    laptop.app.vault.userWrite("Diary/Monday.md", "dear diary");
    await laptop.plugin.runSync();
    expect(laptop.plugin.lastResult).toMatchObject({ uploaded: 1, errors: [], skipped: [] });

    const phone = await install("Notes");
    phone.plugin.data.autoSync = false;
    await signIn(phone.plugin, "phone");
    const [vault] = await phone.plugin.api.listVaults();
    expect(vault!.encryption).not.toBeNull();
    await expect(phone.plugin.openVault(vault!, "not the passphrase")).rejects.toThrow("not the passphrase of this vault");
    await expect(phone.plugin.openVault(vault!)).rejects.toThrow("not the passphrase of this vault");
    expect(phone.plugin.isReady).toBe(false);

    await phone.plugin.openVault(vault!, passphrase);
    await phone.plugin.runSync();
    expect(phone.plugin.lastResult).toMatchObject({ downloaded: 1, errors: [] });
    expect(phone.app.vault.text("Diary/Monday.md")).toBe("dear diary");

    phone.app.vault.userWrite("Diary/Monday.md", "dear diary, hello from the phone");
    await phone.plugin.runSync();
    await laptop.plugin.runSync();
    expect(laptop.app.vault.text("Diary/Monday.md")).toBe("dear diary, hello from the phone");

    // History works through the encryption.
    const versions = await laptop.plugin.fileHistory("Diary/Monday.md");
    expect(versions).toHaveLength(2);
    const first = await laptop.plugin.fetchVersion(versions[1]!.hash!);
    expect(new TextDecoder().decode(first)).toBe("dear diary");

    // The server holds neither the note nor its name.
    const raw = await laptop.plugin.api.changes(created.id, 0);
    expect(raw.entries).toHaveLength(1);
    expect(raw.entries[0]!.path).not.toContain("Monday");
    const blob = await laptop.plugin.api.downloadBlob(created.id, raw.entries[0]!.hash!);
    expect(new TextDecoder().decode(blob)).not.toContain("diary");
  });

  it("keeps the vault key and the passphrase out of the vault, and the key across restarts", async () => {
    const passphrase = "four random words here";
    const first = await install("Notes");
    first.plugin.data.autoSync = false;
    await signIn(first.plugin, "laptop", true);
    await first.plugin.createVault("Notes", passphrase);
    first.app.vault.userWrite("a.md", "a");
    await first.plugin.runSync();

    expect(first.app.secrets.size).toBe(2); // device token and vault key
    for (const path of first.app.vault.paths()) {
      const text = first.app.vault.text(path)!;
      expect(text).not.toContain(passphrase);
      for (const secret of first.app.secrets.values()) expect(text).not.toContain(secret);
    }
    (first.plugin as unknown as { unload(): void }).unload();

    const second = await install("Notes", first.app);
    expect(second.plugin.isReady).toBe(true);
    expect(second.plugin.isEncrypted).toBe(true);
    first.app.vault.userWrite("b.md", "b");
    await second.plugin.runSync();
    expect(second.plugin.lastResult).toMatchObject({ uploaded: 1, downloaded: 0, errors: [] });
  });

  it("stops and asks for the passphrase when the key is gone from the device", async () => {
    const passphrase = "four random words here";
    const first = await install("Notes");
    first.plugin.data.autoSync = false;
    await signIn(first.plugin, "laptop", true);
    const created = await first.plugin.createVault("Notes", passphrase);
    first.app.vault.userWrite("a.md", "a");
    await first.plugin.runSync();
    (first.plugin as unknown as { unload(): void }).unload();

    // The secret storage lost the key (a new system keychain, restored settings, ...).
    first.app.secrets.set(first.plugin.data.keySecretId, "");
    const second = await install("Notes", first.app);
    expect(second.plugin.locked).toBe(true);
    expect(second.plugin.isReady).toBe(false);
    expect(second.plugin.describeStatus()).toContain("passphrase");
    first.app.vault.userWrite("b.md", "must not leave the device unencrypted");
    await second.plugin.runSync({ manual: true });
    expect(second.plugin.lastResult).toBeNull();

    const [vault] = await second.plugin.api.listVaults();
    // A server that suddenly calls the vault unencrypted is not believed.
    await expect(second.plugin.openVault({ ...vault!, encryption: null })).rejects.toThrow("no longer reports this vault as encrypted");
    await second.plugin.openVault(vault!, passphrase);
    expect(second.plugin.locked).toBe(false);
    await second.plugin.runSync();
    // Same vault, same key: the device carries on where it left off.
    expect(second.plugin.lastResult).toMatchObject({ uploaded: 1, downloaded: 0, errors: [] });
    const raw = await second.plugin.api.changes(created.id, 0);
    expect(raw.entries).toHaveLength(2);
  });

  it("moves an existing vault into a new encrypted one", async () => {
    const { laptop, phone } = await pair();
    laptop.app.vault.userWrite("a.md", "already synced, unencrypted");
    await laptop.plugin.runSync();
    await phone.plugin.runSync();
    const plainId = laptop.plugin.data.vaultId;

    // The first device creates an encrypted vault; its files go up again, encrypted this time.
    const encrypted = await laptop.plugin.createVault("Notes (encrypted)", "four random words here");
    await laptop.plugin.runSync();
    expect(laptop.plugin.lastResult).toMatchObject({ uploaded: 1, deletedLocal: 0, deletedRemote: 0, errors: [] });

    // The second device switches over and finds its files already there.
    const vaults = await phone.plugin.api.listVaults();
    await phone.plugin.openVault(vaults.find((vault) => vault.id === encrypted.id)!, "four random words here");
    await phone.plugin.runSync();
    expect(phone.plugin.lastResult).toMatchObject({ uploaded: 0, downloaded: 0, conflicts: [], errors: [] });
    expect(phone.app.vault.text("a.md")).toBe("already synced, unencrypted");

    // The old vault is untouched until it is deleted on the server.
    const old = await laptop.plugin.api.changes(plainId, 0);
    expect(old.entries.map((entry) => entry.path)).toEqual(["a.md"]);
    // Going back to a plain vault drops the key.
    await phone.plugin.openVault(vaults.find((vault) => vault.id === plainId)!);
    expect(phone.plugin.isEncrypted).toBe(false);
    await phone.plugin.runSync();
    expect(phone.plugin.lastResult).toMatchObject({ uploaded: 0, downloaded: 0, errors: [] });
  });

  it("syncs on its own: a change on one device shows up on the other", async () => {
    const { laptop, phone } = await pair();
    for (const side of [laptop, phone]) {
      side.plugin.data.autoSync = true;
      await side.plugin.applySettings();
    }
    await until(() => laptop.plugin.lastSyncAt !== null && phone.plugin.lastSyncAt !== null);

    // No explicit sync call from here on: the laptop notices the new file,
    // uploads it, and the server's live notification makes the phone fetch it.
    laptop.app.vault.userWrite("Shared.md", "written on the laptop");
    await until(() => phone.app.vault.text("Shared.md") === "written on the laptop");

    // The phone deletes the note right after receiving it; that is still the
    // user's doing, not an echo of the sync's own write.
    phone.app.vault.userDelete("Shared.md");
    await until(() => laptop.app.vault.text("Shared.md") === undefined);
    expect(laptop.app.vault.trashed).toEqual(["Shared.md"]);

    // And an edit made immediately after a download goes back the other way.
    laptop.app.vault.userWrite("Ping.md", "ping");
    await until(() => phone.app.vault.text("Ping.md") === "ping");
    phone.app.vault.userWrite("Ping.md", "ping\npong");
    await until(() => laptop.app.vault.text("Ping.md") === "ping\npong");
  }, 40_000);
});
