// What the board shows, without drawing it: Herdr's live agents() joined with
// the `herdr-agent-board feed` rows by terminal address. The Rust feed is the
// only classifier; while its row lags behind the live status, the row falls
// back to the live status alone until the next feed arrives.

export const ORDER = ["needs_you", "waiting_on_others", "stopped", "working", "blocked", "done", "idle", "other"];

export const LABEL = {
  needs_you: "NEEDS YOU",
  waiting_on_others: "WAITING ON OTHERS",
  stopped: "STOPPED",
  working: "WORKING",
  blocked: "BLOCKED",
  done: "DONE",
  idle: "IDLE",
  other: "OTHER",
};

/** Group colors from the theme, as the terminal board uses them. */
export function groupColor(t, group) {
  switch (group) {
    case "needs_you": return t.blocked ?? t.ansi3;
    case "waiting_on_others": return t.ansi4;
    case "stopped": return t.ansi1;
    case "working": return t.working ?? t.ansi2;
    case "blocked": return t.blocked ?? t.ansi3;
    case "done": return t.done ?? t.ansi6;
    default: return t.idle ?? t.dim;
  }
}

/** The status glyph; working spins natively (see main.js). */
export function glyph(group) {
  switch (group) {
    case "needs_you": return "●";
    case "waiting_on_others": return "◔";
    case "stopped": return "■";
    case "working": return "◐";
    case "blocked": return "▲";
    case "done": return "✓";
    default: return "○";
  }
}

/** `950`, `12.3k`, `4.1M`, as the Rust side writes them. */
export function tokens(n) {
  if (n == null) return "—";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** `42s`, `5m`, `3h12m`, `2d4h`. */
export function ago(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
}

/** The reason shown for NEEDS YOU when nothing was declared (board.rs UNDECLARED). */
export const UNDECLARED = "—（宣言なし）";

// Only for the moment before the next feed: with no declaration known, a
// blocked agent is waiting on you, as board.rs classifies it.
function ofStatus(status) {
  if (status === "blocked") return "needs_you";
  return ["working", "done", "idle"].includes(status) ? status : "other";
}

const reasonOf = (status) => (status === "blocked" ? UNDECLARED : "—");

function appKind(app, program) {
  const value = `${app ?? ""} ${program?.key ?? ""} ${program?.name ?? ""}`.toLowerCase();
  if (value.includes("claude")) return "claude";
  if (value.includes("codex")) return "codex";
  return null;
}

function approvalWait(terminal) {
  const report = terminal?.report && typeof terminal.report === "object"
    ? terminal.report
    : terminal?.status && typeof terminal.status === "object" ? terminal.status : null;
  return ["permission", "approval"].includes(report?.kind);
}

/** A row from the live agent alone: no transcript, no declaration. */
function liveOnly(a, now, why) {
  return {
    address: a.address,
    group: ofStatus(a.status),
    state: a.status,
    kind: a.app === "claude-code" ? "claude" : a.app === "codex" ? "codex" : null,
    title: a.title || a.pane_name || a.program?.name || a.address,
    elapsed: a.since ? ago((now - a.since) / 1000) : null,
    tokens: null,
    tokens_label: null,
    progress: null,
    declaration: null,
    reason: reasonOf(a.status),
    stalled_minutes: null,
    unreadable: why,
    session: null,
    activity: new Array(30).fill(0),
    usage: null,
    plan: [],
    turns: { count: 0, skipped: 0, items: [] },
    timeline: [],
    last_reply: null,
  };
}

/**
 * Board rows in display order. `feed` is the parsed feed or null; `error` is
 * why it is missing. Every live agent gets a row, plus live child agents
 * exposed by terminals(); feed rows for terminals this window doesn't show
 * are left out.
 */
export function rows(live, feed, error, now, terminalList = []) {
  return boardRows(live, feed, error, now, terminalList);
}

/** Include child agents from terminals(), including children before their first status report. */
export function boardRows(live, feed, error, now, terminalList = []) {
  const byAddress = new Map((feed?.agents ?? []).map((r) => [r.address, r]));
  const liveByAddress = new Map(live.map((a) => [a.address, a]));
  const terminalByAddress = new Map(terminalList.map((t) => [t.address, t]));
  // Resolve the entire terminal ancestry, including children listed before parents.
  // A missing or cyclic parent leaves the child's own location intact.
  const candidates = new Map(terminalList.filter((t) => t.address && t.parent &&
    (t.program?.agent === true || Boolean(t.report)) && (!t.state || t.state === "live") &&
    !liveByAddress.has(t.address)).map((t) => [t.address, t]));
  const resolved = new Map(liveByAddress);
  function resolve(address, visiting = new Set()) {
    if (resolved.has(address)) return resolved.get(address);
    const t = candidates.get(address);
    if (!t || visiting.has(address)) return null;
    visiting.add(address);
    const parentAgent = resolve(t.parent, visiting);
    visiting.delete(address);
    const reportState = typeof t.report === "string" ? t.report : t.report?.state ?? t.report?.status;
    const feedState = byAddress.get(address)?.state;
    const status = [reportState, t.status, feedState].find((v) => ["working", "blocked", "done", "idle"].includes(v)) ?? "unknown";
    const kind = appKind(t.app ?? t.report?.app, t.program);
    const agent = {
      address, parent: t.parent,
      space: t.space ?? parentAgent?.space, space_name: t.space_name ?? parentAgent?.space_name,
      tab: t.tab ?? parentAgent?.tab, tab_index: t.tab_index ?? parentAgent?.tab_index,
      tab_name: t.tab_name ?? parentAgent?.tab_name, status,
      app: kind === "claude" ? "claude-code" : kind, program: t.program ?? null,
      title: t.title || t.name || t.program?.name || address, pane_name: t.name ?? null,
      since: t.since ?? null, childWaiting: status === "unknown", approvalWaiting: approvalWait(t),
    };
    resolved.set(address, agent);
    return agent;
  }
  const children = [...candidates.keys()].map((address) => resolve(address));
  const allLive = [...live, ...children];
  const out = allLive.map((raw) => {
    const terminal = terminalByAddress.get(raw.address);
    const a = {
      ...raw,
      ...(raw.parent === undefined && terminal?.parent ? { parent: terminal.parent } : {}),
      approvalWaiting: raw.approvalWaiting ?? approvalWait(terminal),
    };
    const r = byAddress.get(a.address);
    const why = r ? null : feed ? "feed にこの Agent が無い（herdr-core の別マシンか、まだ読んでいない）" : error ?? "読み込み中…";
    let row;
    if (r && r.state === a.status) row = { ...r };
    // Keep what the transcript says; only the grouping waits for the next feed.
    else if (r) row = { ...r, group: ofStatus(a.status), state: a.status, declaration: null, reason: reasonOf(a.status), stalled_minutes: null };
    else row = liveOnly(a, now, why);
    if (a.childWaiting) {
      row.group = "waiting_on_others";
      row.state = "unknown";
      row.declaration = null;
      row.reason = "状態報告待ち";
      row.stalled_minutes = null;
    }
    if (a.parent && a.approvalWaiting && row.group === "needs_you" && !row.declaration) row.reason = "承認待ち";
    row.live = a;
    row.place = [a.space_name, /^\d+$/.test(a.tab_name ?? "") ? `tab ${a.tab_name}` : a.tab_name].filter(Boolean).join(" / ");
    return row;
  });
  for (const row of out) {
    row.children = out
      .filter((child) => child.live?.parent === row.address)
      .map((child) => ({ address: child.address, title: child.title, group: child.group, state: child.state }));
  }
  const rank = (g) => ORDER.indexOf(g);
  out.sort((x, y) =>
    rank(x.group) - rank(y.group) ||
    (x.live.space_name ?? "").localeCompare(y.live.space_name ?? "") ||
    (x.live.tab_index ?? 0) - (y.live.tab_index ?? 0) ||
    x.address.localeCompare(y.address));
  return out;
}

/** Group counts in display order. */
export function counts(list) {
  const n = Object.fromEntries(ORDER.map((g) => [g, 0]));
  for (const r of list) n[r.group] += 1;
  return n;
}

/** Ribbon cell widths: every occupied group gets one cell when it fits, the rest proportionally. */
export function ribbon(countsByGroup, width) {
  const c = ORDER.map((g) => countsByGroup[g]);
  const total = c.reduce((a, b) => a + b, 0);
  const occupied = c.filter((n) => n > 0).length;
  const sizes = new Array(c.length).fill(0);
  if (!total || !width) return sizes;
  const reserve = occupied <= width ? 1 : 0;
  const remaining = width - reserve * occupied;
  let assigned = 0;
  const rest = [];
  c.forEach((n, i) => {
    if (!n) return;
    const p = n * remaining;
    sizes[i] = reserve + Math.floor(p / total);
    assigned += sizes[i];
    rest.push([p % total, i]);
  });
  rest.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; assigned < width && k < rest.length; k++, assigned++) sizes[rest[k][1]] += 1;
  return sizes;
}
