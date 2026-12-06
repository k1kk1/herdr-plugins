// The board by space: what each of Herdr's spaces holds, summed from the same
// rows the agent view shows. Mechanical counts only; nothing is inferred.

import { ago } from "./model.js";

/** Most urgent first, as the board classifies (a space takes its most urgent agent's color). */
export const URGENCY = ["needs_you", "stopped", "waiting_on_others", "working", "done", "idle", "blocked", "other"];

/** Which counts a space card lists, in this order, when they are not zero. */
export const SHOWN = ["needs_you", "stopped", "waiting_on_others", "working", "done", "idle"];

const MINUTES = 30;

/**
 * One summary per space, in Herdr's order. `rows` are the board rows
 * (`model.rows`), each with its live agent in `row.live`.
 */
export function summaries(spaceList, rowList, now) {
  const rows = spaceList.map((s, originalIndex) => {
    const mine = rowList.filter((r) => r.live?.space === s.id);
    const counts = Object.fromEntries(URGENCY.map((g) => [g, 0]));
    for (const r of mine) counts[r.group] += 1;
    const group = URGENCY.find((g) => counts[g] > 0) ?? null;

    // The longest wait among the agents that need you, from when Herdr saw them stop.
    const waits = mine.filter((r) => r.group === "needs_you" && r.live?.since).map((r) => now - r.live.since);
    const longestWait = waits.length ? ago(Math.max(...waits) / 1000) : null;

    // The newest reply in the space, from the agents' timelines.
    let last = null;
    for (const r of mine) {
      for (const e of r.timeline ?? []) {
        if (e.kind === "reply" && e.text && (!last || e.at > last.at)) last = { at: e.at, clock: e.clock, text: e.text, address: r.address };
      }
    }

    const activity = new Array(MINUTES).fill(0);
    for (const r of mine) (r.activity ?? []).forEach((n, i) => { if (i < MINUTES) activity[i] += n; });
    const stalled = mine.filter((r) => r.stalled_minutes != null).length;

    return {
      id: s.id,
      name: s.name,
      folder: s.folder,
      branch: s.branch,
      machine: s.machine,
      active: s.active,
      agents: mine.length,
      counts,
      group,
      longestWait,
      last,
      activity,
      stalled,
      originalIndex,
    };
  });
  return rows.sort((a, b) => {
    if (!a.agents !== !b.agents) return a.agents ? -1 : 1;
    const urgency = (group) => group == null ? URGENCY.length : URGENCY.indexOf(group);
    return urgency(a.group) - urgency(b.group) || a.originalIndex - b.originalIndex;
  }).map(({ originalIndex, ...s }) => s);
}

/** Prefer the active occupied space, then the most urgent occupied space. */
export function initialSpaceIndex(spaceRows) {
  const active = spaceRows.findIndex((s) => s.active && s.agents > 0);
  if (active >= 0) return active;
  const occupied = spaceRows.findIndex((s) => s.agents > 0);
  if (occupied >= 0) return occupied;
  return Math.max(0, spaceRows.findIndex((s) => s.active));
}

/** `3 files changed, 10 insertions(+), 2 deletions(-)` → numbers; no output means a clean tree. */
export function parseShortstat(text) {
  const t = (text ?? "").trim();
  const num = (re) => Number((t.match(re) ?? [])[1] ?? 0);
  const stat = {
    files: num(/(\d+) files? changed/),
    added: num(/(\d+) insertions?\(\+\)/),
    removed: num(/(\d+) deletions?\(-\)/),
  };
  return stat.files || stat.added || stat.removed ? stat : null;
}

/** `~/src/app` for a folder under home. */
export function shortFolder(folder, homeDir) {
  if (!folder) return "";
  if (homeDir && (folder === homeDir || folder.startsWith(homeDir + "/"))) return "~" + folder.slice(homeDir.length);
  return folder;
}
