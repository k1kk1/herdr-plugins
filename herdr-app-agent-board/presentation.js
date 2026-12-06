// Small display decisions shared by the board and its floating drawer.

export const REASON_GROUPS = ["needs_you", "stopped", "waiting_on_others"];

export function showsReason(row) {
  return REASON_GROUPS.includes(row?.group);
}

export function needsYouCount(rows) {
  return (rows ?? []).filter((row) => row.group === "needs_you").length;
}

export function latestTool(timeline) {
  return [...(timeline ?? [])].reverse().find((event) => event.kind === "tool")?.text ?? null;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace absolute home paths in a tool summary and hide a leading cd wrapper. */
export function shortTool(text, homeDir) {
  if (!text) return "";
  const colon = text.indexOf(":");
  const tool = colon > 0 ? text.slice(0, colon).trim() : "";
  let command = tool ? text.slice(colon + 1).trim() : text.trim();
  if (homeDir) {
    const home = new RegExp(`${escapeRegExp(homeDir)}(?=\\/|$|[\\s"'\\x60;,)}])`, "g");
    command = command.replace(home, "~");
  }
  for (let i = 0; i < 3; i++) {
    const prefix = command.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&]+))\s*(?:&&|;)\s*/);
    if (!prefix) break;
    command = command.slice(prefix[0].length).trim();
  }
  return tool ? `${tool}${command ? `: ${command}` : ""}` : command;
}

/** Remove common Markdown markers while keeping their text readable. */
export function plainMarkdown(text) {
  return (text ?? "")
    .replace(/\r/g, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}(?:[-+*]|\d+[.)])\s+/gm, "")
    .replace(/```[^\n]*\n?/g, "")
    .replace(/(`+)([^`]*?)\1/g, "$2")
    .replace(/\*\*(.*?)\*\*/gs, "$1")
    .replace(/__(.*?)__/gs, "$1")
    .replace(/\*(.*?)\*/gs, "$1")
    .replace(/(?<!\w)_(.*?)_(?!\w)/gs, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");
}

export function secondLine(row, homeDir = "") {
  if (showsReason(row)) return { kind: "reason", text: row.reason ?? "—" };
  if (row.group === "working") {
    const tool = latestTool(row.timeline);
    if (tool) return { kind: "tool", text: shortTool(tool, homeDir) };
  }
  if (row.progress != null) return { kind: "plan", progress: row.progress };
  const said = (row.last_reply ?? "").split("\n").map((line) => line.trim()).find(Boolean);
  return { kind: "reply", text: said ? plainMarkdown(said) : row.unreadable ?? "—" };
}

export function turnReply(turn) {
  return turn.done ? turn.reply ?? "—" : "作業中";
}

export function timelineNewestFirst(timeline) {
  return [...(timeline ?? [])].reverse();
}

export function agentCount(count) {
  return `${count} エージェント`;
}

export function detailMeta(row, groupLabel) {
  return [groupLabel, row.place, row.address, row.elapsed ?? "—"].filter(Boolean).join(" · ");
}

const CHILD_LABEL = {
  needs_you: "要対応",
  stopped: "停止",
  waiting_on_others: "待ち",
  working: "作業中",
  blocked: "停止",
  done: "完了",
  idle: "待機",
  other: "状態不明",
};

export function childStatusSummary(children) {
  const counts = new Map();
  for (const child of children ?? []) counts.set(child.group, (counts.get(child.group) ?? 0) + 1);
  return [...counts.entries()].map(([group, count]) => `${CHILD_LABEL[group] ?? group} ${count}`).join("・");
}

export function childCardLabel(children) {
  return children?.length ? `子 ${children.length}（${childStatusSummary(children)}）` : "";
}
