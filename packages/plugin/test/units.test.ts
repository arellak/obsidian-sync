import { describe, expect, it } from "vitest";
import { eventsUrl, isInsecureUrl, normalizeServerUrl } from "../src/sync/api.ts";
import { decide } from "../src/sync/decide.ts";
import { decodeText, encodeText, sha256Hex } from "../src/sync/hash.ts";
import { createIgnore, parseIgnorePatterns } from "../src/sync/ignore.ts";
import { isMergeablePath, mergeText, splitLines } from "../src/sync/merge.ts";
import { deserializeState, emptyState, serializeState } from "../src/sync/state.ts";

describe("decide", () => {
  const A = "aaa";
  const B = "bbb";
  const C = "ccc";
  it.each([
    // local, base, remote, expected
    [null, null, null, "synced"],
    [A, A, A, "synced"],
    [A, null, A, "synced"], // both sides created the same content
    [A, B, A, "synced"], // both sides made the same edit
    [null, A, null, "synced"], // both sides deleted
    [A, null, null, "push_put"], // new local file
    [B, A, A, "push_put"], // local edit
    [null, A, A, "push_delete"], // local deletion
    [null, null, A, "pull_put"], // new remote file
    [A, A, B, "pull_put"], // remote edit
    [A, A, null, "pull_delete"], // remote deletion
    [null, A, B, "pull_put"], // deleted here, edited there: the edit wins
    [B, A, null, "push_put"], // edited here, deleted there: the edit wins
    [B, A, C, "conflict"], // edited differently on both sides
    [A, null, B, "conflict"], // created differently on both sides
  ] as const)("local=%s base=%s remote=%s -> %s", (local, base, remote, expected) => {
    expect(decide(local, base, remote)).toBe(expected);
  });

  it("never deletes anything when the three versions all differ", () => {
    const values = [null, A, B, C];
    for (const local of values)
      for (const base of values)
        for (const remote of values) {
          const action = decide(local, base, remote);
          if (action === "pull_delete") expect(local).toBe(base);
          if (action === "push_delete") expect(remote).toBe(base);
        }
  });
});

describe("mergeText", () => {
  const base = "# Title\n\nfirst paragraph\n\nsecond paragraph\n\nthird paragraph\n";

  it("combines edits to different parts of a note", () => {
    const local = base.replace("first paragraph", "first paragraph, edited on the laptop");
    const remote = base.replace("third paragraph", "third paragraph, edited on the phone") + "\nappended on the phone\n";
    expect(mergeText(local, base, remote)).toBe(
      "# Title\n\nfirst paragraph, edited on the laptop\n\nsecond paragraph\n\nthird paragraph, edited on the phone\n\nappended on the phone\n",
    );
  });

  it("refuses to merge edits to the same line", () => {
    const local = base.replace("second paragraph", "second paragraph (laptop)");
    const remote = base.replace("second paragraph", "second paragraph (phone)");
    expect(mergeText(local, base, remote)).toBeNull();
  });

  it("accepts identical edits on both sides", () => {
    const edited = base.replace("second", "2nd");
    expect(mergeText(edited, base, edited)).toBe(edited);
    const local = edited + "local addition\n";
    const remote = edited.replace("# Title", "# New title");
    expect(mergeText(local, base, remote)).toBe(remote + "local addition\n");
  });

  it("handles one-sided changes and deletions of lines", () => {
    expect(mergeText(base, base, "new")).toBe("new");
    expect(mergeText("new", base, base)).toBe("new");
    const local = base.replace("first paragraph\n\n", "");
    const remote = base + "tail\n";
    expect(mergeText(local, base, remote)).toBe("# Title\n\nsecond paragraph\n\nthird paragraph\ntail\n");
  });

  it("preserves line endings and a missing final newline", () => {
    expect(splitLines("a\r\nb\n\nc")).toEqual(["a\r\n", "b\n", "\n", "c"]);
    expect(splitLines("")).toEqual([]);
    const crlf = "one\r\ntwo\r\nthree";
    expect(mergeText(crlf.replace("one", "ONE"), crlf, crlf.replace("three", "THREE"))).toBe("ONE\r\ntwo\r\nTHREE");
  });

  it("only merges plain text notes", () => {
    expect(isMergeablePath("Folder/Note.md")).toBe(true);
    expect(isMergeablePath("todo.TXT")).toBe(true);
    expect(isMergeablePath("drawing.canvas")).toBe(false);
    expect(isMergeablePath(".obsidian/app.json")).toBe(false);
    expect(isMergeablePath("image.png")).toBe(false);
    expect(isMergeablePath("folder.md/noext")).toBe(false);
    expect(isMergeablePath(".md")).toBe(false);
  });
});

describe("ignore rules", () => {
  const ignore = createIgnore(
    parseIgnorePatterns(`
      # comments and blank lines are skipped

      Private/
      *.tmp
      .obsidian/workspace*.json
      Archive/**/raw
      /root-only.md
      Daily/2020-??-01.md
    `),
  );

  it.each([
    "Private/diary.md",
    "Private/deep/er/file.png",
    "Work/Private/x.md",
    "scratch.tmp",
    "a/b/c.tmp",
    ".obsidian/workspace.json",
    ".obsidian/workspace-mobile.json",
    "Archive/raw",
    "Archive/2020/raw/file.bin",
    "Archive/a/b/raw",
    "root-only.md",
    "Daily/2020-03-01.md",
  ])("ignores %s", (path) => expect(ignore(path)).toBe(true));

  it.each([
    "Private", // a file, not the folder
    "Privateer/notes.md",
    "note.tmp.md",
    ".obsidian/app.json",
    "sub/.obsidian/workspace.json",
    "Archive/2020/cooked/file.bin",
    "sub/root-only.md",
    "Daily/2020-03-02.md",
    "Daily/2020-3-01.md",
  ])("keeps %s", (path) => expect(ignore(path)).toBe(false));

  it("treats special characters literally", () => {
    const literal = createIgnore(["notes (old)/", "a+b.md", "[draft].md"]);
    expect(literal("notes (old)/x.md")).toBe(true);
    expect(literal("a+b.md")).toBe(true);
    expect(literal("aab.md")).toBe(false);
    expect(literal("[draft].md")).toBe(true);
    expect(literal("d.md")).toBe(false);
  });

  it("ignores nothing without rules", () => {
    expect(createIgnore([])("anything.md")).toBe(false);
    expect(createIgnore(["", "  ", "# only a comment"])("anything.md")).toBe(false);
  });
});

describe("state", () => {
  it("round-trips through JSON, including awkward file names", () => {
    const state = emptyState("vault-1");
    state.cursor = 42;
    state.files.set("__proto__", { base: { hash: "h1", size: 1, mtime: 2 } });
    state.files.set("constructor", { remote: { seq: 3, hash: null, size: 0, mtime: 4 } });
    state.files.set("a/b.md", { base: { hash: "h", size: 5, mtime: 6 }, remote: { seq: 7, hash: "h", size: 5, mtime: 6 } });
    const restored = deserializeState(JSON.parse(JSON.stringify(serializeState(state))), "vault-1");
    expect(restored.cursor).toBe(42);
    expect([...restored.files.entries()]).toEqual([...state.files.entries()]);
    expect(({} as any).base).toBeUndefined();
  });

  it("starts fresh for another vault or damaged data", () => {
    const state = emptyState("vault-1");
    state.cursor = 9;
    state.files.set("a.md", { base: { hash: "h", size: 1, mtime: 1 } });
    const saved = JSON.parse(JSON.stringify(serializeState(state)));
    for (const raw of [
      null,
      undefined,
      "text",
      42,
      {},
      { ...saved, version: 99 },
      { ...saved, cursor: -1 },
      { ...saved, cursor: "9" },
      { ...saved, files: {} },
      { ...saved, files: [["a.md", { base: { hash: 1 } }]] },
      { ...saved, files: [["a.md", { remote: { seq: "x" } }]] },
      { ...saved, files: [[1, {}]] },
    ]) {
      const restored = deserializeState(raw, "vault-1");
      expect(restored.cursor).toBe(0);
      expect(restored.files.size).toBe(0);
    }
    expect(deserializeState(saved, "vault-2").files.size).toBe(0);
    expect(deserializeState(saved, "vault-1").files.size).toBe(1);
  });
});

describe("helpers", () => {
  it("hashes content", async () => {
    expect(await sha256Hex(encodeText(""))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(await sha256Hex(encodeText("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("detects non-text data", () => {
    expect(decodeText(encodeText("héllo"))).toBe("héllo");
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x00]).buffer)).toBeNull();
  });

  it("normalizes server addresses", () => {
    expect(normalizeServerUrl(" sync.example.com/ ")).toBe("https://sync.example.com");
    expect(normalizeServerUrl("http://nas.local:8787//")).toBe("http://nas.local:8787");
    expect(normalizeServerUrl("HTTPS://Example.com/base/")).toBe("https://example.com/base");
    expect(normalizeServerUrl("https://sync.example.com:8443/?x=1#y")).toBe("https://sync.example.com:8443");
    expect(normalizeServerUrl("")).toBe("");
    expect(normalizeServerUrl("ftp://example.com")).toBe("");
    expect(normalizeServerUrl("https://user:secret@example.com")).toBe("");
    expect(normalizeServerUrl("https://exa mple.com")).toBe("");
  });

  it("warns about unencrypted connections, except to this machine", () => {
    expect(isInsecureUrl("http://nas.local:8787")).toBe(true);
    expect(isInsecureUrl("http://192.168.1.5")).toBe(true);
    expect(isInsecureUrl("http://localhost.evil.com")).toBe(true);
    expect(isInsecureUrl("http://localhost:8787")).toBe(false);
    expect(isInsecureUrl("http://127.0.0.1:8787")).toBe(false);
    expect(isInsecureUrl("http://[::1]:8787")).toBe(false);
    expect(isInsecureUrl("https://sync.example.com")).toBe(false);
  });

  it("derives the WebSocket address", () => {
    expect(eventsUrl("https://sync.example.com", "v1")).toBe("wss://sync.example.com/api/vaults/v1/events");
    expect(eventsUrl("http://localhost:8787", "v1")).toBe("ws://localhost:8787/api/vaults/v1/events");
  });
});
