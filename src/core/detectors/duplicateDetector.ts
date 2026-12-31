import type { AttachmentStat, DetectorHit } from "../../types";

/**
 * Flags an attachment that is byte-identical to at least one other. `hashToPaths`
 * maps a content hash to every path sharing it (built by the boundary from
 * size-bucketed SHA-256 hashing). A stat with no `hash` was never a size-collision
 * candidate, so it cannot be a duplicate. The reason names how many twins exist;
 * `details` lists a few of them.
 *
 * Precondition: `hashToPaths.get(stat.hash)` contains `stat.path` exactly once.
 * The boundary builds the map from these same stats, so it always does.
 */
export function duplicateDetector(
  stat: AttachmentStat,
  hashToPaths: Map<string, string[]>
): DetectorHit | null {
  if (!stat.hash) return null;
  const paths = hashToPaths.get(stat.hash);
  if (!paths || paths.length < 2) return null;

  // Constant work per member, whatever the cluster size. This runs once for
  // EVERY member, so walking the whole cluster to count it made one cluster of k
  // copies cost k^2 steps: 400 million for the 20,000 zero-byte files a broken
  // sync can leave sharing one hash. By the precondition the count is k - 1, and
  // five names that are not this file are always within the first six.
  const count = paths.length - 1;
  const sample: string[] = [];
  for (let i = 0; i < paths.length && sample.length < 5; i++) {
    if (paths[i] !== stat.path) sample.push(paths[i]);
  }

  const more = count > sample.length ? `, +${count - sample.length} more` : "";
  return {
    reason: `Identical to ${count} other file${count === 1 ? "" : "s"}`,
    details: `Same content as: ${sample.join(", ")}${more}`,
  };
}
