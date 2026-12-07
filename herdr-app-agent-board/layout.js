// Pure host-mode, pane-identity, responsive-layout, and key-routing helpers
// for Agent Board. Tested directly under Node without Herdr/GPUI runtime globals.

export const SPLIT_WIDTH = 900;

/** Determine which host surface this view instance is running in. */
export function hostKind(givenProps) {
  if (givenProps?.view === "drawer") return "drawer";
  if (givenProps?.overlay) return "overlay";
  return "pane";
}

/** True when a PaneInfo entry represents a mod pane rather than a terminal pane. */
export function isModPane(pane) {
  return Boolean(pane && pane.terminal === null && pane.mod);
}

/** True when a mod pane looks like an Agent Board instance. */
export function isAgentBoardModPane(pane) {
  return isModPane(pane) && (pane.title === "Agent Board" || String(pane.mod).includes("agent-board"));
}

/** No host-provided, per-instance pane identity is available to this view.
 * Caller props and focus can refer to a different Board, so never infer identity.
 */
export function findSelfPane() {
  return null;
}

/**
 * Pick the sibling pane in the same tab to return focus to on Esc in split-pane mode.
 * Prefers the most recently focused other pane, then a terminal pane, then any sibling.
 */
export function findSiblingPane(paneList = [], selfPane = null, lastOtherPaneId = null) {
  if (!selfPane) return null;
  const siblings = (paneList ?? []).filter((p) => p.tab === selfPane.tab && p.pane !== selfPane.pane);
  if (!siblings.length) return null;
  if (lastOtherPaneId) {
    const recent = siblings.find((p) => p.pane === lastOtherPaneId);
    if (recent) return recent;
  }
  return siblings.find((p) => p.terminal != null) ?? siblings[0];
}

/**
 * Capture an immutable initial caller context snapshot for Esc return and future
 * scope-detection extensions without enabling scope filtering now.
 */
export function captureOriginContext(host, givenProps, focusedInfo, paneList = [], spaceList = [], selfPaneId = null) {
  const list = paneList ?? [];
  const spaces = spaceList ?? [];

  if (host === "overlay") {
    const focusedPane = focusedInfo?.pane ? list.find((p) => p.pane === focusedInfo.pane) ?? null : null;
    return {
      host,
      space: focusedInfo?.space ?? spaces.find((s) => s.active)?.id ?? null,
      tab: focusedInfo?.tab ?? focusedPane?.tab ?? null,
      pane: focusedInfo?.pane ?? null,
      terminal: focusedInfo?.terminal ?? focusedPane?.terminal ?? null,
      selfPane: null,
    };
  }

  if (host === "pane") {
    return { host, space: focusedInfo?.space ?? spaces.find((s) => s.active)?.id ?? null,
      tab: focusedInfo?.tab ?? null, pane: null, terminal: null, selfPane: null };
  }

  return {
    host,
    space: focusedInfo?.space ?? null,
    tab: focusedInfo?.tab ?? null,
    pane: null,
    terminal: null,
    selfPane: null,
  };
}

/** Decide whether a freshly initialized view should call handle.focus() right away. */
export function shouldAutoFocusOnInit(host, paneList = [], focusedInfo = null, propsObj = null, selfPaneId = null) {
  if (host === "drawer") return false;
  if (host === "overlay") return true;
  // An unidentified pane must not steal focus from any other pane.
  return false;
}

/** Compute responsive layout flags and widths from measured logical px width and host mode. */
export function layoutMetrics(width, host, config) {
  const measured = typeof width === "number" && width > 0;
  const split = measured ? width >= SPLIT_WIDTH : host === "overlay";
  const effectiveWidth = measured ? width : (split ? 1100 : 480);
  const listWidth = split ? Math.max(380, Math.floor(effectiveWidth * 0.45)) : effectiveWidth;
  const detailWidth = split ? Math.max(320, effectiveWidth - listWidth - 1) : effectiveWidth;

  const headerMode = measured
    ? (width >= 700 ? "full" : width >= 440 ? "compact" : "tight")
    : (host === "overlay" ? "full" : "compact");
  const modeBarTight = measured && width < 440;
  const footerCompact = measured ? width < 560 : host === "pane";
  const spaceCompact = measured ? width < 600 : host === "pane";
  const spaceSparkline = measured
    ? (width >= 600 ? 30 : width >= 460 ? 12 : 0)
    : (host === "overlay" ? 30 : 0);

  return {
    measured,
    split,
    listWidth,
    detailWidth,
    headerMode,
    modeBarTight,
    footerCompact,
    spaceCompact,
    spaceSparkline,
    card: {
      tight: listWidth < 360,
      sparkline: Boolean(config?.card?.sparkline) && listWidth >= 460,
      elapsed: Boolean(config?.card?.elapsed) && listWidth >= 280,
      tokens: Boolean(config?.card?.tokens) && listWidth >= 380,
      gaugeWidth: listWidth < 340 ? 72 : listWidth < 440 ? 104 : 160,
      shortChildren: listWidth < 430,
    },
    tree: {
      showAddress: listWidth >= 340,
      compactRollup: listWidth < 440,
    },
    detail: {
      wideMeters: detailWidth >= 560,
      planGaugeWidth: detailWidth < 360 ? 110 : detailWidth < 460 ? 150 : 220,
      activityBarWidth: detailWidth < 320 ? 4 : 6,
      activityBarMinActive: detailWidth < 320 ? 4 : 6,
      compactTimeline: detailWidth < 420,
    },
  };
}

/**
 * Map a GPUI KeyEvent and current view state to a semantic board action, or null
 * to let the event propagate untouched (e.g. Herdr global shortcuts).
 */
export function resolveKeyAction(event, state) {
  const m = event?.modifiers ?? {};
  if (m.control || m.alt || m.platform) return null;
  const k = event?.key;
  const shift = Boolean(m.shift);
  const { host, bySpace, split, showDetail, spaceFilter, hasRow, hasSpace } = state;

  if (bySpace) {
    if (k === "q" && !shift) return host === "overlay" ? "close" : null;
    if (k === "escape") return host === "overlay" ? "close" : null;
    if (k === "down" || (k === "j" && !shift)) return "move_down";
    if (k === "up" || (k === "k" && !shift)) return "move_up";
    if (k === "enter" && !shift) return hasSpace ? "open_space" : null;
    if (k === "s" && !shift) return hasSpace ? "show_space" : null;
    if (k === "v" && !shift) return "next_mode";
    if (k === "r" && !shift) return "refresh";
    return null;
  }

  if (k === "escape") {
    if (showDetail) return "close_detail";
    if (spaceFilter) return "clear_space_filter";
    return host === "overlay" ? "close" : null;
  }
  if (k === "q" && !shift) return host === "overlay" ? "close" : null;
  if (k === "v" && !shift) return "next_mode";
  if (k === "r" && !shift) return "refresh";
  if (k === "pagedown" || k === "J" || (k === "j" && shift)) return "detail_next";
  if (k === "pageup" || k === "K" || (k === "k" && shift)) return "detail_prev";
  if (k === "down" || (k === "j" && !shift)) return "move_down";
  if (k === "up" || (k === "k" && !shift)) return "move_up";
  if (k === "enter" && !shift) return hasRow ? "focus_row" : null;
  if (k === "tab" && !shift && !split && hasRow) return "toggle_detail";
  if (k === "right" && !split && hasRow) return "open_detail";
  if (k === "left" && showDetail) return "close_detail";
  return null;
}

/** Build the key-hint footer text for the current host mode, layout, and width. */
export function footerHint({ host, split, showDetail, bySpace, spaceFilter, compact, hasSibling, closable }) {
  const spaceBack = Boolean(spaceFilter && !showDetail && !bySpace);
  let tail = "";
  if (host === "overlay") {
    tail = spaceBack ? "Esc スペースへ" : "Esc 閉じる";
  } else if (host === "pane") {
    if (compact) {
      const parts = [];
      if (spaceBack) parts.push("Esc スペースへ");
      if (closable) parts.push("q 閉じる");
      else if (!spaceBack && hasSibling) parts.push("Esc 端末へ");
      tail = parts.join("  ");
    } else {
      tail = [
        spaceBack ? "Esc スペースへ" : (hasSibling ? "Esc 端末へ" : null),
        closable ? "q 閉じる" : null,
      ].filter(Boolean).join("  ");
    }
  }

  if (bySpace) {
    return (compact
      ? ["↑↓ 選択", "Enter 絞込", "s 切替", "v 表示", tail]
      : ["↑↓ / j k 選択", "Enter・クリック 絞込", "s スペース切替", "v 表示切替", "r 再読込", tail]
    ).filter(Boolean).join("  ");
  }

  if (showDetail) {
    return (compact
      ? ["Esc 一覧", "Enter 移動", "PgUp/Dn", closable ? "q 閉じる" : null]
      : ["Esc 一覧へ", "PgUp/PgDn 詳細を送る", "Enter 移動", closable ? "q 閉じる" : null]
    ).filter(Boolean).join("  ");
  }

  if (split) {
    return ["↑↓ / j k 選択", "Enter・クリック 移動", "PgUp/PgDn 詳細を送る", "v 表示切替", "r 再読込", tail]
      .filter(Boolean).join("  ");
  }

  return (compact
    ? ["↑↓ 選択", "Tab 詳細", "Enter 移動", "v 切替", tail]
    : ["↑↓ / j k 選択", "Tab 詳細", "Enter・クリック 移動", "v 表示切替", "r 再読込", tail]
  ).filter(Boolean).join("  ");
}

/** Find a node by `id` in a Herdr layout tree (cycle-safe). */
export function findLayoutNode(node, id, seen = new Set()) {
  if (!node || typeof node !== "object" || seen.has(node)) return null;
  seen.add(node);
  if (node.id === id) return node;
  const children = Array.isArray(node.children) ? node.children : [];
  for (const child of children) {
    const found = findLayoutNode(child, id, seen);
    if (found) return found;
  }
  return null;
}

/** True when the layout's right-side panel (`id === "panel"`) exists and is visible. */
export function isRightPanelOpen(layoutRoot) {
  const panel = findLayoutNode(layoutRoot, "panel");
  return Boolean(panel && !panel.hidden);
}

/** True when a floating drawer on the right edge overlaps an open right panel. */
export function shouldHideDrawerForPanel(layoutRoot, place) {
  const vertical = place?.vertical ?? true;
  const rightEdge = (place?.edge ?? "right") === "right";
  if (!vertical || !rightEdge) return false;
  return isRightPanelOpen(layoutRoot);
}
