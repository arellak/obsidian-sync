import { describe, expect, it } from "vitest";
import { isValidVaultPath, pathKey, validateVaultPath } from "../src/index.ts";

describe("validateVaultPath", () => {
  it.each([
    "note.md",
    "Folder/Sub folder/Note with spaces.md",
    ".obsidian/plugins/x/data.json",
    "日本語/ノート.md",
    "café.md",
    "a..b/c...md",
    "__proto__",
  ])("accepts %j", (path) => {
    expect(validateVaultPath(path)).toBeNull();
    expect(isValidVaultPath(path)).toBe(true);
  });

  it.each([
    ["", "empty"],
    ["/absolute.md", "empty segment"],
    ["trailing/", "empty segment"],
    ["double//slash.md", "empty segment"],
    ["../escape.md", "relative"],
    ["a/../b.md", "relative"],
    ["a/./b.md", "relative"],
    ["..", "relative"],
    ["back\\slash.md", "backslash"],
    ["nul\u0000.md", "control"],
    ["tab\t.md", "control"],
    ["café.md", "NFC"],
    ["x".repeat(1025), "longer"],
    ["日".repeat(400), "longer"],
  ])("rejects %j", (path, reason) => {
    expect(validateVaultPath(path)).toContain(reason);
  });

  it("rejects non-strings", () => {
    for (const value of [null, undefined, 42, {}, ["a.md"]]) {
      expect(validateVaultPath(value)).not.toBeNull();
    }
  });
});

describe("pathKey", () => {
  it("folds case and Unicode normalization", () => {
    expect(pathKey("Folder/NOTE.md")).toBe(pathKey("folder/note.md"));
    expect(pathKey("café.md")).toBe(pathKey("café.md"));
    expect(pathKey("a.md")).not.toBe(pathKey("b.md"));
  });
});
