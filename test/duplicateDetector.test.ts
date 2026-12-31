import assert from "node:assert";
import { duplicateDetector } from "../src/core/detectors/duplicateDetector";
import { makeStat } from "./_helpers";

const hashMap = new Map<string, string[]>([
  ["h1", ["a.png", "b.png", "c.png"]],
  ["h2", ["solo.png"]],
]);

// A file in a 3-member cluster is flagged, naming the other two.
const hit = duplicateDetector(makeStat({ path: "a.png", hash: "h1" }), hashMap);
assert.notStrictEqual(hit, null);
assert.strictEqual(hit?.reason, "Identical to 2 other files");
assert.ok(hit?.details?.includes("b.png"));
assert.ok(hit?.details?.includes("c.png"));

// Singular wording for exactly one twin.
const two = new Map<string, string[]>([["h", ["x.png", "y.png"]]]);
assert.strictEqual(duplicateDetector(makeStat({ path: "x.png", hash: "h" }), two)?.reason, "Identical to 1 other file");

// No hash -> never a duplicate (was not a size-collision candidate).
assert.strictEqual(duplicateDetector(makeStat({ path: "a.png" }), hashMap), null);

// Hash present but only itself in the cluster -> not a duplicate.
assert.strictEqual(duplicateDetector(makeStat({ path: "solo.png", hash: "h2" }), hashMap), null);

// Hash present but not in the map -> not a duplicate.
assert.strictEqual(duplicateDetector(makeStat({ path: "z.png", hash: "nope" }), hashMap), null);

// A pathological cluster (a broken sync leaving thousands of identical files)
// must cost constant work per member, not a walk of the whole cluster each time.
{
  const n = 20000;
  const paths = Array.from({ length: n }, (_, i) => `sync/copy-${i}.png`);
  const big = new Map<string, string[]>([["z", paths]]);
  const started = Date.now();
  let flagged = 0;
  for (const p of paths) if (duplicateDetector(makeStat({ path: p, hash: "z" }), big)) flagged++;
  assert.strictEqual(flagged, n);
  assert.ok(Date.now() - started < 1000, "20,000 members are classified in well under a second");
  // The sample never names the file itself, wherever it sits in the cluster.
  const last = duplicateDetector(makeStat({ path: paths[n - 1], hash: "z" }), big);
  assert.strictEqual(last?.reason, `Identical to ${n - 1} other files`);
  const first = duplicateDetector(makeStat({ path: paths[0], hash: "z" }), big);
  assert.ok(first && !first.details?.includes(`${paths[0]},`) && first.details?.includes(paths[5]));
}

console.log("duplicateDetector tests passed");
