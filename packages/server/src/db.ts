import { DatabaseSync, type StatementSync, type SQLInputValue } from "node:sqlite";

export const DATABASE_FILE = "vault-sync.db";

const MIGRATIONS: string[] = [
  `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;

  -- One row per signed-in device. The token itself is never stored, only its SHA-256.
  CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX devices_user ON devices(user_id);

  CREATE TABLE vaults (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, name)
  ) STRICT;

  -- File contents, stored on disk and addressed by SHA-256 within a vault.
  CREATE TABLE blobs (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, hash)
  ) STRICT, WITHOUT ROWID;

  -- Current state of every path, including tombstones for deleted paths.
  CREATE TABLE files (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    path_key TEXT NOT NULL,
    seq INTEGER NOT NULL,
    deleted INTEGER NOT NULL,
    hash TEXT,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    device_id TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, path)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX files_seq ON files(vault_id, seq);
  CREATE INDEX files_key ON files(vault_id, path_key);

  -- Append-only history. The newest row per path mirrors the files table.
  CREATE TABLE versions (
    vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    path TEXT NOT NULL,
    deleted INTEGER NOT NULL,
    hash TEXT,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    device_id TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (vault_id, seq)
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX versions_path ON versions(vault_id, path, seq);
  CREATE INDEX versions_hash ON versions(vault_id, hash);
  `,
  `
  -- End-to-end encrypted vaults: what devices need to unlock the vault with
  -- its passphrase (JSON, opaque to the server) and the key's fingerprint.
  -- Both stay NULL for plain vaults.
  ALTER TABLE vaults ADD COLUMN encryption TEXT;
  ALTER TABLE vaults ADD COLUMN key_id TEXT;

  -- Content stored in chunks: the blob has no file of its own, it is the
  -- concatenation of the listed chunk blobs. "chunks" is their number, 0 for
  -- content stored whole.
  ALTER TABLE blobs ADD COLUMN chunks INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE blob_chunks (
    vault_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    idx INTEGER NOT NULL,
    chunk_hash TEXT NOT NULL,
    PRIMARY KEY (vault_id, hash, idx),
    FOREIGN KEY (vault_id, hash) REFERENCES blobs(vault_id, hash) ON DELETE CASCADE
  ) STRICT, WITHOUT ROWID;
  CREATE INDEX blob_chunks_chunk ON blob_chunks(vault_id, chunk_hash);
  `,
];

export interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  created_at: number;
}

export interface DeviceRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  created_at: number;
  last_seen_at: number;
}

export interface VaultRow {
  id: string;
  user_id: string;
  name: string;
  seq: number;
  created_at: number;
  encryption: string | null;
  key_id: string | null;
}

export interface BlobRow {
  vault_id: string;
  hash: string;
  size: number;
  created_at: number;
  chunks: number;
}

export interface FileRow {
  vault_id: string;
  path: string;
  path_key: string;
  seq: number;
  deleted: number;
  hash: string | null;
  size: number;
  mtime: number;
  device_id: string | null;
  updated_at: number;
}

export interface VersionRow {
  seq: number;
  path: string;
  deleted: number;
  hash: string | null;
  size: number;
  mtime: number;
  device_id: string | null;
  device_name: string | null;
  created_at: number;
}

/** Thin wrapper around node:sqlite with a statement cache and transactions. */
export class Database {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();
  private inTransaction = false;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    const current = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (current > MIGRATIONS.length) {
      throw new Error(
        `Database schema version ${current} is newer than this server supports (${MIGRATIONS.length}). Upgrade the server.`,
      );
    }
    for (let version = current; version < MIGRATIONS.length; version++) {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.exec(MIGRATIONS[version]!);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    }
  }

  private stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  get<T>(sql: string, ...params: SQLInputValue[]): T | undefined {
    return this.stmt(sql).get(...params) as T | undefined;
  }

  all<T>(sql: string, ...params: SQLInputValue[]): T[] {
    return this.stmt(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.stmt(sql).run(...params).changes);
  }

  /** Runs `fn` atomically. node:sqlite is synchronous, so nothing else can interleave. */
  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    } finally {
      this.inTransaction = false;
    }
  }

  close(): void {
    this.statements.clear();
    if (this.db.isOpen) this.db.close();
  }
}
