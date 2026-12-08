import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { BlobStore } from "./blobstore.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { Database, DATABASE_FILE, type UserRow, type VaultRow } from "./db.ts";
import { runGc } from "./gc.ts";
import { hashPassword } from "./passwords.ts";
import { newPasswordSchema, usernameSchema } from "./schemas.ts";

const USAGE = `vault-sync admin CLI

Usage:
  user add <username> [--generate | --password-stdin]    Create an account
  user passwd <username> [--generate | --password-stdin] Reset a password (signs out all devices)
  user list                                              List accounts
  user delete <username> --yes                           Delete an account and all its vaults
  vault list                                             List vaults of all accounts
  vault delete <vault-id> --yes                          Delete a vault and its content
  gc                                                     Prune old history and unreferenced content now

Without --generate or --password-stdin the password is asked for interactively.
The CLI reads the same environment (DATA_DIR, ...) as the server and can be
used while the server is running.`;

class UsageError extends Error {}

function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    process.stdout.write(question);
    // Suppress the echo of typed characters.
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
    rl.question("", (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

async function readPassword(flags: Set<string>): Promise<{ password: string; generated: boolean }> {
  if (flags.has("--generate")) {
    return { password: randomBytes(18).toString("base64url"), generated: true };
  }
  let password: string;
  if (flags.has("--password-stdin")) {
    password = (await text(process.stdin)).replace(/\r?\n$/, "");
  } else if (process.stdin.isTTY) {
    password = await promptHidden("Password: ");
    const again = await promptHidden("Repeat password: ");
    if (password !== again) throw new UsageError("Passwords do not match");
  } else {
    throw new UsageError("No terminal available: use --generate or --password-stdin");
  }
  const check = newPasswordSchema.safeParse(password);
  if (!check.success) throw new UsageError(check.error.issues[0]?.message ?? "invalid password");
  return { password, generated: false };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

function date(ms: number): string {
  return `${new Date(ms).toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

export async function runCli(argv: string[]): Promise<void> {
  const flags = new Set(argv.filter((arg) => arg.startsWith("--")));
  const [group, action, target] = argv.filter((arg) => !arg.startsWith("--"));
  if (!group || flags.has("--help") || group === "help") {
    console.log(USAGE);
    return;
  }

  const config = loadConfig();
  mkdirSync(config.dataDir, { recursive: true });
  const db = new Database(join(config.dataDir, DATABASE_FILE));
  try {
    const findUser = (username: string | undefined): UserRow => {
      if (!username) throw new UsageError("Missing username");
      const user = db.get<UserRow>("SELECT * FROM users WHERE username = ?", username);
      if (!user) throw new UsageError(`No such user: ${username}`);
      return user;
    };
    const command = `${group} ${action ?? ""}`.trim();

    switch (command) {
      case "user add": {
        const username = usernameSchema.safeParse(target);
        if (!username.success) throw new UsageError(username.error.issues[0]?.message ?? "invalid username");
        if (db.get("SELECT 1 FROM users WHERE username = ?", username.data)) {
          throw new UsageError(`User already exists: ${username.data}`);
        }
        const { password, generated } = await readPassword(flags);
        db.run(
          "INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)",
          randomUUID(),
          username.data,
          await hashPassword(password),
          Date.now(),
        );
        console.log(`Created user ${username.data}`);
        if (generated) console.log(`Password: ${password}`);
        break;
      }
      case "user passwd": {
        const user = findUser(target);
        const { password, generated } = await readPassword(flags);
        const hash = await hashPassword(password);
        db.transaction(() => {
          db.run("UPDATE users SET password_hash = ? WHERE id = ?", hash, user.id);
          db.run("DELETE FROM devices WHERE user_id = ?", user.id);
        });
        console.log(`Password updated for ${user.username}; all devices were signed out`);
        if (generated) console.log(`Password: ${password}`);
        break;
      }
      case "user list": {
        const rows = db.all<UserRow & { vaults: number; devices: number }>(
          `SELECT u.*,
                  (SELECT COUNT(*) FROM vaults v WHERE v.user_id = u.id) AS vaults,
                  (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) AS devices
           FROM users u ORDER BY u.username`,
        );
        if (rows.length === 0) console.log("No users yet. Create one with: user add <username>");
        for (const row of rows) {
          console.log(`${row.username}\tcreated ${date(row.created_at)}\t${row.vaults} vault(s)\t${row.devices} device(s)`);
        }
        break;
      }
      case "user delete": {
        const user = findUser(target);
        if (!flags.has("--yes")) throw new UsageError(`This deletes ${user.username} and all their vaults. Re-run with --yes to confirm.`);
        const vaults = db.all<VaultRow>("SELECT * FROM vaults WHERE user_id = ?", user.id);
        db.run("DELETE FROM users WHERE id = ?", user.id);
        const blobs = new BlobStore(config.dataDir);
        for (const vault of vaults) blobs.removeVaultSync(vault.id);
        console.log(`Deleted user ${user.username} and ${vaults.length} vault(s)`);
        break;
      }
      case "vault list": {
        const rows = db.all<VaultRow & { username: string; files: number; bytes: number }>(
          `SELECT v.*, u.username,
                  (SELECT COUNT(*) FROM files f WHERE f.vault_id = v.id AND f.deleted = 0) AS files,
                  (SELECT COALESCE(SUM(b.size), 0) FROM blobs b WHERE b.vault_id = v.id AND b.chunks = 0) AS bytes
           FROM vaults v JOIN users u ON u.id = v.user_id ORDER BY u.username, v.name`,
        );
        if (rows.length === 0) console.log("No vaults yet.");
        for (const row of rows) {
          const kind = row.key_id ? "\tend-to-end encrypted" : "";
          console.log(`${row.id}\t${row.username}\t${row.name}\t${row.files} file(s)\t${formatBytes(row.bytes)} stored${kind}`);
        }
        break;
      }
      case "vault delete": {
        const vault = target ? db.get<VaultRow>("SELECT * FROM vaults WHERE id = ?", target) : undefined;
        if (!vault) throw new UsageError(`No such vault id: ${target ?? "(missing)"}. See: vault list`);
        if (!flags.has("--yes")) throw new UsageError(`This deletes the vault "${vault.name}" from the server. Re-run with --yes to confirm.`);
        db.run("DELETE FROM vaults WHERE id = ?", vault.id);
        new BlobStore(config.dataDir).removeVaultSync(vault.id);
        console.log(`Deleted vault "${vault.name}"`);
        break;
      }
      case "gc": {
        const result = runGc(db, new BlobStore(config.dataDir), config);
        console.log(`Pruned ${result.versions} old version(s), ${result.blobs} unreferenced blob(s), ${result.devices} expired device(s)`);
        break;
      }
      default:
        throw new UsageError(`Unknown command: ${command}\n\n${USAGE}`);
    }
  } finally {
    db.close();
  }
}

runCli(process.argv.slice(2)).catch((err) => {
  if (err instanceof UsageError || err instanceof ConfigError) {
    console.error(err.message);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
});
