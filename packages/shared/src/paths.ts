/**
 * Vault path rules shared by the server and the plugin.
 *
 * A vault path is the file's location relative to the vault root, with forward
 * slashes ("Projects/Plan.md"). The server only ever uses paths as database
 * keys, but every other device writes them to disk, so both sides validate.
 */

export const MAX_PATH_BYTES = 1024;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const encoder = new TextEncoder();

/** Returns a human-readable reason when the path is not acceptable, otherwise null. */
export function validateVaultPath(path: unknown): string | null {
  if (typeof path !== "string") return "path must be a string";
  if (path.length === 0) return "path is empty";
  if (path.length > MAX_PATH_BYTES || encoder.encode(path).length > MAX_PATH_BYTES) {
    return `path is longer than ${MAX_PATH_BYTES} bytes`;
  }
  if (CONTROL_CHARS.test(path)) return "path contains control characters";
  if (path.includes("\\")) return "path contains a backslash";
  const wellFormed = (path as { isWellFormed?: () => boolean }).isWellFormed?.();
  if (wellFormed === false) return "path contains invalid Unicode";
  if (path !== path.normalize("NFC")) return "path is not NFC-normalized";
  for (const segment of path.split("/")) {
    if (segment === "") return "path has an empty segment";
    if (segment === "." || segment === "..") return "path contains a relative segment";
  }
  return null;
}

export function isValidVaultPath(path: unknown): path is string {
  return validateVaultPath(path) === null;
}

/**
 * Key used to detect paths that would collide on case-insensitive file systems
 * (macOS, Windows, iOS).
 */
export function pathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}
