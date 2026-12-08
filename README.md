# Self-hosted Vault Sync for Obsidian

Keep an Obsidian vault in step across your devices through a server you run
yourself. Two parts:

| Part | Where | What it is |
| --- | --- | --- |
| **Sync server** | `packages/server` | A small Node service that stores your vaults (SQLite + files on disk). |
| **Obsidian plugin** | `packages/plugin` | Runs on each device (desktop and mobile) and syncs the open vault with the server. |

`packages/shared` holds the wire protocol and path rules both sides use.

## What you get

- **Two-way sync** of notes and attachments, within seconds of a change (live
  connection) and on a timer as a fallback.
- **Accounts and per-device sign-in.** Each device gets its own token that you
  can revoke from any other device.
- **Nothing is silently overwritten.** Edits to different parts of a note are
  merged; real conflicts keep both versions side by side.
- **Version history.** Replaced and deleted files stay restorable for 30 days
  (configurable).
- **Optional sync of settings, themes and plugins** (the `.obsidian` folder).

## Quick start

### 1. Run the server

With Docker:

```sh
docker compose up -d
docker compose exec server vault-sync user add alice    # asks for a password
```

The server now listens on `http://127.0.0.1:8787`. To reach it from other
devices you need HTTPS in front of it. The compose file includes Caddy for
that; point a domain at the machine and run:

```sh
DOMAIN=sync.example.com docker compose --profile tls up -d
```

Any other reverse proxy, a Tailscale/WireGuard network, or a Cloudflare tunnel
works too. If you use your own proxy, keep `TRUST_PROXY=true` and make sure it
passes WebSocket upgrades through.

Without Docker (Node 24 or newer, pnpm):

```sh
pnpm install
pnpm build
cp packages/server/.env.example packages/server/.env   # optional
pnpm cli user add alice
pnpm start:server
```

### 2. Install the plugin

```sh
pnpm install && pnpm build
pnpm --filter @vault-sync/plugin install-plugin "/path/to/your/vault"
```

That copies `main.js`, `manifest.json` and `styles.css` into
`<vault>/.obsidian/plugins/selfhosted-vault-sync/`. On a phone or tablet, copy
those three files into the same folder by any means (the plugin does not sync
its own folder). Then in Obsidian: **Settings → Community plugins**, turn on
community plugins if needed, and enable **Self-hosted Vault Sync**.

### 3. Connect

In the plugin's settings:

1. **Sign in** with the server address, username and password, and give the
   device a name.
2. Under **Vault**, choose **Create a new vault…** on the first device. On
   every further device, sign in and pick that same vault from the list.

That is all. The status bar shows the sync state; click it for details.
Commands: *Sync now*, *Show sync status*, *Show version history of the current
file*.

## How syncing behaves

Every file is compared in three versions: what this device has, what the server
has, and what both had the last time this device synced.

| Situation | Result |
| --- | --- |
| Changed on one side only | The change is copied to the other side. |
| Deleted on one side only | Deleted on the other. Locally, the file goes to your trash as set under *Files and links → Deleted files*. |
| Same note edited on two devices, different lines | Merged automatically (`.md`, `.txt`). |
| Same lines edited, or a non-text file | Both kept: the server's version stays in place, this device's version is saved next to it as `Name (conflict <device> <date>).md`. |
| Edited on one device, deleted on another | The edit wins; the file comes back. |
| Many files vanished locally (10 or more, and over 30 % of the vault) | Nothing is deleted on the server until you confirm. You can also choose to download them again. |
| A note is being typed in while a new version arrives | The download waits until you pause, then merges. |

Not synced: empty folders, Obsidian's window layout (`workspace*.json`), the
plugin's own folder, and whatever you list under **Do not sync** (`.gitignore`
style rules).

## Security

**Authentication**

- Passwords are stored as salted scrypt hashes (N=2^15, r=8, p=3).
- Signing in creates a device with a random 256-bit token. The server stores
  only the token's SHA-256, so a stolen database cannot be used to impersonate
  a device. On Obsidian 1.11.4+ the plugin keeps the token in Obsidian's secret
  storage; on older versions it falls back to the plugin's `data.json`.
- Tokens expire after 90 days without use. Any device can be signed out
  remotely; changing the password signs out all other devices.
- Login, sign-up and password change are rate limited per IP address.
- Sign-up through the plugin is off unless you set `INVITE_CODE`.
- Every vault request is checked against the owner. Another user's vault
  behaves exactly like one that does not exist.

**Validation**

- Every request body, parameter and query is validated against a strict
  schema; unknown fields are rejected.
- File paths are restricted to safe vault-relative paths (no `..`, absolute
  paths, backslashes or control characters). The plugin applies the same rules
  to what it receives, so a compromised server cannot write outside the vault.
- Content is addressed by SHA-256. The server verifies every upload against
  its declared hash, the plugin verifies every download.
- A change is only accepted if the device has seen the latest version of that
  file, so two devices can never overwrite each other unnoticed.
- Limits apply to file size, per-account storage, request size and batch size.

**What this does not do**

- **No end-to-end encryption.** Notes are stored readable on the server.
  Whoever controls the server (or its backups) can read them. Run it on a
  machine and disk you trust.
- **It does not provide HTTPS itself.** Put it behind a TLS-terminating proxy
  or a private network. The plugin warns when you enter a plain `http://`
  address that is not this machine.

## Server configuration

Environment variables (see `packages/server/.env.example`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` / `PORT` | `0.0.0.0` / `8787` | Listen address. |
| `DATA_DIR` | `./data` | Database and file contents. This folder is all you need to back up. |
| `INVITE_CODE` | *(unset)* | If set (12+ characters), accounts can be created from the plugin with this code. |
| `MAX_FILE_SIZE_MB` | `100` | Largest single file. |
| `MAX_USER_STORAGE_MB` | `0` | Storage per account including history; `0` = unlimited. |
| `SESSION_TTL_DAYS` | `90` | Idle time after which a device is signed out. |
| `HISTORY_RETENTION_DAYS` | `30` | How long old versions are kept. |
| `AUTH_RATE_LIMIT_PER_MINUTE` | `10` | Login attempts per IP address per minute. |
| `TRUST_PROXY` | `false` | Set `true` behind a reverse proxy so rate limiting sees real client addresses. |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`. |

### Admin CLI

`pnpm cli <command>`, or `docker compose exec server vault-sync <command>`.
It can be used while the server is running.

```
user add <username> [--generate | --password-stdin]
user passwd <username> [--generate | --password-stdin]    signs out all devices
user list
user delete <username> --yes
vault list
vault delete <vault-id> --yes
gc                                                        prune history now
```

### Backups

Stop the server (or use a file-system snapshot) and copy `DATA_DIR`. If you
ever restore an older backup, devices notice that the server went back in
time, compare everything by content again, and keep both versions wherever
they differ.

## Development

```sh
pnpm install
pnpm test          # all packages
pnpm typecheck
pnpm build         # server bundle in packages/server/dist, plugin in packages/plugin/main.js
pnpm dev:server    # run the server from source with reload
```

The plugin's sync logic (`packages/plugin/src/sync`) does not depend on
Obsidian. The tests run it as several simulated devices against a real server
instance, including randomized concurrent edits that must converge, and run
the plugin class itself against a small stand-in for the Obsidian API
(`packages/plugin/test/fake-obsidian.ts`).

### Protocol in brief

Each vault has a sequence number that increases with every accepted change.

- `GET /api/vaults/:id/changes?since=<n>`: everything newer than the device's cursor.
- `POST /api/vaults/:id/blobs/check`, `PUT`/`GET /api/vaults/:id/blobs/:sha256`: content, addressed by hash (moving a file uploads nothing).
- `POST /api/vaults/:id/commit`: a batch of `put`/`delete` changes, each naming the version it is based on (`baseSeq`). Stale changes come back as `conflict` with the server's current entry.
- `GET /api/vaults/:id/history?path=…`: stored versions of a file.
- `WS /api/vaults/:id/events`: "this vault changed" notifications; the first message must be `{"type":"auth","token":"…"}`.

Types for all of it are in `packages/shared/src/protocol.ts`.

## Known limitations

- Whole files are transferred, not differences. Fine for notes and typical
  attachments; very large files that change often are a poor fit.
- Files are held in memory while transferring, so the size limit should stay
  moderate for phones.
- Two files whose names differ only in upper/lower case cannot both be synced
  (they could not coexist on macOS, Windows or iOS). The second one is reported
  and skipped.
- Changes in the settings folder are picked up on the timer, not instantly,
  and need an Obsidian restart on the receiving device to take effect.
