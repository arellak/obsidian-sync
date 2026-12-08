import { Notice, PluginSettingTab, Setting, type App } from "obsidian";
import type { DeviceInfo, VaultInfo } from "@vault-sync/shared";
import type VaultSyncPlugin from "./main.ts";
import { ConfirmModal, DetailsModal, LoginModal, destructive } from "./modals.ts";
import { formatBytes, formatTime } from "./settings.ts";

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
      .setDesc(plugin.isReady ? `Syncing with "${plugin.data.vaultName}".` : "Loading your vaults…");
    const newVault = new Setting(containerEl)
      .setName("Name of the new vault")
      .setDesc("Creates an empty vault on the server and syncs this vault into it.");
    newVault.settingEl.hide();

    let newName = this.app.vault.getName();
    newVault
      .addText((text) => text.setValue(newName).onChange((value) => (newName = value)))
      .addButton((button) =>
        button
          .setButtonText("Create and sync")
          .setCta()
          .onClick(async () => {
            button.setDisabled(true);
            try {
              const vault = await plugin.api.createVault(newName.trim());
              await plugin.linkVault(vault.id, vault.name);
              new Notice(`Vault Sync: now syncing with "${vault.name}".`);
              this.display();
            } catch (err) {
              new Notice(`Vault Sync: ${errorText(err)}`);
              button.setDisabled(false);
            }
          }),
      );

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

  private renderVaultChoice(setting: Setting, newVault: Setting, vaults: VaultInfo[]): void {
    const { plugin } = this;
    const current = plugin.data.vaultId;
    const known = vaults.some((vault) => vault.id === current);

    if (current && !known) {
      setting.setDesc(`The vault "${plugin.data.vaultName}" no longer exists on the server. Choose another one.`);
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
        dropdown.addOption(vault.id, `${vault.name} (${vault.fileCount} files, ${formatBytes(vault.totalSize)})`);
      }
      dropdown.addOption(NEW_VAULT, "Create a new vault…");
      dropdown.setValue(known ? current : "");
      dropdown.onChange((value) => {
        newVault.settingEl.toggle(value === NEW_VAULT);
        if (value === NEW_VAULT || value === "" || value === plugin.data.vaultId) return;
        const vault = vaults.find((candidate) => candidate.id === value);
        if (!vault) return;

        const link = async () => {
          await plugin.linkVault(vault.id, vault.name);
          new Notice(`Vault Sync: now syncing with "${vault.name}".`);
          this.display();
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
          modal.onClose = () => {
            if (plugin.data.vaultId !== vault.id) dropdown.setValue(known ? current : "");
          };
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
