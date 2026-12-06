import test from "node:test";
import assert from "node:assert/strict";
import { counts, rows } from "../model.js";
import { needsYouCount } from "../presentation.js";
import { buildTree } from "../tree.js";

const agent = (address, parent, group = "working", space = "s1", tab_index = 0) => ({ address, title: address, group, live: { address, parent, space, tab_index } });

test("nested agents inherit locations from terminal ancestry regardless of order", () => {
  const live = [{ address: "a", status: "working", space: "s1", space_name: "One", tab_index: 2 }];
  const terminals = [{ address: "c", parent: "b", program: { agent: true } }, { address: "b", parent: "a", program: { agent: true } }];
  const result = rows(live, null, null, 0, terminals);
  assert.equal(result.find((r) => r.address === "c").live.space, "s1");
  assert.equal(result.find((r) => r.address === "c").live.tab_index, 2);
  const flat = buildTree([{ id: "s1", name: "One" }], result).flat;
  assert.deepEqual(flat.map((x) => x.depth), [0, 1, 2, 3]);
  assert.deepEqual(flat.slice(1).map((x) => x.row.address), ["a", "b", "c"]);
});

test("cycles and missing parents are safe and retain all agents", () => {
  const terminals = [{ address: "a", parent: "b", space: "s1", program: { agent: true } }, { address: "b", parent: "a", space: "s1", program: { agent: true } }, { address: "c", parent: "missing", space: "s1", program: { agent: true } }];
  const result = rows([], null, null, 0, terminals);
  const flat = buildTree([{ id: "s1", name: "One" }], result).flat;
  assert.deepEqual(flat.slice(1).map((x) => x.row.address).sort(), ["a", "b", "c"]);
  assert.deepEqual(flat.slice(1).map((x) => x.depth), [1, 1, 1]);
});

test("spaces and siblings sort by activity and urgency and roll up descendants", () => {
  const input = [agent("a", null), agent("c", "a", "needs_you"), agent("b", null, "stopped"), agent("d", null, "idle", "s2")];
  const tree = buildTree([{ id: "empty", name: "Empty" }, { id: "s2", name: "Two" }, { id: "s1", name: "One", active: true }], input);
  assert.deepEqual(tree.spaces.map((s) => s.space.id), ["s1", "s2", "empty"]);
  assert.deepEqual(tree.spaces[0].children.map((n) => n.row.address), ["b", "a"]);
  assert.equal(tree.spaces[0].rollup, "needs_you");
  assert.equal(tree.spaces[0].children[1].rollup, "needs_you");
  assert.equal(tree.flat.find((x) => x.row?.address === "c").connector, "    └── ");
});

test("buildTree resolves parent and space across intermediate non-agent shells directly", () => {
  const input = [
    agent("a", null, "working", "s1", 0),
    { address: "c", title: "c", group: "needs_you", live: { address: "c", parent: "sh2" } },
  ];
  const terminals = [
    { address: "sh1", parent: "a", state: "live", program: { key: "shell", name: "zsh", agent: false } },
    { address: "sh2", parent: "sh1", state: "finished", program: { key: "shell", name: "sh", agent: false } },
  ];
  const tree = buildTree([{ id: "s1", name: "One", active: true }], input, terminals);
  assert.equal(tree.spaces.length, 1);
  assert.equal(tree.spaces[0].space.id, "s1");
  assert.equal(tree.spaces[0].rollup, "needs_you");
  assert.equal(tree.spaces[0].children[0].rollup, "needs_you");
  assert.deepEqual(tree.flat.map((x) => x.type === "space" ? x.space.id : `${x.depth}:${x.row.address}`), [
    "s1",
    "1:a",
    "2:c",
  ]);
});

test("cycles through non-agent shells terminate safely and retain all agents", () => {
  const terminals = [
    { address: "sh1", parent: "a", state: "live", program: { key: "shell", name: "zsh", agent: false } },
    { address: "sh2", parent: "b", state: "live", program: { key: "shell", name: "zsh", agent: false } },
    { address: "a", parent: "sh2", space: "s1", state: "live", program: { agent: true } },
    { address: "b", parent: "sh1", space: "s1", state: "live", program: { agent: true } },
    { address: "sh3", parent: "c", state: "live", program: { key: "shell", name: "zsh", agent: false } },
    { address: "c", parent: "sh3", space: "s1", state: "live", program: { agent: true } },
  ];
  const result = rows([], null, null, 0, terminals);
  const flat = buildTree([{ id: "s1", name: "One" }], result, terminals).flat;
  assert.deepEqual(flat.slice(1).map((x) => x.row.address).sort(), ["a", "b", "c"]);
  assert.deepEqual(flat.slice(1).map((x) => x.depth), [1, 1, 1]);
});

test("drawer and tree view report identical NEEDS YOU counts for 3-generation hierarchies", () => {
  const space = [{ id: "s1", name: "One", active: true }];
  const direct = rows(
    [{ address: "t1w", status: "blocked", app: "claude-code", space: "s1", space_name: "One", tab_index: 0 }],
    null,
    null,
    0,
    [
      { address: "t1x", parent: "t1w", status: "blocked", state: "live", program: { key: "claude", name: "Claude Code", agent: true } },
      { address: "t1y", parent: "t1x", status: "blocked", state: "live", program: { key: "claude", name: "Claude Code", agent: true } },
    ],
  );
  const directTreeAgents = buildTree(space, direct).flat.filter((x) => x.type === "agent").map((x) => x.row);
  assert.equal(needsYouCount(direct), 3);
  assert.equal(counts(directTreeAgents).needs_you, 3);

  const shellTerms = [
    { address: "sh", parent: "t1w", state: "live", program: { key: "shell", name: "zsh", agent: false } },
    { address: "t1x", parent: "sh", status: "blocked", state: "live", program: { key: "claude", name: "Claude Code", agent: true } },
    { address: "t1y", parent: "t1x", status: "blocked", state: "live", program: { key: "claude", name: "Claude Code", agent: true } },
  ];
  const viaShell = rows(
    [{ address: "t1w", status: "blocked", app: "claude-code", space: "s1", space_name: "One", tab_index: 0 }],
    null,
    null,
    0,
    shellTerms,
  );
  const shellTreeAgents = buildTree(space, viaShell, shellTerms).flat.filter((x) => x.type === "agent").map((x) => x.row);
  assert.equal(needsYouCount(viaShell), 3);
  assert.equal(counts(shellTreeAgents).needs_you, 3);
});
