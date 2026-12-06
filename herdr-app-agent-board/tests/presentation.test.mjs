import test from "node:test";
import assert from "node:assert/strict";
import {
  agentCount,
  childCardLabel,
  detailMeta,
  latestTool,
  needsYouCount,
  plainMarkdown,
  secondLine,
  shortTool,
  showsReason,
  timelineNewestFirst,
  turnReply,
} from "../presentation.js";

test("only attention and waiting groups display a reason", () => {
  for (const group of ["needs_you", "stopped", "waiting_on_others"]) assert.equal(showsReason({ group }), true);
  for (const group of ["working", "done", "idle", "other"]) assert.equal(showsReason({ group }), false);
});

test("the drawer NEEDS count includes blocked child rows", () => {
  assert.equal(needsYouCount([
    { address: "t1q", group: "working" },
    { address: "t1s", parent: "t1q", group: "needs_you" },
  ]), 1);
  assert.equal(needsYouCount([]), 0);
});

test("working cards use the latest tool instead of a stale declaration", () => {
  const row = {
    group: "working",
    declaration: { state: "stale" },
    reason: "stale: input · 前の依頼待ち",
    timeline: [
      { kind: "tool", text: "Bash: ls" },
      { kind: "tool", text: "Bash: cd /Users/me/work && cargo test" },
    ],
    last_reply: "前の返信",
  };
  assert.equal(latestTool(row.timeline), "Bash: cd /Users/me/work && cargo test");
  assert.deepEqual(secondLine(row, "/Users/me"), { kind: "tool", text: "Bash: cargo test" });
  assert.deepEqual(secondLine({ ...row, timeline: [] }), { kind: "reply", text: "前の返信" });
  assert.deepEqual(secondLine({ ...row, group: "idle" }), { kind: "reply", text: "前の返信" });
});

test("tool paths shorten home and remove an initial cd wrapper", () => {
  assert.equal(
    shortTool("Bash: cd /Users/me/work && rg TODO /Users/me/work/src", "/Users/me"),
    "Bash: rg TODO ~/work/src",
  );
  assert.equal(shortTool("Bash: cd '/Users/me/work'; npm test", "/Users/me"), "Bash: npm test");
  assert.equal(shortTool("Bash: cat /Users/meteor/file", "/Users/me"), "Bash: cat /Users/meteor/file");
});

test("last reply Markdown markers are removed without losing the words", () => {
  assert.equal(plainMarkdown("## **確認したこと**\n\n`cargo test`"), "確認したこと\n\ncargo test");
  assert.equal(plainMarkdown("```sh\nprintf ok\n```"), "printf ok\n");
});

test("active turns have a readable reply and timeline is newest first", () => {
  assert.equal(turnReply({ done: false, reply: null }), "作業中");
  assert.equal(turnReply({ done: true, reply: null }), "—");
  const events = [{ at: 1 }, { at: 2 }];
  assert.deepEqual(timelineNewestFirst(events), [{ at: 2 }, { at: 1 }]);
  assert.deepEqual(events, [{ at: 1 }, { at: 2 }]);
});

test("agent and child counts use Japanese labels with child states", () => {
  assert.equal(agentCount(1), "1 エージェント");
  assert.equal(childCardLabel([{ group: "working" }, { group: "waiting_on_others" }]), "子 2（作業中 1・待ち 1）");
});

test("detail metadata shows the classified state only once", () => {
  assert.equal(detailMeta({ place: "space / tab 1", address: "t3", elapsed: "16s", state: "working" }, "WORKING"), "WORKING · space / tab 1 · t3 · 16s");
});
