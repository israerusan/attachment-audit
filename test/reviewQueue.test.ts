import assert from "node:assert";
// The review queue's bookkeeping after an action removes rows. It is a Modal,
// so it is driven through its prototype with the rendering stubbed out.
import { ReviewQueueModal } from "../src/ui/ReviewQueueModal";
import type { AttachmentIssue } from "../src/types";

const issue = (path: string, type: AttachmentIssue["issueType"] = "unused"): AttachmentIssue => ({
  id: `${path}\n${type}`,
  attachmentPath: path,
  attachmentName: path,
  issueType: type,
  severity: 2,
  reason: "r",
  sizeBytes: 1,
});

type Queue = {
  queue: AttachmentIssue[];
  index: number;
  renderCurrent: () => void;
  close: () => void;
  dropPath: (path: string) => void;
};

function queueOf(items: AttachmentIssue[], index: number): Queue {
  const q = Object.create(ReviewQueueModal.prototype as object) as Queue;
  Object.assign(q, { queue: items, index, renderCurrent: () => {}, close: () => {} });
  return q;
}

// A trash that finishes after the user moved on drops rows ABOVE the current one.
// The queue must stay on the issue being shown, not slide to the next.
{
  const a = issue("a.png");
  const b = issue("b.png");
  const c = issue("c.png");
  const d = issue("d.png");
  const aLarge = issue("a.png", "large");
  const q = queueOf([a, b, aLarge, c, d], 3); // showing c
  q.dropPath("a.png");
  assert.deepStrictEqual(q.queue, [b, c, d]);
  assert.strictEqual(q.queue[q.index], c, "still showing the same issue");
}

// When the issue shown is itself dropped, the next one takes its place.
{
  const a = issue("a.png");
  const b = issue("b.png");
  const c = issue("c.png");
  const q = queueOf([b, a, issue("a.png", "large"), c], 1); // showing a
  q.dropPath("a.png");
  assert.strictEqual(q.queue[q.index], c, "moves on to the issue that followed it");
}

// Dropping the last rows clamps to the end.
{
  const a = issue("a.png");
  const b = issue("b.png");
  const q = queueOf([b, a], 1);
  q.dropPath("a.png");
  assert.strictEqual(q.queue[q.index], b);
}

// Ignore, then move on before its save resolves: the IGNORED row goes, not the
// one the user moved to.
void (async () => {
  const a = issue("a.png");
  const b = issue("b.png");
  const c = issue("c.png");
  const q = queueOf([a, b, c], 0) as Queue & { plugin: unknown; ignoreCurrent: () => Promise<void> };
  let release: () => void = () => {};
  q.plugin = { setIgnored: () => new Promise<void>((r) => (release = r)) };
  const pending = q.ignoreCurrent();
  q.index = 1; // the user pressed "next" while the save ran
  release();
  await pending;
  assert.deepStrictEqual(q.queue, [b, c], "the ignored issue is dropped");
  assert.strictEqual(q.queue[q.index], b, "and the user stays where they went");
  console.log("reviewQueue tests passed");
})().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
