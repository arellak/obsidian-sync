/**
 * What to do with one path, given three content hashes (null = no file):
 *
 *   local   what is on this device right now
 *   base    what both sides had the last time this device synced the path
 *   remote  what the server has right now
 */
export type Action =
  /** Both sides agree. Nothing to transfer. */
  | "synced"
  /** Only this device changed the file: upload it. */
  | "push_put"
  /** Only this device deleted the file: delete it on the server. */
  | "push_delete"
  /** Only the server changed: download. */
  | "pull_put"
  /** Only the server deleted the file: delete it here. */
  | "pull_delete"
  /** Both sides have different new content: merge or keep both. */
  | "conflict";

export function decide(local: string | null, base: string | null, remote: string | null): Action {
  if (local === remote) return "synced";
  if (base === remote) return local === null ? "push_delete" : "push_put";
  if (base === local) return remote === null ? "pull_delete" : "pull_put";

  // All three differ. An edit always beats a deletion, so nothing is lost.
  if (local === null) return "pull_put";
  if (remote === null) return "push_put";
  return "conflict";
}
