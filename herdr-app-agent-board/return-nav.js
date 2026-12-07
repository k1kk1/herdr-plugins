// Pure helpers for tracking the caller's original work location before jumping
// to an agent (especially NEEDS YOU) and navigating back or cycling to the next
// agent needing attention. Tested directly under Node without Herdr globals.

export const RETURN_ORIGIN_KEY = "agent-board.return-origin";

function cleanStr(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Normalize a stored/captured origin object, returning null if nothing is identifiable. */
export function normalizeOrigin(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const space = cleanStr(raw.space);
  const tab = cleanStr(raw.tab);
  const pane = cleanStr(raw.pane);
  const terminal = cleanStr(raw.terminal);
  const label = cleanStr(raw.label);
  if (!space && !tab && !pane) return null;
  return {
    space,
    tab,
    pane,
    ...(terminal ? { terminal } : {}),
    ...(label ? { label } : {}),
  };
}

/** True when two origin snapshots represent the same normalized state. */
export function originsEqual(a, b) {
  const na = normalizeOrigin(a);
  const nb = normalizeOrigin(b);
  if (!na && !nb) return true;
  if (!na || !nb) return false;
  return (
    na.space === nb.space &&
    na.tab === nb.tab &&
    na.pane === nb.pane &&
    (na.terminal ?? null) === (nb.terminal ?? null) &&
    (na.label ?? null) === (nb.label ?? null)
  );
}

/** Merge missing focus fields from a captured fallback origin (e.g. overlay opener). */
export function mergeOriginFallback(focusedInfo, fallbackOrigin) {
  if (!focusedInfo) return fallbackOrigin ?? null;
  if (!fallbackOrigin) return focusedInfo;
  const sameSpace = !focusedInfo.space || !fallbackOrigin.space || focusedInfo.space === fallbackOrigin.space;
  return {
    ...focusedInfo,
    space: focusedInfo.space ?? fallbackOrigin.space ?? null,
    tab: focusedInfo.tab ?? (sameSpace ? fallbackOrigin.tab ?? null : null),
    pane: focusedInfo.pane ?? (sameSpace ? fallbackOrigin.pane ?? null : null),
    terminal: focusedInfo.terminal ?? (sameSpace ? fallbackOrigin.terminal ?? null : null),
  };
}

/** Capture the current space/tab/pane/terminal and readable label before jumping. */
export function captureReturnOrigin(focusedInfo, spaceList = [], paneList = []) {
  const spaces = Array.isArray(spaceList) ? spaceList : [];
  const panes = Array.isArray(paneList) ? paneList : [];
  const space = focusedInfo?.space || spaces.find((s) => s.active)?.id || null;
  const spaceObj = space ? spaces.find((s) => s.id === space) ?? null : null;
  const tab = focusedInfo?.tab || spaceObj?.tabs?.find((t) => t.active)?.id || null;
  const pane = focusedInfo?.pane || panes.find((p) => p.focused && (!tab || p.tab === tab))?.pane || null;
  const paneObj = pane ? panes.find((p) => p.pane === pane) ?? null : null;
  const terminal = focusedInfo?.terminal || paneObj?.terminal || null;
  const tabObj = tab ? spaceObj?.tabs?.find((t) => t.id === tab) ?? null : null;
  const tabName = tabObj?.name
    ? (/^\d+$/.test(tabObj.name) ? `tab ${tabObj.name}` : tabObj.name)
    : null;
  const label = [spaceObj?.name || null, tabName, paneObj?.name || null].filter(Boolean).join(" / ") || null;
  return normalizeOrigin({ space, tab, pane, terminal, label });
}

/** True when `targetRow` corresponds to the recorded `origin` location. */
export function targetMatchesOrigin(origin, targetRow) {
  if (!origin || !targetRow) return false;
  if (origin.terminal && targetRow.address) return origin.terminal === targetRow.address;
  if (origin.pane && targetRow.live?.pane) return origin.pane === targetRow.live.pane;
  return false;
}

/**
 * Determine the next `return-origin` value when jumping to `targetRow`.
 * Preserves the initial origin across consecutive jumps unless jumping back to it.
 */
export function recordOriginBeforeJump(existingOrigin, focusedInfo, targetRow, { spaceList = [], paneList = [] } = {}) {
  const existing = normalizeOrigin(existingOrigin);
  if (existing) {
    if (targetMatchesOrigin(existing, targetRow)) return null;
    return existing;
  }
  const candidate = captureReturnOrigin(focusedInfo, spaceList, paneList);
  if (!candidate) return null;
  if (targetMatchesOrigin(candidate, targetRow)) return null;
  return candidate;
}

/** True when `row` is currently focused according to `currentFocus`. */
export function isRowFocused(row, currentFocus) {
  if (!row || !currentFocus) return false;
  if (currentFocus.terminal && row.address) return currentFocus.terminal === row.address;
  if (currentFocus.pane && row.live?.pane) return currentFocus.pane === row.live.pane;
  return false;
}

/** Pick the next `needs_you` row after `currentFocus`, wrapping around, or null if none remain. */
export function pickNextNeedsYou(allRows, currentFocus = null) {
  const waiting = (allRows ?? []).filter((r) => r?.group === "needs_you");
  if (!waiting.length) return null;
  const idx = waiting.findIndex((r) => isRowFocused(r, currentFocus));
  if (idx >= 0) {
    const ordered = [...waiting.slice(idx + 1), ...waiting.slice(0, idx)];
    return ordered.find((r) => !isRowFocused(r, currentFocus)) ?? null;
  }
  if (currentFocus?.space) {
    const sameSpace = waiting.find((r) => r.live?.space === currentFocus.space);
    if (sameSpace) return sameSpace;
  }
  return waiting[0];
}

/**
 * Plan the Herdr commands needed to return to `rawOrigin`, gracefully falling back
 * from pane -> tab -> space if earlier targets were closed.
 */
export function planReturnNavigation(rawOrigin, spaceList = [], paneList = []) {
  const origin = normalizeOrigin(rawOrigin);
  if (!origin) {
    return { ok: false, level: "none", commands: [], message: "元の作業場所が記録されていません" };
  }
  const spaces = Array.isArray(spaceList) ? spaceList : [];
  const panes = Array.isArray(paneList) ? paneList : [];

  const findTabLocation = (tabId) => {
    for (const space of spaces) {
      const tab = (space.tabs ?? []).find((t) => t.id === tabId);
      if (tab) return { space, tab };
    }
    return null;
  };

  const paneObj = origin.pane ? panes.find((p) => p.pane === origin.pane) ?? null : null;
  if (paneObj) {
    const loc = paneObj.tab ? findTabLocation(paneObj.tab) : null;
    const targetSpace = loc?.space ?? (origin.space ? spaces.find((s) => s.id === origin.space) ?? null : null);
    const commands = [];
    if (targetSpace && !targetSpace.active) commands.push({ name: "space.select", args: { id: targetSpace.id } });
    if (loc?.tab && !loc.tab.active) commands.push({ name: "tab.select", args: { id: loc.tab.id } });
    commands.push({ name: "pane.focus", args: { pane: paneObj.pane } });
    return { ok: true, level: "pane", commands, message: null };
  }

  const tabLoc = origin.tab ? findTabLocation(origin.tab) : null;
  if (tabLoc) {
    const commands = [];
    if (!tabLoc.space.active) commands.push({ name: "space.select", args: { id: tabLoc.space.id } });
    commands.push({ name: "tab.select", args: { id: tabLoc.tab.id } });
    const message = origin.pane ? "元の Pane が閉じているためタブへ戻りました" : null;
    return { ok: true, level: "tab", commands, message };
  }

  const spaceObj = origin.space ? spaces.find((s) => s.id === origin.space) ?? null : null;
  if (spaceObj) {
    const message = (origin.pane || origin.tab) ? "元のタブが閉じているためスペースへ戻りました" : null;
    return {
      ok: true,
      level: "space",
      commands: [{ name: "space.select", args: { id: spaceObj.id } }],
      message,
    };
  }

  return { ok: false, level: "none", commands: [], message: "元の作業場所が見つかりませんでした（閉じられています）" };
}
