import test from "node:test";
import assert from "node:assert/strict";
import { rows } from "../model.js";
import { summaries } from "../spaces.js";
import { secondLine } from "../presentation.js";

const parent = {
  address: "t1", status: "working", app: "codex", title: "親", space: "s1", space_name: "active",
  tab: "tab1", tab_index: 0, tab_name: "1", since: 1_000,
};

const terminalChild = {
  address: "t2", parent: "t1", status: "blocked", state: "live", report: { app: "codex", kind: "permission", state: "blocked" }, app: null,
  program: { key: "codex", name: "Codex", agent: true }, title: "子 worker", space: "s1",
};

const feedRow = (address, state, group) => ({
  address, state, group, kind: "codex", title: address, reason: "—", declaration: null,
  timeline: [], activity: new Array(30).fill(0), turns: { count: 0, skipped: 0, items: [] },
  plan: [], last_reply: null,
});

test("a child omitted from agents() uses the terminal report and feed state", () => {
  const list = rows(
    [parent],
    { agents: [feedRow("t1", "working", "working"), { ...feedRow("t2", "blocked", "needs_you"), title: "子 worker", reason: "—（宣言なし）" }] },
    null,
    2_000,
    [terminalChild],
  );
  assert.deepEqual(list.map((row) => row.address).sort(), ["t1", "t2"]);
  const child = list.find((row) => row.address === "t2");
  assert.equal(child.group, "needs_you");
  assert.equal(child.state, "blocked");
  assert.equal(child.reason, "承認待ち");
  assert.deepEqual(secondLine(child), { kind: "reason", text: "承認待ち" });
  assert.equal(child.live.parent, "t1");
  assert.deepEqual(list.find((row) => row.address === "t1").children, [
    { address: "t2", title: "子 worker", group: "needs_you", state: "blocked" },
  ]);
});

test("a child without any status report appears as waiting, not as a user block", () => {
  const pending = { ...terminalChild, status: null, report: null };
  const list = rows(
    [parent],
    { agents: [feedRow("t1", "working", "working"), { ...feedRow("t2", "unknown", "other"), title: "子 worker" }] },
    null,
    2_000,
    [pending],
  );
  const child = list.find((row) => row.address === "t2");
  assert.equal(child.group, "waiting_on_others");
  assert.equal(child.reason, "状態報告待ち");
});

test("the feed can classify a child while Herdr has no report yet", () => {
  const pending = { ...terminalChild, status: null, report: null };
  const list = rows(
    [parent],
    { agents: [feedRow("t1", "working", "working"), { ...feedRow("t2", "blocked", "needs_you"), title: "子 worker", reason: "—（宣言なし）" }] },
    null,
    2_000,
    [pending],
  );
  const child = list.find((row) => row.address === "t2");
  assert.equal(child.group, "needs_you");
  assert.equal(child.state, "blocked");
});

test("child agents count in the space, while shell children do not", () => {
  const shell = { ...terminalChild, address: "t3", status: null, report: null, program: { key: "shell", name: "zsh", agent: false } };
  const list = rows([parent], { agents: [feedRow("t1", "working", "working")] }, null, 2_000, [terminalChild, shell]);
  const space = summaries([{ id: "s1", name: "active", active: true }], list, 2_000)[0];
  assert.equal(space.agents, 2);
  assert.equal(space.counts.working, 1);
  assert.equal(space.counts.needs_you, 1);
  assert.equal(list.some((row) => row.address === "t3"), false);
});
