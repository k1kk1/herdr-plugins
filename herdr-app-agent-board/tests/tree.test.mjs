import test from "node:test";
import assert from "node:assert/strict";
import { rows } from "../model.js";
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
