import { Notice, PluginSettingTab, Setting, type App } from "obsidian";
import type { DeviceInfo, VaultInfo } from "@vault-sync/shared";
import type VaultSyncPlugin from "./main.ts";
import { ConfirmModal, DetailsModal, LoginModal, PassphraseModal, destructive } from "./modals.ts";
import { MIN_PASSPHRASE_LENGTH, formatBytes, formatTime } from "./settings.ts";

const NEW_VAULT = "__new__";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class VaultSyncSettingTab extends PluginSettingTab {
  private readonly plugin: VaultSyncPlugin;
  private statusSetting: Setting | null = null;
  /** Guards against a slow server reply rendering into a screen that was redrawn meanwhile. */
  private generation = 0;

  constructor(app: App, plugin: VaultSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override display(): void {
    const { containerEl, plugin } = this;
    this.generation += 1;
    containerEl.empty();

    this.renderAccount(containerEl);
    if (!plugin.isSignedIn) {
      plugin.onStatusChange = null;
      return;
    }
    this.renderVault(containerEl);
    if (plugin.isReady) {
      this.renderStatus(containerEl);
      this.renderOptions(containerEl);
    }
    this.renderDevices(containerEl);

    plugin.onStatusChange = () => this.statusSetting?.setDesc(plugin.describeStatus());
  }

  override hide(): void {
    this.plugin.onStatusChange = null;
    this.statusSetting = null;
  }

  private renderAccount(containerEl: HTMLElement): void {
    const { plugin } = this;
    new Setting(containerEl).setName("Account").setHeading();

    if (!plugin.isSignedIn) {
      new Setting(containerEl)
        .setName("Not signed in")
        .setDesc("Sign in to your own sync server to keep this vault in step with your other devices.")
        .addButton((button) =>
          button
            .setButtonText("Sign in")
            .setCta()
            .onClick(() => new LoginModal(this.app, plugin, () => this.display()).open()),
        );
      return;
    }
    new Setting(containerEl)
      .setName(`Signed in as ${plugin.data.username}`)
      .setDesc(`${plugin.data.serverUrl} · this device: ${plugin.data.deviceName}`)
      .addButton((button) =>
        button.setButtonText("Sign out").onClick(async () => {
          button.setDisabled(true);
          await plugin.signOut();
          this.display();
        }),
      );
  }

  private renderVault(containerEl: HTMLElement): void {
    const { plugin } = this;
    const generation = this.generation;
    new Setting(containerEl).setName("Vault").setHeading();

    const setting = new Setting(containerEl)
      .setName("Vault on the server")
      .setDesc(
        plugin.isReady
          ? `Syncing with "${plugin.data.vaultName}"${plugin.isEncrypted ? ", end-to-end encrypted" : ""}.`
          : "Loading your vaults…",
      );
    const newVault = containerEl.createDiv();
    newVault.hide();
    this.renderNewVault(newVault);

    void plugin.api.listVaults().then(
      (vaults) => {
        if (generation !== this.generation) return;
        this.renderVaultChoice(setting, newVault, vaults);
      },
      (err) => {
        if (generation !== this.generation) return;
        setting.setDesc(`Could not load your vaults: ${errorText(err)}`);
        setting.addButton((button) => button.setButtonText("Retry").onClick(() => this.display()));
      },
    );
  }

  /** The form for creating a vault on the server, optionally end-to-end encrypted. */
  private renderNewVault(containerEl: HTMLElement): void {
    const { plugin } = this;
    let name = this.app.vault.getName();
    let encrypt = false;
    let passphrase = "";
    let repeat = "";

    new Setting(containerEl)
      .setName("Name of the new vault")
      .setDesc("Creates an empty vault on the server and syncs this vault into it.")
      .addText((text) => text.setValue(name).onChange((value) => (name = value)));

    const secrets = containerEl.createDiv();
    secrets.hide();
    if (plugin.hasFeature("encryption")) {
      new Setting(containerEl)
        .setName("End-to-end encryption")
        .setDesc(
          "Files and their names are encrypted on your devices before they are sent. The server, and anyone with access to it or its backups, cannot read them. This can only be chosen now, not switched on or off for the vault later.",
        )
        .addToggle((toggle) =>
          toggle.setValue(encrypt).onChange((value) => {
            encrypt = value;
            secrets.toggle(value);
          }),
        );
      containerEl.appendChild(secrets);
      new Setting(secrets)
        .setName("Encryption passphrase")
        .setDesc(
          `At least ${MIN_PASSPHRASE_LENGTH} characters; a few random words work well. Do not reuse your account password: the server sees that one. ` +
            "Every device asks for the passphrase once. It cannot be reset: if it is lost, a new device cannot read the vault.",
        )
        .addText((text) => {
          text.inputEl.type = "password";
          text.inputEl.autocomplete = "new-password";
          text.onChange((value) => (passphrase = value));
        });
      new Setting(secrets).setName("Repeat the passphrase").addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "new-password";
        text.onChange((value) => (repeat = value));
      });
    }

    new Setting(containerEl).addButton((button) =>
      button
        .setButtonText("Create and sync")
        .setCta()
        .onClick(async () => {
          if (encrypt && passphrase.length < MIN_PASSPHRASE_LENGTH) {
            new Notice(`Vault Sync: the passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`);
            return;
          }
          if (encrypt && passphrase !== repeat) {
            new Notice("Vault Sync: the two passphrases are not the same.");
            return;
          }
          button.setDisabled(true);
          try {
            const vault = await plugin.createVault(name.trim(), encrypt ? passphrase : null);
            new Notice(`Vault Sync: now syncing with "${vault.name}"${encrypt ? ", end-to-end encrypted" : ""}.`);
            this.display();
          } catch (err) {
            new Notice(`Vault Sync: ${errorText(err)}`);
            button.setDisabled(false);
          }
        }),
    );
  }

  private renderVaultChoice(setting: Setting, newVault: HTMLElement, vaults: VaultInfo[]): void {
    const { plugin } = this;
    const current = plugin.data.vaultId;
    const known = vaults.some((vault) => vault.id === current);

    if (current && !known) {
      setting.setDesc(`The vault "${plugin.data.vaultName}" no longer exists on the server. Choose another one.`);
    } else if (current && plugin.locked) {
      // Encrypted, but this device has no key for it (new secret storage, restored settings, ...).
      const vault = vaults.find((candidate) => candidate.id === current)!;
      setting.setDesc(`"${vault.name}" is end-to-end encrypted. Enter its passphrase to sync it on this device.`);
      setting.addButton((button) =>
        button
          .setButtonText("Enter passphrase")
          .setCta()
          .onClick(() => new PassphraseModal(this.app, plugin, vault, () => this.display()).open()),
      );
    } else if (!current) {
      setting.setDesc(
        vaults.length === 0
          ? "You have no vaults on the server yet. Create one for this vault."
          : "Choose the server vault that belongs to this vault, or create a new one.",
      );
    }

    setting.addDropdown((dropdown) => {
      dropdown.addOption("", "Choose…");
      for (const vault of vaults) {
        const details = `${vault.fileCount} files, ${formatBytes(vault.totalSize)}${vault.encryption ? ", encrypted" : ""}`;
        dropdown.addOption(vault.id, `${vault.name} (${details})`);
      }
      dropdown.addOption(NEW_VAULT, "Create a new vault…");
      dropdown.setValue(known ? current : "");
      dropdown.onChange((value) => {
        newVault.toggle(value === NEW_VAULT);
        if (value === NEW_VAULT || value === "" || value === plugin.data.vaultId) return;
        const vault = vaults.find((candidate) => candidate.id === value);
        if (!vault) return;

        const reset = () => {
          if (plugin.data.vaultId !== vault.id) dropdown.setValue(known ? current : "");
        };
        const linked = () => {
          new Notice(`Vault Sync: now syncing with "${vault.name}".`);
          this.display();
        };
        const link = async () => {
          if (vault.encryption) {
            const modal = new PassphraseModal(this.app, plugin, vault, linked);
            const close = modal.onClose.bind(modal);
            modal.onClose = () => {
              close();
              reset();
            };
            modal.open();
            return;
          }
          try {
            await plugin.openVault(vault);
            linked();
          } catch (err) {
            new Notice(`Vault Sync: ${errorText(err)}`);
            reset();
          }
        };
        const localFiles = this.app.vault.getFiles().length;
        if (vault.fileCount > 0 && localFiles > 0) {
          // Linking the wrong vault would pour two unrelated vaults into each other.
          const modal = new ConfirmModal(
            this.app,
            {
              title: `Sync with "${vault.name}"?`,
              message:
                `"${vault.name}" holds ${vault.fileCount} files and this vault holds ${localFiles}. ` +
                "They will be combined: files that exist on only one side are copied to the other.\n\n" +
                "Where both sides have a file with the same name but different content, both versions are kept. " +
                "Only continue if these are the same vault.",
              confirm: "Combine and sync",
            },
            () => void link(),
          );
          modal.onClose = reset;
          modal.open();
        } else {
          void link();
        }
      });
    });
  }

  private renderStatus(containerEl: HTMLElement): void {
    const { plugin } = this;
    new Setting(containerEl).setName("Sync").setHeading();
    this.statusSetting = new Setting(containerEl)
      .setName("Status")
      .setDesc(plugin.describeStatus())
      .addButton((button) => button.setButtonText("Details").onClick(() => new DetailsModal(this.app, plugin).open()))
      .addButton((button) =>
        button
          .setButtonText("Sync now")
          .setCta()
          .onClick(() => void plugin.runSync({ manual: true })),
      );
  }

  private renderOptions(containerEl: HTMLElement): void {
    const { plugin } = this;

    new Setting(containerEl)
      .setName("Sync automatically")
      .setDesc("Sync shortly after you change something, when another device changes something, and on a timer. When off, sync only runs when you start it.")
      .addToggle((toggle) =>
        toggle.setValue(plugin.data.autoSync).onChange(async (value) => {
          plugin.data.autoSync = value;
          await plugin.applySettings();
        }),
      );

    new Setting(containerEl)
      .setName("Check at least every")
      .setDesc("Minutes between scheduled syncs. Changes normally arrive within seconds; this is the safety net for when the live connection is down.")
      .addSlider((slider) =>
        slider
          .setLimits(1, 60, 1)
          .setValue(plugin.data.intervalMinutes)
          .setDynamicTooltip()
          .onChange(async (value) => {
            plugin.data.intervalMinutes = value;
            await plugin.applySettings();
          }),
      );

    new Setting(containerEl)
      .setName("Merge simultaneous edits")
      .setDesc("When a note was edited on two devices at once, combine the changes if they are in different places. When off, or when the same lines were changed, both versions are kept as separate files.")
      .addToggle((toggle) =>
        toggle.setValue(plugin.data.mergeConflicts).onChange(async (value) => {
          plugin.data.mergeConflicts = value;
          await plugin.applySettings();
        }),
      );

    new Setting(containerEl)
      .setName("Sync settings, themes and plugins")
      .setDesc(`Includes the "${this.app.vault.configDir}" folder. Window layout and this plugin's own data are never synced. Restart Obsidian on the other devices to apply synced settings.`)
      .addToggle((toggle) =>
        toggle.setValue(plugin.data.syncConfigDir).onChange(async (value) => {
          plugin.data.syncConfigDir = value;
          await plugin.applySettings();
        }),
      );

    let patterns = plugin.data.ignorePatterns;
    new Setting(containerEl)
      .setName("Do not sync")
      .setDesc("One rule per line, like .gitignore: \"Private/\" for a folder, \"*.mp4\" for a file type. Matching files stay only on the device they are on.")
      .addTextArea((area) => {
        area.inputEl.rows = 5;
        area.inputEl.addClass("vault-sync-patterns");
        area.setPlaceholder("Private/\n*.mp4").setValue(patterns).onChange((value) => (patterns = value));
        // Apply when leaving the field, not on every keystroke.
        area.inputEl.addEventListener("blur", () => {
          if (patterns === plugin.data.ignorePatterns) return;
          plugin.data.ignorePatterns = patterns;
          void plugin.applySettings();
        });
      });
  }

  private renderDevices(containerEl: HTMLElement): void {
    const { plugin } = this;
    const generation = this.generation;
    new Setting(containerEl).setName("Devices").setHeading();
    const placeholder = new Setting(containerEl).setDesc("Loading devices…");

    void plugin.api.listDevices().then(
      (devices) => {
        if (generation !== this.generation) return;
        placeholder.settingEl.remove();
        for (const device of devices) this.renderDevice(containerEl, device);
      },
      (err) => {
        if (generation !== this.generation) return;
        placeholder.setDesc(`Could not load devices: ${errorText(err)}`);
      },
    );
  }

  private renderDevice(containerEl: HTMLElement, device: DeviceInfo): void {
    const { plugin } = this;
    const setting = new Setting(containerEl)
      .setName(device.name + (device.current ? " (this device)" : ""))
      .setDesc(`Signed in ${formatTime(device.createdAt)} · last active ${formatTime(device.lastSeenAt)}`);
    if (device.current) return;
    setting.addButton((button) =>
      destructive(button)
        .setButtonText("Sign out device")
        .onClick(() => {
          new ConfirmModal(
            this.app,
            {
              title: `Sign out "${device.name}"?`,
              message: "The device loses access immediately and has to sign in again with the password. Files already on it are not removed.",
              confirm: "Sign out device",
              danger: true,
            },
            () => {
              plugin.api.revokeDevice(device.id).then(
                () => this.display(),
                (err) => new Notice(`Vault Sync: ${errorText(err)}`),
              );
            },
          ).open();
        }),
    );
  }
}
