# Architecture

Four invariants hold this plugin together. Each existed only as a comment in one
file before this document, which is how two of the three had already been broken
once. If you change anything here, change this file too.

## 1. `src/core/**` is pure and Node-testable

Nothing under `src/core` imports `obsidian`, with exactly one exception named
below. That is what lets 41 test files run under plain Node with no Obsidian
harness, and it is why the detectors, the regex screen, the settings normalizer
and the restore selector are all testable at all.

**Self-enforcing.** `eslint.config.mjs` applies `no-restricted-imports` to
`src/core/**/*.ts`, so a stray `import { Notice } from "obsidian"` in a detector
fails `npm run lint` rather than silently ending the property.

## 2. `src/core/scan/scanVault.ts` is the only boundary

It is the single file allowed to touch the Obsidian API from the core. It gathers
plain data (`RawAttachmentInput`), then hands it to pure functions:

```
one vault walk
  -> partition into attachment candidates + reference sources
  -> inbound link map          (from metadataCache.resolvedLinks)
  -> size-bucketed SHA-256     (duplicate detection, byte-budgeted)
  -> two-signal "unused" scan  (Aho-Corasick over all source text)
  -> pure detectors
  -> sort + reclaimable total
```

Being the one exempt file makes it a natural place for pure logic to accumulate,
and pure logic hiding behind the exemption is unreachable from the tests. Resist
it; move anything that does not need `app` out.

## 3. Nothing is trashed without BOTH signals, re-checked live

This is the product. A file is only ever trash-eligible when:

1. **No inbound resolved link** — nothing in `metadataCache.resolvedLinks`
   points at it, and
2. **No content mention** — its filename appears in no note body, frontmatter,
   canvas `file` value, CSS snippet, theme, other plugin's `data.json`, or
   non-binary attachment.

The second signal exists because the first cannot see a canvas embed, a raw HTML
`<img src>`, a frontmatter path string, or a `background-image: url(...)` in a
snippet. Obsidian does not resolve those, so without signal 2 every one of them
is an orphan that is actually in use.

Three rules follow, and all three were learned the hard way:

- **The scan's verdict is a snapshot; the action re-checks.** Every destructive
  action calls `findMentionedAttachments` immediately beforehand, and re-checks
  again mid-batch whenever `mutationEpoch` has moved (a sync client, the user, or
  another plugin wrote something). A verdict that was fresh when taken and stale
  when used is the same bug as no verdict at all.
- **Unreadable means blind, never empty.** Any source we cannot read or list —
  a file, a directory, a config folder — marks *every* candidate as mentioned.
  Degrading to "found no references" turns a permissions error into data loss.
- **Classification errs toward reading.** Reference sources are defined by a
  binary *denylist* (`BINARY_ATTACHMENT_EXTS`), not a text allowlist. An
  allowlist makes every format nobody thought of into a file we will delete
  things on behalf of but never read.

## 4. One vault-changing operation at a time, and never during a scan

Trash, duplicate cleanup, move, rename, restore and history changes all run
through `AttachmentManagerPlugin.exclusive`, which refuses to start one while a
scan or another one is in flight. A scan asked for while one holds the lock is
queued, and `exclusive` starts it the moment the lock is released.

Every overlap broke something real. A scan resets the mention basis when it
starts, so a cleanup that re-established its gate mid-batch read only what
changed since the scan *started*, not since the scan its verdict came from. Two
cleanups held two open history batches, and one could trim the other out of
the journal while it was still recording. Clearing the history detached a
running batch. And because windows share one plugin instance, two history
modals could restore the same batch at once.

Two rules ride on this one:

- **No mutation without a record it can be undone from.** `journalWritable`
  proves the history can be written before an action starts, and both mutation
  loops ask `batchHasRoom` before every file, stopping at
  `MAX_JOURNAL_ENTRIES` rather than changing a file they cannot record.
- **Settings are read and written through the adapter, never `loadData` /
  `saveData`.** Obsidian's `Vault.readJson` and `writeJson` swallow every error
  (a corrupt file loads as `undefined`, a failed write resolves), so every
  history guard built on them was inert until 1.3.5. `readSettingsFile` and
  `writeSettingsFile` are the boundary; tests stub `writeSettingsFile`, and
  test the real pair against a fake adapter.
- **An unreadable `data.json` is never overwritten.** It holds the cleanup
  history and the license key. `loadSettings` copies it aside before anything
  saves; if it cannot even be read for the copy, every write is held for the
  session, which also stops every cleanup, since none can record.

## Where things live

| Path | Holds |
| --- | --- |
| `src/core/scan/` | the boundary, attachment classification, folder matching |
| `src/core/detectors/` | one pure function per issue type |
| `src/core/safety/` | the Aho-Corasick mention matcher, canvas path extraction |
| `src/core/journal/` | the cleanup journal and trashed-file identification |
| `src/core/paths/` | move/rename target paths, and remapping state on rename/delete |
| `src/core/rules/` | custom rules, the regex safety screen, severity sorting |
| `src/core/settings/` | defaults, migrations, normalization of untrusted `data.json` |
| `src/ui/` | the dashboard, results list, modals — DOM only |
| `src/main.ts` | plugin lifecycle, commands, and the destructive actions |

`src/main.ts` is the known weak point: it still carries scan orchestration, the
destructive actions, the restore subsystem, and persisted-state bookkeeping in
one class. The path-remapping math for rename/delete events now lives, pure and
tested, in `src/core/paths/pathRemap.ts`. The extractions still worth doing, in
order of value, are the restore subsystem (`recordBatch` through
`ensureParentFolder`) and the cleanup actions. Until then,
`test/destructiveLoops.test.ts` drives them on a fake vault via
`Object.create(prototype)`.

## Identity

`manifest.id`, `PRODUCT_ID` in `src/product.ts`, and the `product` field the
license signer writes must all be the same string. `manifest.id` names the
install folder the scan skips when reading other plugins' data; `PRODUCT_ID` is
signed into every license key. A drift between any two is silent, and
`test/manifest-contract.test.mjs` is what catches it.

## Testing

`npm test` = typecheck + ESLint (the Obsidian review bot's own ruleset, plus the
purity boundary) + `node test/run.mjs`, which esbuild-bundles every
`test/*.test.ts` against a minimal `obsidian` stub.

Two suites are property tests rather than example tests, and both guard proofs
that have been wrong before:

- `regexSafetySoundness.test.ts` — every pattern the screen accepts as a
  repeated alternation must really have disjoint branches.
- `regexSafetyBudget.test.ts` — every pattern the screen accepts must actually
  run fast on adversarial input at the 255-character cap, because that pattern
  runs once per attachment on the UI thread.
