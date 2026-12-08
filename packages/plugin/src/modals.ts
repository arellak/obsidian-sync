import { Modal, Notice, Setting, type App, type ButtonComponent } from "obsidian";
import type { FileVersion, VaultInfo } from "@vault-sync/shared";
import type VaultSyncPlugin from "./main.ts";
import { defaultDeviceName, formatBytes, formatTime } from "./settings.ts";
import { isInsecureUrl, normalizeServerUrl } from "./sync/api.ts";

export interface LoginInput {
  serverUrl: string;
  username: string;
  password: string;
  deviceName: string;
  createAccount: boolean;
  inviteCode: string;
}

/** `setDestructive` is recent; fall back to the older warning style. */
export function destructive(button: ButtonComponent): ButtonComponent {
  const b = button as ButtonComponent & { setDestructive?: () => ButtonComponent };
  return typeof b.setDestructive === "function" ? b.setDestructive() : button.setWarning();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class LoginModal extends Modal {
  private readonly plugin: VaultSyncPlugin;
  private readonly onDone: () => void;
  private readonly input: LoginInput;
  private busy = false;

  constructor(app: App, plugin: VaultSyncPlugin, onDone: () => void) {
    super(app);
    this.plugin = plugin;
    this.onDone = onDone;
    this.input = {
      serverUrl: plugin.data.serverUrl,
      username: plugin.data.username,
      password: "",
      deviceName: plugin.data.deviceName || defaultDeviceName(),
      createAccount: false,
      inviteCode: "",
    };
  }

  override onOpen(): void {
    this.render();
  }

  override onClose(): void {
    this.input.password = "";
    this.contentEl.empty();
  }

  private render(): void {
    const { contentEl, input } = this;
    contentEl.empty();
    this.setTitle(input.createAccount ? "Create a sync account" : "Sign in to your sync server");

    const warning = contentEl.createDiv({ cls: "vault-sync-warning" });
    const updateWarning = () => {
      const insecure = isInsecureUrl(normalizeServerUrl(input.serverUrl));
      warning.setText(
        insecure
          ? "This address uses plain http. Your password and notes would travel unencrypted. Use https unless the server is on a network you fully trust."
          : "",
      );
      warning.toggle(insecure);
    };

    new Setting(contentEl)
      .setName("Server address")
      .setDesc("For example https://sync.example.com")
      .addText((text) =>
        text
          .setPlaceholder("https://sync.example.com")
          .setValue(input.serverUrl)
          .onChange((value) => {
            input.serverUrl = value;
            updateWarning();
          }),
      );
    contentEl.appendChild(warning);
    updateWarning();

    new Setting(contentEl).setName("Username").addText((text) =>
      text.setValue(input.username).onChange((value) => {
        input.username = value.trim();
      }),
    );

    new Setting(contentEl)
      .setName("Password")
      .setDesc(input.createAccount ? "At least 10 characters." : "")
      .addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.autocomplete = input.createAccount ? "new-password" : "current-password";
        text.setValue(input.password).onChange((value) => {
          input.password = value;
        });
        text.inputEl.addEventListener("keydown", (event) => {
          if (event.key === "Enter") void this.submit();
        });
      });

    if (input.createAccount) {
      new Setting(contentEl)
        .setName("Invite code")
        .setDesc("The INVITE_CODE configured on the server.")
        .addText((text) => {
          text.inputEl.type = "password";
          text.setValue(input.inviteCode).onChange((value) => {
            input.inviteCode = value.trim();
          });
        });
    }

    new Setting(contentEl)
      .setName("Name of this device")
      .setDesc("Shown in the device list and in the names of conflict copies.")
      .addText((text) =>
        text.setValue(input.deviceName).onChange((value) => {
          input.deviceName = value;
        }),
      );

    const errorEl = contentEl.createDiv({ cls: "vault-sync-error" });
    errorEl.hide();
    this.errorEl = errorEl;

    new Setting(contentEl)
      .addButton((button) =>
        button.setButtonText(input.createAccount ? "I already have an account" : "Create an account instead").onClick(() => {
          input.createAccount = !input.createAccount;
          this.render();
        }),
      )
      .addButton((button) => {
        this.submitButton = button;
        button
          .setButtonText(input.createAccount ? "Create account" : "Sign in")
          .setCta()
          .onClick(() => void this.submit());
      });
  }

  private errorEl: HTMLElement | null = null;
  private submitButton: ButtonComponent | null = null;

  private async submit(): Promise<void> {
    if (this.busy) return;
    const { input } = this;
    const problem = !input.serverUrl.trim()
      ? "Enter the server address."
      : !input.username
        ? "Enter your username."
        : !input.password
          ? "Enter your password."
          : !input.deviceName.trim()
            ? "Give this device a name."
            : input.createAccount && !input.inviteCode
              ? "Enter the invite code."
              : null;
    if (problem) {
      this.showError(problem);
      return;
    }
    this.busy = true;
    this.submitButton?.setDisabled(true).setButtonText("Connecting…");
    try {
      await this.plugin.signIn({ ...input, deviceName: input.deviceName.trim() });
      this.close();
      new Notice(`Vault Sync: signed in as ${this.plugin.data.username}.`);
      this.onDone();
    } catch (err) {
      this.showError(errorText(err));
      this.submitButton?.setDisabled(false).setButtonText(input.createAccount ? "Create account" : "Sign in");
    } finally {
      this.busy = false;
    }
  }

  private showError(message: string): void {
    this.errorEl?.setText(message);
    this.errorEl?.show();
  }
}

/** Asks for the passphrase of an end-to-end encrypted vault and links this device to it. */
export class PassphraseModal extends Modal {
  private readonly plugin: VaultSyncPlugin;
  private readonly vault: VaultInfo;
  private readonly onDone: () => void;
  private passphrase = "";
  private busy = false;

  constructor(app: App, plugin: VaultSyncPlugin, vault: VaultInfo, onDone: () => void) {
    super(app);
    this.plugin = plugin;
    this.vault = vault;
    this.onDone = onDone;
  }

  override onOpen(): void {
    const { contentEl } = this;
    this.setTitle(`Unlock "${this.vault.name}"`);
    contentEl.createEl("p", {
      text:
        "This vault is end-to-end encrypted. Enter the passphrase that was chosen when it was created. " +
        "It is needed once on this device and is never sent to the server.",
    });

    const errorEl = contentEl.createDiv({ cls: "vault-sync-error" });
    errorEl.hide();
    let submitButton: ButtonComponent | null = null;
    const submit = async () => {
      if (this.busy) return;
      if (!this.passphrase) {
        errorEl.setText("Enter the passphrase.");
        errorEl.show();
        return;
      }
      this.busy = true;
      submitButton?.setDisabled(true).setButtonText("Unlocking…");
      try {
        await this.plugin.openVault(this.vault, this.passphrase);
        this.close();
        this.onDone();
      } catch (err) {
        errorEl.setText(errorText(err));
        errorEl.show();
        submitButton?.setDisabled(false).setButtonText("Unlock");
      } finally {
        this.busy = false;
      }
    };

    new Setting(contentEl).setName("Passphrase").addText((text) => {
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "off";
      text.onChange((value) => {
        this.passphrase = value;
      });
      text.inputEl.addEventListener("keydown", (event) => {
        if (event.key === "Enter") void submit();
      });
    });
    contentEl.appendChild(errorEl);

    new Setting(contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => {
        submitButton = button;
        button
          .setButtonText("Unlock")
          .setCta()
          .onClick(() => void submit());
      });
  }

  override onClose(): void {
    this.passphrase = "";
    this.contentEl.empty();
  }
}

/** A yes/no question for actions that deserve a second look. */
export class ConfirmModal extends Modal {
  private readonly options: { title: string; message: string; confirm: string; danger?: boolean };
  private readonly onConfirm: () => void;

  constructor(app: App, options: { title: string; message: string; confirm: string; danger?: boolean }, onConfirm: () => void) {
    super(app);
    this.options = options;
    this.onConfirm = onConfirm;
  }

  override onOpen(): void {
    this.setTitle(this.options.title);
    for (const paragraph of this.options.message.split("\n\n")) this.contentEl.createEl("p", { text: paragraph });
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => {
        button.setButtonText(this.options.confirm).onClick(() => {
          this.close();
          this.onConfirm();
        });
        if (this.options.danger) destructive(button);
        else button.setCta();
      });
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/** Shown when many files disappeared locally and the sync refused to delete them on the server. */
export class MassDeleteModal extends Modal {
  private readonly paths: string[];
  private readonly onChoice: (choice: "allow" | "restore") => void;

  constructor(app: App, paths: string[], onChoice: (choice: "allow" | "restore") => void) {
    super(app);
    this.paths = paths;
    this.onChoice = onChoice;
  }

  override onOpen(): void {
    const { contentEl, paths } = this;
    this.setTitle(`${paths.length} files are missing from this device`);
    contentEl.createEl("p", {
      text:
        "These files were synced before but are no longer in this vault. If you deleted them on purpose, they can be deleted from the server and your other devices too. If not, they can be downloaded again. Nothing happens to them until you choose.",
    });
    const list = contentEl.createEl("ul", { cls: "vault-sync-list" });
    for (const path of paths.slice(0, 15)) list.createEl("li", { text: path });
    if (paths.length > 15) list.createEl("li", { text: `… and ${paths.length - 15} more` });

    new Setting(contentEl)
      .addButton((button) => button.setButtonText("Decide later").onClick(() => this.close()))
      .addButton((button) =>
        button
          .setButtonText("Download them again")
          .setCta()
          .onClick(() => {
            this.close();
            this.onChoice("restore");
          }),
      )
      .addButton((button) =>
        destructive(button)
          .setButtonText("Delete everywhere")
          .onClick(() => {
            this.close();
            this.onChoice("allow");
          }),
      );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/** Current state and the outcome of the last sync, with the full list of problem files. */
export class DetailsModal extends Modal {
  private readonly plugin: VaultSyncPlugin;

  constructor(app: App, plugin: VaultSyncPlugin) {
    super(app);
    this.plugin = plugin;
  }

  override onOpen(): void {
    const { contentEl, plugin } = this;
    this.setTitle("Vault Sync");
    contentEl.createEl("p", { text: plugin.describeStatus() });
    if (plugin.isReady) {
      contentEl.createEl("p", {
        cls: "vault-sync-muted",
        text: `${plugin.data.username} · vault "${plugin.data.vaultName}" · ${plugin.data.serverUrl}`,
      });
    }

    const result = plugin.lastResult;
    const section = (title: string, rows: Array<{ path: string; note: string }>) => {
      if (rows.length === 0) return;
      contentEl.createEl("h4", { text: `${title} (${rows.length})` });
      const list = contentEl.createEl("ul", { cls: "vault-sync-list" });
      for (const row of rows.slice(0, 50)) {
        const item = list.createEl("li");
        item.createSpan({ text: row.path });
        item.createSpan({ cls: "vault-sync-muted", text: ` — ${row.note}` });
      }
      if (rows.length > 50) list.createEl("li", { text: `… and ${rows.length - 50} more` });
    };
    if (result) {
      section("Failed", result.errors.map((e) => ({ path: e.path, note: e.message })));
      section("Not synced", result.skipped.map((s) => ({ path: s.path, note: s.reason })));
      section("Kept as two versions", result.conflicts.map((c) => ({ path: c.path, note: `your version: ${c.copy}` })));
      section("Postponed", result.deferred.map((d) => ({ path: d.path, note: d.reason })));
      section("Missing here, not yet deleted on the server", result.blockedDeletes.map((path) => ({ path, note: "awaiting your decision" })));
    }

    new Setting(contentEl)
      .addButton((button) => button.setButtonText("Close").onClick(() => this.close()))
      .addButton((button) =>
        button
          .setButtonText("Sync now")
          .setCta()
          .onClick(() => {
            this.close();
            void plugin.runSync({ manual: true });
          }),
      );
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}

/** Versions of one file kept on the server, with the option to bring one back. */
export class HistoryModal extends Modal {
  private readonly plugin: VaultSyncPlugin;
  private readonly path: string;

  constructor(app: App, plugin: VaultSyncPlugin, path: string) {
    super(app);
    this.plugin = plugin;
    this.path = path;
  }

  override onOpen(): void {
    this.setTitle(`Version history: ${this.path}`);
    this.contentEl.createEl("p", { text: "Loading…" });
    void this.load();
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  private async load(): Promise<void> {
    const { contentEl, plugin } = this;
    let versions: FileVersion[];
    try {
      versions = await plugin.fileHistory(this.path);
    } catch (err) {
      contentEl.empty();
      contentEl.createEl("p", { cls: "vault-sync-error", text: `Could not load the history: ${errorText(err)}` });
      return;
    }
    contentEl.empty();
    if (versions.length === 0) {
      contentEl.createEl("p", { text: "The server has no versions of this file yet." });
      return;
    }
    contentEl.createEl("p", {
      cls: "vault-sync-muted",
      text: "Restoring a version replaces the file's content. The current content stays in this list, so it can be brought back the same way.",
    });
    versions.forEach((version, index) => {
      const setting = new Setting(contentEl)
        .setName(formatTime(version.createdAt) + (index === 0 ? " (current)" : ""))
        .setDesc(
          version.deleted
            ? `Deleted on ${version.deviceName ?? "a removed device"}`
            : `${formatBytes(version.size)} · from ${version.deviceName ?? "a removed device"}`,
        );
      if (!version.deleted && index !== 0 && version.hash) {
        const hash = version.hash;
        setting.addButton((button) =>
          button.setButtonText("Restore").onClick(async () => {
            button.setDisabled(true);
            try {
              await this.restore(hash);
              new Notice(`Vault Sync: restored the version from ${formatTime(version.createdAt)}.`);
              this.close();
            } catch (err) {
              new Notice(`Vault Sync: could not restore (${errorText(err)}).`);
              button.setDisabled(false);
            }
          }),
        );
      }
    });
  }

  private async restore(hash: string): Promise<void> {
    const { plugin } = this;
    const data = await plugin.fetchVersion(hash);
    // Written like a normal edit: the next sync uploads it as the newest version.
    const file = this.app.vault.getFileByPath(this.path);
    if (file) await this.app.vault.modifyBinary(file, data);
    else await plugin.fs.write(this.path.normalize("NFC"), data, Date.now());
    plugin.requestSync(1_000);
  }
}
