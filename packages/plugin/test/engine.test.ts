import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiError, NetworkError, eventsUrl } from "../src/sync/api.ts";
import { encodeText, sha256Hex } from "../src/sync/hash.ts";
import { createIgnore } from "../src/sync/ignore.ts";
import { LiveConnection } from "../src/sync/live.ts";
import type { HttpFn } from "../src/sync/types.ts";
import { clean, createAccount, fetchHttp, startServer, type Account, type Device, type TestServer } from "./helpers.ts";

let server: TestServer;
let account: Account;
let laptop: Device;
let phone: Device;

beforeEach(async () => {
  server = await startServer();
  account = await createAccount(server);
  laptop = await account.device("laptop");
  phone = await account.device("phone");
});
afterEach(async () => {
  await server.close();
});

/** Syncs devices repeatedly until nothing moves any more. */
async function settle(...devices: Device[]): Promise<void> {
  for (let pass = 0; pass < 6; pass++) {
    let moved = 0;
    for (const device of devices) {
      const r = clean(await device.sync());
      moved += r.uploaded + r.downloaded + r.deletedLocal + r.deletedRemote + r.merged + r.conflicts.length;
    }
    if (moved === 0) return;
  }
  throw new Error("devices did not settle");
}

/** Wraps HTTP so a test can observe or disturb individual requests. */
function intercept(hook: (request: { method: string; url: string }) => void | Promise<void>): HttpFn {
  return async (request) => {
    await hook(request);
    return fetchHttp(request);
  };
}

describe("basic syncing", () => {
  it("uploads a vault from one device and downloads it on another", async () => {
    laptop.fs.set("Welcome.md", "# Welcome");
    laptop.fs.set("Projects/Plan.md", "the plan");
    laptop.fs.set("Attachments/pixel.png", new Uint8Array([137, 80, 78, 71, 0, 255]).buffer);
    laptop.fs.set("empty.md", "");

    const up = clean(await laptop.sync());
    expect(up).toMatchObject({ uploaded: 4, downloaded: 0, rounds: 1 });

    const down = clean(await phone.sync());
    expect(down).toMatchObject({ uploaded: 0, downloaded: 4 });
    expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());
    expect(new Uint8Array(phone.fs.files.get("Attachments/pixel.png")!.data)).toEqual(new Uint8Array([137, 80, 78, 71, 0, 255]));
    // Modification times travel with the files.
    expect(phone.fs.files.get("Welcome.md")!.mtime).toBe(laptop.fs.files.get("Welcome.md")!.mtime);
  });

  it("does nothing when nothing changed", async () => {
    laptop.fs.set("a.md", "a");
    await settle(laptop, phone);
    for (const device of [laptop, phone]) {
      expect(clean(await device.sync())).toMatchObject({ uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0, rounds: 1 });
    }
  });

  it("propagates edits in both directions", async () => {
    laptop.fs.set("a.md", "v1");
    laptop.fs.set("b.md", "v1");
    await settle(laptop, phone);

    laptop.fs.set("a.md", "v2 from laptop");
    phone.fs.set("b.md", "v2 from phone");
    await settle(laptop, phone);

    expect(laptop.fs.snapshot()).toEqual({ "a.md": "v2 from laptop", "b.md": "v2 from phone" });
    expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());
  });

  it("propagates deletions", async () => {
    laptop.fs.set("keep.md", "keep");
    laptop.fs.set("gone.md", "gone");
    await settle(laptop, phone);

    laptop.fs.delete("gone.md");
    expect(clean(await laptop.sync())).toMatchObject({ deletedRemote: 1 });
    expect(clean(await phone.sync())).toMatchObject({ deletedLocal: 1 });
    expect(phone.fs.removed).toEqual(["gone.md"]);
    expect(phone.fs.paths()).toEqual(["keep.md"]);

    // The path can be reused afterwards.
    phone.fs.set("gone.md", "back again");
    await settle(phone, laptop);
    expect(laptop.fs.text("gone.md")).toBe("back again");
  });

  it("moves files without uploading their content again", async () => {
    const uploads: string[] = [];
    const watched = await account.device(
      "desktop",
      {},
      intercept((request) => {
        if (request.method === "PUT") uploads.push(request.url);
      }),
    );
    watched.fs.set("Inbox/photo.jpg", "pretend this is a large photo");
    watched.fs.set("Inbox/note.md", "note");
    await settle(watched, phone);
    expect(uploads).toHaveLength(2);

    watched.fs.rename("Inbox/photo.jpg", "Archive/2026/photo.jpg");
    watched.fs.rename("Inbox/note.md", "Archive/2026/note.md");
    expect(clean(await watched.sync())).toMatchObject({ uploaded: 2, deletedRemote: 2 });
    expect(uploads).toHaveLength(2);

    await settle(phone);
    expect(phone.fs.paths()).toEqual(["Archive/2026/note.md", "Archive/2026/photo.jpg"]);
  });

  it("handles a rename that only changes letter case", async () => {
    laptop.fs.set("readme.md", "text");
    await settle(laptop, phone);
    laptop.fs.rename("readme.md", "README.md");
    await settle(laptop, phone);
    expect(phone.fs.paths()).toEqual(["README.md"]);
    expect(phone.fs.text("README.md")).toBe("text");
  });

  it("syncs unusual file names", async () => {
    const names = ["日本語/ノート.md", "Ünïcödé & symbols (1) [x].md", "__proto__", "constructor", "dots.in.name.tar.gz", "no extension"];
    for (const name of names) laptop.fs.set(name, `content of ${name}`);
    await settle(laptop, phone);
    expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());
    expect(phone.fs.paths()).toHaveLength(names.length);
  });

  it("syncs a vault larger than one batch", async () => {
    for (let i = 0; i < 250; i++) laptop.fs.set(`notes/${String(i).padStart(3, "0")}.md`, `note ${i % 40}`);
    expect(clean(await laptop.sync())).toMatchObject({ uploaded: 250 });
    expect(clean(await phone.sync())).toMatchObject({ downloaded: 250 });
    expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());

    for (let i = 0; i < 250; i += 2) phone.fs.delete(`notes/${String(i).padStart(3, "0")}.md`);
    const blocked = await phone.sync();
    expect(blocked.blockedDeletes).toHaveLength(125);
    clean(await phone.sync({ massDelete: "allow" }));
    await settle(laptop);
    expect(laptop.fs.paths()).toHaveLength(125);
  });

  it("only reads files whose size or time changed", async () => {
    for (let i = 0; i < 20; i++) laptop.fs.set(`n${i}.md`, `note ${i}`);
    await settle(laptop);
    let reads = 0;
    const read = laptop.fs.read.bind(laptop.fs);
    laptop.fs.read = (path) => {
      reads += 1;
      return read(path);
    };
    await laptop.sync();
    expect(reads).toBe(0);
    laptop.fs.set("n3.md", "changed");
    await laptop.sync();
    expect(reads).toBe(2); // once to detect the change, once to upload
  });
});

describe("conflicts", () => {
  const note = "# Shopping\n\n- milk\n- bread\n\n# Todo\n\n- call mum\n";

  it("merges edits to different parts of a note", async () => {
    laptop.fs.set("list.md", note);
    await settle(laptop, phone);

    laptop.fs.set("list.md", note.replace("- bread", "- bread\n- cheese"));
    phone.fs.set("list.md", note.replace("- call mum", "- call mum\n- pay rent"));

    clean(await laptop.sync());
    const merged = await phone.sync();
    expect(merged).toMatchObject({ merged: 1, conflicts: [], uploaded: 1 });
    await settle(laptop, phone);

    const expected = "# Shopping\n\n- milk\n- bread\n- cheese\n\n# Todo\n\n- call mum\n- pay rent\n";
    expect(phone.fs.snapshot()).toEqual({ "list.md": expected });
    expect(laptop.fs.snapshot()).toEqual({ "list.md": expected });
  });

  it("keeps both versions when the same lines were edited", async () => {
    laptop.fs.set("list.md", note);
    await settle(laptop, phone);

    laptop.fs.set("list.md", note.replace("- milk", "- oat milk"));
    phone.fs.set("list.md", note.replace("- milk", "- soy milk"));

    clean(await laptop.sync());
    const result = await phone.sync();
    const copy = "list (conflict phone 2026-01-02 030405).md";
    expect(result.conflicts).toEqual([{ path: "list.md", copy }]);
    await settle(laptop, phone);

    const expected = { "list.md": note.replace("- milk", "- oat milk"), [copy]: note.replace("- milk", "- soy milk") };
    expect(phone.fs.snapshot()).toEqual(expected);
    expect(laptop.fs.snapshot()).toEqual(expected);
  });

  it("never merges binary or structured files", async () => {
    laptop.fs.set("board.canvas", '{"nodes":[\n1\n,\n2\n]}');
    laptop.fs.set("pic.png", "AAAA\nBBBB\nCCCC\n");
    await settle(laptop, phone);

    laptop.fs.set("board.canvas", '{"nodes":[\n1\n,\n2\n,\n3\n]}');
    phone.fs.set("board.canvas", '{"nodes":[\n0\n,\n1\n,\n2\n]}');
    laptop.fs.set("pic.png", "AAAA\nBBBB\nCCCC\nDDDD\n");
    phone.fs.set("pic.png", "0000\nAAAA\nBBBB\nCCCC\n");

    clean(await laptop.sync());
    const result = await phone.sync();
    expect(result.merged).toBe(0);
    expect(result.conflicts.map((c) => c.path).sort()).toEqual(["board.canvas", "pic.png"]);
    await settle(laptop, phone);
    expect(laptop.fs.paths()).toHaveLength(4);
    expect(laptop.fs.snapshot()).toEqual(phone.fs.snapshot());
    expect(laptop.fs.text("pic.png")).toBe("AAAA\nBBBB\nCCCC\nDDDD\n");
    expect(laptop.fs.text("pic (conflict phone 2026-01-02 030405).png")).toBe("0000\nAAAA\nBBBB\nCCCC\n");
  });

  it("keeps both versions when merging is switched off", async () => {
    const tablet = await account.device("tablet", { mergeText: false });
    laptop.fs.set("list.md", note);
    await settle(laptop, tablet);
    laptop.fs.set("list.md", note + "laptop\n");
    tablet.fs.set("list.md", "tablet\n" + note);
    clean(await laptop.sync());
    expect((await tablet.sync()).conflicts).toHaveLength(1);
  });

  it("keeps both when two devices create the same path independently", async () => {
    laptop.fs.set("Untitled.md", "laptop's idea");
    phone.fs.set("Untitled.md", "phone's idea");
    clean(await laptop.sync());
    const result = await phone.sync();
    expect(result.conflicts).toHaveLength(1);
    await settle(laptop, phone);
    expect(laptop.fs.snapshot()).toEqual({
      "Untitled.md": "laptop's idea",
      "Untitled (conflict phone 2026-01-02 030405).md": "phone's idea",
    });
    expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());
  });

  it("does not report a conflict when both devices made the same change", async () => {
    laptop.fs.set("same.md", "identical");
    phone.fs.set("same.md", "identical");
    clean(await laptop.sync());
    expect(clean(await phone.sync())).toMatchObject({ uploaded: 0, downloaded: 0, conflicts: [] });
  });

  it("lets an edit win over a deletion, whichever syncs first", async () => {
    laptop.fs.set("one.md", "v1");
    laptop.fs.set("two.md", "v1");
    await settle(laptop, phone);

    laptop.fs.delete("one.md");
    phone.fs.set("one.md", "edited on phone");
    phone.fs.delete("two.md");
    laptop.fs.set("two.md", "edited on laptop");

    await settle(laptop, phone);
    const expected = { "one.md": "edited on phone", "two.md": "edited on laptop" };
    expect(laptop.fs.snapshot()).toEqual(expected);
    expect(phone.fs.snapshot()).toEqual(expected);
  });

  it("resolves a race where another device commits in the middle of a sync", async () => {
    laptop.fs.set("list.md", note);
    await settle(laptop, phone);

    let raced = false;
    const slow = await account.device(
      "tablet",
      {},
      intercept(async (request) => {
        // Just before the tablet commits, the laptop gets its change in first.
        if (!raced && request.url.endsWith("/commit")) {
          raced = true;
          laptop.fs.set("list.md", note.replace("- bread", "- bread\n- cheese"));
          clean(await laptop.sync());
        }
      }),
    );
    await settle(slow);
    slow.fs.set("list.md", note + "- from the tablet\n");
    const result = clean(await slow.sync());
    expect(raced).toBe(true);
    expect(result.rounds).toBeGreaterThan(1);
    expect(result.merged).toBe(1);

    await settle(laptop, slow);
    expect(laptop.fs.text("list.md")).toBe(note.replace("- bread", "- bread\n- cheese") + "- from the tablet\n");
    expect(slow.fs.snapshot()).toEqual(laptop.fs.snapshot());
  });

  it("falls back to keeping both when the common ancestor is gone from the server", async () => {
    laptop.fs.set("list.md", note);
    await settle(laptop, phone);
    laptop.fs.set("list.md", note + "laptop\n");
    phone.fs.set("list.md", "phone\n" + note);
    clean(await laptop.sync());

    // History is pruned before the phone gets to sync.
    const { db, blobs } = server.app.ctx;
    const baseHash = await sha256Hex(encodeText(note));
    db.run("DELETE FROM versions WHERE hash = ?", baseHash);
    db.run("DELETE FROM blobs WHERE hash = ?", baseHash);
    blobs.removeSync(account.vaultId, baseHash);

    const result = await phone.sync();
    expect(result).toMatchObject({ merged: 0, errors: [] });
    expect(result.conflicts).toHaveLength(1);
  });
});

describe("safeguards", () => {
  async function seed(count: number): Promise<void> {
    for (let i = 0; i < count; i++) laptop.fs.set(`note-${i}.md`, `note ${i}`);
    await settle(laptop, phone);
  }

  it("holds back a mass deletion until it is confirmed", async () => {
    await seed(20);
    for (let i = 0; i < 15; i++) phone.fs.delete(`note-${i}.md`);
    phone.fs.set("new.md", "unrelated work still syncs");

    const blocked = await phone.sync();
    expect(blocked.blockedDeletes).toHaveLength(15);
    expect(blocked).toMatchObject({ deletedRemote: 0, uploaded: 1 });
    await settle(laptop);
    expect(laptop.fs.paths()).toHaveLength(21);

    const confirmed = clean(await phone.sync({ massDelete: "allow" }));
    expect(confirmed.deletedRemote).toBe(15);
    await settle(laptop);
    expect(laptop.fs.paths()).toHaveLength(6);
  });

  it("can restore the files instead", async () => {
    await seed(20);
    for (let i = 0; i < 15; i++) phone.fs.delete(`note-${i}.md`);
    expect((await phone.sync()).blockedDeletes).toHaveLength(15);

    const restored = clean(await phone.sync({ massDelete: "restore" }));
    expect(restored.downloaded).toBe(15);
    expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());
    await settle(laptop, phone);
    expect(laptop.fs.paths()).toHaveLength(20);
  });

  it("lets ordinary deletions through", async () => {
    await seed(20);
    for (let i = 0; i < 5; i++) phone.fs.delete(`note-${i}.md`);
    expect(clean(await phone.sync()).deletedRemote).toBe(5);
  });

  it("does not overwrite a file that is being edited", async () => {
    laptop.fs.set("a.md", "v1");
    await settle(laptop, phone);
    laptop.fs.set("a.md", "v2");
    clean(await laptop.sync());

    phone.fs.busy.add("a.md");
    const result = await phone.sync();
    expect(result.deferred).toEqual([{ path: "a.md", reason: "file is being edited" }]);
    expect(phone.fs.text("a.md")).toBe("v1");

    phone.fs.busy.delete("a.md");
    clean(await phone.sync());
    expect(phone.fs.text("a.md")).toBe("v2");
  });

  it("does not lose an edit made while a download is in flight", async () => {
    const racing = await account.device(
      "tablet",
      {},
      intercept((request) => {
        // The user saves the note while its new version is being downloaded.
        if (request.method === "GET" && request.url.includes("/blobs/") && racing.fs.text("a.md") === "line one\nline two\n") {
          racing.fs.set("a.md", "line one\nline two\ntyped on the tablet\n");
        }
      }),
    );
    laptop.fs.set("a.md", "line one\nline two\n");
    await settle(laptop, racing);
    laptop.fs.set("a.md", "LINE ONE\nline two\n");
    clean(await laptop.sync());

    const first = await racing.sync();
    expect(first.deferred).toEqual([{ path: "a.md", reason: "file changed during sync" }]);
    expect(racing.fs.text("a.md")).toBe("line one\nline two\ntyped on the tablet\n");

    await settle(racing, laptop);
    expect(racing.fs.text("a.md")).toBe("LINE ONE\nline two\ntyped on the tablet\n");
    expect(laptop.fs.snapshot()).toEqual(racing.fs.snapshot());
  });

  it("rejects downloads that fail the integrity check", async () => {
    const tampering: HttpFn = async (request) => {
      const response = await fetchHttp(request);
      if (request.method === "GET" && request.url.includes("/blobs/")) {
        return { status: 200, body: encodeText("tampered in transit") };
      }
      return response;
    };
    const victim = await account.device("tablet", {}, tampering);
    victim.fs.set("a.md", "original");
    await settle(victim, laptop);
    laptop.fs.set("a.md", "updated");
    laptop.fs.set("b.md", "new");
    clean(await laptop.sync());

    const result = await victim.sync();
    expect(result.downloaded).toBe(0);
    expect(result.errors.map((e) => e.path).sort()).toEqual(["a.md", "b.md"]);
    expect(result.errors[0]!.message).toContain("integrity");
    expect(victim.fs.snapshot()).toEqual({ "a.md": "original" });
  });

  it("refuses unsafe paths sent by the server", async () => {
    const evil: HttpFn = async (request) => {
      const response = await fetchHttp(request);
      if (request.url.includes("/changes")) {
        const body = JSON.parse(new TextDecoder().decode(response.body));
        for (const entry of body.entries) entry.path = "../../outside/" + entry.path;
        return { status: 200, body: encodeText(JSON.stringify(body)) };
      }
      return response;
    };
    laptop.fs.set("a.md", "content");
    clean(await laptop.sync());
    const victim = await account.device("tablet", {}, evil);
    const result = await victim.sync();
    expect(result.downloaded).toBe(0);
    expect(victim.fs.paths()).toEqual([]);
  });

  it("skips files it cannot sync without treating them as deleted", async () => {
    laptop.fs.set("ok.md", "fine");
    laptop.fs.set("bad\\name.md", "backslash");
    laptop.fs.set("huge.bin", new ArrayBuffer(1024 * 1024 + 1));
    const result = await laptop.sync();
    expect(result.uploaded).toBe(1);
    expect(result.skipped.map((s) => s.path).sort()).toEqual(["bad\\name.md", "huge.bin"]);
    await settle(phone);
    expect(phone.fs.paths()).toEqual(["ok.md"]);

    // A synced file that grows beyond the limit stays on the server as it was.
    laptop.fs.set("ok.md", new ArrayBuffer(1024 * 1024 + 1));
    const second = await laptop.sync();
    expect(second.skipped.map((s) => s.path)).toContain("ok.md");
    expect(second).toMatchObject({ uploaded: 0, deletedRemote: 0 });
    await settle(phone);
    expect(phone.fs.text("ok.md")).toBe("fine");
  });

  it("reports case-only name clashes instead of overwriting", async () => {
    laptop.fs.set("Note.md", "from laptop");
    clean(await laptop.sync());
    // A Linux or Android device may hold both spellings; other systems cannot.
    phone.fs.set("note.md", "from phone");
    const result = await phone.sync();
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]).toMatchObject({ path: "note.md" });
    expect(phone.fs.text("note.md")).toBe("from phone");
    expect(phone.fs.text("Note.md")).toBe("from laptop");
  });
});

describe("ignore rules", () => {
  it("leaves ignored files alone on both sides", async () => {
    const isIgnored = createIgnore(["Private/", "*.tmp"]);
    const picky = await account.device("tablet", { isIgnored });

    laptop.fs.set("public.md", "public");
    laptop.fs.set("Private/secret.md", "laptop does not ignore this");
    clean(await laptop.sync());

    picky.fs.set("Private/diary.md", "stays on the tablet");
    picky.fs.set("scratch.tmp", "temporary");
    picky.fs.set("mine.md", "shared");
    clean(await picky.sync());

    expect(picky.fs.paths()).toEqual(["Private/diary.md", "mine.md", "public.md", "scratch.tmp"]);
    await settle(laptop);
    expect(laptop.fs.paths()).toEqual(["Private/secret.md", "mine.md", "public.md"]);
  });

  it("does not delete a synced file from the server when it becomes ignored", async () => {
    laptop.fs.set("Journal/day.md", "entry");
    await settle(laptop, phone);

    const store = phone.store;
    const fs = phone.fs;
    const { SyncEngine } = await import("../src/sync/engine.ts");
    const ignoring = new SyncEngine({
      api: phone.api,
      fs,
      store,
      vaultId: account.vaultId,
      deviceName: "phone",
      isIgnored: createIgnore(["Journal/"]),
    });
    fs.delete("Journal/day.md");
    const result = await ignoring.sync();
    expect(result).toMatchObject({ deletedRemote: 0, deletedLocal: 0 });
    await settle(laptop);
    expect(laptop.fs.text("Journal/day.md")).toBe("entry");
  });
});

describe("resilience", () => {
  it("recovers when the local sync state is lost", async () => {
    laptop.fs.set("a.md", "a");
    laptop.fs.set("b.md", "b");
    await settle(laptop, phone);

    phone.store.json = null;
    phone.fs.set("b.md", "b edited while state was lost");
    const result = await phone.sync();
    // Identical files are simply recognised; the differing one is kept twice.
    expect(result).toMatchObject({ downloaded: 0, deletedLocal: 0, deletedRemote: 0 });
    expect(result.conflicts).toHaveLength(1);
    expect(phone.fs.text("a.md")).toBe("a");
    expect(phone.fs.paths()).toHaveLength(3);
  });

  it("starts over safely when the server has been reset", async () => {
    laptop.fs.set("a.md", "a");
    laptop.fs.set("b.md", "b");
    await settle(laptop, phone);

    // The phone remembers a newer server state than the server has.
    const saved = JSON.parse(phone.store.json!);
    saved.cursor = 500;
    phone.store.json = JSON.stringify(saved);
    phone.fs.set("c.md", "new on phone");

    const result = clean(await phone.sync());
    expect(result).toMatchObject({ uploaded: 1, deletedLocal: 0, deletedRemote: 0, conflicts: [] });
    expect(JSON.parse(phone.store.json!).cursor).toBeLessThan(500);
    await settle(laptop);
    expect(laptop.fs.snapshot()).toEqual(phone.fs.snapshot());
  });

  it("ignores sync state that belongs to another vault", async () => {
    laptop.fs.set("a.md", "a");
    await settle(laptop, phone);
    const saved = JSON.parse(phone.store.json!);
    saved.vaultId = "00000000-0000-4000-8000-000000000000";
    phone.store.json = JSON.stringify(saved);
    expect(clean(await phone.sync())).toMatchObject({ uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0 });
  });

  it("reports being signed out", async () => {
    laptop.fs.set("a.md", "a");
    await settle(laptop, phone);
    const devices = await laptop.api.listDevices();
    await laptop.api.revokeDevice(devices.find((d) => d.name === "phone")!.id);

    phone.fs.set("b.md", "b");
    const error = await phone.sync().catch((e) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).isUnauthorized).toBe(true);
    expect(phone.engine.isRunning).toBe(false);
  });

  it("survives going offline in the middle of a sync", async () => {
    let online = true;
    let uploads = 0;
    const flaky: HttpFn = async (request) => {
      if (request.method === "PUT" && ++uploads > 3) online = false;
      if (!online) throw new TypeError("fetch failed");
      return fetchHttp(request);
    };
    const tablet = await account.device("tablet", { concurrency: 1 }, flaky);
    for (let i = 0; i < 8; i++) tablet.fs.set(`n${i}.md`, `note ${i}`);

    await expect(tablet.sync()).rejects.toBeInstanceOf(NetworkError);
    expect(tablet.engine.isRunning).toBe(false);

    online = true;
    uploads = -100;
    clean(await tablet.sync());
    await settle(laptop);
    expect(laptop.fs.snapshot()).toEqual(tablet.fs.snapshot());
    expect(laptop.fs.paths()).toHaveLength(8);
  });

  it("can be cancelled", async () => {
    let cancel = true;
    const tablet = await account.device(
      "tablet",
      { concurrency: 1 },
      intercept((request) => {
        if (cancel && request.method === "PUT") tablet.engine.abort();
      }),
    );
    for (let i = 0; i < 5; i++) tablet.fs.set(`n${i}.md`, `note ${i}`);
    await expect(tablet.sync()).rejects.toThrow("cancelled");
    expect(tablet.engine.isRunning).toBe(false);
    cancel = false;
    clean(await tablet.sync());
    await settle(laptop);
    expect(laptop.fs.paths()).toHaveLength(5);
  });

  it("refuses to run twice at once", async () => {
    laptop.fs.set("a.md", "a");
    const first = laptop.sync();
    await expect(laptop.sync()).rejects.toThrow("already running");
    clean(await first);
  });

  it("keeps a file that fails to read from blocking the rest", async () => {
    laptop.fs.set("good.md", "good");
    laptop.fs.set("broken.md", "broken");
    const read = laptop.fs.read.bind(laptop.fs);
    laptop.fs.read = async (path) => {
      if (path === "broken.md") throw new Error("EIO: disk error");
      return read(path);
    };
    const result = await laptop.sync();
    expect(result.uploaded).toBe(1);
    expect(result.errors).toEqual([{ path: "broken.md", message: "could not read file: EIO: disk error" }]);
  });
});

describe("convergence", () => {
  /** Small deterministic random generator, so failures are reproducible. */
  function rng(seed: number) {
    let s = seed;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 0x100000000;
    };
  }

  it.each([1, 2, 3, 4, 5, 6])("three devices end up identical after random concurrent changes (seed %i)", async (seed) => {
    const random = rng(seed);
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)]!;
    const tablet = await account.device("tablet");
    const devices = [laptop, phone, tablet];
    const names = ["a.md", "b.md", "dir/c.md", "dir/d.txt", "e.png", "dir/sub/f.md"];

    for (let step = 0; step < 60; step++) {
      const device = pick(devices);
      const name = pick(names);
      const roll = random();
      if (roll < 0.45) {
        const current = device.fs.text(name);
        const line = `${device.name} step ${step}\n`;
        device.fs.set(name, current === undefined ? line : random() < 0.5 ? current + line : line + current);
      } else if (roll < 0.6) {
        device.fs.delete(name);
      } else if (roll < 0.7) {
        const target = pick(names);
        if (device.fs.files.has(name) && !device.fs.files.has(target)) device.fs.rename(name, target);
      } else {
        const result = await device.sync({ massDelete: "allow" });
        expect(result.errors).toEqual([]);
      }
    }

    for (let pass = 0; pass < 8; pass++) {
      for (const device of devices) {
        const result = await device.sync({ massDelete: "allow" });
        expect(result.errors).toEqual([]);
      }
    }
    expect(phone.fs.snapshot()).toEqual(laptop.fs.snapshot());
    expect(tablet.fs.snapshot()).toEqual(laptop.fs.snapshot());

    // And the server agrees with the devices.
    const changes = await laptop.api.changes(account.vaultId, 0);
    const live = changes.entries.filter((e) => !e.deleted).map((e) => e.path).sort();
    expect(live).toEqual(laptop.fs.paths());
    for (const entry of changes.entries.filter((e) => !e.deleted)) {
      expect(await sha256Hex(laptop.fs.files.get(entry.path)!.data)).toBe(entry.hash);
    }
    // A final sync has nothing left to do.
    for (const device of devices) {
      expect(clean(await device.sync())).toMatchObject({ uploaded: 0, downloaded: 0, deletedLocal: 0, deletedRemote: 0, merged: 0 });
    }
  });
});

describe("live updates", () => {
  it("tells a device when another device changed the vault", async () => {
    const events: Array<{ seq: number; reconnected: boolean }> = [];
    let wake: (() => void) | null = null;
    const next = () => new Promise<void>((resolve) => (wake = resolve));
    const live = new LiveConnection({
      url: () => eventsUrl(server.url, account.vaultId),
      token: () => phone.token,
      onChange: (event) => {
        events.push({ seq: event.seq, reconnected: event.reconnected });
        wake?.();
      },
    });
    try {
      const ready = next();
      live.start();
      await ready;
      expect(events).toEqual([{ seq: 0, reconnected: true }]);
      expect(live.isConnected).toBe(true);

      const changed = next();
      laptop.fs.set("a.md", "hello");
      clean(await laptop.sync());
      await changed;
      expect(events[1]).toEqual({ seq: 1, reconnected: false });

      clean(await phone.sync());
      expect(phone.fs.text("a.md")).toBe("hello");
    } finally {
      live.stop();
    }
    expect(live.isConnected).toBe(false);
  });

  it("stops quietly when the token is rejected", async () => {
    const statuses: boolean[] = [];
    const live = new LiveConnection({
      url: () => eventsUrl(server.url, account.vaultId),
      token: () => "vs_" + "x".repeat(43),
      onChange: () => statuses.push(true),
      onStatus: (connected) => statuses.push(connected),
    });
    live.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    live.stop();
    expect(statuses).toEqual([]);
  });
});
