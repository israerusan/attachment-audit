// Pure bookkeeping for vault rename/delete events. No Obsidian API, so it runs in
// tests under Node.
//
// When a file or folder is renamed or deleted, the plugin keeps four
// collections in step: the ignored and reviewed issue keys, the excluded paths,
// and the issues of the last scan. These helpers used to live as private methods
// in main.ts, where nothing could test them.
//
// One rule applies to all of them. A "missing" issue's path is the LINK TEXT of
// a broken link, not a file. Renaming a folder `assets` to `media` does not
// rewrite an unresolved `![[assets/old.png]]` (Obsidian only updates links that
// resolve), so the broken link and the user's choice to ignore it both still say
// `assets/old.png`. Remapping that key would forget the choice. Dropping it when
// `assets` is deleted would too, while the note still carries the broken link.
// `pruneKeys` in main.ts already exempts these keys for the same reason.

import type { AttachmentIssue } from "../../types";
import { issueKey, issueKeyPath, issueKeyType } from "../utils/ids";
import { baseName } from "./pathRewrite";

/** Whether `p` is `path` itself or lies anywhere beneath it. */
export function isAtOrUnder(p: string, path: string): boolean {
  return p === path || p.startsWith(path + "/");
}

/**
 * `p` as it reads after `oldPath` was renamed to `newPath`. Handles both a file
 * rename (exact match) and a folder rename, which Obsidian reports as ONE event
 * for the folder, not one per descendant.
 */
export function remapPath(p: string, oldPath: string, newPath: string): string {
  if (p === oldPath) return newPath;
  if (p.startsWith(oldPath + "/")) return newPath + p.slice(oldPath.length);
  return p;
}

/** Whether an issue key names a file at all (see the module note on "missing"). */
function keyNamesFile(key: string): boolean {
  return issueKeyType(key) !== "missing";
}

/** Issue keys after a rename, or `null` when none changed. */
export function remapKeySet(
  keys: ReadonlySet<string>,
  oldPath: string,
  newPath: string
): Set<string> | null {
  let changed = false;
  const next = new Set<string>();
  for (const key of keys) {
    let out = key;
    if (keyNamesFile(key)) {
      const p = issueKeyPath(key);
      const np = remapPath(p, oldPath, newPath);
      if (np !== p) {
        out = np + key.slice(p.length);
        changed = true;
      }
    }
    next.add(out);
  }
  return changed ? next : null;
}

/** Issue keys after `path` (a file or folder) was deleted, or `null` when none went. */
export function dropKeySet(keys: ReadonlySet<string>, path: string): Set<string> | null {
  let changed = false;
  const next = new Set<string>();
  for (const key of keys) {
    if (keyNamesFile(key) && isAtOrUnder(issueKeyPath(key), path)) {
      changed = true;
      continue;
    }
    next.add(key);
  }
  return changed ? next : null;
}

/** File paths (exclusions) after a rename, or `null` when none changed. */
export function remapPaths(paths: readonly string[], oldPath: string, newPath: string): string[] | null {
  let changed = false;
  const next = paths.map((p) => {
    const np = remapPath(p, oldPath, newPath);
    if (np !== p) changed = true;
    return np;
  });
  return changed ? next : null;
}

/** File paths (exclusions) after `path` was deleted, or `null` when none went. */
export function dropPaths(paths: readonly string[], path: string): string[] | null {
  const next = paths.filter((p) => !isAtOrUnder(p, path));
  return next.length === paths.length ? null : next;
}

/**
 * Scan results after a rename, or `null` when none changed. A remapped issue
 * gets its new path, display name and id, so ignore/reviewed state (keyed the
 * same way) still applies to it.
 */
export function remapIssues(
  issues: readonly AttachmentIssue[],
  oldPath: string,
  newPath: string
): AttachmentIssue[] | null {
  let changed = false;
  const next = issues.map((issue) => {
    if (issue.issueType === "missing") return issue;
    const p = issue.attachmentPath;
    const np = remapPath(p, oldPath, newPath);
    if (np === p) return issue;
    changed = true;
    return {
      ...issue,
      attachmentPath: np,
      attachmentName: baseName(np),
      id: issueKey(np, issue.issueType, issue.sourceRuleId),
    };
  });
  return changed ? next : null;
}

/** Scan results after `path` (a file or folder) was deleted, or `null` when none went. */
export function dropIssues(issues: readonly AttachmentIssue[], path: string): AttachmentIssue[] | null {
  const next = issues.filter(
    (issue) => issue.issueType === "missing" || !isAtOrUnder(issue.attachmentPath, path)
  );
  return next.length === issues.length ? null : next;
}
