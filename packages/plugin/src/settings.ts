import { Platform } from "obsidian";

/** Persisted in the plugin's data.json. That file never leaves the device. */
export interface PluginData {
  serverUrl: string;
  username: string;
  deviceId: string;
  deviceName: string;
  /** Name under which the device token is kept in Obsidian's secret storage. */
  tokenSecretId: string;
  /** Only used on Obsidian versions without secret storage (before 1.11.4). */
  tokenFallback: string;
  vaultId: string;
  vaultName: string;
  /** The server's per-file limit, learned at sign-in. */
  maxFileSize: number;
  autoSync: boolean;
  intervalMinutes: number;
  syncConfigDir: boolean;
  mergeConflicts: boolean;
  ignorePatterns: string;
}

export const DEFAULT_DATA: PluginData = {
  serverUrl: "",
  username: "",
  deviceId: "",
  deviceName: "",
  tokenSecretId: "",
  tokenFallback: "",
  vaultId: "",
  vaultName: "",
  maxFileSize: 100 * 1024 * 1024,
  autoSync: true,
  intervalMinutes: 5,
  syncConfigDir: false,
  mergeConflicts: true,
  ignorePatterns: "",
};

export function defaultDeviceName(): string {
  if (Platform.isIosApp) return Platform.isPhone ? "iPhone" : "iPad";
  if (Platform.isAndroidApp) return Platform.isPhone ? "Android phone" : "Android tablet";
  if (Platform.isMacOS) return "Mac";
  if (Platform.isWin) return "Windows PC";
  if (Platform.isLinux) return "Linux PC";
  return "My device";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function formatTime(ms: number): string {
  return new Date(ms).toLocaleString();
}
