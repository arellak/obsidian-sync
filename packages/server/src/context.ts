import type { AuthService } from "./auth.ts";
import type { BlobStore } from "./blobstore.ts";
import type { Config } from "./config.ts";
import type { Database } from "./db.ts";
import type { Hub } from "./hub.ts";

export interface AppContext {
  config: Config;
  db: Database;
  blobs: BlobStore;
  auth: AuthService;
  hub: Hub;
  version: string;
}
