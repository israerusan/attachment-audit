import assert from "node:assert";
import {
  dropIssues,
  dropKeySet,
  dropPaths,
  isAtOrUnder,
  remapIssues,
  remapKeySet,
  remapPath,
  remapPaths,
} from "../src/core/paths/pathRemap";
import { issueKey } from "../src/core/utils/ids";
import type { AttachmentIssue, IssueType } from "../src/types";

const issue = (path: string, issueType: IssueType, sourceRuleId?: string): AttachmentIssue => ({
  id: issueKey(path, issueType, sourceRuleId),
  attachmentPath: path,
  attachmentName: path.slice(path.lastIndexOf("/") + 1),
  issueType,
  severity: 2,
  reason: "r",
  sizeBytes: 10,
  sourceRuleId,
  exists: issueType === "missing" ? false : undefined,
});

// --- remapPath / isAtOrUnder ------------------------------------------------
assert.strictEqual(remapPath("a/x.png", "a/x.png", "b/y.png"), "b/y.png", "file rename");
assert.strictEqual(remapPath("a/sub/x.png", "a", "b"), "b/sub/x.png", "folder rename moves descendants");
// A sibling sharing a name PREFIX is not inside the folder.
assert.strictEqual(remapPath("ab/x.png", "a", "b"), "ab/x.png", "prefix sibling untouched");
assert.strictEqual(remapPath("other.png", "a", "b"), "other.png");
assert.ok(isAtOrUnder("a", "a") && isAtOrUnder("a/b", "a"));
assert.ok(!isAtOrUnder("ab", "a"), "prefix sibling is not under");

// --- remapKeySet --------------------------------------------------------------
{
  const keys = new Set([
    issueKey("a/x.png", "unused"),
    issueKey("a/x.png", "custom", "rule-1"),
    issueKey("keep.png", "large"),
  ]);
  const next = remapKeySet(keys, "a", "b");
  assert.ok(next, "a change is reported");
  assert.deepStrictEqual(
    [...(next ?? [])].sort(),
    [issueKey("b/x.png", "unused"), issueKey("b/x.png", "custom", "rule-1"), issueKey("keep.png", "large")].sort(),
    "the path part moves and the type/rule suffix is kept"
  );
  assert.strictEqual(remapKeySet(keys, "zzz", "yyy"), null, "no change -> null");
}

// A broken link's key names LINK TEXT. A folder rename does not rewrite an
// unresolved link, so the ignore must keep matching the text the scan reports.
{
  const missing = issueKey("assets/old.png", "missing");
  assert.strictEqual(remapKeySet(new Set([missing]), "assets", "media"), null);
  assert.strictEqual(dropKeySet(new Set([missing]), "assets"), null);
}

// --- dropKeySet ---------------------------------------------------------------
{
  const keys = new Set([issueKey("a/x.png", "unused"), issueKey("a/sub/y.png", "large"), issueKey("ab/z.png", "unused")]);
  const next = dropKeySet(keys, "a");
  assert.deepStrictEqual([...(next ?? [])], [issueKey("ab/z.png", "unused")], "folder delete drops descendants only");
  assert.strictEqual(dropKeySet(keys, "nothing"), null);
}

// --- remapPaths / dropPaths (exclusions are plain file paths) ------------------
assert.deepStrictEqual(remapPaths(["a/x.png", "c.png"], "a", "b"), ["b/x.png", "c.png"]);
assert.strictEqual(remapPaths(["c.png"], "a", "b"), null);
assert.deepStrictEqual(dropPaths(["a/x.png", "c.png"], "a"), ["c.png"]);
assert.strictEqual(dropPaths(["c.png"], "a"), null);

// --- remapIssues --------------------------------------------------------------
{
  const issues = [issue("a/x.png", "unused"), issue("a/x.png", "custom", "r1"), issue("a/gone.png", "missing"), issue("c.png", "large")];
  const next = remapIssues(issues, "a", "b");
  assert.ok(next);
  const [unused, custom, missing, untouched] = next ?? [];
  assert.strictEqual(unused.attachmentPath, "b/x.png");
  assert.strictEqual(unused.attachmentName, "x.png");
  assert.strictEqual(unused.id, issueKey("b/x.png", "unused"), "the id follows the path, so ignore state still applies");
  assert.strictEqual(custom.id, issueKey("b/x.png", "custom", "r1"), "custom rule id survives");
  assert.strictEqual(missing, issues[2], "a broken link's row is left exactly as it was");
  assert.strictEqual(untouched, issues[3], "unaffected rows keep their identity");

  // A file rename changes the display name too.
  const renamed = remapIssues([issue("a/x.png", "unnamed")], "a/x.png", "a/hero.png");
  assert.strictEqual(renamed?.[0].attachmentName, "hero.png");
  assert.strictEqual(remapIssues(issues, "zzz", "yyy"), null);
}

// --- dropIssues ---------------------------------------------------------------
{
  const issues = [issue("a/x.png", "unused"), issue("a/gone.png", "missing"), issue("ab/y.png", "large")];
  const next = dropIssues(issues, "a");
  assert.deepStrictEqual(
    (next ?? []).map((i) => i.attachmentPath),
    ["a/gone.png", "ab/y.png"],
    "deleting a folder keeps its broken-link rows and its prefix siblings"
  );
  assert.strictEqual(dropIssues(issues, "nothing"), null);
}

console.log("pathRemap tests passed");
