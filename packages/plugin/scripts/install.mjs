// Copies the built plugin into a vault:
//   pnpm --filter @vault-sync/plugin install-plugin "/path/to/My Vault"
// Build first (pnpm build). In Obsidian, enable it under Settings > Community plugins.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const vault = process.argv[2];
if (!vault) {
  console.error('Usage: pnpm --filter @vault-sync/plugin install-plugin "/path/to/vault"');
  process.exit(2);
}
const vaultPath = resolve(process.env.INIT_CWD ?? process.cwd(), vault);
if (!existsSync(join(vaultPath, ".obsidian"))) {
  console.error(`"${vaultPath}" does not look like an Obsidian vault (no .obsidian folder). Open the folder in Obsidian once first.`);
  process.exit(1);
}
if (!existsSync(join(pluginRoot, "main.js"))) {
  console.error("main.js not found. Run `pnpm build` first.");
  process.exit(1);
}
const { id } = JSON.parse(readFileSync(join(pluginRoot, "manifest.json"), "utf8"));
const target = join(vaultPath, ".obsidian", "plugins", id);
mkdirSync(target, { recursive: true });
for (const file of ["main.js", "manifest.json", "styles.css"]) {
  copyFileSync(join(pluginRoot, file), join(target, file));
}
console.log(`Installed to ${target}`);
console.log("In Obsidian: Settings > Community plugins > enable \"Self-hosted Vault Sync\" (reload the app if it is not listed).");
