import {
  App,
  type EventRef,
  FuzzySuggestModal,
  Notice,
  Platform,
  type DataAdapter,
  Plugin,
  type TAbstractFile,
  TFile,
  TFolder,
  WorkspaceLeaf,
  normalizePath,
} from "obsidian";
import type {
  AttachmentManagerSettings,
  AttachmentIssue,
  CustomRule,
  ScanProfile,
  SortMode,
  TrashDestination,
} from "./types";
import { DEFAULT_SETTINGS, AttachmentManagerSettingTab } from "./settings";
import { AttachmentManagerView, VIEW_TYPE_ATTACHMENT_MANAGER } from "./ui/DashboardView";
import { ReviewQueueModal } from "./ui/ReviewQueueModal";
import { openHistory } from "./ui/HistoryModal";
import { ConfirmModal } from "./ui/ConfirmModal";
import {
  scanVault,
  resolveScanConfig,
  buildInboundCounts,
  findMentionedAttachments,
  isMentionSourcePath,
  ScanAbortedError,
  type ScanPhase,
} from "./core/scan/scanVault";
import { countByType } from "./core/rules/severity";
import { computeReclaim } from "./core/reclaim/reclaimableSpace";
import { selectDuplicateCopiesToTrash } from "./core/dedupe/duplicateTrashSelection";
import { buildMarkdownReport } from "./core/reports/markdownReport";
import { issueKeyPath, issueKeyType, newId } from "./core/utils/ids";
import { toHex } from "./core/utils/hex";
import {
  appendBatch,
  MAX_JOURNAL_ENTRIES,
  replaceBatch,
  restorability,
  HASH_MAX_BYTES,
  HEAD_HASH_BYTES,
  type CleanupOp,
  type JournalBatch,
  type JournalEntry,
} from "./core/journal/actionJournal";
import {
  indexTrashListing,
  trashCandidatePaths,
  type TrashIndex,
  explainOutcome,
  selectTrashCandidate,
  type TrashCandidate,
} from "./core/journal/trashCandidates";
import { formatBytes } from "./core/utils/sizes";
import { planMove, uniquePath, dirName, splitExtension, joinPath } from "./core/paths/pathRewrite";
import {
  dropIssues,
  dropKeySet,
  dropPaths,
  remapIssues,
  remapKeySet,
  remapPaths,
} from "./core/paths/pathRemap";
import { sanitizeBaseName } from "./core/naming/sanitizeName";
import { migrateRawSettings, normalizeSettings, SCHEMA_VERSION } from "./core/settings/normalize";
import { LicenseManager } from "./core/license/LicenseManager";
import { requirePro } from "./ui/pro/ProGate";
import { ProUpsellModal } from "./ui/pro/ProUpsellModal";
import { PRODUCT_NAME, PRO_PRICE_LABEL, REPORT_FOLDER } from "./product";

/** Obsidian's internal command runner — not in the public typings. */
interface CommandsApi {
  executeCommandById: (id: string) => boolean;
  commandExists?: (id: string) => boolean;
}
type AppInternals = { commands?: CommandsApi };

/** Obsidian's local trash, relative to the vault root. */
const TRASH_DIR = ".trash";

/**
 * How many recorded mutations may accumulate before the cleanup history is
 * persisted. See {@link AttachmentManagerPlugin.recordInBatch}.
 */
const JOURNAL_FLUSH_EVERY = 25;

/**
 * Above this, a restore moves the file instead of reading and rewriting it.
 * See {@link AttachmentManagerPlugin.restoreFromLocalTrash}.
 */
const RESTORE_COPY_MAX_BYTES = 64 * 1024 * 1024;

/**
 * How many times the trash loop re-establishes the safety gate for ONE file when
 * the vault keeps changing underneath it. Past this the file is skipped rather
 * than trashed on a verdict that could not be brought up to date.
 */
const MAX_REGATES = 5;

/**
 * The live two-signal verdict for one destructive action: which paths passed the
 * snapshot gates, and which of those a source file still mentions. Kept as one
 * object so the loop that mutates the vault consults exactly the set the mention
 * re-check covered, never a freshly re-derived one.
 */
interface TrashGate {
  eligible: Set<string>;
  mentioned: Set<string>;
  /** Value of `mutationEpoch` when this verdict was established. */
  epoch: number;
}

/**
 * A journal batch that is open for appending while its action is still running.
 *
 * It is spliced into `settings.journal` on the FIRST recorded entry, not at the
 * end, so an interrupted batch leaves a usable partial history instead of none.
 */
interface OpenBatch {
  batch: JournalBatch;
  /** Whether `batch` has been inserted into `settings.journal` yet. */
  attached: boolean;
  /**
   * `journalLimit` when the action STARTED. The history setting stays editable
   * while a long cleanup runs, and reading it live meant that setting it to 0
   * mid-way silently stopped recording the rest of an action that had already
   * proven it could be undone. 0 means this action records nothing.
   */
  limit: number;
  /** Entries since the last persist, used to bound how often data.json is written. */
  pending: number;
  /**
   * Set when persisting the history FAILED (full disk, read-only vault, a sync
   * client holding data.json). The entries exist only in memory from then on, so
   * a restart loses them — the loop stops, rather than keep mutating files whose
   * recovery record cannot be written, and the user is told.
   */
  saveFailed: boolean;
  /** A failed flush was later retried successfully: stopped early, but recorded. */
  saveRecovered: boolean;
}

/** Where a restored file actually landed, or why it could not be put back. */
interface RestoreOutcome {
  /** The path the file now occupies — NOT necessarily its original one. */
  path: string | null;
  /** User-facing explanation when `path` is null. */
  reason?: string;
  /**
   * True when the bytes are back on disk but Obsidian's file index has not seen
   * them (the oversized-file move path). Reported, never claimed as a clean
   * restore: the file is invisible to the vault until Obsidian notices it.
   */
  unindexed?: boolean;
}

export interface ScanRun {
  issues: AttachmentIssue[];
  totalFiles: number;
  scannedAt: string;
  profileId?: string;
  sortMode: SortMode;
}

export default class AttachmentManagerPlugin extends Plugin {
  settings: AttachmentManagerSettings = safeClone(DEFAULT_SETTINGS);

  /** Pro entitlement, derived from the license key on load / change. */
  isPro = false;
  licenseEmail?: string;
  licenseError?: string;

  /** The most recent scan, held in memory for the dashboard and export. */
  lastResult: ScanRun | null = null;

  /**
   * Why the last scan failed, if it did. A dashboard whose job is deciding what to
   * delete must never present stale results as current, so the view surfaces this
   * instead of silently showing the previous run.
   */
  lastScanError: string | null = null;

  /** In-flight scan state, so the UI can show progress and block re-entry. */
  scanning = false;
  scanDone = 0;
  scanTotal = 0;
  /** Which stage the running scan is in, so the UI can name it. */
  scanPhase: ScanPhase = "collect";

  /** O(1) mirrors of the ignored/reviewed key arrays (rebuilt on load/mutation). */
  private ignoredSet = new Set<string>();
  private reviewedSet = new Set<string>();

  private saveTimer: number | null = null;
  /**
   * Set when data.json could be neither loaded nor copied aside. Every write is
   * held for the session (see {@link preserveUnreadableSettings}).
   */
  private holdWrites = false;
  /** Tail of the settings-write queue; see {@link writeSettingsFile}. */
  private writeChain: Promise<void> = Promise.resolve();
  private settleTimer: number | null = null;
  /** Resolver for the in-flight settle wait, so a superseded wait can't hang. */
  private settleResolve: (() => void) | null = null;
  /** One-shot metadata-cache "resolved" listener used while settling. */
  private settleEvtRef: EventRef | null = null;
  private refreshTimer: number | null = null;
  private rescanQueued = false;
  private queuedProfileId?: string;
  /** Set on unload so an in-flight scan stops instead of writing settings afterwards. */
  private unloaded = false;
  /** Cleared on finishSettle so the settle floor timer can't outlive its wait. */
  private settleFloorTimer: number | null = null;
  /**
   * The vault-changing operation in flight, named for the user ("a cleanup",
   * "a restore"), or null. See {@link exclusive}.
   */
  private busyWith: string | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.refreshLicense();

    this.registerView(VIEW_TYPE_ATTACHMENT_MANAGER, (leaf) => new AttachmentManagerView(leaf, this));

    this.addRibbonIcon("paperclip", "Open Attachment Audit", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "run-attachment-scan",
      name: "Run attachment scan",
      callback: () => void this.runScanAndReveal(),
    });
    this.addCommand({
      id: "open-dashboard",
      name: "Open dashboard",
      callback: () => void this.activateView(),
    });
    this.addCommand({
      id: "review-flagged-attachments",
      name: "Review flagged attachments",
      callback: () => this.openReviewQueue(),
    });
    this.addCommand({
      id: "run-saved-scan-profile",
      name: "Run saved scan profile",
      callback: () => this.runSavedProfileCommand(),
    });
    this.addCommand({
      id: "export-scan-report",
      name: "Export scan report",
      callback: () => this.exportReportCommand(),
    });
    this.addCommand({
      id: "open-cleanup-history",
      name: "Open cleanup history",
      callback: () => openHistory(this),
    });

    // Source-change tracking for the incremental live safety re-check. These
    // events are authoritative in a way file mtimes are not: a sync client writes
    // remote files with their ORIGINAL timestamp, so a note that gained an
    // `<img src>` on another device arrives looking older than the local scan —
    // but Obsidian still fires `modify` for it.
    this.registerEvent(
      this.app.vault.on("modify", (file) => this.noteSourceChanged(file.path))
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => this.noteSourceChanged(file.path))
    );
    // `modify` fires BEFORE Obsidian re-resolves the note's links, and an embed
    // written without its extension (`![[logo]]`) is visible ONLY in resolvedLinks —
    // the mention pass looks for `logo.png`. A link that resolves mid-batch must move
    // the epoch too, or a destructive loop keeps trusting a link map that predates it.
    this.registerEvent(
      this.app.metadataCache.on("resolve", (file) => this.noteSourceChanged(file.path))
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (this.migratePath(oldPath, file.path)) this.scheduleSave();
        const remapped = this.remapLastResult(oldPath, file.path);
        if (remapped) this.scheduleRefresh();
        this.noteSourceChanged(file.path);
        // ALWAYS force a full re-check after a rename. Two distinct holes close here:
        //
        //  - A FOLDER rename fires ONE event, not one per descendant, so every
        //    basis entry beneath it silently becomes a path that no longer exists
        //    and is never re-read. (`migratePath` and `remapLastResult` both handle
        //    that case with a `startsWith(oldPath + "/")` prefix test; this one
        //    can't, because the basis holds source paths, not attachment paths.)
        //  - A file rename can make a path "unused" that the mention pass never
        //    evaluated under that name: renaming `Pasted image 1.png` to `hero.png`
        //    inherits the old row's unused verdict, while a note may have
        //    referenced `hero.png` all along via a dangling HTML embed.
        //
        // Renames are rare and the cost is one full re-read on the next destructive
        // action, so this is not worth being clever about.
        this.invalidateMentionBasis();
      })
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        if (this.dropPath(file.path)) this.scheduleSave();
        if (this.dropLastResult(file.path)) this.scheduleRefresh();
      })
    );

    this.addSettingTab(new AttachmentManagerSettingTab(this.app, this));
  }

  async loadSettings(): Promise<void> {
    // A truncated data.json (crash mid-write, sync conflict) must not stop the
    // plugin from loading — fall back to defaults rather than failing onload.
    let stored: unknown = null;
    const read = await this.readSettingsFile();
    if (read.ok) stored = read.value;
    else {
      console.error("Attachment Audit: could not read settings, using defaults", read.error);
      await this.preserveUnreadableSettings(read.text);
    }
    const raw = (typeof stored === "object" && stored !== null ? stored : {}) as Record<
      string,
      unknown
    >;

    // Read the version from the RAW blob, BEFORE merging defaults: a merged object
    // would inherit the current version number and skip its own migration forever.
    const { raw: migrated, fromVersion } = migrateRawSettings(raw);
    if (fromVersion > SCHEMA_VERSION) {
      console.warn(
        `Attachment Audit: settings were written by a newer version (${fromVersion}); ` +
          "loading them conservatively."
      );
    }

    this.settings = normalizeSettings(
      Object.assign(safeClone(DEFAULT_SETTINGS), migrated),
      DEFAULT_SETTINGS
    );
    this.rebuildKeySets();
    // Persist the upgrade once, so the migration doesn't re-run on every load.
    // Best-effort: a read-only vault must not stop the plugin from loading, and
    // the migration simply runs again next time.
    if (fromVersion !== SCHEMA_VERSION && fromVersion <= SCHEMA_VERSION) {
      try {
        await this.saveSettings();
      } catch (err) {
        console.error("Attachment Audit: could not save upgraded settings", err);
      }
    }
  }

  /** Where this plugin's settings live, or null outside a real install. */
  private settingsPath(): string | null {
    const dir = this.manifest?.dir;
    return dir ? normalizePath(`${dir}/data.json`) : null;
  }

  /**
   * Read data.json directly, NOT through `Plugin.loadData`.
   *
   * `loadData` cannot report a failure. Obsidian's `Vault.readJson` catches
   * every read AND parse error, logs it, and resolves `undefined`, which is
   * indistinguishable from a fresh install. A truncated data.json was therefore
   * loaded as "no settings", and the load-time migration save then wrote
   * defaults over the cleanup history and the license key.
   */
  private async readSettingsFile(): Promise<
    { ok: true; value: unknown } | { ok: false; error: unknown; text?: string }
  > {
    const path = this.settingsPath();
    const adapter = this.app.vault.adapter;
    if (!path || !adapter) return { ok: true, value: await this.loadData() };
    let text: string;
    try {
      if (!(await adapter.exists(path))) return { ok: true, value: null };
      text = await adapter.read(path);
    } catch (error) {
      return { ok: false, error };
    }
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch (error) {
      return { ok: false, error, text };
    }
  }

  /**
   * Write data.json directly, NOT through `Plugin.saveData`.
   *
   * `saveData` cannot report a failure either: `Vault.writeJson` wraps the
   * write in an empty `catch {}`. Every "the cleanup history could not be
   * saved" guard in this plugin (`journalWritable`, the mid-cleanup stop, the
   * restore's stop) was built on a rejection that Obsidian never delivers, so a
   * full disk or a sync client holding the file let a bulk trash run, look
   * restorable, and lose its record at the next restart. `adapter.write`
   * rejects on failure, and this plugin does not implement
   * `onExternalSettingsChange`, so the mtime bookkeeping `saveData` does is
   * not needed.
   */
  private writeSettingsFile(): Promise<void> {
    // One write at a time, in call order, each serializing the settings AT ITS
    // TURN rather than when it was asked for. A background save racing a
    // cleanup's history flush can then never land last with an older snapshot
    // and drop the record the cleanup was told was saved. The desktop adapter
    // queues writes itself; the mobile one does not.
    const write = async (): Promise<void> => {
      const path = this.settingsPath();
      const adapter = this.app.vault.adapter;
      if (!path || !adapter) {
        await this.saveData(this.settings);
        return;
      }
      await adapter.write(path, JSON.stringify(this.settings, null, 2));
    };
    const next = (this.writeChain ?? Promise.resolve()).then(write);
    this.writeChain = next.catch(() => undefined); // a failure is the caller's, not the next write's
    return next;
  }

  /**
   * data.json exists but could not be loaded: a truncated write, a sync
   * conflict, or a sync client holding the file. The plugin carries on with
   * defaults, but that file holds the cleanup history and the license key, and
   * it used to be overwritten with defaults by the very first save, which ran
   * during load to persist the "migration" from an empty blob.
   *
   * So the bytes are copied aside first. When even that fails (the file cannot
   * be read at all), every write is held for the session: nothing is saved,
   * and because no cleanup runs without a history it can record, nothing is
   * cleaned up either. Reloading Obsidian tries again.
   */
  private async preserveUnreadableSettings(text: string | undefined): Promise<void> {
    const adapter = this.app.vault.adapter;
    const dir = this.manifest?.dir;
    // `text` is present when the file was read but did not parse; when the read
    // itself failed there is nothing to copy, and writes are held instead.
    if (adapter && dir && text !== undefined) {
      const backup = normalizePath(`${dir}/data.unreadable-${Date.now()}.json`);
      try {
        await adapter.write(backup, text);
        new Notice(
          `${PRODUCT_NAME}: settings could not be read, so defaults are in use. The unreadable file was kept as ${backup}.`,
          15000
        );
        return;
      } catch (err) {
        console.error("Attachment Audit: could not keep a copy of the unreadable settings", err);
      }
    }
    this.holdWrites = true;
    new Notice(
      `${PRODUCT_NAME}: settings could not be read. To protect your cleanup history and license key, ` +
        "nothing will be saved or cleaned up until you reload Obsidian.",
      15000
    );
  }

  async saveSettings(): Promise<void> {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.holdWrites) return;
    this.materializeKeys();
    await this.writeSettingsFile();
  }

  private materializeKeys(): void {
    this.settings.ignoredIssueKeys = [...this.ignoredSet];
    this.settings.reviewedIssueKeys = [...this.reviewedSet];
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      this.saveInBackground();
    }, 400);
  }

  flushPendingSave(): void {
    if (this.saveTimer === null) return;
    window.clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.saveInBackground();
  }

  /**
   * A save nothing awaits, so its failure is reported here: no caller can. It
   * used to be a bare `void saveData(...)`, which could not fail visibly at
   * all (see {@link writeSettingsFile}), so the user was never told an ignore,
   * review or settings change was gone.
   */
  private saveInBackground(): void {
    if (this.holdWrites) return;
    this.materializeKeys();
    this.writeSettingsFile().catch((err: unknown) => {
      console.error("Attachment Audit: could not save settings", err);
      new Notice(`${PRODUCT_NAME}: your latest changes could not be saved. See the console for the cause.`);
    });
  }

  onunload(): void {
    // Stop any in-flight scan FIRST: without this it keeps walking the vault and
    // then writes data.json for a plugin that no longer exists.
    this.unloaded = true;
    this.rescanQueued = false;
    this.flushPendingSave();
    this.finishSettle();
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private rebuildKeySets(): void {
    this.ignoredSet = new Set(this.settings.ignoredIssueKeys);
    this.reviewedSet = new Set(this.settings.reviewedIssueKeys);
  }

  /**
   * Drop ignore/reviewed keys only for attachments that no longer exist.
   *
   * "missing" issues are exempt: their path names a file that by definition does
   * NOT exist, so pruning them would silently forget the user's choice to ignore
   * a broken link on every single scan.
   */
  private pruneKeys(): void {
    const gone = (key: string): boolean =>
      issueKeyType(key) !== "missing" &&
      this.app.vault.getAbstractFileByPath(issueKeyPath(key)) === null;
    for (const k of [...this.ignoredSet]) if (gone(k)) this.ignoredSet.delete(k);
    for (const k of [...this.reviewedSet]) if (gone(k)) this.reviewedSet.delete(k);
  }

  refreshLicense(): void {
    const key = this.settings.licenseKey?.trim();
    if (!key) {
      this.isPro = false;
      this.licenseEmail = undefined;
      this.licenseError = undefined;
      this.settings.licenseStatus = "free";
      return;
    }
    const result = LicenseManager.verify(key);
    this.isPro = result.valid;
    this.licenseEmail = result.valid ? result.email : undefined;
    this.licenseError = result.valid ? undefined : result.error;
    this.settings.licenseStatus = result.valid ? "valid-pro" : "invalid";
  }

  // --- Views ----------------------------------------------------------------

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null =
      workspace.getLeavesOfType(VIEW_TYPE_ATTACHMENT_MANAGER)[0] ?? null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      await leaf?.setViewState({ type: VIEW_TYPE_ATTACHMENT_MANAGER, active: true });
    }
    if (leaf) void workspace.revealLeaf(leaf);
  }

  refreshViews(): void {
    for (const view of this.views()) view.render();
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer !== null) return;
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      this.refreshViews();
    }, 50);
  }

  private views(): AttachmentManagerView[] {
    return this.app.workspace
      .getLeavesOfType(VIEW_TYPE_ATTACHMENT_MANAGER)
      .map((leaf) => leaf.view)
      .filter((v): v is AttachmentManagerView => v instanceof AttachmentManagerView);
  }

  // --- Scanning -------------------------------------------------------------

  async runScan(profileId?: string): Promise<void> {
    if (this.scanning) {
      this.rescanQueued = true;
      this.queuedProfileId = profileId;
      return;
    }
    // A scan resets the mention basis a running cleanup re-checks against, and
    // its results would describe files the cleanup is still changing. Queued
    // instead, and started by `exclusive` the moment the lock is released.
    if (this.busyWith) {
      if (!this.rescanQueued) {
        new Notice(`${PRODUCT_NAME}: ${this.busyWith} is running — the scan will start when it finishes.`);
      }
      this.rescanQueued = true;
      this.queuedProfileId = profileId;
      return;
    }
    const profile = profileId
      ? this.settings.savedProfiles.find((p) => p.id === profileId)
      : undefined;
    if (profileId && !profile) {
      new Notice(`${PRODUCT_NAME}: saved profile not found.`);
      return;
    }

    // Checked BEFORE anything is reset: `custom` alone detects nothing unless Pro is
    // active with an enabled rule. Switching off all six built-in toggles used to leave
    // ["custom"], run, and replace the previous results with a "tidy" empty scan.
    const config = resolveScanConfig(this.settings, profile);
    const anyDetector = config.enabledIssueTypes.some(
      (t) => t !== "custom" || (this.isPro && config.customRules.some((r) => r.enabled))
    );
    if (!anyDetector) {
      new Notice(`${PRODUCT_NAME}: no detectors are enabled — turn some on in settings.`);
      return;
    }

    this.scanning = true;
    this.scanDone = 0;
    this.scanTotal = 0;
    this.scanPhase = "collect";
    this.lastScanError = null;
    // Start collecting source changes from BEFORE the mention pass runs, so
    // anything edited while the scan is in flight is still re-checked afterwards.
    // Installed here (not on success) so in-flight edits land in it — but a scan
    // that does NOT complete must not leave this fresh set guarding the OLDER
    // results that are still on screen, so the catch below invalidates it.
    this.mentionBasis = new Set<string>();
    this.refreshViews();

    try {
      const now = Date.now();
      const { issues, totalFiles } = await scanVault(
        this.app,
        config,
        this.isPro,
        now,
        (done, total, phase) => {
          this.scanDone = done;
          this.scanTotal = total;
          this.scanPhase = phase;
          for (const view of this.views()) view.showScanProgress(done, total, phase);
        },
        () => this.unloaded
      );
      const scannedAt = new Date(now).toISOString();

      this.lastResult = { issues, totalFiles, scannedAt, profileId, sortMode: config.sortMode };
      const outstanding = issues.filter(
        (i) => !this.ignoredSet.has(i.id) && !this.reviewedSet.has(i.id)
      );
      const outstandingReclaim = computeReclaim(outstanding);
      this.settings.lastScanSummary = {
        scannedAt,
        totalFiles,
        totalIssues: outstanding.length,
        affectedAttachments: new Set(outstanding.map((i) => i.attachmentPath)).size,
        byType: countByType(outstanding),
        reclaimableBytes: outstandingReclaim.unusedBytes,
        profileId,
      };
      this.settings.onboardingDismissed = true;
      if (!profileId) this.pruneKeys();
      // Caught HERE, not by the scan's catch below. The scan succeeded and its
      // results are already on screen; reporting a failed write as "that scan
      // didn't finish" put a stale-results warning over fresh results, and threw
      // away a mention basis that was valid for them.
      try {
        await this.saveSettings();
      } catch (err) {
        console.error("Attachment Audit: could not save the scan summary", err);
        new Notice(`${PRODUCT_NAME}: the scan finished, but its summary could not be saved. See the console.`);
      }

      {
        const affected = new Set(outstanding.map((i) => i.attachmentPath)).size;
        const reclaimText = outstandingReclaim.unusedBytes > 0
          ? ` — ${formatBytes(outstandingReclaim.unusedBytes)} reclaimable`
          : "";
        new Notice(
          `${PRODUCT_NAME}: scanned ${totalFiles} ${plural(totalFiles, "attachment")} — ` +
            `${outstanding.length} ${plural(outstanding.length, "issue")} in ${affected} ${plural(affected, "file")}${reclaimText}.`
        );
      }
    } catch (err) {
      // The results still on screen came from an EARLIER scan, but the basis was
      // reset for this one — leaving a near-empty set guarding stale results, so a
      // trash click would re-read almost nothing. Force a full re-check.
      this.invalidateMentionBasis();
      // An aborted scan is not a failure: the plugin unloaded mid-pass. Say
      // nothing, record nothing, and let the finally block skip the UI work.
      if (!(err instanceof ScanAbortedError)) {
        console.error("Attachment Audit: scan failed", err);
        this.lastScanError = err instanceof Error ? err.message : String(err);
        new Notice(`${PRODUCT_NAME}: scan failed. See the console for details.`);
      }
    } finally {
      this.scanning = false;
      // No `return` in a finally block — it would swallow any in-flight throw.
      if (!this.unloaded) {
        this.refreshViews();
        if (this.rescanQueued) {
          this.rescanQueued = false;
          const id = this.queuedProfileId;
          this.queuedProfileId = undefined;
          void this.runScan(id);
        }
      }
    }
  }

  private async runScanAndReveal(): Promise<void> {
    await this.activateView();
    await this.runScan();
  }

  /** Issues from the last scan minus the ones the user has ignored. */
  visibleIssues(): AttachmentIssue[] {
    if (!this.lastResult) return [];
    return this.lastResult.issues.filter((i) => !this.ignoredSet.has(i.id));
  }

  // --- Ignore / reviewed / exclude ------------------------------------------

  isIgnored(issue: AttachmentIssue): boolean {
    return this.ignoredSet.has(issue.id);
  }

  isReviewed(issue: AttachmentIssue): boolean {
    return this.reviewedSet.has(issue.id);
  }

  async setIgnored(issue: AttachmentIssue, ignored: boolean): Promise<void> {
    this.applyKey(this.ignoredSet, issue.id, ignored);
    this.scheduleSave();
  }

  async setReviewed(issue: AttachmentIssue, reviewed: boolean): Promise<void> {
    this.applyKey(this.reviewedSet, issue.id, reviewed);
    this.scheduleSave();
  }

  private applyKey(set: Set<string>, key: string, on: boolean): void {
    if (on) set.add(key);
    else set.delete(key);
  }

  /** Exclude an attachment's path from all future scans. */
  async excludeAttachment(path: string): Promise<void> {
    const wasNew = !this.settings.excludedPaths.includes(path);
    if (wasNew) this.settings.excludedPaths = [...this.settings.excludedPaths, path];
    if (this.lastResult) {
      this.lastResult.issues = this.lastResult.issues.filter((i) => i.attachmentPath !== path);
    }
    await this.saveSettings();
    const frag = createFragment((f) => {
      f.appendText(`Excluded "${path}" from future scans. `);
      const undo = f.createEl("button", { text: "Undo", cls: "attachment-audit-inline-link" });
      undo.addEventListener("click", () => void this.unexcludeAttachment(path));
    });
    new Notice(frag, 6000);
  }

  async unexcludeAttachment(path: string): Promise<void> {
    // Reached from a Notice button that outlives the Notice's own 6 seconds, and
    // can therefore outlive the plugin. Writing here after unload recreates
    // `.obsidian/plugins/attachment-audit/data.json` for a plugin the user has
    // just disabled or uninstalled — the same hazard `onunload` sets this flag to
    // prevent for a running scan.
    if (this.unloaded) return;
    this.settings.excludedPaths = this.settings.excludedPaths.filter((p) => p !== path);
    await this.saveSettings();
    await this.runScan(this.lastResult?.profileId);
  }

  // Rename/delete bookkeeping. The path math is pure and tested in
  // `core/paths/pathRemap.ts`; these only apply its results.

  private migratePath(oldPath: string, newPath: string): boolean {
    let changed = false;
    const ignored = remapKeySet(this.ignoredSet, oldPath, newPath);
    if (ignored) {
      this.ignoredSet = ignored;
      changed = true;
    }
    const reviewed = remapKeySet(this.reviewedSet, oldPath, newPath);
    if (reviewed) {
      this.reviewedSet = reviewed;
      changed = true;
    }
    const excluded = remapPaths(this.settings.excludedPaths, oldPath, newPath);
    if (excluded) {
      this.settings.excludedPaths = excluded;
      changed = true;
    }
    return changed;
  }

  private remapLastResult(oldPath: string, newPath: string): boolean {
    const next = this.lastResult && remapIssues(this.lastResult.issues, oldPath, newPath);
    if (!this.lastResult || !next) return false;
    this.lastResult.issues = next;
    return true;
  }

  private dropLastResult(path: string): boolean {
    const next = this.lastResult && dropIssues(this.lastResult.issues, path);
    if (!this.lastResult || !next) return false;
    this.lastResult.issues = next;
    return true;
  }

  private dropPath(path: string): boolean {
    let changed = false;
    const ignored = dropKeySet(this.ignoredSet, path);
    if (ignored) {
      this.ignoredSet = ignored;
      changed = true;
    }
    const reviewed = dropKeySet(this.reviewedSet, path);
    if (reviewed) {
      this.reviewedSet = reviewed;
      changed = true;
    }
    const excluded = dropPaths(this.settings.excludedPaths, path);
    if (excluded) {
      this.settings.excludedPaths = excluded;
      changed = true;
    }
    return changed;
  }

  // --- Navigation -----------------------------------------------------------

  /** Open an attachment (image/PDF/etc.) in the main area. */
  async openAttachment(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file instanceof TFile) {
      await this.app.workspace.getLeaf(false).openFile(file);
    }
  }

  async revealAttachment(path: string): Promise<void> {
    await this.openAttachment(path);
    if (Platform.isMobile) return;
    try {
      const commands = (this.app as unknown as AppInternals).commands;
      if (!commands) return;
      const id = "file-explorer:reveal-active-file";
      const available = commands.commandExists ? commands.commandExists(id) : true;
      if (available) commands.executeCommandById(id);
    } catch {
      /* reveal is optional */
    }
  }

  // --- Review queue ---------------------------------------------------------

  openReviewQueue(issues?: AttachmentIssue[]): void {
    const list = issues ?? this.visibleIssues();
    if (list.length === 0) {
      new Notice(`${PRODUCT_NAME}: no flagged attachments. Run a scan first.`);
      return;
    }
    new ReviewQueueModal(this.app, this, list).open();
  }

  // --- Pro: profiles --------------------------------------------------------

  async saveProfile(profile: ScanProfile): Promise<void> {
    const idx = this.settings.savedProfiles.findIndex((p) => p.id === profile.id);
    if (idx >= 0) this.settings.savedProfiles[idx] = profile;
    else this.settings.savedProfiles.push(profile);
    await this.saveSettings();
  }

  async deleteProfile(id: string): Promise<void> {
    this.settings.savedProfiles = this.settings.savedProfiles.filter((p) => p.id !== id);
    await this.saveSettings();
  }

  runSavedProfileCommand(): void {
    requirePro(this, "profiles", () => {
      const profiles = this.settings.savedProfiles;
      if (profiles.length === 0) {
        new Notice(`${PRODUCT_NAME}: no saved profiles yet. Create one in settings.`);
        return;
      }
      const run = (id: string): void =>
        void (async () => {
          await this.activateView();
          await this.runScan(id);
        })();
      if (profiles.length === 1) {
        run(profiles[0].id);
        return;
      }
      new ProfileSuggestModal(this.app, profiles, (p) => run(p.id)).open();
    });
  }

  // --- Pro: custom rules ----------------------------------------------------

  async saveRule(rule: CustomRule): Promise<void> {
    const idx = this.settings.customRules.findIndex((r) => r.id === rule.id);
    if (idx >= 0) this.settings.customRules[idx] = rule;
    else this.settings.customRules.push(rule);
    await this.saveSettings();
  }

  async deleteRule(id: string): Promise<void> {
    this.settings.customRules = this.settings.customRules.filter((r) => r.id !== id);
    // A saved profile that selected this rule would otherwise keep a dangling id. If it
    // was the profile's only selected rule, the profile silently ran NO custom rules.
    // When no selected rule is left, the profile gets what its editor saves for an
    // empty selection: custom rules OFF — never "every remaining rule".
    for (const profile of this.settings.savedProfiles) {
      if (!profile.customRuleIds?.includes(id)) continue;
      const kept = profile.customRuleIds.filter((r) => r !== id);
      if (kept.length > 0) {
        profile.customRuleIds = kept;
      } else {
        const nextTypes = (profile.enabledIssueTypes ?? this.settings.enabledIssueTypes).filter(
          (t) => t !== "custom"
        );
        // A custom-only profile would be left with no detectors — a state the editor
        // refuses and the loader turns back into "every detector". Leave it as it is:
        // its dangling id selects no live rule, so it runs nothing and says so.
        if (nextTypes.length === 0) continue;
        profile.customRuleIds = undefined;
        profile.enabledIssueTypes = nextTypes;
      }
    }
    await this.saveSettings();
  }

  // --- Pro: non-destructive bulk actions ------------------------------------

  async bulkIgnore(issues: AttachmentIssue[]): Promise<void> {
    for (const issue of issues) this.ignoredSet.add(issue.id);
    await this.saveSettings();
    this.refreshViews();
    new Notice(`${PRODUCT_NAME}: ignored ${issues.length} result(s).`);
  }

  async bulkMarkReviewed(issues: AttachmentIssue[]): Promise<void> {
    for (const issue of issues) this.reviewedSet.add(issue.id);
    await this.saveSettings();
    this.refreshViews();
    new Notice(`${PRODUCT_NAME}: marked ${issues.length} result(s) reviewed.`);
  }

  // --- Safe destructive actions (single-file is free; bulk is UI-gated to Pro) --

  /**
   * Run `action` as the ONLY vault-changing operation in flight, or refuse and
   * return `idle`. Trash, duplicate cleanup, move, rename, restore and history
   * changes all go through here, and a scan does not start while one runs.
   *
   * Each of them already refused to start during a scan, but nothing stopped
   * them overlapping each other or a scan starting mid-way, and every one of
   * those overlaps broke something:
   *  - A scan resets the mention basis when it starts. A trash loop that then
   *    re-established its safety gate read only what changed since THAT reset,
   *    not since the scan its verdict came from.
   *  - Two cleanups each held their own gate and their own open history batch;
   *    with a small history limit, one batch could trim the other out of the
   *    journal while it was still recording.
   *  - Clearing the history mid-cleanup detached the running batch, so the rest
   *    of that cleanup went unrecorded.
   *  - Two windows share one plugin instance, so two history modals could start
   *    the same restore and hand two entries the same trashed file.
   */
  private async exclusive<T>(what: string, idle: T, action: () => Promise<T>): Promise<T> {
    if (this.scanning) {
      new Notice(`${PRODUCT_NAME}: a scan is running — try again in a moment.`);
      return idle;
    }
    if (this.busyWith) {
      new Notice(`${PRODUCT_NAME}: ${this.busyWith} is still running — try again when it finishes.`);
      return idle;
    }
    this.busyWith = what;
    try {
      return await action();
    } finally {
      this.busyWith = null;
      if (this.rescanQueued && !this.unloaded) {
        this.rescanQueued = false;
        const id = this.queuedProfileId;
        this.queuedProfileId = undefined;
        void this.runScan(id);
      }
    }
  }

  /** Inbound reference count per path, built ONCE from resolvedLinks per action. */
  private inboundMap(): Map<string, number> {
    return buildInboundCounts(this.app);
  }

  /**
   * Resolve a folder by path, case-insensitively. `getAbstractFileByPath` is
   * case-sensitive, so a configured attachment folder of `assets` would not find
   * an actual `Assets/` — and the collision check below would then silently pass
   * for every target inside it, defeating its own purpose.
   */
  private folderCI(dir: string): TFolder | null {
    if (!dir) return this.app.vault.getRoot();
    const exact = this.app.vault.getAbstractFileByPath(dir);
    if (exact instanceof TFolder) return exact;
    let current: TFolder | null = this.app.vault.getRoot();
    for (const segment of dir.split("/")) {
      if (!segment || !current) return null;
      const lower = segment.toLowerCase();
      const next: TAbstractFile | undefined = current.children.find(
        (c) => c.name.toLowerCase() === lower
      );
      current = next instanceof TFolder ? next : null;
    }
    return current;
  }

  /**
   * Case-insensitive path existence check. `getAbstractFileByPath` is case-
   * sensitive, but macOS/Windows filesystems are not — so a move/rename target
   * that differs only in case from an existing sibling must count as a collision.
   *
   * `ignorePath` excludes the file being moved/renamed from the sibling scan.
   * Without it a case-only rename (`Photo.png` → `photo.png`) matches ITSELF,
   * reports a collision, and silently produces `photo (2).png` instead — which
   * broke case normalization for every file in the vault.
   */
  private pathExistsCI(target: string, ignorePath?: string): boolean {
    // The EXACT-path check runs first. Short-circuiting on the case-insensitive
    // comparison would hide a real, distinct file: on a case-sensitive filesystem
    // (Linux, Android) `img/Photo.png` and `img/photo.png` coexist, so renaming
    // the first to the second must still report a collision.
    if (target !== ignorePath && this.app.vault.getAbstractFileByPath(target)) return true;
    const ignoreLower = ignorePath?.toLowerCase();
    if (target.toLowerCase() === ignoreLower) return false;
    const slash = target.lastIndexOf("/");
    const dir = slash === -1 ? "" : target.slice(0, slash);
    const nameLower = target.slice(slash + 1).toLowerCase();
    const folder = this.folderCI(dir);
    if (!folder) return false;
    return folder.children.some(
      (c) => c.name.toLowerCase() === nameLower && c.path.toLowerCase() !== ignoreLower
    );
  }

  /**
   * Paths the last scan flagged "unused" — i.e. that passed the full two-signal
   * safety check (no resolved inbound link AND no filename mention in any note,
   * canvas, frontmatter, or text-attachment source). Only these are ever
   * trash-eligible; a copy referenced only via canvas/HTML/frontmatter is NOT
   * here, so it can never be trashed.
   */
  private unusedPathSet(): Set<string> {
    const set = new Set<string>();
    for (const i of this.lastResult?.issues ?? []) {
      if (i.issueType === "unused") set.add(i.attachmentPath);
    }
    return set;
  }

  /**
   * The set of source files that may have changed since the scan behind
   * `lastResult` — the basis for an incremental live re-check.
   *
   * Returns `undefined` (meaning "re-read everything") whenever the set cannot be
   * trusted: no scan yet, or something happened that could have made a path
   * "unused" without the mention pass ever having evaluated it. Being wrong here
   * deletes a file the user still references, so every uncertain case falls back
   * to the full scan.
   */
  private changedSourcesSince(): ReadonlySet<string> | undefined {
    if (!this.lastResult) return undefined;
    return this.mentionBasis ?? undefined;
  }

  /**
   * When the scan behind `lastResult` started, as a SECOND change signal unioned
   * with the event-derived set above. Vault events are authoritative for writes
   * that go through the `Vault` API (including sync), but a plugin writing via
   * `vault.adapter.write()` bypasses that emitter entirely — and such a write does
   * update the file's mtime. Neither signal alone covers both cases; a source is
   * only skipped when both say it is untouched.
   */
  private scanStartedMs(): number | undefined {
    const at = this.lastResult?.scannedAt;
    if (!at) return undefined;
    const ms = Date.parse(at);
    return Number.isNaN(ms) ? undefined : ms;
  }

  /**
   * Paths of mention sources modified since the last scan started, or `null` when
   * the tracking is known to be incomplete and a full re-read is required.
   */
  private mentionBasis: Set<string> | null = null;

  /**
   * Bumped whenever a vault event could have introduced a new reference.
   *
   * A destructive batch establishes the two-signal safety verdict once, then
   * mutates files one at a time; on a large batch that loop runs for seconds or
   * minutes. Anything arriving inside that window — Obsidian Sync landing a note
   * from another device, the user typing an embed, another plugin writing a file
   * — was invisible to the batch, so a file that became referenced DURING the
   * cleanup was still trashed. The verdict was fresh when taken and stale when
   * used.
   *
   * This counter is what makes staleness detectable: the loop compares it against
   * the value at gate time and re-establishes the gate when it has moved.
   */
  private mutationEpoch = 0;

  /** Force the next live re-check to read every source. */
  private invalidateMentionBasis(): void {
    this.mentionBasis = null;
  }

  /** Record a source file whose content may now reference something new. */
  private noteSourceChanged(path: string): void {
    if (isMentionSourcePath(path)) {
      // Counted even when a full re-read is already pending: the epoch's job is
      // to say "something changed since you looked", which is true either way.
      this.mutationEpoch++;
      if (this.mentionBasis !== null) this.mentionBasis.add(path);
    }
  }

  /**
   * Trash attachments flagged unused. Re-validated per file immediately before the
   * trash: the file must still exist AND still have zero inbound references AND
   * still be in the scan's two-signal unused set. Trash obeys the user's "Deleted
   * files" setting.
   */
  async bulkTrashUnused(issues: AttachmentIssue[], single = false): Promise<string[]> {
    return this.exclusive("a cleanup", [], async () => {
      const paths = unique(issues.map((i) => i.attachmentPath));
      const gate = await this.openTrashGate(paths, issues);
      return await this.trashGatedPaths(paths, gate, issues, single);
    });
  }

  /**
   * Trash redundant duplicate copies safely. A copy is eligible ONLY if it is in
   * the scan's two-signal unused set (no inbound link AND no content mention of any
   * kind) — so a copy referenced by a canvas embed, HTML <img>, or frontmatter path
   * is never trashed, even though those references don't appear in resolvedLinks.
   * At least one copy of every cluster is always kept.
   */
  async bulkTrashDuplicateCopies(selected: AttachmentIssue[]): Promise<string[]> {
    return this.exclusive("a cleanup", [], () => this.trashDuplicateCopiesExclusive(selected));
  }

  /** The body of {@link bulkTrashDuplicateCopies}. */
  private async trashDuplicateCopiesExclusive(selected: AttachmentIssue[]): Promise<string[]> {
    const inbound = this.inboundMap();
    const unused = this.unusedPathSet();
    const allIssues = this.lastResult?.issues ?? [];
    // Cluster membership is a scan-time FACT about content, and existence does
    // not keep it true: a copy rewritten since the scan (another device, an
    // external editor) is no longer a duplicate of anything, so it can neither
    // stand in as the surviving copy nor be trashed as a redundant one. Size and
    // mtime cannot prove that — a sync client can swap in same-size bytes and
    // keep the timestamp — so every copy in an affected cluster is RE-HASHED now
    // and must still match the cluster's hash (`clusterId` is the scan's SHA-256
    // of the bytes). Its stat is snapshotted with the proof, and the synchronous
    // check below requires it to be unchanged since, which covers the window
    // between this proof and the trash.
    const clusters = new Set<string>();
    for (const i of selected) {
      if (i.issueType === "duplicate" && i.clusterId) clusters.add(i.clusterId);
    }
    const proven = new Map<string, { size: number; mtime: number }>();
    const adapter = this.app.vault.adapter;
    for (const i of allIssues) {
      if (i.issueType !== "duplicate" || !i.clusterId || !clusters.has(i.clusterId)) continue;
      if (proven.has(i.attachmentPath)) continue;
      if (this.unloaded) return [];
      const file = this.app.vault.getFileByPath(i.attachmentPath);
      if (!file) continue;
      const stat = { size: file.stat.size, mtime: file.stat.mtime };
      const hashes = await this.hashFile(adapter, i.attachmentPath);
      if (hashes?.full === i.clusterId) proven.set(i.attachmentPath, stat);
    }
    const unchangedSinceScan = (p: string): boolean => {
      const file = this.app.vault.getFileByPath(p);
      const at = proven.get(p);
      return (
        file !== null && at !== undefined && file.stat.size === at.size && file.stat.mtime === at.mtime
      );
    };
    const toTrash = unique(
      selectDuplicateCopiesToTrash(selected, allIssues, unused, inbound, unchangedSinceScan)
    );

    if (toTrash.length === 0) {
      new Notice(
        `${PRODUCT_NAME}: no safely-removable duplicate copies (all are referenced or would be the last copy).`
      );
      return [];
    }

    // Re-proved per file immediately before its trash, BY CONTENT. The proof
    // above ran before the gate's awaited mention scan, and size/mtime cannot
    // stand in for it afterwards: a sync client can swap in same-size bytes and
    // keep the timestamp. So for each file the loop re-hashes it AND one
    // surviving copy against the cluster's hash, and gets back a synchronous
    // check (stat of both unchanged since that read) that it evaluates with
    // nothing awaited between it and the trash. Scoped to the file's own
    // cluster, so a large batch does not pay for every other cluster each time.
    const clusterOf = new Map<string, string>();
    // A Set per cluster, not an array probed with `includes`: building it that way
    // was quadratic in the cluster size, and a broken sync can leave thousands of
    // identical files in one cluster.
    const membersOf = new Map<string, Set<string>>();
    const allByCluster = new Map<string, AttachmentIssue[]>();
    for (const i of allIssues) {
      if (i.issueType !== "duplicate" || !i.clusterId) continue;
      clusterOf.set(i.attachmentPath, i.clusterId);
      const b = allByCluster.get(i.clusterId) ?? [];
      b.push(i);
      allByCluster.set(i.clusterId, b);
      const m = membersOf.get(i.clusterId) ?? new Set<string>();
      m.add(i.attachmentPath);
      membersOf.set(i.clusterId, m);
    }
    const selectedByCluster = new Map<string, AttachmentIssue[]>();
    for (const i of selected) {
      if (i.issueType !== "duplicate" || !i.clusterId) continue;
      const b = selectedByCluster.get(i.clusterId) ?? [];
      b.push(i);
      selectedByCluster.set(i.clusterId, b);
    }
    const order = new Map(toTrash.map((p, i) => [p, i]));
    const statOf = (p: string): { size: number; mtime: number } | null => {
      const f = this.app.vault.getFileByPath(p);
      return f ? { size: f.stat.size, mtime: f.stat.mtime } : null;
    };
    const sameStat = (p: string, at: { size: number; mtime: number }): boolean => {
      const now = statOf(p);
      return now !== null && now.size === at.size && now.mtime === at.mtime;
    };
    const proveRedundant = async (p: string): Promise<(() => boolean) | null> => {
      const cid = clusterOf.get(p);
      if (cid === undefined) return null;
      // Keep-one and selection scope, against the snapshot proofs.
      const stillSelected = selectDuplicateCopiesToTrash(
        selectedByCluster.get(cid) ?? [],
        allByCluster.get(cid) ?? [],
        unused,
        inbound,
        unchangedSinceScan
      ).includes(p);
      if (!stillSelected) return null;
      const self = statOf(p);
      if (!self || (await this.hashFile(adapter, p))?.full !== cid) return null;
      // A survivor: another member still on disk that this batch will NOT reach
      // later (a file later in `toTrash` may yet be trashed, so it cannot be the
      // copy that is kept).
      const myIndex = order.get(p) ?? -1;
      for (const m of membersOf.get(cid) ?? []) {
        if (m === p) continue;
        const later = order.get(m);
        if (later !== undefined && later > myIndex) continue;
        const at = statOf(m);
        if (!at || !unchangedSinceScan(m)) continue;
        if ((await this.hashFile(adapter, m))?.full !== cid) continue;
        return () => sameStat(p, self) && sameStat(m, at);
      }
      return null;
    };

    // The link map is re-read HERE, not reused from before the hashing above: a note
    // linked to a copy while it was being hashed would otherwise reach the gate with
    // an inbound count of 0, under an epoch snapshot taken after that change landed.
    const gate = await this.openTrashGate(toTrash, selected, this.inboundMap(), unused);
    return await this.trashGatedPaths(toTrash, gate, selected, false, proveRedundant);
  }

  /**
   * Re-establish the two-signal safety gate for a set of paths, immediately before
   * anything is mutated.
   *
   * The scan's verdict is a snapshot; this is the live re-check. A canvas embed,
   * HTML `<img src>` or frontmatter path added since the scan never appears in
   * `resolvedLinks`, so the content-mention pass is the only thing that can see it.
   */
  private async openTrashGate(
    paths: string[],
    issues: AttachmentIssue[],
    inbound: Map<string, number> = this.inboundMap(),
    unused: Set<string> = this.unusedPathSet()
  ): Promise<TrashGate> {
    // Taken BEFORE anything is awaited. It used to be read after the mention
    // scan, so a source edited DURING that scan was attributed to a verdict that
    // never saw it, and the loop's epoch check passed on stale data.
    const epoch = this.mutationEpoch;
    const nameByPath = new Map(issues.map((i) => [i.attachmentPath, i.attachmentName]));
    // Only paths that pass the snapshot gates are worth re-checking — and the
    // trash loop then intersects against THIS set rather than re-testing the
    // predicates itself. That ordering matters: the loop used to re-test them
    // against a fresh `getFileByPath`, so a path absent when the mention check was
    // assembled but present by the time the loop reached it could be trashed
    // without ever having been mention-checked at all.
    const eligible = paths.filter(
      (p) =>
        this.app.vault.getFileByPath(p) !== null && (inbound.get(p) ?? 0) <= 0 && unused.has(p)
    );
    const mentioned = await findMentionedAttachments(
      this.app,
      eligible.map((p) => ({ path: p, name: nameByPath.get(p) ?? attachmentBaseName(p) })),
      this.changedSourcesSince(),
      this.scanStartedMs()
    );
    return { eligible: new Set(eligible), mentioned, epoch };
  }

  /**
   * The ONE loop that trashes files. Both bulk actions route through it, so every
   * safety property here holds for both. It used to be copy-pasted, which meant
   * every change to the most dangerous code in the product had to be made twice
   * and a miss would be both silent and destructive.
   *
   * The journal is written INCREMENTALLY. Accumulating entries in a local array
   * and recording them after the loop meant an interruption — a force-quit, a
   * mobile app killed in the background, the plugin disabled — left every
   * already-trashed file with no record of where it came from. Obsidian's `.trash`
   * is flat, so the original folder of each file is then unrecoverable by any
   * means, which is exactly the outcome this plugin exists to prevent.
   */
  private async trashGatedPaths(
    paths: string[],
    gate: TrashGate,
    issues: AttachmentIssue[],
    single: boolean,
    prove?: (path: string) => Promise<(() => boolean) | null>
  ): Promise<string[]> {
    let live = gate;
    const bytesByPath = new Map(issues.map((i) => [i.attachmentPath, i.sizeBytes]));
    // Read ONCE, before anything is trashed: a user changing "Deleted files"
    // mid-batch must not leave earlier files recorded with the wrong destination.
    const destination = this.trashDestination();
    const batch = this.openJournalBatch("trash", destination);
    if (!(await this.journalWritable(batch.limit))) return [];
    const trashed: string[] = [];
    let skipped = 0;
    let failed = 0;
    let interrupted = false;
    let capped = false;

    for (const path of paths) {
      // Every iteration mutates the vault, so every iteration is also an abort
      // point. The scan has always treated unload this way; this loop did not, and
      // kept deleting files on behalf of a plugin the user had just disabled.
      if (this.unloaded) {
        interrupted = true;
        break;
      }
      if (!this.batchHasRoom(batch)) {
        capped = true;
        break;
      }
      if (!this.app.vault.getFileByPath(path)) {
        skipped++;
        continue;
      }
      try {
        // Hashed FIRST, before the gate is consulted. `maybeHashFile` awaits a
        // read, and a source edited during that read used to bump the epoch
        // after the gate had already passed — the stale verdict was then used
        // for the trash. Everything awaited now happens before the final check,
        // so the check and the `trashFile` call are adjacent.
        // Not worth reading a file the current verdict already rejects. Only
        // trusted while that verdict is fresh; a stale one is re-established
        // below, after the read, and that is the check that decides.
        if (
          this.mutationEpoch === live.epoch &&
          (!live.eligible.has(path) || live.mentioned.has(path))
        ) {
          skipped++;
          continue;
        }
        const preHashFile = this.app.vault.getFileByPath(path);
        if (!preHashFile) {
          skipped++;
          continue;
        }
        // Size and mtime snapshotted BEFORE the read, and recorded with the hash
        // the read produces. Reading them after the awaits could pair a hash of
        // the old bytes with the stat of new ones, so the restore would later
        // reject the genuine trashed file.
        const sizeBytes = preHashFile.stat.size;
        const mtime = preHashFile.stat.mtime;
        const hashes = await this.maybeHashFile(preHashFile, batch);
        // The action's own proof (duplicate cleanup re-hashes the file and a
        // survivor). Awaited HERE, before the gate is re-established, so every
        // await is behind us when the final checks run; it returns the
        // synchronous part of itself for the last word.
        let finalCheck: (() => boolean) | null = null;
        if (prove) {
          finalCheck = await prove(path);
          if (!finalCheck) {
            skipped++;
            continue;
          }
        }
        // Re-establish the verdict if ANYTHING changed since it was taken —
        // looped, because re-establishing it awaits too. Doing this only on a
        // change is what keeps it affordable: the mention re-check reads just
        // the sources that moved, and the inbound map is one pass over the
        // already-resolved link graph. A batch during which nothing happens pays
        // nothing at all.
        let regates = 0;
        while (this.mutationEpoch !== live.epoch && regates < MAX_REGATES && !this.unloaded) {
          live = await this.openTrashGate(remaining(paths, path), issues);
          regates++;
        }
        if (this.unloaded) {
          interrupted = true;
          break;
        }
        // The vault would not hold still long enough to verify this file (a sync
        // storm). Not verified means not trashed.
        if (this.mutationEpoch !== live.epoch) {
          skipped++;
          continue;
        }
        // Looked up again: the file may have been renamed or replaced while we
        // awaited. A different TFile (or a size change) means the hash above no
        // longer describes it, so the identity record would be wrong.
        const file = this.app.vault.getFileByPath(path);
        if (
          !file ||
          file !== preHashFile ||
          file.stat.size !== sizeBytes ||
          file.stat.mtime !== mtime
        ) {
          // Modified while we read it: the hash no longer describes these bytes.
          skipped++;
          continue;
        }
        // Skip anything newly referenced (by link OR content) or not confirmed unused.
        if (!live.eligible.has(path) || live.mentioned.has(path)) {
          skipped++;
          continue;
        }
        // Action-specific last word, evaluated synchronously so nothing can land
        // between it and the trash.
        if (finalCheck && !finalCheck()) {
          skipped++;
          continue;
        }
        await this.app.fileManager.trashFile(file);
        trashed.push(path);
        await this.recordInBatch(batch, {
          from: path,
          sizeBytes,
          mtime,
          headHash: hashes?.head,
          fullHash: hashes?.full,
        });
      } catch (err) {
        console.error(`Attachment Audit: could not trash ${path}`, err);
        failed++;
      }
      // The recovery record can no longer be written: stop mutating.
      if (batch.saveFailed) break;
    }

    const reclaimed = trashed.reduce((sum, p) => sum + (bytesByPath.get(p) ?? 0), 0);
    await this.closeJournalBatch(batch);
    this.reportBulk("Trashed", trashed.length, skipped, failed, reclaimed);
    this.reportJournalSaveFailure(batch, "the files just trashed");
    if (capped) this.reportCapped(trashed.length, "trashed");
    if (interrupted) {
      new Notice(`${PRODUCT_NAME}: cleanup stopped early because the plugin was unloaded.`);
    }
    await this.recordTrashOutcome(trashed.length, reclaimed, single);
    return trashed;
  }

  /**
   * Move attachments into the configured attachment folder. Uses
   * `fileManager.renameFile`, which updates Markdown/wikilink/embed and canvas
   * references. (Raw HTML `<img src>` and frontmatter plain-string paths are not
   * rewritten by Obsidian — a documented limitation.) Collisions get a " (2)"
   * suffix; a file already in place is skipped.
   */
  async bulkMoveToAttachmentFolder(issues: AttachmentIssue[]): Promise<string[]> {
    return this.exclusive("a move", [], () => this.moveToAttachmentFolderExclusive(issues));
  }

  /** The body of {@link bulkMoveToAttachmentFolder}. */
  private async moveToAttachmentFolderExclusive(issues: AttachmentIssue[]): Promise<string[]> {
    const folder = this.settings.attachmentFolder.trim();
    if (!folder) {
      new Notice(`${PRODUCT_NAME}: set an attachment folder in settings first.`);
      return [];
    }
    let normFolder = normalizePath(folder);
    // Resolve the folder CASE-INSENSITIVELY, as the misplaced detector matches it.
    // With the setting typed `assets` and the folder named `Assets`, an exact
    // lookup missed it and tried to create a case-variant twin — which fails on
    // Windows/macOS (so nothing moved) and silently splits the folder in two on
    // Linux. Targets are then built from the folder's real path.
    // `folderCI` only ever returns a FOLDER, so a vault containing a file literally
    // named `assets` still takes the create path below.
    const existingFolder = this.folderCI(normFolder);
    if (existingFolder) normFolder = existingFolder.path;
    else {
      try {
        await this.app.vault.createFolder(normFolder);
      } catch (err) {
        // A create that failed for a real reason (an existing file of that name,
        // an unwritable path) makes every move below fail one by one, and the
        // report then blames the files. Say it once, here, with the cause.
        if (!this.app.vault.getFolderByPath(normFolder)) {
          console.error(`Attachment Audit: could not create "${normFolder}"`, err);
          new Notice(`${PRODUCT_NAME}: could not create the folder "${folder}" — nothing was moved.`);
          return [];
        }
      }
    }
    const moved: string[] = [];
    // Both endpoints, so the move can be reversed. `moved` alone only carries the
    // destination, which is not enough to put anything back.
    const batch = this.openJournalBatch("move");
    if (!(await this.journalWritable(batch.limit))) return [];
    const inSubfolder: string[] = [];
    let interrupted = false;
    let capped = false;
    let skipped = 0;
    let failed = 0;
    for (const path of unique(issues.map((i) => i.attachmentPath))) {
      if (this.unloaded) { interrupted = true; break; }
      if (!this.batchHasRoom(batch)) { capped = true; break; }
      const file = this.app.vault.getFileByPath(path);
      if (!file) { skipped++; continue; }
      // A file already SOMEWHERE under the attachment folder is left alone.
      // Moving always targets `<folder>/<basename>`, so moving
      // `assets/2024/photo.png` would flatten it to `assets/photo.png` and destroy
      // the user's subfolder organisation — for a file the misplaced detector
      // never even flagged (it accepts any descendant, case-insensitively).
      const plan = planMove(path, normFolder);
      if (plan.action === "skip") {
        if (plan.nested) inSubfolder.push(path);
        skipped++;
        continue;
      }
      const desired = plan.target;
      if (desired === path) { skipped++; continue; } // already there
      const target = uniquePath(desired, (p) => this.pathExistsCI(p, path));
      if (this.pathExistsCI(target, path)) { skipped++; continue; }
      try {
        const sizeBytes = file.stat.size;
        const mtime = file.stat.mtime;
        // Recorded for moves too, not just for trash. `reverseMove` identified the
        // file to put back by SIZE alone, so if the user later deleted the moved
        // file and happened to leave a different file of the same size at that
        // path, the undo relocated a stranger — and rewrote every link in the
        // vault to point at it. The machinery to prevent that already existed and
        // was simply not wired here.
        const hashes = await this.maybeHashFile(file, batch);
        // Changed while it was read: the hash would not describe what is moved,
        // and undo could never identify it again.
        const after = this.app.vault.getFileByPath(path);
        if (after !== file || file.stat.size !== sizeBytes || file.stat.mtime !== mtime) {
          skipped++;
          continue;
        }
        await this.app.fileManager.renameFile(file, target);
        moved.push(target);
        await this.recordInBatch(batch, {
          from: path,
          to: target,
          sizeBytes,
          mtime,
          headHash: hashes?.head,
          fullHash: hashes?.full,
        });
      } catch (err) {
        console.error(`Attachment Audit: could not move ${path}`, err);
        failed++;
      }
      // The undo record can no longer be written: stop moving things.
      if (batch.saveFailed) break;
    }
    await this.closeJournalBatch(batch);
    this.reportBulk("Moved", moved.length, skipped, failed);
    this.reportJournalSaveFailure(batch, "the files just moved");
    if (capped) this.reportCapped(moved.length, "moved");
    if (interrupted) {
      new Notice(`${PRODUCT_NAME}: move stopped early because the plugin was unloaded.`);
    }
    if (inSubfolder.length > 0) {
      new Notice(
        `${PRODUCT_NAME}: left ${inSubfolder.length} file${inSubfolder.length === 1 ? "" : "s"} ` +
          `in ${inSubfolder.length === 1 ? "its" : "their"} subfolder under "${folder}" — ` +
          "moving would have flattened your folder structure."
      );
    }
    return moved;
  }

  /**
   * Rename a single attachment, keeping its extension and updating Markdown/
   * wikilink/embed and canvas references via `fileManager.renameFile`. (Raw HTML
   * `<img src>` and frontmatter plain-string paths are not rewritten by Obsidian.)
   * Returns the new path, or null if it couldn't rename.
   */
  async renameAttachment(path: string, newBasename: string): Promise<string | null> {
    return this.exclusive("a rename", null, () => this.renameAttachmentExclusive(path, newBasename));
  }

  /** The body of {@link renameAttachment}. */
  private async renameAttachmentExclusive(path: string, newBasename: string): Promise<string | null> {
    const { name: clean, reason } = sanitizeBaseName(newBasename);
    if (!clean) {
      new Notice(`${PRODUCT_NAME}: ${reason ?? "enter a valid name."}`);
      return null;
    }
    const file = this.app.vault.getFileByPath(path);
    if (!file) return null;
    const { ext } = splitExtension(path.slice(path.lastIndexOf("/") + 1));
    const fileName = ext ? `${clean}.${ext}` : clean;
    const desired = joinPath(dirName(path), fileName);
    if (desired === path) return path;
    // Exclude the file being renamed from the collision scan, so a case-only
    // rename doesn't collide with itself and get a " (2)" suffix.
    const target = uniquePath(desired, (p) => this.pathExistsCI(p, path));
    // Never rename onto an existing file (case-insensitive; uniquePath can return a
    // colliding path only in the pathological exhaustion case).
    if (this.pathExistsCI(target, path)) {
      new Notice(`${PRODUCT_NAME}: a file named "${attachmentBaseName(target)}" already exists.`);
      return null;
    }
    const sizeBytes = file.stat.size;
    const mtime = file.stat.mtime;
    // The history policy, read ONCE, as the bulk actions do through OpenBatch.
    // Read live at each step, switching history off during the hash or the
    // rename skipped the record of a rename that had already happened.
    const limit = this.settings.journalLimit;
    // Taken BEFORE the rename, so `reverseMove` can verify identity by content
    // rather than by size alone.
    const hashes = limit > 0 ? await this.contentHash(file) : undefined;
    // Same two guards as bulk move. Changed while it was read: the recorded hash
    // would not describe what is renamed, so undo could never identify it.
    if (
      this.app.vault.getFileByPath(path) !== file ||
      file.stat.size !== sizeBytes ||
      file.stat.mtime !== mtime
    ) {
      new Notice(`${PRODUCT_NAME}: the file changed while it was being renamed — nothing was changed. Try again.`);
      return null;
    }
    // And no rename without a history record it can be undone from.
    if (!(await this.journalWritable(limit))) return null;
    try {
      await this.app.fileManager.renameFile(file, target);
    } catch (err) {
      console.error(`Attachment Audit: could not rename ${path}`, err);
      new Notice(`${PRODUCT_NAME}: rename failed. See the console.`);
      return null;
    }
    // Outside the try, deliberately. The rename has succeeded by this point, and
    // recording it is bookkeeping: a failure here previously ran the catch above,
    // so the user was told "rename failed" about a file that HAD been renamed and
    // the caller skipped its refresh, leaving the dashboard pointing at a path
    // that no longer existed. `recordBatch` now swallows its own write errors.
    const recorded = await this.recordBatch(
      "rename",
      [{ from: path, to: target, sizeBytes, mtime, headHash: hashes?.head, fullHash: hashes?.full }],
      limit
    );
    new Notice(
      recorded
        ? `${PRODUCT_NAME}: renamed to ${attachmentBaseName(target)}.`
        : `${PRODUCT_NAME}: renamed to ${attachmentBaseName(target)}, but the cleanup history could not be saved, so this rename may not be undoable from here after a restart.`
    );
    return target;
  }

  // --- Cleanup history ------------------------------------------------------

  /**
   * Record one completed action. Called AFTER the mutation, with only the files
   * that actually changed, so the history can never claim something that didn't
   * happen. `limit` is the history setting as it was when the action started;
   * 0 turns recording off entirely.
   */
  private async recordBatch(
    op: CleanupOp,
    entries: JournalEntry[],
    limit: number,
    trashDestination?: TrashDestination
  ): Promise<boolean> {
    if (entries.length === 0 || limit <= 0) return true;
    const batch: JournalBatch = {
      id: newId("batch"),
      at: new Date().toISOString(),
      op,
      trashDestination,
      entries,
    };
    this.settings.journal = appendBatch(this.settings.journal, batch, limit);
    return await this.saveJournal();
  }

  /**
   * Begin a batch that will be appended to as its action proceeds.
   *
   * Nothing is written until the first entry lands, so an action that mutates
   * nothing leaves no empty record behind.
   */
  private openJournalBatch(op: CleanupOp, trashDestination?: TrashDestination): OpenBatch {
    return {
      batch: {
        id: newId("batch"),
        at: new Date().toISOString(),
        op,
        trashDestination,
        entries: [],
      },
      attached: false,
      limit: this.settings.journalLimit,
      pending: 0,
      saveFailed: false,
      saveRecovered: false,
    };
  }

  /**
   * Record one completed mutation, persisting periodically rather than at the end.
   *
   * The flush interval is a deliberate compromise. Saving after every file would
   * put a full `data.json` serialization between each `trashFile` call; saving
   * only at the end is what made an interrupted batch unrecoverable. Losing at
   * most {@link JOURNAL_FLUSH_EVERY} records to a hard kill is the remaining
   * exposure, against a whole batch before.
   */
  private async recordInBatch(open: OpenBatch, entry: JournalEntry): Promise<void> {
    if (open.limit <= 0) return; // history off for this action: nothing to record
    if (!this.batchHasRoom(open)) {
      // Unreachable while every loop checks `batchHasRoom` before it mutates.
      console.error(`Attachment Audit: the cleanup history is full; ${entry.from} was not recorded`);
      return;
    }
    open.batch.entries.push(entry);
    // The FIRST entry is persisted immediately, then every
    // JOURNAL_FLUSH_EVERY: a write that starts failing mid-action is caught after
    // one file rather than after a whole flush interval.
    const first = !open.attached;
    if (!open.attached) {
      this.settings.journal = appendBatch(this.settings.journal, open.batch, open.limit);
      open.attached = true;
    }
    open.pending++;
    if (first || open.pending >= JOURNAL_FLUSH_EVERY) {
      // `pending` is only cleared on SUCCESS, so a failed flush is retried by
      // `closeJournalBatch` rather than forgotten.
      if (await this.saveJournal()) open.pending = 0;
      else open.saveFailed = true;
    }
  }

  /**
   * Whether `open` can record one more entry. Every mutation loop asks BEFORE it
   * changes a file, and stops when the answer is no.
   *
   * A batch is capped at {@link MAX_JOURNAL_ENTRIES} because `saveSettings`
   * re-serializes every setting on routine UI actions, so an unbounded batch
   * turns each click into a multi-megabyte write. The trash loop used to carry
   * on past the cap and count the extra files as "unrecorded"; the move loop
   * carried on and did not even count them, so moving 5,001 files reported
   * success with the last one impossible to undo. No file is changed now
   * without a record it can be put back from.
   */
  private batchHasRoom(open: OpenBatch): boolean {
    return open.limit <= 0 || open.batch.entries.length < MAX_JOURNAL_ENTRIES;
  }

  /** Say that a bulk action stopped at the cleanup history's per-action cap. */
  private reportCapped(done: number, verb: string): void {
    new Notice(
      `${PRODUCT_NAME}: ${verb} ${done} ${plural(done, "file")} and stopped — one action can record at most ` +
        `${MAX_JOURNAL_ENTRIES} files in the cleanup history. Run it again for the rest.`,
      10000
    );
  }

  /**
   * Prove the cleanup history can be written BEFORE anything is mutated. Without
   * it a batch smaller than {@link JOURNAL_FLUSH_EVERY} finished every mutation
   * before its first write was even attempted, so a read-only or full disk left
   * the whole action without an undo record. Costs one `data.json` write per
   * action, and nothing when history is off.
   */
  private async journalWritable(limit: number): Promise<boolean> {
    // The write hold is checked FIRST. Switching history off must not become a
    // way round it: the user was told nothing would be cleaned up this session.
    // `limit` is the action's own, read once when it started.
    if (limit <= 0 && !this.holdWrites) return true;
    if (await this.saveJournal()) return true;
    new Notice(
      `${PRODUCT_NAME}: the cleanup history cannot be saved right now, so nothing was changed. See the console for the cause.`,
      10000
    );
    return false;
  }

  /** Persist whatever the batch collected. Safe to call on an empty batch. */
  private async closeJournalBatch(open: OpenBatch): Promise<void> {
    if (open.attached && open.pending > 0) {
      if (await this.saveJournal()) {
        open.pending = 0;
        // The retry wrote everything this batch recorded, so its history IS
        // durable now — only the early stop still needs explaining.
        if (open.saveFailed) {
          open.saveFailed = false;
          open.saveRecovered = true;
        }
      } else open.saveFailed = true;
    }
  }

  /**
   * Tell the user the history for this action could not be written. A swallowed
   * write error used to leave a cleanup that looked normal and restorable in the
   * dashboard right up until the next restart, when its record was simply gone.
   */
  private reportJournalSaveFailure(open: OpenBatch, what: string): void {
    if (open.saveRecovered) {
      new Notice(
        `${PRODUCT_NAME}: the cleanup history briefly could not be saved, so the action was stopped early. ` +
          `Everything done so far is recorded and restorable. See the console for the cause.`,
        10000
      );
      return;
    }
    if (!open.saveFailed) return;
    new Notice(
      `${PRODUCT_NAME}: the cleanup history could not be saved, so ${what} may not be restorable from here after a restart. ` +
        "The action was stopped early. See the console for the cause.",
      15000
    );
  }

  /**
   * Persist settings for a journal write, swallowing failure.
   *
   * The files are already gone by the time this runs, so a rejected write (full
   * disk, read-only vault, a sync client holding the file) must not propagate:
   * it used to travel out of the bulk action past the completion Notice AND past
   * the dashboard refresh, through a `void ...then()` call site, so the user saw
   * the confirm dialog close and nothing else happen while their attachments
   * disappeared. An unrecorded cleanup is bad; an unreported one is worse.
   */
  private async saveJournal(): Promise<boolean> {
    if (this.holdWrites) {
      console.error("Attachment Audit: settings could not be read at startup, so the cleanup history is not being saved");
      return false;
    }
    try {
      await this.saveSettings();
      return true;
    } catch (err) {
      console.error("Attachment Audit: could not write the cleanup history", err);
      return false;
    }
  }

  /**
   * Put a recorded batch back. Returns what was restored and what could not be.
   *
   * Deliberately best-effort per file rather than all-or-nothing: a partial
   * restore beats refusing to restore anything because one file has since moved,
   * and the caller is told exactly which ones failed.
   */
  async restoreBatch(batchId: string): Promise<{ restored: string[]; failed: string[] }> {
    const run = await this.exclusive("a restore", null, () => this.restoreBatchExclusive(batchId));
    if (!run) return { restored: [], failed: [] };
    // Outside the lock, because what it ends in is a scan, and a scan does not
    // start while a vault-changing operation holds the lock.
    if (run.landedAt.length > 0) await this.settleCacheThenRescan(run.landedAt);
    else this.refreshViews();
    return { restored: run.restored, failed: run.failed };
  }

  /** The body of {@link restoreBatch}; `null` when nothing was attempted. */
  private async restoreBatchExclusive(
    batchId: string
  ): Promise<{ restored: string[]; failed: string[]; landedAt: string[] } | null> {
    const batch = this.settings.journal.find((b) => b.id === batchId);
    if (!batch) return null;
    const verdict = restorability(batch);
    if (!verdict.restorable) {
      new Notice(`${PRODUCT_NAME}: ${verdict.reason ?? "this cannot be restored."}`);
      return null;
    }

    // Walk `.trash` ONCE for the whole batch. Listing it per entry made a
    // 500-file restore do 500 recursive walks of a directory holding everything
    // the user has ever deleted.
    let trashIndex: TrashIndex = new Map();
    if (batch.op === "trash") {
      let trashCount = 0;
      const adapter = this.app.vault.adapter;
      try {
        if (adapter && (await adapter.exists(TRASH_DIR))) {
          const listing = await this.listTrashRecursive(adapter);
          trashCount = listing.length;
          // Indexed ONCE for the whole batch. See `indexTrashListing`: the
          // per-entry rescan this replaces was 145 s of frozen UI on a large
          // journal against a large trash.
          trashIndex = indexTrashListing(listing);
        }
      } catch (err) {
        console.error("Attachment Audit: could not read the vault's trash", err);
      }
      if (trashCount === 0) {
        new Notice(`${PRODUCT_NAME}: the vault's trash is empty or unreadable — nothing to put back.`);
        return null;
      }
    }

    // Each success is recorded on the batch the moment it happens and persisted
    // as the restore goes, like the cleanup it reverses. It used to be recorded
    // only after the loop, by a save whose failure was not caught: a full disk
    // or a sync client holding data.json threw out of the restore past its
    // report and its rescan, and left the history modal stuck on "Restoring…".
    // A working copy, so the stored batch changes only through `replaceBatch`.
    const working: JournalBatch = { ...batch, entries: batch.entries.map((e) => ({ ...e })) };
    this.settings.journal = replaceBatch(this.settings.journal, batchId, () => working);

    const restored: string[] = [];
    const failed: string[] = [];
    const landedAt: string[] = [];
    const reasons: string[] = [];
    const unindexed: string[] = [];
    // Basenames this batch trashed more than once. For those, name and size
    // cannot tell the entries apart and only a content hash can — see the
    // `requireContentMatch` note in `selectTrashCandidate`.
    const basenameCounts = new Map<string, number>();
    for (const entry of working.entries) {
      const name = attachmentBaseName(entry.from);
      basenameCounts.set(name, (basenameCounts.get(name) ?? 0) + 1);
    }
    // Trash paths already handed to an earlier entry in this batch. Relying on
    // the subsequent `remove` to make them disappear is not enough: the remove
    // can fail, and a candidate consumed but still present would be offered to a
    // second entry.
    const consumedTrashPaths = new Set<string>();
    let alreadyDone = 0;
    let pending = 0;
    let stoppedEarly = false;
    const flush = async (): Promise<boolean> => {
      if (pending === 0) return true;
      if (!(await this.saveJournal())) return false;
      pending = 0;
      return true;
    };

    // Reverse order, so a batch that moved A onto B's old path undoes B first.
    for (const entry of [...working.entries].reverse()) {
      if (this.unloaded) break;
      // Per-entry state, so re-running a partial restore does not search for —
      // or pull a second file out of the trash for — an entry already put back.
      if (entry.restoredTo) {
        alreadyDone++;
        continue;
      }
      try {
        const outcome =
          working.op === "trash"
            ? await this.restoreFromLocalTrash(
                entry,
                trashIndex,
                consumedTrashPaths,
                (basenameCounts.get(attachmentBaseName(entry.from)) ?? 0) > 1
              )
            : await this.reverseMove(entry);
        if (outcome.path) {
          entry.restoredTo = outcome.path;
          restored.push(entry.from);
          landedAt.push(outcome.path);
          if (outcome.unindexed) unindexed.push(outcome.path);
          pending++;
          // Stop on a failed write, as the cleanup loops do: restoring on past it
          // puts back files the history on disk does not know are back, which a
          // later run would then go looking for again. Retried below.
          if (pending >= JOURNAL_FLUSH_EVERY && !(await flush())) {
            stoppedEarly = true;
            break;
          }
        } else {
          failed.push(entry.from);
          if (outcome.reason && !reasons.includes(outcome.reason)) reasons.push(outcome.reason);
        }
      } catch (err) {
        console.error(`Attachment Audit: could not restore ${entry.from}`, err);
        failed.push(entry.from);
      }
    }

    // Retire the batch only when every entry has been put back — across runs,
    // not just this one. Marking it reverted after a partial restore stripped
    // the button and stranded the rest.
    if (!working.revertedAt && working.entries.every((e) => e.restoredTo)) {
      working.revertedAt = new Date().toISOString();
      pending++;
    }
    const saved = await flush();

    // Report where files ACTUALLY landed. An occupied original path gets a unique
    // name, and saying "restored" while pointing at a path holding something else
    // would send the user to the wrong file.
    const renamed = landedAt.filter((p, i) => p !== restored[i]);
    const parts = [`restored ${restored.length} file${restored.length === 1 ? "" : "s"}`];
    if (alreadyDone > 0) parts.push(`${alreadyDone} were already back`);
    if (renamed.length > 0) {
      parts.push(
        `${renamed.length} could not keep ${renamed.length === 1 ? "its" : "their"} original name, so ` +
          `${renamed.length === 1 ? "it is" : "they are"} at ${renamed.slice(0, 2).join(", ")}`
      );
    }
    if (failed.length > 0) {
      const why = reasons.length > 0 ? ` (${reasons.join("; ")})` : " — see the console";
      parts.push(`${failed.length} could not be put back${why}`);
    }
    if (unindexed.length > 0) {
      parts.push(
        `${unindexed.length} ${unindexed.length === 1 ? "is" : "are"} back on disk but Obsidian has not picked ` +
          `${unindexed.length === 1 ? "it" : "them"} up yet (${unindexed.slice(0, 2).join(", ")}) — reload Obsidian if ` +
          `${unindexed.length === 1 ? "it does" : "they do"} not appear`
      );
    }
    new Notice(
      `${PRODUCT_NAME}: ${parts.join(", ")}.`,
      failed.length > 0 || unindexed.length > 0 ? 10000 : undefined
    );
    if (!saved) {
      new Notice(
        `${PRODUCT_NAME}: the files above are back, but the cleanup history could not be updated to say so` +
          `${stoppedEarly ? ", so the restore stopped early" : ""}. After a restart it may offer to restore them ` +
          "again. See the console for the cause.",
        15000
      );
    } else if (stoppedEarly) {
      new Notice(
        `${PRODUCT_NAME}: the cleanup history briefly could not be saved, so the restore stopped early. ` +
          "Everything put back so far is recorded; restore again for the rest.",
        10000
      );
    }
    return { restored, failed, landedAt };
  }

  /**
   * Reverse a move or rename by renaming the file back where it came from.
   *
   * Verifies identity by size first. The path alone is not proof: the user may
   * have deleted the moved file and dropped a DIFFERENT file with the same name
   * in its place, and relocating that one would be a silent data move.
   */
  private async reverseMove(entry: JournalEntry): Promise<RestoreOutcome> {
    if (!entry.to) return { path: null, reason: "the record is missing where the file went" };
    const file = this.app.vault.getFileByPath(entry.to);
    if (!file) return { path: null, reason: "the file is no longer where it was put" };
    if (file.stat.size !== entry.sizeBytes) {
      return { path: null, reason: "the file there has changed since, so it was left alone" };
    }
    // Size is circumstantial; content is not. When the move recorded a head hash,
    // it has to match, or the file sitting at that path is not the one we moved
    // and undoing would relocate a stranger and re-point the vault's links at it.
    if (entry.headHash !== undefined || entry.fullHash !== undefined) {
      // `contentHash`, not `maybeHashFile`: verifying a record must not depend on
      // whether NEW records are being kept. With history switched off after a
      // move, `maybeHashFile` returned nothing, the comparison failed, and every
      // undo of that move was refused as "not the one that was moved".
      const now = await this.contentHash(file);
      if (
        (entry.headHash !== undefined && now?.head !== entry.headHash) ||
        (entry.fullHash !== undefined && now?.full !== entry.fullHash)
      ) {
        return { path: null, reason: "the file there is not the one that was moved, so it was left alone" };
      }
    }
    // Its original home may be occupied now; never overwrite something to undo.
    const target = uniquePath(entry.from, (p) => this.pathExistsCI(p, entry.to));
    if (this.pathExistsCI(target, entry.to)) {
      return { path: null, reason: "no free name was available at the original location" };
    }
    await this.ensureParentFolder(target);
    await this.app.fileManager.renameFile(file, target);
    return { path: target };
  }

  /**
   * Move a file back out of the vault's local `.trash`.
   *
   * Obsidian does not report where it put the file and renames on collision, so
   * we search: exact filename first, then the numbered variants, preferring a
   * size match. Only ever reached when the batch recorded `local` — the system
   * recycle bin is not addressable from a plugin, and a permanent delete leaves
   * nothing to find.
   */
  private async restoreFromLocalTrash(
    entry: JournalEntry,
    trashIndex: TrashIndex,
    consumedTrashPaths: Set<string>,
    requireContentMatch: boolean
  ): Promise<RestoreOutcome> {
    const adapter = this.app.vault.adapter;
    if (!adapter) return { path: null, reason: "the vault storage is unavailable" };

    // Stat every name-plausible candidate, then hash the ones whose size matches
    // and let the pure selector decide. It identifies or refuses — it never picks
    // a "best guess", because a wrong choice writes a stranger's bytes to a path
    // the user trusts AND consumes the real file from the trash.
    const candidates: TrashCandidate[] = [];
    for (const path of trashCandidatePaths(trashIndex, attachmentBaseName(entry.from))) {
      if (consumedTrashPaths.has(path)) continue;
      try {
        const stat = await adapter.stat(path);
        if (!stat || stat.type !== "file") continue;
        // Hash only size-matching candidates: it is the decisive check, but it
        // reads bytes, so it is not worth paying for a file already excluded.
        const hashes =
          stat.size === entry.sizeBytes &&
          (entry.headHash !== undefined || entry.fullHash !== undefined) &&
          stat.size <= HASH_MAX_BYTES
            ? await this.hashFile(adapter, path)
            : undefined;
        candidates.push({
          path,
          size: stat.size,
          mtime: stat.mtime,
          headHash: hashes?.head,
          fullHash: hashes?.full,
        });
      } catch {
        /* unreadable: cannot be identified, so it cannot be a match */
      }
    }

    const outcome = selectTrashCandidate(
      candidates,
      {
        from: entry.from,
        sizeBytes: entry.sizeBytes,
        mtime: entry.mtime,
        headHash: entry.headHash,
        fullHash: entry.fullHash,
      },
      { requireContentMatch }
    );
    if (!outcome.found) return { path: null, reason: explainOutcome(outcome.reason) };
    // Claim it before writing, so no later entry in this batch can be handed the
    // same trashed file even if the `remove` below fails.
    consumedTrashPaths.add(outcome.found.path);

    const target = uniquePath(entry.from, (p) => this.pathExistsCI(p));
    if (this.pathExistsCI(target)) {
      return { path: null, reason: "no free name was available at the original location" };
    }
    await this.ensureParentFolder(target);

    // Write through the VAULT, not the adapter.
    //
    // `adapter.rename` moves the bytes correctly but bypasses Obsidian's file
    // index entirely, so the restored file exists on disk while `vault.getFiles()`
    // — and therefore the very next scan — does not know it is there. The user
    // sees a successful restore followed by a scan that cannot find the file,
    // which reads as if the restore silently failed.
    //
    // `createBinary` returns a TFile, so the vault indexes it and fires `create`
    // immediately. The cost is a read-plus-write instead of a move; correctness
    // is worth it, and the alternative is a feature that looks broken every time
    // it works.
    // Above a ceiling, MOVE the bytes rather than copying them through memory.
    //
    // The read-plus-write below exists so Obsidian indexes the restored file
    // immediately, which is worth a copy for an ordinary attachment. It is not
    // worth it for the multi-gigabyte media this plugin exists to find: holding
    // the whole file in an ArrayBuffer and then handing a second copy to
    // `createBinary` either throws — reported to the user as "the file in the
    // trash could not be read", which is actively misleading — or kills the
    // window. `restoreBatch` already calls `settleCacheThenRescan`, so the index
    // catches up either way; the only cost is that the file appears a moment
    // later rather than instantly.
    if (outcome.found.size > RESTORE_COPY_MAX_BYTES) {
      try {
        await adapter.rename(outcome.found.path, target);
        // `adapter.rename` bypasses the vault index. The desktop file watcher
        // usually picks the file up within a moment; mobile adapters have no
        // watcher. Wait briefly, and say so if it still has not appeared, rather
        // than reporting a restore the vault cannot see.
        const indexed = await this.waitForIndexed(target, 3000);
        return { path: target, unindexed: !indexed };
      } catch (err) {
        console.error(`Attachment Audit: could not move ${outcome.found.path} back`, err);
        return { path: null, reason: "it was too large to put back automatically" };
      }
    }
    let data: ArrayBuffer;
    try {
      data = await adapter.readBinary(outcome.found.path);
    } catch {
      return { path: null, reason: "the file in the trash could not be read" };
    }
    // The bytes WRITTEN must be the bytes that were identified. The candidate
    // was hashed by an earlier read; something replacing it in `.trash` since
    // would otherwise be restored, and its real twin consumed, as if verified.
    if (outcome.found.fullHash !== undefined) {
      const now = toHex(await crypto.subtle.digest("SHA-256", data));
      if (now !== outcome.found.fullHash) {
        return { path: null, reason: "the file in the trash changed while it was being restored" };
      }
    }
    // Restore the original modification time so the file comes back as it was,
    // rather than looking freshly created.
    await this.app.vault.createBinary(target, data, entry.mtime ? { mtime: entry.mtime } : undefined);

    // Only now remove the trash copy. Create-then-remove, never the reverse: if
    // this fails the file simply exists in both places, whereas removing first
    // and failing to create would lose it.
    try {
      // Only the file we identified: if it has changed in `.trash` since, it is
      // not ours to delete, and leaving both copies is the safe failure.
      const before = await adapter.stat(outcome.found.path);
      if (before && before.size === outcome.found.size && before.mtime === outcome.found.mtime) {
        await adapter.remove(outcome.found.path);
      }
    } catch (err) {
      console.error(`Attachment Audit: restored ${target} but could not clear its trash copy`, err);
    }
    return { path: target };
  }

  /**
   * Every file under `.trash`, at any depth.
   *
   * VERIFIED against a real vault (Obsidian 1.5+, local trash): the layout is
   * FLAT — trashing `assets/2024/screenshots/x.png` produces `.trash/x.png`, with
   * the folder structure discarded. A non-recursive listing would therefore have
   * worked.
   *
   * The walk stays anyway. It costs one `list` call on a directory that is
   * usually small, and it is the difference between "works today" and "works if
   * Obsidian ever preserves structure, or if some platform's adapter differs".
   * The behaviour is undocumented, so it can change without notice.
   */
  private async listTrashRecursive(
    adapter: DataAdapter,
    dir: string = TRASH_DIR,
    depth = 0
  ): Promise<string[]> {
    if (depth > 8) return []; // pathological nesting guard
    const out: string[] = [];
    let listing: { files: string[]; folders: string[] };
    try {
      listing = await adapter.list(dir);
    } catch {
      return out;
    }
    // Appended one at a time, never `push(...array)`. Spreading puts every
    // element on the argument stack, which throws RangeError past ~65k — and
    // `.trash` is the one directory in a vault that accumulates everything the
    // user has ever deleted, so it is exactly where that limit is reachable. The
    // throw would land in `restoreBatch`'s catch and degrade cleanup history to a
    // permanent "the vault's trash is empty or unreadable".
    for (const f of listing.files) out.push(f);
    for (const folder of listing.folders) {
      for (const f of await this.listTrashRecursive(adapter, folder, depth + 1)) out.push(f);
    }
    return out;
  }


  /**
   * SHA-256 of a file's leading bytes AND of the whole file, from one read — the
   * identity checks that do not depend on anything undocumented. See
   * {@link JournalEntry.headHash} and {@link JournalEntry.fullHash}.
   *
   * Head hash AND whole-file hash from one read. There is no ranged read, so the
   * whole file is in memory either way; the second digest costs CPU only, and it
   * is what lets the restore selector prove candidates byte-identical instead of
   * guessing from a shared preamble.
   */
  private async hashFile(
    adapter: DataAdapter,
    path: string
  ): Promise<{ head: string; full: string } | undefined> {
    try {
      const buf = await adapter.readBinary(path);
      const head = buf.byteLength > HEAD_HASH_BYTES ? buf.slice(0, HEAD_HASH_BYTES) : buf;
      const headHex = toHex(await crypto.subtle.digest("SHA-256", head));
      const fullHex =
        head === buf ? headHex : toHex(await crypto.subtle.digest("SHA-256", buf));
      return { head: headHex, full: fullHex };
    } catch {
      return undefined;
    }
  }

  /**
   * Head hash of a vault file, when it is worth taking.
   *
   * Skipped entirely when history is off (the value would be discarded by
   * `recordBatch` anyway) and above {@link HASH_MAX_BYTES}, because there is no
   * ranged read — hashing 64 KB of a 4 GB video still reads 4 GB.
   */
  private async maybeHashFile(
    file: TFile,
    open?: OpenBatch
  ): Promise<{ head: string; full: string } | undefined> {
    if ((open ? open.limit : this.settings.journalLimit) <= 0) return undefined;
    return this.contentHash(file);
  }

  /**
   * Head and whole-file hash of a vault file, for VERIFYING an existing record.
   * Unlike {@link maybeHashFile} it ignores the history setting; it still skips
   * files above {@link HASH_MAX_BYTES}, which were never recorded with a hash.
   */
  private async contentHash(file: TFile): Promise<{ head: string; full: string } | undefined> {
    if (file.stat.size > HASH_MAX_BYTES) return undefined;
    return this.hashFile(this.app.vault.adapter, file.path);
  }

  /** Poll the vault index for `path` for up to `timeoutMs`. */
  private async waitForIndexed(path: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.app.vault.getFileByPath(path) === null) {
      if (this.unloaded || Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
    }
    return true;
  }

  /** Recreate the folder a restored file used to live in, if it has since gone. */
  private async ensureParentFolder(path: string): Promise<void> {
    const dir = dirName(path);
    if (!dir || this.app.vault.getAbstractFileByPath(dir)) return;
    try {
      await this.app.vault.createFolder(dir);
    } catch {
      /* may already exist, or be created concurrently */
    }
  }

  /**
   * Retire a batch the user is finished with, without restoring the rest.
   *
   * Needed because a batch can be genuinely un-completable: a file emptied from
   * `.trash`, or one whose content no longer matches what was recorded. Those
   * entries will never succeed, so without this the card stays actionable
   * forever and every click re-walks the trash to fail again.
   */
  async dismissBatch(batchId: string): Promise<void> {
    await this.exclusive("a cleanup history change", undefined, async () => {
      this.settings.journal = replaceBatch(this.settings.journal, batchId, (b) => ({
        ...b,
        revertedAt: b.revertedAt ?? new Date().toISOString(),
      }));
      if (!(await this.saveJournal())) {
        new Notice(`${PRODUCT_NAME}: the cleanup history could not be saved. See the console for the cause.`);
      }
    });
    this.refreshViews();
  }

  async clearJournal(): Promise<void> {
    // Under the lock: clearing while a cleanup is recording would detach its open
    // batch, and everything it did after that would go unrecorded.
    await this.exclusive("a cleanup history change", undefined, async () => {
      this.settings.journal = [];
      if (!(await this.saveJournal())) {
        new Notice(`${PRODUCT_NAME}: the cleanup history could not be saved. See the console for the cause.`);
      }
    });
    this.refreshViews();
  }

  /**
   * Confirm-modal helper for destructive actions. `files` lists the exact paths
   * about to be touched — without it "Move 14 file(s) to trash" gives the user no
   * way to spot the one they didn't mean to select.
   */
  confirmDestructive(
    title: string,
    body: string,
    confirmText: string,
    onConfirm: () => void,
    files?: string[]
  ): void {
    new ConfirmModal(this.app, { title, body, confirmText, onConfirm, files }).open();
  }

  /**
   * What a move or rename leaves pointing at the old path. One sentence for
   * both, because the move dialog and the rename prompt describe the same
   * limitation, and the rename prompt used to say nothing at all.
   *
   * The list has to match what the safety scan reads. It once named raw HTML
   * and frontmatter strings only, while `findMentionedAttachments` also reads
   * CSS snippets and themes, other plugins' data.json, and in-vault text
   * attachments (SVG, HTML, Excalidraw, drawio, JSON). Obsidian rewrites none of
   * those either, so the trash action treated a CSS-snippet reference as sacred
   * enough to abort on, while the move action would quietly break it.
   */
  describeUnrewrittenReferences(): string {
    return (
      "Markdown, wikilink, and canvas links are updated. References Obsidian cannot " +
      "rewrite are not: raw HTML <img src>, frontmatter path strings, CSS snippets " +
      "and themes, other plugins' settings, and paths inside SVG, HTML or drawing files."
    );
  }

  /**
   * The single source of truth for the move action's confirm copy. It used to be
   * written out twice — in the bulk bar and in the row menu — with different
   * wording, so the two surfaces described the same operation differently.
   */
  describeMoveAction(count: number): string {
    const folder = this.settings.attachmentFolder.trim();
    const what = count === 1 ? "this file" : `${count} selected files`;
    return (
      `Move ${what} into "${folder}"? ${this.describeUnrewrittenReferences()} ` +
      `Files already in "${folder}" — including in its subfolders — are left where they are.`
    );
  }

  /** Reset every open dashboard back to the unfiltered view. */
  clearDashboardFilter(): void {
    for (const view of this.views()) view.resetFilter();
  }

  /**
   * Where a trashed file will go, per the user's "Deleted files" setting. Only
   * `local` is reachable from a plugin, so this is what decides whether the
   * cleanup history can offer a restore.
   */
  trashDestination(): TrashDestination {
    const opt = (this.app.vault as unknown as { getConfig?: (k: string) => unknown }).getConfig?.(
      "trashOption"
    );
    switch (opt) {
      case "local":
        return "local";
      case "system":
        return "system";
      case "none":
        return "permanent";
      default:
        return "unknown"; // older API, or a value we don't recognise
    }
  }

  /**
   * Honest one-liner about where trashed files go, per the user's actual "Deleted
   * files" setting — so we never promise recoverability when it's set to permanent.
   */
  trashDestinationNote(): string {
    switch (this.trashDestination()) {
      case "permanent":
        return "Your 'Deleted files' setting is 'Permanently delete', so this cannot be undone.";
      case "local":
        return "They go to the vault's .trash folder, and Attachment Audit can put them back.";
      case "system":
        return "They go to your system trash and can be restored from there.";
      default:
        // Don't promise recoverability we can't verify — point at the setting.
        return "They go to Obsidian's configured trash — check your 'Deleted files' setting, as it may not be reversible.";
    }
  }

  private reportBulk(verb: string, done: number, skipped: number, failed: number, bytes = 0): void {
    // Reinforce the reclaimed space on a successful trash — the product's payoff
    // moment. Other verbs keep the plain report.
    if (verb === "Trashed" && done > 0) {
      const extra: string[] = [];
      if (skipped > 0) extra.push(`${skipped} skipped`);
      if (failed > 0) extra.push(`${failed} failed — see console`);
      const tail = extra.length ? ` (${extra.join(", ")})` : "";
      const space = bytes > 0 ? `Reclaimed ${formatBytes(bytes)} — ` : "";
      new Notice(`${PRODUCT_NAME}: ♻ ${space}${done} file${done === 1 ? "" : "s"} moved to trash${tail}.`);
      return;
    }
    const parts = [`${verb.toLowerCase()} ${done} file(s)`];
    if (skipped > 0) parts.push(`${skipped} skipped`);
    if (failed > 0) parts.push(`${failed} failed — see console`);
    new Notice(`${PRODUCT_NAME}: ${parts.join(", ")}.`);
  }

  /**
   * Track reclaim progress and surface two well-timed, once-only, non-blocking
   * nudges: a bulk-Pro offer after the user has trashed several files one at a
   * time, and a review ask after they've reclaimed a meaningful amount.
   */
  private async recordTrashOutcome(count: number, bytes: number, single: boolean): Promise<void> {
    if (count <= 0) return;
    this.settings.reclaimedTotalBytes += bytes;
    if (single) this.settings.singleTrashCount += count;
    // Bookkeeping only, and the files are already gone: a failed write here must
    // not throw out of the bulk action past its completion Notice and dashboard
    // refresh (see `saveJournal`).
    try {
      await this.saveSettings();
    } catch (err) {
      console.error("Attachment Audit: could not save the reclaimed-space total", err);
    }

    // Behavioral bulk upsell: they're doing Pro's job by hand. Offer once.
    if (
      single &&
      !this.isPro &&
      !this.settings.proCtaDismissed &&
      this.settings.singleTrashCount >= 3 &&
      this.settings.singleTrashCount - count < 3
    ) {
      const frag = createFragment((f) => {
        f.appendText("You've trashed several files one at a time. ");
        // A <button> (not a bare <a>) so it's keyboard- and screen-reader-operable.
        const b = f.createEl("button", {
          text: "Clear every unused file in one click with Pro →",
          cls: "attachment-audit-inline-link",
        });
        b.addEventListener("click", () =>
          new ProUpsellModal(
            this.app,
            "bulk",
            `Pro clears every unused file — plus dedupe and move — in one click. ${PRO_PRICE_LABEL}, no subscription.`
          ).open()
        );
      });
      new Notice(frag, 8000);
    }
  }

  /**
   * After trashing files, drop them from the in-memory results and refresh —
   * WITHOUT a full rescan. Trashing an unused file doesn't change any other file's
   * status, so a rescan would be a needless multi-second pass on a large vault
   * (the vault "delete" event also prunes keys). Used for the single-file trash
   * hot path the free tier encourages.
   */
  handleTrashed(paths: string[]): void {
    let changed = false;
    for (const p of paths) if (this.dropLastResult(p)) changed = true;
    if (changed) this.refreshViews();
  }

  async settleCacheThenRescan(paths: string[]): Promise<void> {
    if (paths.length > 0) {
      this.finishSettle(); // supersede any in-flight wait (resolves it, no hang)
      await new Promise<void>((resolve) => {
        this.settleResolve = resolve;
        // Rescan right after Obsidian finishes re-resolving links, with a short
        // floor (let the writes flush) and a ceiling (never hang the UI) — more
        // reliable than a blind fixed delay on large vaults.
        let floorPassed = false;
        this.settleFloorTimer = window.setTimeout(() => {
          this.settleFloorTimer = null;
          floorPassed = true;
        }, 300);
        this.settleEvtRef = this.app.metadataCache.on("resolved", () => {
          if (floorPassed) this.finishSettle();
        });
        this.settleTimer = window.setTimeout(() => this.finishSettle(), 2500);
      });
    }
    await this.runScan(this.lastResult?.profileId);
  }

  /** Resolve and tear down the in-flight settle wait (idempotent). */
  private finishSettle(): void {
    if (this.settleTimer !== null) {
      window.clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.settleFloorTimer !== null) {
      window.clearTimeout(this.settleFloorTimer);
      this.settleFloorTimer = null;
    }
    if (this.settleEvtRef) {
      this.app.metadataCache.offref(this.settleEvtRef);
      this.settleEvtRef = null;
    }
    const r = this.settleResolve;
    this.settleResolve = null;
    if (r) r();
  }

  queueSave(): void {
    this.scheduleSave();
  }

  async clearIgnored(): Promise<void> {
    this.ignoredSet.clear();
    await this.saveSettings();
    this.refreshViews();
  }

  ignoredCount(): number {
    return this.ignoredSet.size;
  }

  reviewedCount(): number {
    return this.reviewedSet.size;
  }

  // --- Pro: report export ---------------------------------------------------

  /**
   * Report export is FREE. It is non-destructive, it is the most shareable proof
   * that the plugin works, and paywalling it made the free tier feel deliberately
   * tedious rather than genuinely useful. Pro is for acting at scale, not for
   * looking at your own vault.
   */
  private exportReportCommand(): void {
    void this.exportReport();
  }

  async exportReport(issues?: AttachmentIssue[]): Promise<void> {
    if (!this.lastResult) {
      new Notice(`${PRODUCT_NAME}: run a scan before exporting a report.`);
      return;
    }
    const list = issues ?? this.visibleIssues().filter((i) => !this.isReviewed(i));
    const profile = this.lastResult.profileId
      ? this.settings.savedProfiles.find((p) => p.id === this.lastResult?.profileId)
      : undefined;

    const markdown = buildMarkdownReport({
      scannedAt: new Date(this.lastResult.scannedAt).toLocaleString(),
      profileName: profile?.name,
      totalFiles: this.lastResult.totalFiles,
      issues: list,
    });

    try {
      const folder = normalizePath(REPORT_FOLDER);
      if (!this.app.vault.getAbstractFileByPath(folder)) {
        await this.app.vault.createFolder(folder);
      }
      const path = this.uniqueReportPath(folder);
      const file = await this.app.vault.create(path, markdown);
      await this.app.workspace.getLeaf(false).openFile(file);
      new Notice(`${PRODUCT_NAME}: report exported.`);
    } catch (err) {
      console.error("Attachment Audit: report export failed", err);
      new Notice(`${PRODUCT_NAME}: could not write the report. See the console for details.`);
    }
  }

  private uniqueReportPath(folder: string): string {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    let path = normalizePath(`${folder}/Report ${stamp}.md`);
    let n = 2;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = normalizePath(`${folder}/Report ${stamp} (${n}).md`);
      n++;
    }
    return path;
  }
}

/** Palette/dashboard picker for choosing which saved profile to run. */
class ProfileSuggestModal extends FuzzySuggestModal<ScanProfile> {
  constructor(
    app: App,
    private profiles: ScanProfile[],
    private onChoose: (profile: ScanProfile) => void
  ) {
    super(app);
    this.setPlaceholder("Run which scan profile?");
  }

  getItems(): ScanProfile[] {
    return this.profiles;
  }

  getItemText(profile: ScanProfile): string {
    return profile.name;
  }

  onChooseItem(profile: ScanProfile): void {
    this.onChoose(profile);
  }
}

/**
 * `paths` from `from` onward. Used to re-gate only what a batch has left to do,
 * rather than re-checking files it has already trashed.
 */
function remaining(paths: string[], from: string): string[] {
  const at = paths.indexOf(from);
  return at <= 0 ? paths : paths.slice(at);
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`;
}

/** Basename of a vault path, keeping the extension (attachment display name). */
function attachmentBaseName(path: string): string {
  return path.split("/").pop() ?? path;
}

/** Deep clone with a JSON fallback for the oldest mobile webviews (no structuredClone). */
function safeClone<T>(value: T): T {
  if (typeof structuredClone === "function") return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}
