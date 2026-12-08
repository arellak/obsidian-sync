import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, mkdirSync, readdirSync, rmSync, type ReadStream } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { HttpError } from "./errors.ts";

/**
 * Content-addressed file storage: `<dataDir>/blobs/<vaultId>/<ab>/<sha256>`.
 *
 * Callers must pass a validated vault id (UUID) and hash (64 hex characters);
 * no client-supplied path ever reaches the file system.
 */
export class BlobStore {
  private readonly blobDir: string;
  private readonly tmpDir: string;

  constructor(dataDir: string) {
    this.blobDir = join(dataDir, "blobs");
    this.tmpDir = join(dataDir, "tmp");
    mkdirSync(this.blobDir, { recursive: true });
    // Anything left in tmp is an upload that was interrupted by a restart.
    rmSync(this.tmpDir, { recursive: true, force: true });
    mkdirSync(this.tmpDir, { recursive: true });
  }

  pathFor(vaultId: string, hash: string): string {
    return join(this.blobDir, vaultId, hash.slice(0, 2), hash);
  }

  /**
   * Streams `source` to disk while hashing it. The blob only becomes visible
   * once the content is complete and matches `expectedHash`.
   */
  async write(vaultId: string, expectedHash: string, source: Readable, maxSize: number): Promise<number> {
    const tmpPath = join(this.tmpDir, randomUUID());
    const hasher = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > maxSize) {
          callback(new HttpError(413, "file_too_large", `File is larger than the limit of ${maxSize} bytes`));
          return;
        }
        hasher.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, createWriteStream(tmpPath, { flags: "wx", flush: true }));
      const actualHash = hasher.digest("hex");
      if (actualHash !== expectedHash) {
        throw new HttpError(422, "hash_mismatch", "Uploaded content does not match the declared SHA-256 hash");
      }
      const finalPath = this.pathFor(vaultId, expectedHash);
      await mkdir(dirname(finalPath), { recursive: true });
      await rename(tmpPath, finalPath);
      return size;
    } catch (err) {
      await rm(tmpPath, { force: true });
      throw err;
    }
  }

  /** Stores content that is already in memory and whose hash the caller computed from it. */
  async writeBuffer(vaultId: string, hash: string, data: Uint8Array): Promise<void> {
    const tmpPath = join(this.tmpDir, randomUUID());
    try {
      await writeFile(tmpPath, data, { flag: "wx", flush: true });
      const finalPath = this.pathFor(vaultId, hash);
      await mkdir(dirname(finalPath), { recursive: true });
      await rename(tmpPath, finalPath);
    } catch (err) {
      await rm(tmpPath, { force: true });
      throw err;
    }
  }

  read(vaultId: string, hash: string): ReadStream {
    return createReadStream(this.pathFor(vaultId, hash));
  }

  /** The given blobs one after the other, as a single stream. */
  readAll(vaultId: string, hashes: string[]): Readable {
    const store = this;
    return Readable.from(
      (async function* () {
        for (const hash of hashes) yield* store.read(vaultId, hash);
      })(),
      { objectMode: false },
    );
  }

  /** Synchronous on purpose: garbage collection must not interleave with uploads. */
  removeSync(vaultId: string, hash: string): void {
    rmSync(this.pathFor(vaultId, hash), { force: true });
  }

  removeVaultSync(vaultId: string): void {
    rmSync(join(this.blobDir, vaultId), { recursive: true, force: true });
  }

  listVaultDirsSync(): string[] {
    return readdirSync(this.blobDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  }
}
