// A cycle-safe projection of the board into spaces and agent trees.
import { URGENCY } from "./spaces.js";

const rank = (group) => { const i = URGENCY.indexOf(group); return i < 0 ? URGENCY.length : i; };
const compare = (a, b) => rank(a.row.group) - rank(b.row.group) ||
  (a.row.live?.tab_index ?? 0) - (b.row.live?.tab_index ?? 0) || a.row.address.localeCompare(b.row.address);

export function buildTree(spaceList, rowList, terminalList = []) {
  const terminalByAddress = new Map((terminalList ?? []).map((t) => [t.address, t]));
  const rowByAddress = new Map(rowList.map((row) => [row.address, row]));

  function spaceOf(row) {
    if (row.live?.space != null) return { id: row.live.space, name: row.live?.space_name };
    const seen = new Set([row.address]);
    let cur = row.live?.parent ?? terminalByAddress.get(row.address)?.parent;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const ancestorRow = rowByAddress.get(cur);
      if (ancestorRow?.live?.space != null) {
        return { id: ancestorRow.live.space, name: ancestorRow.live?.space_name };
      }
      const ancestorTerm = terminalByAddress.get(cur);
      if (ancestorTerm?.space != null) {
        return { id: ancestorTerm.space, name: ancestorTerm.space_name };
      }
      cur = ancestorRow?.live?.parent ?? ancestorTerm?.parent;
    }
    return { id: row.live?.space, name: row.live?.space_name };
  }

  const rowSpaces = new Map(rowList.map((row) => [row.address, spaceOf(row)]));
  const spaces = spaceList.map((space, index) => ({ space, index, children: [] }));
  const bySpace = new Map(spaces.map((s) => [s.space.id, s]));
  for (const row of rowList) {
    const rowSpace = rowSpaces.get(row.address);
    const id = rowSpace?.id;
    if (!bySpace.has(id)) {
      const s = { space: { id, name: rowSpace?.name ?? "不明なスペース" }, index: spaces.length, children: [] };
      spaces.push(s); bySpace.set(id, s);
    }
  }
  const nodes = new Map(rowList.map((row) => [row.address, { row, children: [] }]));
  function parentNodeOf(row) {
    const mySpace = rowSpaces.get(row.address)?.id;
    const seen = new Set([row.address]);
    let cur = row.live?.parent ?? terminalByAddress.get(row.address)?.parent;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const candidate = nodes.get(cur);
      if (candidate) {
        return rowSpaces.get(candidate.row.address)?.id === mySpace ? candidate : null;
      }
      cur = terminalByAddress.get(cur)?.parent;
    }
    return null;
  }
  for (const node of nodes.values()) {
    let parent = parentNodeOf(node.row);
    // Reject all links that lead into a cycle, so every node remains reachable.
    const seen = new Set([node.row.address]);
    let cursor = parent;
    while (cursor) {
      if (seen.has(cursor.row.address)) { parent = null; break; }
      seen.add(cursor.row.address);
      cursor = parentNodeOf(cursor.row);
    }
    (parent ? parent.children : bySpace.get(rowSpaces.get(node.row.address)?.id).children).push(node);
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
