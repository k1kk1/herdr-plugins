import test from "node:test";
import assert from "node:assert/strict";
import { initialSpaceIndex, parseShortstat, summaries } from "../spaces.js";

const row = (address, space, group) => ({
  address,
  group,
  live: { space, since: null },
  timeline: [],
  activity: new Array(30).fill(0),
});

test("empty spaces sort last and initial selection prefers an occupied space", () => {
  const result = summaries(
    [
      { id: "empty", name: "空", active: true },
      { id: "idle", name: "待機", active: false },
      { id: "urgent", name: "急ぎ", active: false },
    ],
    [row("a", "idle", "working"), row("b", "urgent", "needs_you")],
    10_000,
  );
  assert.deepEqual(result.map((space) => space.id), ["urgent", "idle", "empty"]);
  assert.equal(initialSpaceIndex(result), 0);
  assert.equal(result[2].agents, 0);
});

test("clean or non-git folders have no diff label; real diffs keep their counts", () => {
  assert.equal(parseShortstat(""), null);
  assert.equal(parseShortstat("  \n"), null);
  assert.equal(parseShortstat("3 files changed, 10 insertions(+), 2 deletions(-)").files, 3);
});
