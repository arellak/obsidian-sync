import { diff3Merge } from "node-diff3";

/** Files that are merged line by line when two devices edit them at once. */
const MERGEABLE_EXTENSIONS = new Set(["md", "markdown", "txt"]);
export const MAX_MERGE_BYTES = 1024 * 1024;

export function isMergeablePath(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 && MERGEABLE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/** Splits text into lines, keeping each line's terminator so the text can be reassembled exactly. */
export function splitLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (;;) {
    const end = text.indexOf("\n", start);
    if (end === -1) break;
    lines.push(text.slice(start, end + 1));
    start = end + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

/**
 * Three-way merge of two edited versions of the same text.
 *
 * Returns the merged text when the edits touch different lines (or are
 * identical), and null when both sides changed the same lines differently.
 */
export function mergeText(local: string, base: string, remote: string): string | null {
  if (local === remote) return local;
  if (local === base) return remote;
  if (remote === base) return local;

  const regions = diff3Merge(splitLines(local), splitLines(base), splitLines(remote), {
    excludeFalseConflicts: true,
  });
  const merged: string[] = [];
  for (const region of regions) {
    if (region.ok === undefined) return null;
    merged.push(...region.ok);
  }
  return merged.join("");
}
