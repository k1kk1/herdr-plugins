/**
 * Pure Popup/Pane presentation, focus, Esc ladder, location resolution,
 * responsive layout, and Diff <-> Markdown surface-switching logic.
 */

const MARKDOWN_EXT_RE = /\.(md|markdown|mdx)$/i;

/** Wait until edits made while loading have a store before leaving a location. */
export function shouldDeferLocationChange(oldLocKey, nextLocKey, pendingSave, storeReady, inFlight = 0, saveFailed = false, delivering = false) {
  return Boolean(oldLocKey && oldLocKey !== nextLocKey && ((pendingSave && !storeReady) || inFlight > 0 || saveFailed || delivering));
}

/**
 * Returns true if the given file path has a Markdown extension.
 */
export function isMarkdownPath(filePath) {
  return typeof filePath === "string" && MARKDOWN_EXT_RE.test(filePath.trim());
}

/**
 * Joins a directory root and a relative path cleanly.
 */
export function joinRepoPath(root, relPath) {
  if (!relPath) return root || "";
  if (!root || String(relPath).startsWith("/")) return String(relPath);
  const cleanRoot = String(root).replace(/\/+$/, "");
  const cleanRel = String(relPath).replace(/^\/+/, "");
  return `${cleanRoot}/${cleanRel}`;
}

/**
 * Extracts a repository-relative path when targetPath sits inside repoRoot.
 */
export function relativeRepoPath(repoRoot, targetPath) {
  if (!targetPath) return null;
  const target = String(targetPath);
  if (!repoRoot) return target.startsWith("/") ? null : target.replace(/^\.\//, "");
  const root = String(repoRoot).replace(/\/+$/, "");
  if (!root) return null;
  if (target === root) return "";
  const prefix = `${root}/`;
  if (target.startsWith(prefix)) {
    return target.slice(prefix.length);
  }
  return target.startsWith("/") ? null : target.replace(/^\.\//, "");
}

/**
 * Determines whether this Mod instance is running inside a Popup overlay (`mod.open`)
 * or a split/tab Pane (`pane.split` / `tab.new`).
 */
export function resolvePresentationMode(initialProps = null, liveProps = null) {
  const overlay = liveProps?.overlay ?? initialProps?.overlay ?? null;
  const overlayId = typeof overlay === "string" && overlay.trim() ? overlay.trim() : null;
  return {
    mode: overlayId ? "popup" : "pane",
    overlayId,
  };
}

/**
 * Chooses the initial review surface ("diff" | "markdown") from Mod props.
 */
export function resolveInitialSurface(initialProps = null) {
  if (initialProps?.surface === "diff" || initialProps?.surface === "markdown") {
    return initialProps.surface;
  }
  if (typeof initialProps?.markdown === "string") {
    return "markdown";
  }
  if (isMarkdownPath(initialProps?.file)) {
    return "markdown";
  }
  return "diff";
}

/**
 * Resolves the target working directory (`cwd`) and machine (`on`) for both Popup overlays
 * and split Panes, keeping the sibling terminal's repo context intact when the Mod pane itself
 * receives keyboard focus (`focusedPane.terminal === null`, `focusedState.cwd === null`).
 */
export function resolveContextLocation({
  initialProps = null,
  focusedState = null,
  panesList = [],
  spacesList = [],
  lastKnownLocation = null,
} = {}) {
  const activeSpace = (spacesList ?? []).find((s) => s?.active) ?? null;
  const focusedSpace =
    (focusedState?.space
      ? (spacesList ?? []).find((s) => s?.id === focusedState.space)
      : null) ?? activeSpace;
  const spaceId = focusedState?.space ?? focusedSpace?.id ?? null;
  const tabId = focusedState?.tab ?? null;

  // 1. Explicit props override everything else.
  const explicitCwd = initialProps?.cwd || initialProps?.repoRoot || null;
  if (explicitCwd) {
    return {
      cwd: String(explicitCwd),
      on: initialProps?.on ?? focusedSpace?.machine ?? null,
      spaceId,
      tabId,
      sourceKind: "props",
    };
  }

  const panes = Array.isArray(panesList) ? panesList : [];
  const focusedPane = focusedState?.pane
    ? panes.find((p) => p?.pane === focusedState.pane) ?? null
    : null;

  // 2. Focused terminal pane directly reports its cwd.
  if (focusedPane?.terminal && focusedPane?.cwd) {
    return {
      cwd: focusedPane.cwd,
      on: focusedSpace?.machine ?? null,
      spaceId,
      tabId: focusedPane.tab ?? tabId,
      sourceKind: "focused_terminal_pane",
    };
  }

  // 3. Focused layout terminal block (pane === null, cwd present on focusedState).
  if (focusedState?.pane === null && focusedState?.cwd) {
    const term = typeof focusedState.terminal === "string" ? focusedState.terminal : "";
    const on = term.includes("/") ? term.split("/")[0] : (focusedSpace?.machine ?? null);
    return {
      cwd: focusedState.cwd,
      on,
      spaceId,
      tabId,
      sourceKind: "layout_terminal",
    };
  }

  // 4. Mod pane (or non-terminal pane) is focused -> look up sibling terminal pane in the same tab.
  if (focusedPane && !focusedPane.terminal) {
    const lookupTab = focusedPane.tab ?? tabId;
    const siblingTerminals = panes.filter(
      (p) => p && p.tab === lookupTab && p.terminal && p.cwd,
    );
    const chosen =
      siblingTerminals.find(
        (p) => lastKnownLocation?.cwd && p.cwd === lastKnownLocation.cwd,
      ) ?? siblingTerminals[0] ?? null;

    if (chosen) {
      return {
        cwd: chosen.cwd,
        on: focusedSpace?.machine ?? null,
        spaceId,
        tabId: lookupTab,
        sourceKind: "sibling_terminal_pane",
      };
    }
  }

  // 5. Retain sticky last known location if still in the same space.
  if (
    lastKnownLocation?.cwd &&
    spaceId &&
    lastKnownLocation.spaceId &&
    lastKnownLocation.spaceId === spaceId
  ) {
    return {
      cwd: lastKnownLocation.cwd,
      on: lastKnownLocation.on ?? focusedSpace?.machine ?? null,
      spaceId,
      tabId,
      sourceKind: "sticky_space_location",
    };
  }

  // 6. Final fallback: active space folder.
  const folder = focusedSpace?.folder ?? activeSpace?.folder ?? null;
  return {
    cwd: folder,
    on: focusedSpace?.machine ?? activeSpace?.machine ?? null,
    spaceId,
    tabId,
    sourceKind: folder ? "space_folder" : "none",
  };
}

/**
 * Safely identifies the pane ID belonging to this Mod instance so closing a Pane
 * explicitly targets the Mod pane and never accidentally closes a sibling terminal.
 */
export function findOwnModPaneId({
  modName = "herdr-annotator",
  panesList = [],
  focusedState = null,
} = {}) {
  const panes = Array.isArray(panesList) ? panesList : [];
  if (focusedState?.pane) {
    const fp = panes.find((p) => p?.pane === focusedState.pane);
    if (fp && fp.mod === modName && !fp.terminal) {
      return fp.pane;
    }
  }
  const tabId = focusedState?.tab ?? null;
  if (tabId) {
    const inTab = panes.filter((p) => p?.tab === tabId && p?.mod === modName && !p?.terminal);
    if (inTab.length === 1) {
      return inTab[0].pane;
    }
  }
  return null;
}

const VALID_NARROW_PANELS = ["files", "main", "annotations", "review"];

/**
 * Computes responsive column layout across wide popup overlays, medium panes,
 * narrow right-split panes, and short down-split panes.
 */
export function computeLayoutMode({
  width = 0,
  height = 0,
  presentationMode = "popup",
  leftDrawerOpen = false,
  wideLeftOpen = true,
  narrowPanel = "main",
} = {}) {
  const w = Number.isFinite(width) && width > 0 ? width : 0;
  const h = Number.isFinite(height) && height > 0 ? height : 0;

  let tier;
  if ((w === 0 && presentationMode === "popup") || w >= 1120) {
    tier = "wide";
  } else if ((w === 0 && presentationMode === "pane") || (w >= 760 && w < 1120)) {
    tier = "medium";
  } else {
    tier = "narrow";
  }

  const compactHeight = h > 0 && h < 460;
  const activeNarrowPanel = VALID_NARROW_PANELS.includes(narrowPanel) ? narrowPanel : "main";

  const showLeft =
    tier === "wide"
      ? Boolean(wideLeftOpen)
      : tier === "medium"
        ? Boolean(leftDrawerOpen)
        : activeNarrowPanel === "files";

  const showCenter = tier === "narrow" ? activeNarrowPanel === "main" : true;
  const showRight =
    tier === "narrow"
      ? activeNarrowPanel === "annotations" || activeNarrowPanel === "review"
      : true;

  const leftWidth = tier === "wide" ? 216 : tier === "medium" ? 204 : null;
  const rightWidth = tier === "wide" ? 336 : tier === "medium" ? 292 : null;
  const forcedRightTab =
    tier === "narrow" && (activeNarrowPanel === "annotations" || activeNarrowPanel === "review")
      ? activeNarrowPanel
      : null;

  return {
    tier,
    compactHeight,
    showLeft,
    showCenter,
    showRight,
    activeNarrowPanel,
    forcedRightTab,
    leftWidth,
    rightWidth,
  };
}

/**
 * Determines the exact Escape key action for Popup vs Pane mode.
 * Returns one of:
 *   "blur_input" | "cancel_delivery_confirm" | "cancel_clear_all" |
 *   "close_composer" | "clear_selection" | "close_left_drawer" |
 *   "close_overlay" | "noop_in_pane"
 */
export function resolveEscapeAction({
  presentationMode = "popup",
  typingField = null,
  composerOpen = false,
  hasPendingDelivery = false,
  confirmClearAll = false,
  hasSelection = false,
  leftDrawerOpen = false,
  layoutTier = "wide",
} = {}) {
  if (typingField) return "blur_input";
  if (hasPendingDelivery) return "cancel_delivery_confirm";
  if (confirmClearAll) return "cancel_clear_all";
  if (composerOpen) return "close_composer";
  if (hasSelection) return "clear_selection";
  if (layoutTier === "medium" && leftDrawerOpen) return "close_left_drawer";
  if (presentationMode === "popup") return "close_overlay";
  return "noop_in_pane";
}

/**
 * Computes the target file context when switching between "diff" and "markdown"
 * surfaces inside the same workspace session.
 */
export function resolveSurfaceSwitch({
  toSurface,
  selectedDiffFile = null,
  repoRoot = null,
  currentMarkdownFile = null,
  discoveredMarkdownFiles = [],
} = {}) {
  if (toSurface === "markdown") {
    if (isMarkdownPath(selectedDiffFile)) {
      const targetMarkdownFile = repoRoot
        ? joinRepoPath(repoRoot, selectedDiffFile)
        : selectedDiffFile;
      return {
        surface: "markdown",
        targetMarkdownFile,
        relativeMarkdownFile: relativeRepoPath(repoRoot, targetMarkdownFile) ?? selectedDiffFile,
        autoMatched: true,
      };
    }

    if (currentMarkdownFile) {
      return {
        surface: "markdown",
        targetMarkdownFile: currentMarkdownFile,
        relativeMarkdownFile: relativeRepoPath(repoRoot, currentMarkdownFile),
        autoMatched: false,
      };
    }

    const first = Array.isArray(discoveredMarkdownFiles) ? discoveredMarkdownFiles[0] ?? null : null;
    if (first) {
      const full = repoRoot ? joinRepoPath(repoRoot, first) : first;
      return {
        surface: "markdown",
        targetMarkdownFile: full,
        relativeMarkdownFile: first,
        autoMatched: false,
      };
    }

    return {
      surface: "markdown",
      targetMarkdownFile: null,
      relativeMarkdownFile: null,
      autoMatched: false,
    };
  }

  const rel = relativeRepoPath(repoRoot, currentMarkdownFile);
  return {
    surface: "diff",
    preferredDiffFile: rel || selectedDiffFile || null,
    selectedDiffFile: selectedDiffFile || rel || null,
  };
}

/**
 * Returns true when a normal launch on the default Diff surface finds zero changed files
 * and at least one discovered Markdown file, without violating explicit surface/file/handoff props.
 */
export function shouldAutoSwitchEmptyDiffToMarkdown({
  initialProps = null,
  hasHandoff = false,
  surface = "diff",
  scope = "head",
  userSelectedSurface = false,
  alreadyAutoSwitched = false,
  diffFilesCount = 0,
  diffError = null,
  discoveredMarkdownCount = 0,
} = {}) {
  if (surface !== "diff" || scope !== "head") return false;
  if (userSelectedSurface || alreadyAutoSwitched) return false;
  if (hasHandoff) return false;
  if (initialProps?.surface === "diff" || initialProps?.surface === "markdown") return false;
  if (initialProps?.file || typeof initialProps?.markdown === "string") return false;
  if (
    initialProps?.handoffRequest ||
    initialProps?.handoffResultPath ||
    initialProps?.handoffSharedKey ||
    initialProps?.onHandoff
  ) {
    return false;
  }
  if (diffError || diffFilesCount > 0) return false;
  return discoveredMarkdownCount > 0;
}
