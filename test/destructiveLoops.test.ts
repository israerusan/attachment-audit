import assert from "node:assert";
// Drives the REAL destructive loops in src/main.ts against a fake vault. The pure
// core is covered elsewhere; these are the Obsidian-bound orchestration paths no
// pure test can reach, and where the 1.3.3 review found its worst bugs.
import AttachmentManagerPlugin from "../src/main";
import { DEFAULT_SETTINGS } from "../src/core/settings/defaults";
import { MAX_JOURNAL_ENTRIES } from "../src/core/journal/actionJournal";
import { notices } from "./obsidian-stub";
import type { AttachmentIssue } from "../src/types";

interface FakeFile {
  path: string;
  stat: { size: number; mtime: number };
}

interface Gate {
  eligible: Set<string>;
  mentioned: Set<string>;
  epoch: number;
}

type Plugin = Record<string, unknown> & {
  settings: typeof DEFAULT_SETTINGS;
  mutationEpoch: number;
};

/** A plugin instance wired to an in-memory vault, without running onload. */
function harness(paths: string[]) {
  const files = new Map<string, FakeFile>();
  for (const p of paths) files.set(p, { path: p, stat: { size: 100, mtime: 1 } });
  // File bytes, for the code paths that hash (duplicate re-proof).
  const contents = new Map<string, string>();
  let saveShouldFail = false;
  // Paths a source now references (by content), as the live gate would see them.
  const mentionedNow = new Set<string>();

  const plugin = Object.create(AttachmentManagerPlugin.prototype as object) as Plugin;
  Object.assign(plugin, {
    settings: structuredClone(DEFAULT_SETTINGS),
    mutationEpoch: 0,
    unloaded: false,
    scanning: false,
    ignoredSet: new Set<string>(),
    reviewedSet: new Set<string>(),
    saveTimer: null,
    lastResult: null,
    app: {
      vault: {
        getFileByPath: (p: string) => files.get(p) ?? null,
        getConfig: () => "local",
        adapter: {
          readBinary: (p: string) =>
            Promise.resolve(new TextEncoder().encode(contents.get(p) ?? "").buffer),
        },
      },
      fileManager: {
        trashFile: (f: FakeFile) => {
          files.delete(f.path);
          return Promise.resolve();
        },
      },
    },
    // The settings write boundary. Stubbed here; its real behaviour against an
    // adapter (that a failed write REJECTS) is tested on its own below.
    writeSettingsFile: () =>
      saveShouldFail ? Promise.reject(new Error("disk full")) : Promise.resolve(),
    // The live gate as the real one computes it: snapshot the epoch FIRST, then
    // report what is mentioned right now.
    openTrashGate: (ps: string[]): Promise<Gate> => {
      const epoch = plugin.mutationEpoch;
      return Promise.resolve({
        eligible: new Set(ps.filter((p) => files.has(p))),
        mentioned: new Set([...mentionedNow]),
        epoch,
      });
    },
    maybeHashFile: () => Promise.resolve({ head: "hash", full: "full" }),
    refreshViews: () => {},
  });
  return {
    plugin,
    files,
    contents,
    mentionedNow,
    setSaveFails: (v: boolean) => {
      saveShouldFail = v;
    },
  };
}

const issue = (p: string): AttachmentIssue => ({
  id: `${p}\nunused`,
  attachmentPath: p,
  attachmentName: p.slice(p.lastIndexOf("/") + 1),
  issueType: "unused",
  severity: 3,
  reason: "unused",
  sizeBytes: 100,
});

type Loop = (paths: string[], gate: Gate, issues: AttachmentIssue[], single: boolean) => Promise<string[]>;
const loopOf = (plugin: Plugin): Loop => (plugin.trashGatedPaths as Loop).bind(plugin);
const freshGate = (paths: string[]): Gate => ({
  eligible: new Set(paths),
  mentioned: new Set<string>(),
  epoch: 0,
});

async function run(): Promise<void> {
  // --- A source edited DURING the pre-trash hash read ------------------------
  // The gate used to be checked before `maybeHashFile` awaited, so a note that
  // started referencing the file during that read bumped the epoch AFTER the
  // check, and the stale verdict was used for the trash.
  {
    const h = harness(["assets/old.png"]);
    h.plugin.maybeHashFile = () => {
      h.mentionedNow.add("assets/old.png");
      h.plugin.mutationEpoch++; // what the vault `modify` listener does
      return Promise.resolve({ head: "hash", full: "full" });
    };
    const out = await loopOf(h.plugin)(
      ["assets/old.png"],
      freshGate(["assets/old.png"]),
      [issue("assets/old.png")],
      false
    );
    assert.deepStrictEqual(out, [], "a file referenced during the hash read is not trashed");
    assert.ok(h.files.has("assets/old.png"));
  }

  // --- Ordinary batch: nothing changes, everything goes ----------------------
  {
    const h = harness(["a.png", "b.png"]);
    const out = await loopOf(h.plugin)(
      ["a.png", "b.png"],
      freshGate(["a.png", "b.png"]),
      [issue("a.png"), issue("b.png")],
      false
    );
    assert.deepStrictEqual(out, ["a.png", "b.png"]);
    assert.strictEqual(h.plugin.settings.journal.length, 1, "the batch is recorded");
    assert.strictEqual(h.plugin.settings.journal[0].entries.length, 2);
    assert.strictEqual(h.plugin.settings.journal[0].entries[0].fullHash, "full", "the whole-file hash is recorded");
    assert.strictEqual(h.plugin.settings.journal[0].entries[0].headHash, "hash");
  }

  // --- A vault that never holds still is not trashed on a stale verdict ------
  {
    const h = harness(["a.png"]);
    const realGate = h.plugin.openTrashGate as (ps: string[]) => Promise<Gate>;
    h.plugin.openTrashGate = async (ps: string[]) => {
      const g = await realGate(ps);
      h.plugin.mutationEpoch++; // another change lands during every re-check
      return g;
    };
    h.plugin.mutationEpoch = 1;
    const out = await loopOf(h.plugin)(["a.png"], freshGate(["a.png"]), [issue("a.png")], false);
    assert.deepStrictEqual(out, [], "an unverifiable file is skipped, not trashed");
    assert.ok(h.files.has("a.png"));
  }

  // --- History cannot be written at all: nothing is touched -----------------
  // A batch smaller than the flush interval used to finish every mutation before
  // its first write was attempted, so a read-only or full disk left the whole
  // action without an undo record. The write is now proven before anything moves.
  {
    const paths = ["s1.png", "s2.png", "s3.png"];
    const h = harness(paths);
    h.setSaveFails(true);
    notices.length = 0;
    const out = await loopOf(h.plugin)(paths, freshGate(paths), paths.map(issue), false);
    assert.deepStrictEqual(out, [], "nothing is trashed when history cannot be saved");
    assert.strictEqual(h.files.size, 3);
    assert.ok(
      notices.some((n) => n.includes("nothing was changed")),
      `the user is told: ${JSON.stringify(notices)}`
    );
  }

  // --- History write starts failing mid-action: stop after one file, say so ---
  {
    const paths = Array.from({ length: 60 }, (_, i) => `f${i}.png`);
    const h = harness(paths);
    let calls = 0;
    h.plugin.writeSettingsFile = () =>
      ++calls === 1 ? Promise.resolve() : Promise.reject(new Error("disk full"));
    notices.length = 0;
    const out = await loopOf(h.plugin)(paths, freshGate(paths), paths.map(issue), false);
    assert.strictEqual(out.length, 1, `stops at the first failed write (trashed ${out.length})`);
    assert.ok(
      notices.some((n) => n.includes("could not be saved")),
      `the user is told: ${JSON.stringify(notices)}`
    );
  }

  // --- History write fails once, then the closing retry succeeds -------------
  // The batch still stops (it cannot know the next write will work), but it must
  // not claim the files are unrestorable: everything IS recorded.
  {
    const paths = Array.from({ length: 40 }, (_, i) => `r${i}.png`);
    const h = harness(paths);
    let calls = 0;
    h.plugin.writeSettingsFile = () =>
      ++calls === 2 ? Promise.reject(new Error("transient")) : Promise.resolve();
    notices.length = 0;
    const out = await loopOf(h.plugin)(paths, freshGate(paths), paths.map(issue), false);
    assert.strictEqual(out.length, 1, "stopped at the failed write");
    assert.ok(!notices.some((n) => n.includes("may not be restorable")), JSON.stringify(notices));
    assert.ok(notices.some((n) => n.includes("Everything done so far is recorded")));
    assert.strictEqual(h.plugin.settings.journal[0].entries.length, 1);
  }

  // --- History write succeeds: no false alarm --------------------------------
  {
    const paths = Array.from({ length: 30 }, (_, i) => `g${i}.png`);
    const h = harness(paths);
    notices.length = 0;
    const out = await loopOf(h.plugin)(paths, freshGate(paths), paths.map(issue), false);
    assert.strictEqual(out.length, 30);
    assert.ok(!notices.some((n) => n.includes("could not be saved")));
  }

  // --- Duplicate copies: the survivor must still BE a duplicate --------------
  // Cluster membership is a scan-time fact. A survivor rewritten after the scan
  // (another device, an external editor) used to count as "a copy is kept"
  // merely because it existed, and the last copy of the original was trashed.
  {
    const sha = async (text: string): Promise<string> => {
      const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
    };
    const cluster = await sha("PIXELS");
    const dup = (p: string): AttachmentIssue => ({
      ...issue(p),
      id: `${p}
duplicate`,
      issueType: "duplicate",
      clusterId: cluster,
    });
    const setup = (survivorBytes = "PIXELS") => {
      const h = harness(["a.png", "b.png"]);
      h.contents.set("a.png", "PIXELS");
      h.contents.set("b.png", survivorBytes);
      Object.assign(h.plugin, {
        lastResult: {
          issues: [dup("a.png"), dup("b.png")],
          totalFiles: 2,
          scannedAt: "2026-01-01T00:00:00.000Z",
        },
        inboundMap: () => new Map<string, number>(),
        // Only `a.png` is unused, so `b.png` is the would-be survivor.
        unusedPathSet: () => new Set(["a.png"]),
      });
      return h;
    };
    const trashDupes = (h: ReturnType<typeof harness>, sel = [dup("a.png")]) =>
      (h.plugin.bulkTrashDuplicateCopies as (s: AttachmentIssue[]) => Promise<string[]>).call(
        h.plugin,
        sel
      );

    const intact = setup();
    assert.deepStrictEqual(await trashDupes(intact), ["a.png"], "an intact survivor allows the trash");

    // Same size, same mtime, different bytes: only a content check can see it.
    const swapped = setup("PIXELZ");
    assert.deepStrictEqual(await trashDupes(swapped), [], "a survivor with different bytes is no survivor");
    assert.ok(swapped.files.has("a.png"));

    const gone = setup();
    gone.files.delete("b.png");
    assert.deepStrictEqual(await trashDupes(gone), [], "a deleted survivor is no survivor");

    // The survivor is edited DURING the gate's awaited mention scan — after the
    // content proof passed. The per-file synchronous re-check must catch it.
    const racing = setup();
    const realGate = racing.plugin.openTrashGate as (ps: string[]) => Promise<Gate>;
    racing.plugin.openTrashGate = async (ps: string[]) => {
      const g = await realGate(ps);
      racing.files.get("b.png")!.stat.mtime = 5000; // edited mid-gate
      return g;
    };
    assert.deepStrictEqual(await trashDupes(racing), [], "a survivor edited mid-gate is caught");
    assert.ok(racing.files.has("a.png"));

    // The survivor's bytes are swapped — same size, same mtime — AFTER the
    // up-front proof (here: during the gate's mention scan). Only re-hashing
    // right before the trash can see it.
    const swappedLate = setup();
    const realGate2 = swappedLate.plugin.openTrashGate as (ps: string[]) => Promise<Gate>;
    swappedLate.plugin.openTrashGate = async (ps: string[]) => {
      const g = await realGate2(ps);
      swappedLate.contents.set("b.png", "PIXELZ");
      return g;
    };
    assert.deepStrictEqual(await trashDupes(swappedLate), [], "a late same-stat swap is caught by content");
    assert.ok(swappedLate.files.has("a.png"));

    // Both copies selected and unused: exactly one goes, one stays.
    const both = setup();
    Object.assign(both.plugin, { unusedPathSet: () => new Set(["a.png", "b.png"]) });
    const out = await trashDupes(both, [dup("a.png"), dup("b.png")]);
    assert.strictEqual(out.length, 1, "keep-one still holds under the live re-proof");
    assert.strictEqual(both.files.size, 1);
  }

  // --- A file modified while its hash was being read is not trashed ----------
  // Its hash would describe bytes that no longer exist, so the restore could
  // never identify it again.
  {
    const h = harness(["m.png"]);
    h.plugin.maybeHashFile = () => {
      h.files.get("m.png")!.stat.mtime = 999; // same TFile, new content
      return Promise.resolve({ head: "old", full: "old" });
    };
    const out = await loopOf(h.plugin)(["m.png"], freshGate(["m.png"]), [issue("m.png")], false);
    assert.deepStrictEqual(out, []);
    assert.ok(h.files.has("m.png"));
  }

  // --- Single rename: same guards as bulk move -------------------------------
  {
    const renamed: string[] = [];
    const wire = (h: ReturnType<typeof harness>) => {
      Object.assign(h.plugin.app as object, {
        fileManager: {
          renameFile: (f: FakeFile, to: string) => {
            renamed.push(to);
            h.files.delete(f.path);
            h.files.set(to, { ...f, path: to });
            return Promise.resolve();
          },
        },
      });
      h.plugin.pathExistsCI = (p: string) => h.files.has(p);
      return (h.plugin.renameAttachment as (p: string, n: string) => Promise<string | null>).bind(
        h.plugin
      );
    };

    const ok = harness(["img/a.png"]);
    assert.strictEqual(await wire(ok)("img/a.png", "b"), "img/b.png");
    assert.strictEqual(ok.plugin.settings.journal.length, 1, "the rename is recorded");

    // History cannot be written: no rename.
    const ro = harness(["img/a.png"]);
    ro.setSaveFails(true);
    renamed.length = 0;
    assert.strictEqual(await wire(ro)("img/a.png", "b"), null);
    assert.deepStrictEqual(renamed, [], "nothing is renamed without an undo record");

    // Edited while its hash was read: no rename.
    const racing = harness(["img/a.png"]);
    racing.plugin.contentHash = () => {
      racing.files.get("img/a.png")!.stat.mtime = 4242;
      return Promise.resolve({ head: "h", full: "f" });
    };
    renamed.length = 0;
    assert.strictEqual(await wire(racing)("img/a.png", "b"), null);
    assert.deepStrictEqual(renamed, []);

    // History switched off while the hash is read: the rename that follows is
    // still recorded, under the policy it started with.
    const toggled = harness(["img/a.png"]);
    toggled.plugin.contentHash = () => {
      toggled.plugin.settings.journalLimit = 0;
      return Promise.resolve({ head: "h", full: "f" });
    };
    assert.strictEqual(await wire(toggled)("img/a.png", "b"), "img/b.png");
    assert.strictEqual(toggled.plugin.settings.journal.length, 1, "recorded despite the mid-action change");
    assert.strictEqual(toggled.plugin.settings.journal[0].entries[0].fullHash, "f");
  }

  // --- One vault-changing operation at a time --------------------------------
  // Nothing stopped two cleanups overlapping, or a scan starting mid-cleanup and
  // resetting the mention basis the cleanup's re-check depends on.
  {
    const h = harness(["a.png", "b.png"]);
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realGate = h.plugin.openTrashGate as (ps: string[]) => Promise<Gate>;
    h.plugin.openTrashGate = async (ps: string[]) => {
      await held;
      return realGate(ps);
    };
    const bulk = h.plugin.bulkTrashUnused as (i: AttachmentIssue[]) => Promise<string[]>;
    const first = bulk.call(h.plugin, [issue("a.png")]);
    notices.length = 0;
    assert.deepStrictEqual(await bulk.call(h.plugin, [issue("b.png")]), [], "an overlapping cleanup refuses");
    assert.ok(h.files.has("b.png"), "and changes nothing");
    let scans = 0;
    const realRunScan = h.plugin.runScan as (id?: string) => Promise<void>;
    await realRunScan.call(h.plugin);
    assert.ok(notices.some((n) => n.includes("is still running")), "the second cleanup says why");
    assert.ok(notices.some((n) => n.includes("the scan will start when it finishes")), "the scan is queued");
    assert.strictEqual(h.plugin.scanning, false, "and does not start under the cleanup");
    h.plugin.runScan = () => {
      scans++;
      return Promise.resolve();
    };
    release();
    assert.deepStrictEqual(await first, ["a.png"], "the first cleanup completes");
    assert.ok(!h.plugin.busyWith, "and lets go of the lock");
    assert.strictEqual(scans, 1, "the queued scan starts once the lock is released");
    h.plugin.runScan = realRunScan;
    assert.deepStrictEqual(await bulk.call(h.plugin, [issue("b.png")]), ["b.png"], "after which the next one runs");
  }
  {
    // A throwing action must not leave the lock held forever.
    const h = harness(["a.png"]);
    h.plugin.openTrashGate = () => Promise.reject(new Error("boom"));
    const bulk = h.plugin.bulkTrashUnused as (i: AttachmentIssue[]) => Promise<string[]>;
    await assert.rejects(bulk.call(h.plugin, [issue("a.png")]));
    assert.ok(!h.plugin.busyWith, "a throwing action releases the lock");
  }

  // --- No file is changed past the history's per-action cap ------------------
  // The trash loop used to carry on and count the rest as "unrecorded"; the move
  // loop carried on silently. Either way those files had no undo record.
  {
    const n = MAX_JOURNAL_ENTRIES + 3;
    const paths = Array.from({ length: n }, (_, i) => `bulk/${i}.png`);
    const h = harness(paths);
    notices.length = 0;
    const out = await loopOf(h.plugin)(paths, freshGate(paths), paths.map(issue), false);
    assert.strictEqual(out.length, MAX_JOURNAL_ENTRIES);
    assert.strictEqual(h.files.size, 3, "files past the cap are left alone, not trashed unrecorded");
    assert.strictEqual(h.plugin.settings.journal[0].entries.length, MAX_JOURNAL_ENTRIES);
    assert.ok(notices.some((m) => m.includes("Run it again for the rest")), "the user is told why it stopped");
  }

  // --- Undoing a move does not depend on history still being switched on -----
  const moveFixture = async () => {
    const h = harness(["assets/a.png"]);
    h.contents.set("assets/a.png", "BYTES");
    const hashOf = h.plugin.hashFile as (a: unknown, p: string) => Promise<{ head: string; full: string }>;
    const { adapter } = (h.plugin.app as { vault: { adapter: unknown } }).vault;
    const recorded = await hashOf.call(h.plugin, adapter, "assets/a.png");
    const entry = {
      from: "a.png",
      to: "assets/a.png",
      sizeBytes: 100,
      headHash: recorded.head,
      fullHash: recorded.full,
    };
    Object.assign(h.plugin.app as object, {
      fileManager: {
        renameFile: (f: FakeFile, to: string) => {
          h.files.delete(f.path);
          h.files.set(to, { ...f, path: to });
          return Promise.resolve();
        },
      },
    });
    Object.assign(h.plugin, {
      pathExistsCI: (p: string) => h.files.has(p),
      ensureParentFolder: () => Promise.resolve(),
      settleCacheThenRescan: () => Promise.resolve(),
    });
    return { h, entry };
  };
  {
    const { h, entry } = await moveFixture();
    h.plugin.settings.journalLimit = 0; // history switched off after the move
    const outcome = await (h.plugin.reverseMove as (e: unknown) => Promise<{ path: string | null }>).call(
      h.plugin,
      entry
    );
    assert.strictEqual(outcome.path, "a.png", "the recorded hash is still checked, and still matches");
  }
  {
    // ...and a file that really is a different one is still refused.
    const { h, entry } = await moveFixture();
    h.plugin.settings.journalLimit = 0;
    h.contents.set("assets/a.png", "OTHER");
    const outcome = await (h.plugin.reverseMove as (e: unknown) => Promise<{ path: string | null }>).call(
      h.plugin,
      entry
    );
    assert.strictEqual(outcome.path, null);
  }

  // --- A restore whose history write fails still finishes and says so --------
  {
    const { h, entry } = await moveFixture();
    h.plugin.settings.journal = [
      { id: "batch-1", at: "2026-01-01T00:00:00.000Z", op: "move", entries: [entry] },
    ];
    h.setSaveFails(true);
    notices.length = 0;
    const restore = h.plugin.restoreBatch as (id: string) => Promise<{ restored: string[]; failed: string[] }>;
    const result = await restore.call(h.plugin, "batch-1"); // used to reject here
    assert.deepStrictEqual(result.restored, ["a.png"]);
    assert.ok(h.files.has("a.png"));
    assert.ok(notices.some((m) => m.includes("could not be updated")), "the failed write is reported");
    const stored = h.plugin.settings.journal[0];
    assert.strictEqual(stored.entries[0].restoredTo, "a.png", "in memory the entry is marked back");
    assert.ok(stored.revertedAt, "and the batch is retired");
    assert.ok(!h.plugin.busyWith);
  }

  // --- An unreadable data.json is never overwritten with defaults ------------
  // Driven through the REAL read/write boundary against a fake adapter. Obsidian's
  // own `loadData` never rejects (readJson swallows read and parse errors and
  // resolves undefined), so a test that stubs it to reject proves nothing.
  const DATA = ".obsidian/plugins/attachment-audit/data.json";
  const settingsDisk = (opts: { content?: string; readFails?: boolean; writeFails?: boolean }) => {
    const h = harness([]);
    const written = new Map<string, string>();
    delete (h.plugin as Record<string, unknown>).writeSettingsFile; // use the real one
    Object.assign(h.plugin, { manifest: { dir: ".obsidian/plugins/attachment-audit" } });
    Object.assign((h.plugin.app as { vault: { adapter: object } }).vault.adapter, {
      exists: (p: string) => Promise.resolve(p === DATA ? opts.content !== undefined || !!opts.readFails : written.has(p)),
      read: (p: string) =>
        opts.readFails && p === DATA ? Promise.reject(new Error("EBUSY")) : Promise.resolve(opts.content ?? ""),
      write: (p: string, d: string) => {
        if (opts.writeFails) return Promise.reject(new Error("ENOSPC"));
        written.set(p, d);
        return Promise.resolve();
      },
    });
    const load = () => (h.plugin.loadSettings as () => Promise<void>).call(h.plugin);
    return { h, written, load };
  };
  {
    // Truncated JSON: copied aside before anything saves, then defaults proceed.
    const { h, written, load } = settingsDisk({ content: '{"journal": [{"id": "trunc' });
    await load();
    const backups = [...written.keys()].filter((p) => p.includes("/data.unreadable-"));
    assert.strictEqual(backups.length, 1, "the unreadable file is copied aside");
    assert.strictEqual(written.get(backups[0]), '{"journal": [{"id": "trunc');
    assert.ok(!h.plugin.holdWrites, "with a copy kept, the plugin carries on normally");
  }
  {
    // The file exists but cannot be read at all: nothing is written over it.
    const { h, written, load } = settingsDisk({ readFails: true });
    await load();
    assert.strictEqual(written.size, 0, "a file that cannot even be read is not overwritten");
    assert.ok(h.plugin.holdWrites);
    const saveJournal = h.plugin.saveJournal as () => Promise<boolean>;
    assert.strictEqual(await saveJournal.call(h.plugin), false, "so no cleanup can record, and none runs");
  }
  {
    // A fresh install (no file) is not "unreadable": it gets defaults and saves them.
    const { h, written, load } = settingsDisk({});
    await load();
    assert.ok(!h.plugin.holdWrites);
    assert.ok(written.has(DATA), "the upgraded defaults are persisted");
    assert.ok(![...written.keys()].some((p) => p.includes("unreadable")));
  }
  {
    // Valid settings load, and survive the round trip.
    const { h, load } = settingsDisk({ content: JSON.stringify({ version: 3, licenseKey: "K", journalLimit: 7 }) });
    await load();
    assert.strictEqual(h.plugin.settings.licenseKey, "K");
    assert.strictEqual(h.plugin.settings.journalLimit, 7);
  }
  {
    // A failed write REJECTS through the real boundary, so the history guards
    // built on it can actually fire. (`Plugin.saveData` swallows it.)
    const { h } = settingsDisk({ writeFails: true });
    const saveJournal = h.plugin.saveJournal as () => Promise<boolean>;
    assert.strictEqual(await saveJournal.call(h.plugin), false, "a failed write is seen");
    const journalWritable = h.plugin.journalWritable as () => Promise<boolean>;
    notices.length = 0;
    assert.strictEqual(await journalWritable.call(h.plugin), false, "and a cleanup refuses to start");
    assert.ok(notices.some((m) => m.includes("cannot be saved right now")));
  }

  {
    // Settings writes run one at a time, in call order, each writing the state
    // at its turn: a slow earlier write cannot land last with an older snapshot.
    const { h, written } = settingsDisk({});
    const adapter = (h.plugin.app as { vault: { adapter: { write: (p: string, d: string) => Promise<void> } } }).vault.adapter;
    const realWrite = adapter.write;
    let inFlight = 0;
    let maxInFlight = 0;
    let first = true;
    adapter.write = async (p: string, d: string) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 30)); // the slow one
      }
      await realWrite(p, d);
      inFlight--;
    };
    const write = h.plugin.writeSettingsFile as () => Promise<void>;
    h.plugin.settings.journalLimit = 1;
    const slow = write.call(h.plugin);
    h.plugin.settings.journalLimit = 2;
    const fast = write.call(h.plugin);
    await Promise.all([slow, fast]);
    assert.strictEqual(maxInFlight, 1, "never two writes at once");
    assert.strictEqual(JSON.parse(written.get(DATA) ?? "{}").journalLimit, 2, "the newest state is what lands");
  }

  // --- The recording policy is fixed when an action starts --------------------
  // The history setting stays editable during a long cleanup; switching it to 0
  // mid-way used to stop recording the rest of an action that had already
  // proven it could be undone.
  {
    const paths = ["p/1.png", "p/2.png", "p/3.png"];
    const h = harness(paths);
    let calls = 0;
    h.plugin.maybeHashFile = () => {
      if (++calls === 2) h.plugin.settings.journalLimit = 0; // typed into settings mid-cleanup
      return Promise.resolve({ head: "h", full: "f" });
    };
    const out = await loopOf(h.plugin)(paths, freshGate(paths), paths.map(issue), false);
    assert.strictEqual(out.length, 3);
    assert.strictEqual(h.plugin.settings.journal[0].entries.length, 3, "every file the action changed is recorded");
  }
  {
    // ...and turning history off is not a way round a write hold.
    const h = harness(["a.png"]);
    Object.assign(h.plugin, { holdWrites: true });
    h.plugin.settings.journalLimit = 0;
    const out = await loopOf(h.plugin)(["a.png"], freshGate(["a.png"]), [issue("a.png")], false);
    assert.deepStrictEqual(out, [], "nothing is cleaned up while writes are held");
    assert.ok(h.files.has("a.png"));
  }

  // --- A restore stops at a failed history write, like the cleanups ---------
  {
    const n = 30;
    const h = harness(Array.from({ length: n }, (_, i) => `assets/${i}.png`));
    const hashOf = h.plugin.hashFile as (a: unknown, p: string) => Promise<{ head: string; full: string }>;
    const { adapter } = (h.plugin.app as { vault: { adapter: unknown } }).vault;
    const entries = [];
    for (let i = 0; i < n; i++) {
      h.contents.set(`assets/${i}.png`, `BYTES-${i}`);
      const rec = await hashOf.call(h.plugin, adapter, `assets/${i}.png`);
      entries.push({ from: `${i}.png`, to: `assets/${i}.png`, sizeBytes: 100, headHash: rec.head, fullHash: rec.full });
    }
    Object.assign(h.plugin.app as object, {
      fileManager: {
        renameFile: (f: FakeFile, to: string) => {
          h.files.delete(f.path);
          h.files.set(to, { ...f, path: to });
          return Promise.resolve();
        },
      },
    });
    Object.assign(h.plugin, {
      pathExistsCI: (p: string) => h.files.has(p),
      ensureParentFolder: () => Promise.resolve(),
      settleCacheThenRescan: () => Promise.resolve(),
    });
    h.plugin.settings.journal = [{ id: "big", at: "2026-01-01T00:00:00.000Z", op: "move", entries }];
    h.setSaveFails(true);
    notices.length = 0;
    const restore = h.plugin.restoreBatch as (id: string) => Promise<{ restored: string[]; failed: string[] }>;
    const result = await restore.call(h.plugin, "big");
    assert.strictEqual(result.restored.length, 25, "it stops at the first write that fails");
    assert.strictEqual([...h.files.keys()].filter((p) => p.startsWith("assets/")).length, n - 25);
    assert.ok(notices.some((m) => m.includes("stopped early")), "and says so");
    assert.ok(!h.plugin.settings.journal[0].revertedAt, "an unfinished restore does not retire the batch");
  }

  console.log("destructiveLoops tests passed");
}

export const done = run();
