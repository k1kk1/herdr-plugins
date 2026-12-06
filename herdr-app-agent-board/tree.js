// A cycle-safe projection of the board into spaces and agent trees.
import { URGENCY } from "./spaces.js";

const rank = (group) => { const i = URGENCY.indexOf(group); return i < 0 ? URGENCY.length : i; };
const compare = (a, b) => rank(a.row.group) - rank(b.row.group) ||
  (a.row.live?.tab_index ?? 0) - (b.row.live?.tab_index ?? 0) || a.row.address.localeCompare(b.row.address);

export function buildTree(spaceList, rowList) {
  const spaces = spaceList.map((space, index) => ({ space, index, children: [] }));
  const bySpace = new Map(spaces.map((s) => [s.space.id, s]));
  for (const row of rowList) {
    const id = row.live?.space;
    if (!bySpace.has(id)) {
      const s = { space: { id, name: row.live?.space_name ?? "不明なスペース" }, index: spaces.length, children: [] };
      spaces.push(s); bySpace.set(id, s);
    }
  }
  const nodes = new Map(rowList.map((row) => [row.address, { row, children: [] }]));
  for (const node of nodes.values()) {
    let parent = nodes.get(node.row.live?.parent);
    if (parent?.row.live?.space !== node.row.live?.space) parent = null;
    // Reject all links that lead into a cycle, so every node remains reachable.
    const seen = new Set([node.row.address]);
    let cursor = parent;
    while (cursor) {
      if (seen.has(cursor.row.address)) { parent = null; break; }
      seen.add(cursor.row.address);
      const next = nodes.get(cursor.row.live?.parent);
      cursor = next?.row.live?.space === node.row.live?.space ? next : null;
    }
    (parent ? parent.children : bySpace.get(node.row.live?.space).children).push(node);
  }
  function prepare(node) {
    node.children.sort(compare);
    for (const child of node.children) prepare(child);
    node.rollup = [node.row.group, ...node.children.map((c) => c.rollup)].sort((a, b) => rank(a) - rank(b))[0];
  }
  for (const s of spaces) {
    s.children.sort(compare);
    for (const node of s.children) prepare(node);
    s.rollup = s.children.map((n) => n.rollup).sort((a, b) => rank(a) - rank(b))[0] ?? null;
  }
  spaces.sort((a, b) => Number(Boolean(b.space.active)) - Number(Boolean(a.space.active)) ||
    Number(Boolean(b.children.length)) - Number(Boolean(a.children.length)) || rank(a.rollup) - rank(b.rollup) || a.index - b.index);
  const flat = [];
  function flatten(nodes, prefix, depth) {
    nodes.forEach((node, i) => {
      const last = i === nodes.length - 1;
      flat.push({ type: "agent", row: node.row, depth, connector: prefix + (last ? "└── " : "├── "), rollup: node.rollup });
      flatten(node.children, prefix + (last ? "    " : "│   "), depth + 1);
    });
  }
  for (const s of spaces) {
    flat.push({ type: "space", space: s.space, depth: 0, connector: "", rollup: s.rollup });
    flatten(s.children, "", 1);
  }
  return { spaces, flat };
}
