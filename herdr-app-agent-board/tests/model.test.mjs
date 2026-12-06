import test from "node:test";
import assert from "node:assert/strict";
import { counts, rows } from "../model.js";
import { summaries } from "../spaces.js";
import { needsYouCount, secondLine } from "../presentation.js";
import { buildTree } from "../tree.js";

const parent = {
  address: "t1", status: "working", app: "codex", title: "親", space: "s1", space_name: "active",
  tab: "tab1", tab_index: 0, tab_name: "1", since: 1_000,
};

const terminalChild = {
  address: "t2", parent: "t1", status: "blocked", state: "live", report: { app: "codex", kind: "permission", state: "blocked" }, app: null,
  program: { key: "codex", name: "Codex", agent: true }, title: "子 worker", space: "s1",
};

const feedRow = (address, state, group) => ({
  address, state, group, identity_verified: true, kind: "codex", title: address, reason: "—", declaration: null,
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

test("agents separated by non-agent shells keep parent, space, and descendant urgency", () => {
  const liveParent = {
    address: "t1", status: "working", app: "claude-code", title: "Parent worker",
    space: "s1", space_name: "work", tab: "tab1", tab_index: 2, tab_name: "1", since: 1_000,
  };
  const midShellLive = {
    address: "sh1", parent: "t1", state: "live", status: null, report: null,
    program: { key: "shell", name: "zsh", agent: false },
  };
  const midShellFinished = {
    address: "sh2", parent: "sh1", state: "finished", status: null, report: null,
    program: { key: "shell", name: "sh", agent: false },
  };
  const grandchild = {
    address: "t4", parent: "sh2", state: "live", status: "blocked",
    report: { app: "claude-code", state: "blocked" }, name: "leaf-worker", title: "Claude Code",
    program: { key: "claude", name: "Claude Code", agent: true },
  };
  const list = rows([liveParent], null, null, 2_000, [midShellLive, midShellFinished, grandchild]);
  assert.deepEqual(list.map((row) => row.address).sort(), ["t1", "t4"]);
  const child = list.find((row) => row.address === "t4");
  assert.equal(child.live.parent, "t1");
  assert.equal(child.live.space, "s1");
  assert.equal(child.live.space_name, "work");
  assert.equal(child.live.tab_index, 2);
  assert.equal(child.group, "needs_you");
  assert.deepEqual(list.find((row) => row.address === "t1").children, [
    { address: "t4", title: "leaf-worker", group: "needs_you", state: "blocked" },
  ]);

  const space = summaries([{ id: "s1", name: "work", active: true }], list, 2_000)[0];
  assert.equal(space.agents, 2);
  assert.equal(space.counts.needs_you, 1);
  assert.equal(space.group, "needs_you");

  const tree = buildTree([{ id: "s1", name: "work", active: true }], list, [midShellLive, midShellFinished, grandchild]);
  assert.equal(tree.spaces.length, 1);
  assert.equal(tree.spaces[0].rollup, "needs_you");
  assert.equal(tree.spaces[0].children[0].rollup, "needs_you");
  assert.deepEqual(tree.flat.map((item) => item.type === "space" ? item.space.id : `${item.depth}:${item.row.address}`), [
    "s1",
    "1:t1",
    "2:t4",
  ]);
});

test("kept live sub-agent under an intermediate non-agent shell links to its ancestor agent", () => {
  const liveParent = { address: "t1", status: "working", app: "claude-code", title: "Orchestrator", space: "s1", space_name: "work", tab_index: 0 };
  const liveChild = { address: "t3", status: "blocked", app: "claude-code", title: "Sub", space: "s1", space_name: "work", tab_index: 0 };
  const terminals = [
    { address: "sh1", parent: "t1", state: "live", program: { key: "shell", name: "zsh", agent: false } },
    { address: "t3", parent: "sh1", state: "live", program: { key: "claude", name: "Claude Code", agent: true } },
  ];
  const list = rows([liveParent, liveChild], null, null, 2_000, terminals);
  assert.equal(list.find((row) => row.address === "t3").live.parent, "t1");
  assert.equal(list.find((row) => row.address === "t1").children[0].address, "t3");
});

test("explicit names, pane names, templates, and address suffixes distinguish same-app agents", () => {
  const live = [
    { address: "t10", status: "working", app: "claude-code", title: "✳ Claude Code", pane_name: "pane-lead", space: "s1", space_name: "work", tab_index: 0 },
    { address: "t11", status: "blocked", app: "claude-code", title: "Claude Code", space: "s1", space_name: "work", tab_index: 1 },
  ];
  const terminals = [
    { address: "t12", parent: "t10", state: "live", status: "blocked", name: "board-test-child", title: "✳ Claude Code", program: { key: "claude", name: "Claude Code", agent: true } },
    { address: "t13", parent: "t11", state: "live", status: "idle", template: "reviewer", title: "Claude Code", program: { key: "claude", name: "Claude Code", agent: true } },
  ];
  const feed = {
    agents: [
      { ...feedRow("t10", "working", "working"), title: "Claude Code" },
      { ...feedRow("t12", "blocked", "needs_you"), title: "Claude Code" },
    ],
  };
  const list = rows(live, feed, null, 2_000, terminals);
  assert.equal(list.find((row) => row.address === "t10").title, "pane-lead");
  assert.equal(list.find((row) => row.address === "t12").title, "board-test-child");
  assert.equal(list.find((row) => row.address === "t13").title, "reviewer");
  assert.equal(list.find((row) => row.address === "t11").title, "Claude Code (t11)");
});

test("unnamed multi-generation agents and duplicate titles disambiguate with addresses across board and children", () => {
  const live = [
    { address: "t1w", status: "blocked", app: "claude-code", title: "Claude Code", space: "s1", space_name: "work", tab_index: 0 },
    { address: "t2a", status: "working", app: "codex", title: "Fix bug", space: "s1", space_name: "work", tab_index: 1 },
    { address: "t2b", status: "idle", app: "codex", title: "Fix bug", space: "s1", space_name: "work", tab_index: 2 },
  ];
  const terminals = [
    { address: "t1x", parent: "t1w", state: "live", status: "blocked", title: "✳ Claude Code", program: { key: "claude", name: "Claude Code", agent: true } },
    { address: "t1y", parent: "t1x", state: "live", status: "blocked", title: "Claude Code", program: { key: "claude", name: "Claude Code", agent: true } },
  ];
  const list = rows(live, null, null, 2_000, terminals);
  assert.equal(list.find((row) => row.address === "t1w").title, "Claude Code (t1w)");
  assert.equal(list.find((row) => row.address === "t1x").title, "Claude Code (t1x)");
  assert.equal(list.find((row) => row.address === "t1y").title, "Claude Code (t1y)");
  assert.equal(list.find((row) => row.address === "t1w").children[0].title, "Claude Code (t1x)");
  assert.equal(list.find((row) => row.address === "t1x").children[0].title, "Claude Code (t1y)");
  assert.equal(list.find((row) => row.address === "t2a").title, "Fix bug (t2a)");
  assert.equal(list.find((row) => row.address === "t2b").title, "Fix bug (t2b)");
  assert.equal(needsYouCount(list), 3);
  assert.equal(counts(list).needs_you, 3);
});

test('unverified feed content is discarded while the blocked OSC message remains a report', () => {
  const agent = { address: 't2m', status: 'blocked', app: 'codex', title: '', space: 's1', since: 1000 };
  const terminal = { address: 't2m', state: 'live', report: { state: 'blocked', kind: 'question', app: 'codex', msg: 'Test question?' }, program: { key: 'codex', name: 'Codex', agent: true } };
  const stale = { ...feedRow('t2m', 'blocked', 'needs_you'), identity_verified: false, title: 'Unrelated old heading', reason: 'old declaration', last_reply: 'old reply' };
  const row = rows([agent], { agents: [stale] }, null, 2000, [terminal])[0];
  assert.equal(row.reason, '報告: Test question?');
  assert.notEqual(row.title, stale.title);
  assert.equal(row.last_reply, null);
  assert.equal(row.declaration, null);
  const legacy = rows([agent], { agents: [{ ...stale, identity_verified: undefined }] }, null, 2000, [terminal])[0];
  assert.notEqual(legacy.title, stale.title);
});

test('OSC msg without blocked report is not interpreted as a waiting reason', () => {
  const agent = { address: 't1', status: 'blocked', app: 'codex', title: '', space: 's1' };
  const terminal = { address: 't1', report: { state: 'working', msg: 'not a question' } };
  const row = rows([agent], null, null, 2000, [terminal])[0];
  assert.equal(row.reason, '—（宣言なし）');
});

test("pane-verified declaration survives without a verified transcript", () => {
  const agent = { address: "t3", status: "blocked", app: "codex", title: "", space: "s1" };
  const declaration = { kind: "question", waiting_for: "worker", what: "待っています", state: "active" };
  const feed = { ...feedRow("t3", "blocked", "waiting_on_others"), identity_verified: false,
    declaration_pane_verified: true, declaration, reason: "question · worker · 待っています", title: "別の見出し", last_reply: "別の返信" };
  const row = rows([agent], { agents: [feed] }, null, 2000, [])[0];
  assert.equal(row.group, "waiting_on_others");
  assert.deepEqual(row.declaration, declaration);
  assert.equal(row.reason, feed.reason);
  assert.notEqual(row.title, feed.title);
  assert.equal(row.last_reply, null);
  const reported = rows([agent], { agents: [feed] }, null, 2000, [{ address: "t3", report: { state: "blocked", msg: "status" } }])[0];
  assert.equal(reported.reason, feed.reason);
  const legacy = rows([agent], { agents: [{ ...feed, declaration_pane_verified: undefined }] }, null, 2000, [])[0];
  assert.equal(legacy.group, "needs_you");
  assert.equal(legacy.declaration, null);
  const changed = rows([{ ...agent, status: "working" }], { agents: [feed] }, null, 2000, [])[0];
  assert.equal(changed.group, "working");
  assert.equal(changed.declaration, null);
});
