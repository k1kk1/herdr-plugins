// Core logic for merging closed pane/tab/space history, matching agent transcripts,
// planning structural restorations, and executing Herdr App commands safely.
import {
  buildResumeArgv,
  sanitizeSessionId,
  sessionHeading,
  truncateText,
} from "./transcripts.js";

export const CLOSED_HISTORY_KEY = "herdr-reopen.closed-history";
export const DISMISSED_TERMINALS_KEY = "herdr-reopen.dismissed-terminals";
export const MAX_CLOSED_HISTORY = 40;
export const MAX_DISMISSED_TERMINALS = 100;

const SHELL_NAMES = new Set([
  "zsh",
  "bash",
  "fish",
  "sh",
  "dash",
  "ksh",
  "ash",
  "nu",
  "pwsh",
  "powershell",
]);

const PLAIN_SHELL_FLAGS = new Set([
  "-l",
  "-i",
  "-li",
  "-il",
  "--login",
  "--interactive",
]);

const MATCH_NEAR_WINDOW_MS = 30 * 60 * 1000;
const MATCH_FALLBACK_WINDOW_MS = 24 * 60 * 60 * 1000;
const POLL_MAX_ATTEMPTS = 16;
const POLL_INTERVAL_MS = 50;

function nonEmpty(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function baseName(cmd) {
  if (typeof cmd !== "string" || !cmd) return "";
  const norm = cmd.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return (idx >= 0 ? norm.slice(idx + 1) : norm).toLowerCase();
}

export function normalizePath(p) {
  if (typeof p !== "string") return null;
  const trimmed = p.trim();
  if (!trimmed) return null;
  const norm = trimmed.replace(/\\/g, "/");
  if (norm === "/") return "/";
  return norm.replace(/\/+$/, "");
}

function parentDirectory(p) {
  const norm = normalizePath(p);
  if (!norm || norm === "/") return null;
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return null;
  if (idx === 0) return "/";
  return norm.slice(0, idx);
}

function isPlainShellArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return true;
  if (!SHELL_NAMES.has(baseName(argv[0]))) return false;
  for (let i = 1; i < argv.length; i++) {
    if (!PLAIN_SHELL_FLAGS.has(String(argv[i]))) return false;
  }
  return true;
}

function detectAgentKindFromMeta(foreground, program, app) {
  const candidates = [
    app,
    program?.key,
    program?.name,
    foreground?.name,
    foreground?.argv?.[0] ? baseName(foreground.argv[0]) : null,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const low = raw.trim().toLowerCase();
    if (low === "claude" || low === "claude-code" || low === "claude code") {
      return "claude";
    }
    if (low === "codex") {
      return "codex";
    }
  }
  return null;
}

function extractResumeIdFromArgv(kind, argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { sessionId: null, strippedArgv: [] };
  }
  const stripped = [];
  let sessionId = null;

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (kind === "claude") {
      if ((arg === "--resume" || arg === "-r") && i + 1 < argv.length) {
        const sid = sanitizeSessionId(String(argv[i + 1]));
        if (sid) {
          sessionId = sid;
          stripped.push(arg, sid);
        }
        i++;
        continue;
      }
      if (arg.startsWith("--resume=")) {
        const sid = sanitizeSessionId(arg.slice("--resume=".length));
        if (sid) {
          sessionId = sid;
          stripped.push(`--resume=${sid}`);
        }
        continue;
      }
    } else if (kind === "codex") {
      if (arg === "resume" && i + 1 < argv.length && i > 0) {
        const sid = sanitizeSessionId(String(argv[i + 1]));
        if (sid) {
          sessionId = sid;
          stripped.push("resume", sid);
        }
        i++;
        continue;
      }
      if (arg === "--resume" && i + 1 < argv.length) {
        const sid = sanitizeSessionId(String(argv[i + 1]));
        if (sid) {
          sessionId = sid;
          stripped.push("--resume", sid);
        }
        i++;
        continue;
      }
      if (arg.startsWith("--resume=")) {
        const sid = sanitizeSessionId(arg.slice("--resume=".length));
        if (sid) {
          sessionId = sid;
          stripped.push(`--resume=${sid}`);
        }
        continue;
      }
    }
    stripped.push(arg);
  }

  return { sessionId, strippedArgv: stripped };
}

/**
 * Unwraps Herdr's login-shell command wrapper and detects plain shells vs Claude/Codex invocations.
 * @param {unknown} rawArgv
 * @param {any} [foreground=null]
 * @param {any} [program=null]
 * @param {string | null} [app=null]
 * @returns {{ argv: string[] | null, resumeKind: "claude" | "codex" | null, resumeSessionId: string | null, isPlainShell: boolean }}
 */
export function unwrapTerminalArgv(rawArgv, foreground = null, program = null, app = null) {
  let inner = Array.isArray(rawArgv) ? rawArgv.map((x) => String(x)) : [];

  // Unwrap Herdr's wrapper: [shell, "-lic" | "-lc" | "-ic" | "-c", '"$@"; exec "$0" -li', shell, ...inner]
  if (
    inner.length >= 4 &&
    SHELL_NAMES.has(baseName(inner[0])) &&
    /^-[il]*c$/.test(inner[1]) &&
    (inner[2].includes("$@") || inner[2].includes("$argv")) &&
    /\bexec\b/.test(inner[2])
  ) {
    inner = inner.slice(4);
  }

  if (isPlainShellArgv(inner)) {
    const fgKind = detectAgentKindFromMeta(foreground, program, app);
    if (fgKind) {
      const fgExtracted = extractResumeIdFromArgv(fgKind, foreground?.argv);
      const safeId = fgExtracted.sessionId;
      return {
        argv: safeId ? buildResumeArgv(fgKind, safeId) : [fgKind],
        resumeKind: fgKind,
        resumeSessionId: safeId,
        isPlainShell: false,
      };
    }
    return {
      argv: null,
      resumeKind: null,
      resumeSessionId: null,
      isPlainShell: true,
    };
  }

  const cmd = baseName(inner[0]);
  if (cmd === "claude" || cmd === "claude-code") {
    const { sessionId, strippedArgv } = extractResumeIdFromArgv("claude", inner);
    return {
      argv: strippedArgv.length > 0 ? strippedArgv : ["claude"],
      resumeKind: "claude",
      resumeSessionId: sessionId,
      isPlainShell: false,
    };
  }
  if (cmd === "codex") {
    const { sessionId, strippedArgv } = extractResumeIdFromArgv("codex", inner);
    return {
      argv: strippedArgv.length > 0 ? strippedArgv : ["codex"],
      resumeKind: "codex",
      resumeSessionId: sessionId,
      isPlainShell: false,
    };
  }

  return {
    argv: inner,
    resumeKind: null,
    resumeSessionId: null,
    isPlainShell: false,
  };
}

function prefixRemoteId(id, machine) {
  const clean = nonEmpty(id);
  if (!clean) return null;
  if (!machine) return clean;
  return clean.includes("/") ? clean : `${machine}/${clean}`;
}

function parseWhereLabel(whereText) {
  const raw = nonEmpty(whereText);
  if (!raw) return { spaceName: null, tabName: null };
  const idx = raw.indexOf(" / ");
  if (idx < 0) return { spaceName: raw, tabName: null };
  return {
    spaceName: nonEmpty(raw.slice(0, idx)),
    tabName: nonEmpty(raw.slice(idx + 3)),
  };
}

function fallbackSpaceName(cwd) {
  const norm = normalizePath(cwd);
  if (!norm) return "Workspace";
  if (norm === "/") return "/";
  const parts = norm.split("/");
  return parts[parts.length - 1] || norm;
}

/**
 * Normalizes a finished `terminals()` record into the shared closed-history schema.
 * Returns null for non-finished terminals or un-kept sub-agents without space/tab labels.
 * @param {any} term
 * @param {Array<any>} [liveSpaces=[]]
 * @returns {object | null}
 */
export function normalizeFinishedTerminal(term, liveSpaces = []) {
  if (!term || term.state !== "finished" || !nonEmpty(term.address)) {
    return null;
  }

  const address = term.address.trim();
  const machine = address.includes("/") ? address.slice(0, address.indexOf("/")) : null;
  const labels = term.labels && typeof term.labels === "object" ? term.labels : {};
  const rawSpaceId = nonEmpty(labels["herdr.space"]);
  const rawTabId = nonEmpty(labels["herdr.tab"]);

  if (term.parent && !rawSpaceId && !rawTabId) {
    return null;
  }

  const spaceId = prefixRemoteId(rawSpaceId, machine);
  const tabId = prefixRemoteId(rawTabId, machine);
  const { spaceName: whereSpace, tabName: whereTab } = parseWhereLabel(
    labels["where"] ?? term.where ?? null,
  );

  const liveSpace = spaceId ? liveSpaces.find((s) => s.id === spaceId) ?? null : null;
  const liveTab =
    liveSpace && tabId
      ? (liveSpace.tabs ?? []).find((t) => t.id === tabId) ?? null
      : null;

  const cwd = nonEmpty(term.cwd);
  const rawArgv = Array.isArray(term.argv) ? term.argv.map((x) => String(x)) : [];
  const rawApp = nonEmpty(term.app) ?? nonEmpty(term.report?.app);
  const unwrapped = unwrapTerminalArgv(rawArgv, term.foreground ?? null, term.program ?? null, rawApp);

  const resumeKind = unwrapped.resumeKind;
  const programKey =
    nonEmpty(term.program?.key) ??
    resumeKind ??
    (unwrapped.isPlainShell ? "shell" : unwrapped.argv?.[0] ? baseName(unwrapped.argv[0]) : "program");
  const programName =
    nonEmpty(term.program?.name) ??
    (resumeKind === "claude"
      ? "Claude Code"
      : resumeKind === "codex"
        ? "Codex"
        : unwrapped.isPlainShell
          ? "Shell"
          : programKey);
  const app =
    rawApp ??
    (resumeKind === "claude" ? "claude-code" : resumeKind === "codex" ? "codex" : null);
  const isAgent = Boolean(term.program?.agent || resumeKind || app);

  const closedAt = Number.isFinite(term.finished_ms)
    ? term.finished_ms
    : Number.isFinite(term.status_ms)
      ? term.status_ms
      : Number.isFinite(term.created_ms)
        ? term.created_ms
        : 0;

  const numericWhereTab = whereTab && /^\d+$/.test(whereTab) ? Number(whereTab) : null;

  return {
    id: `core-${address}`,
    source: "core",
    closedAt,
    closedKind: "pane",
    spaceId,
    spaceName: liveSpace?.name || whereSpace || fallbackSpaceName(cwd),
    spaceNamed: liveSpace ? Boolean(liveSpace.named) : false,
    spaceFolder: liveSpace?.folder || cwd,
    machine,
    tabId,
    tabName: liveTab?.name || whereTab || (liveTab ? String(liveTab.index) : "1"),
    tabNamed: liveTab
      ? Boolean(liveTab.named)
      : Boolean(whereTab && numericWhereTab === null),
    tabIndex: liveTab?.index ?? numericWhereTab ?? 1,
    panes: [
      {
        paneId: nonEmpty(labels["herdr.pane"]),
        paneName: nonEmpty(term.name),
        terminal: address,
        mod: null,
        props: null,
        cwd,
        argv: unwrapped.argv,
        rawArgv,
        title: nonEmpty(term.title),
        programKey,
        programName,
        app,
        isAgent,
        resumeKind,
        resumeSessionId: unwrapped.resumeSessionId,
      },
    ],
  };
}

function normalizeStoredPane(pane) {
  if (!pane || typeof pane !== "object") return null;
  const mod = nonEmpty(pane.mod);
  const rawArgv = Array.isArray(pane.rawArgv) ? pane.rawArgv.map((x) => String(x)) : [];
  const resumeKind =
    pane.resumeKind === "claude" || pane.resumeKind === "codex" ? pane.resumeKind : null;
  const resumeSessionId = sanitizeSessionId(pane.resumeSessionId);
  const argv = Array.isArray(pane.argv)
    ? pane.argv.map((x) => String(x))
    : mod
      ? null
      : null;

  return {
    paneId: nonEmpty(pane.paneId),
    paneName: nonEmpty(pane.paneName),
    terminal: nonEmpty(pane.terminal),
    mod,
    props: pane.props && typeof pane.props === "object" ? pane.props : null,
    cwd: nonEmpty(pane.cwd),
    argv: argv && argv.length > 0 ? argv : null,
    rawArgv,
    title: nonEmpty(pane.title),
    programKey: nonEmpty(pane.programKey),
    programName: nonEmpty(pane.programName),
    app: nonEmpty(pane.app),
    isAgent: Boolean(pane.isAgent || resumeKind),
    resumeKind,
    resumeSessionId,
  };
}

function normalizeStoredTab(tab, fallbackIndex = 1) {
  if (!tab || typeof tab !== "object") return null;
  const panes = Array.isArray(tab.panes)
    ? tab.panes.map(normalizeStoredPane).filter(Boolean)
    : [];
  if (panes.length === 0) return null;
  const tabIndex =
    Number.isFinite(tab.tabIndex) && tab.tabIndex > 0 ? tab.tabIndex : fallbackIndex;
  return {
    tabId: nonEmpty(tab.tabId),
    tabName: nonEmpty(tab.tabName) ?? String(tabIndex),
    tabNamed: Boolean(tab.tabNamed),
    tabIndex,
    active: Boolean(tab.active),
    panes,
  };
}

/**
 * Collects all panes across `entry.tabs` (if present) or `entry.panes`.
 * @param {any} entry
 * @returns {Array<any>}
 */
export function collectEntryPanes(entry) {
  if (Array.isArray(entry?.tabs) && entry.tabs.length > 0) {
    const fromTabs = entry.tabs.flatMap((t) => (Array.isArray(t?.panes) ? t.panes : []));
    if (fromTabs.length > 0) return fromTabs;
  }
  return Array.isArray(entry?.panes) ? entry.panes : [];
}

function normalizeStoredEntry(item) {
  if (!item || typeof item !== "object" || !nonEmpty(item.id)) return null;
  const rawPanes = Array.isArray(item.panes)
    ? item.panes.map(normalizeStoredPane).filter(Boolean)
    : [];
  const rawTabs = Array.isArray(item.tabs)
    ? item.tabs.map((t, i) => normalizeStoredTab(t, i + 1)).filter(Boolean)
    : [];
  rawTabs.sort((a, b) => a.tabIndex - b.tabIndex);

  const closedKind =
    item.closedKind === "pane" || item.closedKind === "tab" || item.closedKind === "space"
      ? item.closedKind
      : "pane";

  let tabId = nonEmpty(item.tabId);
  let tabName = nonEmpty(item.tabName) ?? "1";
  let tabNamed = Boolean(item.tabNamed);
  let tabIndex = Number.isFinite(item.tabIndex) && item.tabIndex > 0 ? item.tabIndex : 1;
  let panes = rawPanes;
  let tabs = rawTabs;

  if (closedKind === "space") {
    if (rawTabs.length > 0) {
      const primary = rawTabs.find((t) => t.active) ?? rawTabs[0];
      panes = rawPanes.length > 0 ? rawPanes : primary.panes;
      tabId = nonEmpty(item.tabId) ?? primary.tabId;
      tabName = nonEmpty(item.tabName) ?? primary.tabName;
      tabNamed = item.tabNamed !== undefined ? Boolean(item.tabNamed) : primary.tabNamed;
      tabIndex =
        Number.isFinite(item.tabIndex) && item.tabIndex > 0 ? item.tabIndex : primary.tabIndex;
    } else if (rawPanes.length > 0) {
      tabs = [
        {
          tabId,
          tabName,
          tabNamed,
          tabIndex,
          active: true,
          panes: rawPanes,
        },
      ];
    } else {
      tabs = [];
    }
  }

  return {
    id: item.id,
    source: "recorded",
    closedAt: Number.isFinite(item.closedAt) ? item.closedAt : 0,
    closedKind,
    spaceId: nonEmpty(item.spaceId),
    spaceName: nonEmpty(item.spaceName) ?? "Workspace",
    spaceNamed: Boolean(item.spaceNamed),
    spaceFolder: nonEmpty(item.spaceFolder),
    machine: nonEmpty(item.machine),
    tabId,
    tabName,
    tabNamed,
    tabIndex,
    panes,
    ...(closedKind === "space" || tabs.length > 0 ? { tabs } : {}),
  };
}

/**
 * Merges persisted closed-history entries with finished core terminals,
 * deduplicating by terminal address and excluding dismissed terminals.
 * @param {{ version?: number, items?: Array<any> } | null | undefined} storedHistory
 * @param {Array<any>} [allTerminals=[]]
 * @param {Array<any>} [liveSpaces=[]]
 * @param {Array<string>} [dismissedList=[]]
 * @returns {Array<object>}
 */
export function mergeClosedEntries(
  storedHistory,
  allTerminals = [],
  liveSpaces = [],
  dismissedList = [],
) {
  const dismissedSet = new Set(
    Array.isArray(dismissedList)
      ? dismissedList.filter((addr) => typeof addr === "string" && addr.trim())
      : [],
  );
  const seenTerminals = new Set();
  const merged = [];

  const recordedItems = Array.isArray(storedHistory?.items) ? storedHistory.items : [];
  for (const raw of recordedItems) {
    const entry = normalizeStoredEntry(raw);
    if (!entry) continue;
    const termAddrs = collectEntryPanes(entry).map((p) => p.terminal).filter(Boolean);
    if (termAddrs.length > 0 && termAddrs.every((addr) => dismissedSet.has(addr))) {
      continue;
    }
    for (const addr of termAddrs) seenTerminals.add(addr);
    merged.push(entry);
  }

  for (const term of Array.isArray(allTerminals) ? allTerminals : []) {
    if (!term || term.state !== "finished" || !nonEmpty(term.address)) continue;
    const addr = term.address.trim();
    if (dismissedSet.has(addr) || seenTerminals.has(addr)) continue;
    const entry = normalizeFinishedTerminal(term, liveSpaces);
    if (!entry) continue;
    seenTerminals.add(addr);
    merged.push(entry);
  }

  merged.sort((a, b) => {
    if (b.closedAt !== a.closedAt) return b.closedAt - a.closedAt;
    if (a.source === b.source) return 0;
    return a.source === "recorded" ? -1 : 1;
  });

  return merged;
}

function agentKindOf(agent) {
  return detectAgentKindFromMeta(null, agent?.program ?? null, agent?.app ?? null);
}

function cleanAgentTitle(title) {
  return (title ?? "")
    .replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "")
    .replace(/^\[ [!.] \] /, "")
    .trim();
}

function isPathLikeTitle(title) {
  if (typeof title !== "string") return false;
  return /^[~/]|^[A-Za-z]:\\/.test(title.replace(/^[^\p{L}\p{N}~/]+/u, ""));
}

function isLikelyOpenSession(session, liveAgents) {
  const sCwd = normalizePath(session?.cwd);
  if (!sCwd || !Array.isArray(liveAgents) || liveAgents.length === 0) return false;
  for (const agent of liveAgents) {
    if (!agent || agentKindOf(agent) !== session.kind) continue;
    if (agent.sessionId && agent.sessionId === session.id) return true;
    const aCwd = normalizePath(agent.cwd);
    if (!aCwd || aCwd !== sCwd) continue;
    if (session.title) {
      const runningTitle = cleanAgentTitle(
        agent.terminal_title_stripped ?? agent.title ?? "",
      );
      if (!runningTitle || runningTitle === session.title) return true;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * Matches a closed agent pane (without explicit `resumeSessionId`) to the best scanned transcript.
 * @param {any} pane
 * @param {number} closedAt
 * @param {Array<any>} [transcripts=[]]
 * @param {Array<any>} [liveAgents=[]]
 * @returns {any | null}
 */
export function matchTranscriptForPane(pane, closedAt, transcripts = [], liveAgents = []) {
  if (!pane || !pane.resumeKind || sanitizeSessionId(pane.resumeSessionId)) {
    return null;
  }
  const paneCwd = normalizePath(pane.cwd);
  if (!paneCwd || !Array.isArray(transcripts) || transcripts.length === 0) {
    return null;
  }

  const candidates = transcripts.filter((s) => {
    if (!s || s.kind !== pane.resumeKind) return false;
    if (!sanitizeSessionId(s.id)) return false;
    return normalizePath(s.cwd) === paneCwd;
  });
  if (candidates.length === 0) return null;

  const hasClosedAt = Number.isFinite(closedAt) && closedAt > 0;
  const openFlags = new Map(
    candidates.map((s) => [s, isLikelyOpenSession(s, liveAgents) ? 1 : 0]),
  );

  if (hasClosedAt) {
    const near = candidates.filter(
      (s) =>
        Number.isFinite(s.modifiedMs) &&
        Math.abs(s.modifiedMs - closedAt) <= MATCH_NEAR_WINDOW_MS,
    );
    if (near.length > 0) {
      near.sort((a, b) => {
        const oa = openFlags.get(a) ?? 0;
        const ob = openFlags.get(b) ?? 0;
        if (oa !== ob) return oa - ob;
        const da = Math.abs(a.modifiedMs - closedAt);
        const db = Math.abs(b.modifiedMs - closedAt);
        if (da !== db) return da - db;
        return b.modifiedMs - a.modifiedMs;
      });
      return near[0];
    }
  }

  const fallback = hasClosedAt
    ? candidates.filter(
        (s) =>
          Number.isFinite(s.modifiedMs) &&
          Math.abs(s.modifiedMs - closedAt) <= MATCH_FALLBACK_WINDOW_MS,
      )
    : candidates.slice();

  if (fallback.length === 0) return null;

  fallback.sort((a, b) => {
    const oa = openFlags.get(a) ?? 0;
    const ob = openFlags.get(b) ?? 0;
    if (oa !== ob) return oa - ob;
    return (b.modifiedMs ?? 0) - (a.modifiedMs ?? 0);
  });

  return fallback[0];
}

/**
 * Finds the best local Space matching `cwd` (exact match > longest directory prefix match).
 * @param {string | null | undefined} cwd
 * @param {Array<any>} [liveSpaces=[]]
 * @param {Array<any>} [livePanes=[]]
 * @returns {any | null}
 */
export function findBestSpaceForCwd(cwd, liveSpaces = [], livePanes = []) {
  const target = normalizePath(cwd);
  if (!target) return null;

  const localSpaces = (liveSpaces ?? []).filter((s) => (s?.machine ?? null) === null);
  let best = null;

  for (const space of localSpaces) {
    const tabIds = new Set((space.tabs ?? []).map((t) => t.id));
    const dirs = [];
    const spaceDir = normalizePath(space.folder);
    if (spaceDir) dirs.push(spaceDir);
    for (const p of livePanes ?? []) {
      if (!p || !tabIds.has(p.tab)) continue;
      const paneDir = normalizePath(p.cwd);
      if (paneDir) dirs.push(paneDir);
    }

    let bestSpaceScore = 0;
    for (const dir of dirs) {
      let score = 0;
      if (dir === target) {
        score = 1_000_000 + dir.length;
      } else if (dir !== "/" && target.startsWith(`${dir}/`)) {
        score = dir.length;
      }
      if (score > bestSpaceScore) bestSpaceScore = score;
    }

    if (bestSpaceScore === 0) continue;
    if (
      !best ||
      bestSpaceScore > best.score ||
      (bestSpaceScore === best.score && Number(Boolean(space.active)) > Number(Boolean(best.space.active))) ||
      (bestSpaceScore === best.score &&
        Boolean(space.active) === Boolean(best.space.active) &&
        (space.index ?? Infinity) < (best.space.index ?? Infinity))
    ) {
      best = { space, score: bestSpaceScore };
    }
  }

  return best?.space ?? null;
}

function resolveFocusedContext(liveSpaces, livePanes, focused) {
  const activeSpace =
    (focused?.space ? liveSpaces.find((s) => s.id === focused.space) : null) ??
    liveSpaces.find((s) => s.active) ??
    null;
  const activeTab = activeSpace
    ? (focused?.tab ? (activeSpace.tabs ?? []).find((t) => t.id === focused.tab) : null) ??
      (activeSpace.tabs ?? []).find((t) => t.active) ??
      activeSpace.tabs?.[0] ??
      null
    : null;
  const activePane = activeTab
    ? (focused?.pane
        ? livePanes.find((p) => p.pane === focused.pane && p.tab === activeTab.id)
        : null) ??
      livePanes.find((p) => p.tab === activeTab.id && p.focused) ??
      livePanes.find((p) => p.tab === activeTab.id) ??
      null
    : null;
  return { activeSpace, activeTab, activePane };
}

function buildPlanPanesFromList(rawPanes, entry, options) {
  const useResume = options.useResume !== false;
  const transcripts = options.transcripts ?? [];
  const liveAgents = options.liveAgents ?? [];
  const list = Array.isArray(rawPanes) && rawPanes.length > 0 ? rawPanes : [{}];

  return list.map((pane) => {
    if (pane.mod) {
      return {
        paneName: nonEmpty(pane.paneName),
        mod: pane.mod,
        props: pane.props ?? null,
        cwd: nonEmpty(pane.cwd) ?? nonEmpty(entry.spaceFolder),
        argv: null,
        resumeKind: null,
        resumeSessionId: null,
        resumed: false,
        matchedTranscript: null,
      };
    }

    const explicitId = sanitizeSessionId(pane.resumeSessionId);
    const matched =
      !explicitId && pane.resumeKind
        ? matchTranscriptForPane(pane, entry.closedAt, transcripts, liveAgents)
        : null;
    const effectiveId = explicitId ?? sanitizeSessionId(matched?.id) ?? null;

    let argv = null;
    let resumed = false;
    if (pane.resumeKind) {
      if (useResume && effectiveId) {
        argv = buildResumeArgv(pane.resumeKind, effectiveId);
        resumed = Boolean(argv);
      } else {
        argv = [pane.resumeKind];
      }
    } else if (Array.isArray(pane.argv) && pane.argv.length > 0) {
      argv = [...pane.argv];
    }

    return {
      paneName: nonEmpty(pane.paneName),
      mod: null,
      props: null,
      cwd: nonEmpty(pane.cwd) ?? nonEmpty(matched?.cwd) ?? nonEmpty(entry.spaceFolder),
      argv,
      resumeKind: pane.resumeKind ?? null,
      resumeSessionId: effectiveId,
      resumed,
      matchedTranscript: matched,
    };
  });
}

function buildPlanTabs(entry, options) {
  if (Array.isArray(entry?.tabs) && entry.tabs.length > 0) {
    const ordered = [...entry.tabs].sort((a, b) => {
      const ia = Number.isFinite(a?.tabIndex) ? a.tabIndex : Number.MAX_SAFE_INTEGER;
      const ib = Number.isFinite(b?.tabIndex) ? b.tabIndex : Number.MAX_SAFE_INTEGER;
      return ia - ib;
    });
    return ordered.map((tab, idx) => {
      const tabIndex =
        Number.isFinite(tab?.tabIndex) && tab.tabIndex > 0 ? tab.tabIndex : idx + 1;
      const tabNamed = Boolean(tab?.tabNamed);
      return {
        tabId: nonEmpty(tab?.tabId),
        tabName: tabNamed ? nonEmpty(tab?.tabName) : null,
        tabNamed,
        tabIndex,
        active: Boolean(tab?.active),
        panes: buildPlanPanesFromList(tab?.panes, entry, options),
      };
    });
  }
  const tabIndex =
    Number.isFinite(entry?.tabIndex) && entry.tabIndex > 0 ? entry.tabIndex : 1;
  const tabNamed = Boolean(entry?.tabNamed);
  return [
    {
      tabId: nonEmpty(entry?.tabId),
      tabName: tabNamed ? nonEmpty(entry?.tabName) : null,
      tabNamed,
      tabIndex,
      active: true,
      panes: buildPlanPanesFromList(entry?.panes, entry, options),
    },
  ];
}

/**
 * Resolves a structural restoration plan for a closed pane/tab/space entry.
 * @param {any} entry
 * @param {Array<any>} [liveSpaces=[]]
 * @param {Array<any>} [livePanes=[]]
 * @param {{ placement?: "original" | "current-space-tab" | "current-tab-split", useResume?: boolean, transcripts?: Array<any>, liveAgents?: Array<any>, focused?: any }} [options={}]
 * @returns {object}
 */
export function resolveRestorePlan(entry, liveSpaces = [], livePanes = [], options = {}) {
  const placement = options.placement ?? "original";
  const planTabs = buildPlanTabs(entry, options);
  const panes = planTabs.flatMap((t) => t.panes);
  const { activeSpace, activeTab, activePane } = resolveFocusedContext(
    liveSpaces,
    livePanes,
    options.focused,
  );

  const origSpace = entry.spaceId ? liveSpaces.find((s) => s.id === entry.spaceId) ?? null : null;
  const origTab =
    origSpace && entry.tabId
      ? (origSpace.tabs ?? []).find((t) => t.id === entry.tabId) ?? null
      : null;

  const defaultSpaceFolder =
    nonEmpty(entry.spaceFolder) ?? panes.find((p) => p.cwd)?.cwd ?? null;

  let mode;
  let targetSpaceId = null;
  let targetTabId = null;
  let survivingPaneId = null;
  let tabIndex = null;
  let tabName = entry.tabNamed ? nonEmpty(entry.tabName) : null;
  let spaceName = entry.spaceNamed ? nonEmpty(entry.spaceName) : null;
  let machine = entry.machine ?? null;
  let spaceFolder = defaultSpaceFolder;
  let destinationLabel;

  if (placement === "current-tab-split") {
    if (activeSpace && activeTab) {
      mode = "same-tab-split";
      targetSpaceId = activeSpace.id;
      targetTabId = activeTab.id;
      survivingPaneId = activePane?.pane ?? null;
      machine = activeSpace.machine ?? null;
      spaceFolder = defaultSpaceFolder ?? nonEmpty(activeSpace.folder);
      destinationLabel = `現在のタブ「${activeTab.name}」に分割して開く`;
    } else if (activeSpace) {
      mode = "same-space-tab";
      targetSpaceId = activeSpace.id;
      machine = activeSpace.machine ?? null;
      spaceFolder = defaultSpaceFolder ?? nonEmpty(activeSpace.folder);
      destinationLabel = `現在のスペース「${activeSpace.name}」の新しいタブで開く`;
    } else {
      mode = "recreate-space";
      destinationLabel =
        planTabs.length > 1
          ? `新しいスペース (${planTabs.length} タブ) で開く`
          : "新しいスペースで開く";
    }
  } else if (placement === "current-space-tab") {
    if (activeSpace) {
      mode = "same-space-tab";
      targetSpaceId = activeSpace.id;
      machine = activeSpace.machine ?? null;
      spaceFolder = defaultSpaceFolder ?? nonEmpty(activeSpace.folder);
      destinationLabel = `現在のスペース「${activeSpace.name}」の新しいタブで開く`;
    } else {
      mode = "recreate-space";
      destinationLabel =
        planTabs.length > 1
          ? `新しいスペース (${planTabs.length} タブ) で開く`
          : "新しいスペースで開く";
    }
  } else {
    // "original"
    if (origSpace && origTab) {
      const surviving =
        livePanes.find((p) => p.tab === origTab.id && p.focused) ??
        livePanes.find((p) => p.tab === origTab.id) ??
        null;
      mode = "same-tab-split";
      targetSpaceId = origSpace.id;
      targetTabId = origTab.id;
      survivingPaneId = surviving?.pane ?? null;
      machine = origSpace.machine ?? entry.machine ?? null;
      spaceFolder = defaultSpaceFolder ?? nonEmpty(origSpace.folder);
      destinationLabel = `元のタブ「${origTab.name}」に分割して開く`;
    } else if (origSpace) {
      mode = "same-space-tab";
      targetSpaceId = origSpace.id;
      tabIndex = Number.isFinite(entry.tabIndex) && entry.tabIndex > 0 ? entry.tabIndex : null;
      machine = origSpace.machine ?? entry.machine ?? null;
      spaceFolder = defaultSpaceFolder ?? nonEmpty(origSpace.folder);
      destinationLabel = `元のスペース「${origSpace.name}」の新しいタブで開く`;
    } else {
      mode = "recreate-space";
      if (planTabs.length > 1) {
        destinationLabel = spaceName
          ? `Space「${spaceName}」(${planTabs.length} タブ) を再作成して復元`
          : `新しいスペース (${planTabs.length} タブ) を再作成して復元`;
      } else {
        destinationLabel = spaceName
          ? `新しいスペース「${spaceName}」を作り直して開く`
          : "新しいスペースを作り直して開く";
      }
    }
  }

  return {
    kind: "closed-entry",
    entryId: entry.id,
    placement,
    mode,
    targetSpaceId,
    targetTabId,
    survivingPaneId,
    tabIndex,
    tabName,
    spaceName,
    spaceFolder,
    machine,
    panes,
    tabs: mode === "recreate-space" ? planTabs : null,
    destinationLabel,
  };
}

/**
 * Resolves a structural restoration plan for a past Claude Code or Codex conversation.
 * @param {any} session
 * @param {Array<any>} [liveSpaces=[]]
 * @param {Array<any>} [livePanes=[]]
 * @param {{ placement?: "matched-space-tab" | "current-space-tab" | "current-tab-split", useResume?: boolean, focused?: any }} [options={}]
 * @returns {object}
 */
export function resolveConversationRestorePlan(
  session,
  liveSpaces = [],
  livePanes = [],
  options = {},
) {
  const placement = options.placement ?? "matched-space-tab";
  const useResume = options.useResume !== false;
  const kind = session?.kind === "codex" ? "codex" : "claude";
  const safeId = sanitizeSessionId(session?.id);
  const argv = useResume && safeId ? buildResumeArgv(kind, safeId) : [kind];
  const cwd = nonEmpty(session?.cwd);

  const pane = {
    paneName: null,
    mod: null,
    props: null,
    cwd,
    argv: argv ?? [kind],
    resumeKind: kind,
    resumeSessionId: safeId,
    resumed: Boolean(useResume && safeId && argv),
    matchedTranscript: null,
  };

  const localSpaces = liveSpaces.filter((s) => (s?.machine ?? null) === null);
  const { activeSpace, activeTab, activePane } = resolveFocusedContext(
    liveSpaces,
    livePanes,
    options.focused,
  );
  const activeLocalSpace =
    (activeSpace && (activeSpace.machine ?? null) === null ? activeSpace : null) ??
    localSpaces.find((s) => s.active) ??
    localSpaces[0] ??
    null;

  let mode;
  let targetSpaceId = null;
  let targetTabId = null;
  let survivingPaneId = null;
  let spaceFolder = cwd;
  let destinationLabel;

  if (placement === "current-tab-split") {
    if (activeSpace && (activeSpace.machine ?? null) === null && activeTab) {
      mode = "same-tab-split";
      targetSpaceId = activeSpace.id;
      targetTabId = activeTab.id;
      survivingPaneId = activePane?.pane ?? null;
      spaceFolder = cwd ?? nonEmpty(activeSpace.folder);
      destinationLabel = `現在のタブ「${activeTab.name}」に分割して開く`;
    } else if (activeLocalSpace) {
      mode = "same-space-tab";
      targetSpaceId = activeLocalSpace.id;
      spaceFolder = cwd ?? nonEmpty(activeLocalSpace.folder);
      destinationLabel = `現在のスペース「${activeLocalSpace.name}」の新しいタブで開く`;
    } else {
      mode = "recreate-space";
      destinationLabel = "新しいスペースで開く";
    }
  } else if (placement === "current-space-tab") {
    if (activeLocalSpace) {
      mode = "same-space-tab";
      targetSpaceId = activeLocalSpace.id;
      spaceFolder = cwd ?? nonEmpty(activeLocalSpace.folder);
      destinationLabel = `現在のスペース「${activeLocalSpace.name}」の新しいタブで開く`;
    } else {
      mode = "recreate-space";
      destinationLabel = "新しいスペースで開く";
    }
  } else {
    // "matched-space-tab"
    const matchedSpace = cwd ? findBestSpaceForCwd(cwd, liveSpaces, livePanes) : null;
    if (matchedSpace) {
      mode = "same-space-tab";
      targetSpaceId = matchedSpace.id;
      spaceFolder = cwd ?? nonEmpty(matchedSpace.folder);
      destinationLabel = `一致するスペース「${matchedSpace.name}」の新しいタブで開く`;
    } else if (activeLocalSpace) {
      mode = "same-space-tab";
      targetSpaceId = activeLocalSpace.id;
      spaceFolder = cwd ?? nonEmpty(activeLocalSpace.folder);
      destinationLabel = `現在のスペース「${activeLocalSpace.name}」の新しいタブで開く`;
    } else {
      mode = "recreate-space";
      destinationLabel = "新しいスペースで開く";
    }
  }

  return {
    kind: "conversation",
    sessionId: safeId,
    placement,
    mode,
    targetSpaceId,
    targetTabId,
    survivingPaneId,
    tabIndex: null,
    tabName: null,
    spaceName: null,
    spaceFolder,
    machine: null,
    panes: [pane],
    destinationLabel,
  };
}

async function resolveFolderForExecution(rawFolder, fallbackSpaceFolder, machine, checkPathExists) {
  const folder = normalizePath(rawFolder);
  if (!folder) return { folder: null, warning: null };
  if (machine !== null && machine !== undefined) {
    return { folder: rawFolder, warning: null };
  }
  if (typeof checkPathExists !== "function") {
    return { folder: rawFolder, warning: null };
  }

  try {
    if (await checkPathExists(folder)) {
      return { folder: rawFolder, warning: null };
    }
  } catch {}

  const parent = parentDirectory(folder);
  if (parent && parent !== "/") {
    try {
      if (await checkPathExists(parent)) {
        return {
          folder: parent,
          warning: `元のフォルダが存在しないため親フォルダで開きました: ${parent}`,
        };
      }
    } catch {}
  }

  const spaceFallback = normalizePath(fallbackSpaceFolder);
  if (spaceFallback && spaceFallback !== folder && spaceFallback !== parent) {
    try {
      if (await checkPathExists(spaceFallback)) {
        return {
          folder: spaceFallback,
          warning: `元のフォルダが存在しないためスペースのフォルダで開きました: ${spaceFallback}`,
        };
      }
    } catch {}
  }

  return {
    folder: null,
    warning: `元のフォルダが存在しないためホームフォルダで開きました: ${rawFolder}`,
  };
}

async function pollUntil(predicate, sleep) {
  for (let i = 0; i < POLL_MAX_ATTEMPTS; i++) {
    const val = predicate();
    if (val) return val;
    if (typeof sleep === "function") {
      await sleep(POLL_INTERVAL_MS);
    } else {
      break;
    }
  }
  return predicate();
}

async function openAdditionalPanes(extraPanes, tabId, plan, deps, warnings) {
  if (!extraPanes.length) {
    return { ok: true, partial: false, error: null };
  }
  const { run, panes, sleep, checkPathExists } = deps;

  let anchorPane = await pollUntil(
    () =>
      (panes?.() ?? []).find((p) => p.tab === tabId && p.focused) ??
      (panes?.() ?? []).find((p) => p.tab === tabId) ??
      null,
    sleep,
  );
  if (!anchorPane) {
    const msg =
      "復元先タブのペインを確認できなかったため、一部のペインを復元できず履歴に残しました。";
    warnings.push(msg);
    return { ok: false, partial: true, error: msg };
  }

  for (const pane of extraPanes) {
    const liveInTab = (panes?.() ?? []).filter((p) => p.tab === tabId);
    if (liveInTab.length === 0) {
      const msg =
        "復元先タブのペインが失われたため、一部のペインを復元できず履歴に残しました。";
      warnings.push(msg);
      return { ok: false, partial: true, error: msg };
    }

    const beforePaneIds = new Set(liveInTab.map((p) => p.pane));
    const currentAnchor =
      liveInTab.find((p) => p.pane === anchorPane.pane) ??
      liveInTab.find((p) => p.focused) ??
      liveInTab[liveInTab.length - 1];

    if (pane.mod) {
      run("pane.split", {
        direction: "right",
        pane: currentAnchor.pane,
        mod: pane.mod,
        ...(pane.props != null ? { props: pane.props } : {}),
      });
    } else {
      const resolved = await resolveFolderForExecution(
        pane.cwd ?? plan.spaceFolder,
        plan.spaceFolder,
        plan.machine,
        checkPathExists,
      );
      if (resolved.warning) warnings.push(resolved.warning);
      run("terminal.open", {
        place: "right",
        ...(resolved.folder ? { folder: resolved.folder } : {}),
        ...(pane.argv ? { argv: pane.argv } : {}),
      });
    }

    const created = await pollUntil(
      () =>
        (panes?.() ?? []).find((p) => p.tab === tabId && !beforePaneIds.has(p.pane)) ?? null,
      sleep,
    );
    if (!created) {
      const msg = "一部のペインの復元を確認できなかったため、履歴に残しました。";
      warnings.push(msg);
      return { ok: false, partial: true, error: msg };
    }
    anchorPane = created;
    if (pane.paneName) {
      run("pane.rename", { pane: created.pane, name: pane.paneName });
    }
    run("pane.focus", { pane: created.pane });
  }

  return { ok: true, partial: false, error: null };
}

async function renameFirstPaneInTab(tabId, paneName, beforePaneIds, deps, warnings) {
  if (!paneName) return;
  const { run, panes, sleep } = deps;
  const firstCreatedPane = await pollUntil(
    () =>
      (panes?.() ?? []).find(
        (p) => p.tab === tabId && !beforePaneIds.has(p.pane),
      ) ??
      (panes?.() ?? []).find((p) => p.tab === tabId) ??
      null,
    sleep,
  );
  if (firstCreatedPane) {
    run("pane.rename", { pane: firstCreatedPane.pane, name: paneName });
  } else {
    warnings.push("ペインの作成を確認できなかったため、ペイン名の復元をスキップしました。");
  }
}

function finishRestore({ partial, partialWarning, warnings, spaceId, tabId, notify }) {
  if (partial) {
    const error =
      partialWarning ??
      warnings[warnings.length - 1] ??
      "一部のペイン/タブの復元を確認できなかったため、履歴に残しました。";
    if (typeof notify === "function") {
      notify({ title: "復元が一部完了しませんでした", body: error, level: "warning" });
    }
    return {
      ok: false,
      partial: true,
      error,
      warning: error,
      warnings,
      spaceId: spaceId ?? null,
      tabId: tabId ?? null,
    };
  }
  const warning = warnings[0] ?? null;
  if (warning && typeof notify === "function") {
    notify({ title: "復元時の注意", body: warning, level: "warning" });
  }
  return {
    ok: true,
    partial: false,
    error: null,
    warnings,
    warning,
    spaceId: spaceId ?? null,
    tabId: tabId ?? null,
  };
}

/**
 * Executes a resolved restore plan using structural Herdr commands only.
 * Never sends terminal input.
 * @param {any} plan
 * @param {{ run: Function, spaces: Function, panes: Function, sleep?: Function, checkPathExists?: Function, notify?: Function }} deps
 * @returns {Promise<{ ok: boolean, partial: boolean, error: string | null, warnings: string[], warning: string | null, tabId: string | null, spaceId: string | null }>}
 */
export async function executeRestorePlan(plan, deps) {
  const { run, spaces, panes, sleep, checkPathExists, notify } = deps ?? {};
  if (typeof run !== "function") {
    return {
      ok: false,
      partial: false,
      error: "run コマンドが利用できません。",
      warnings: ["run コマンドが利用できません。"],
      warning: "run コマンドが利用できません。",
      tabId: null,
      spaceId: null,
    };
  }

  const planPanes = Array.isArray(plan?.panes) && plan.panes.length > 0 ? plan.panes : [{}];
  const firstPane = planPanes[0];
  const warnings = [];

  if (plan.mode === "same-tab-split") {
    const allSpaces = spaces?.() ?? [];
    const allPanes = panes?.() ?? [];
    if (plan.targetSpaceId && plan.targetTabId && allSpaces.length > 0) {
      const targetSpace = allSpaces.find((s) => s.id === plan.targetSpaceId) ?? null;
      const targetTab = targetSpace
        ? (targetSpace.tabs ?? []).find((t) => t.id === plan.targetTabId) ?? null
        : null;
      if (!targetSpace || !targetTab) {
        const msg = "復元先のタブが見つからなかったため、履歴に残しました。";
        warnings.push(msg);
        return finishRestore({
          partial: true,
          partialWarning: msg,
          warnings,
          spaceId: plan.targetSpaceId ?? null,
          tabId: plan.targetTabId ?? null,
          notify,
        });
      }
    }

    let anchorPaneId = plan.survivingPaneId ?? null;
    if (plan.targetTabId && allPanes.length > 0) {
      const liveInTab = allPanes.filter((p) => p.tab === plan.targetTabId);
      if (liveInTab.length === 0) {
        const msg = "復元先タブのペインが見つからなかったため、履歴に残しました。";
        warnings.push(msg);
        return finishRestore({
          partial: true,
          partialWarning: msg,
          warnings,
          spaceId: plan.targetSpaceId ?? null,
          tabId: plan.targetTabId ?? null,
          notify,
        });
      }
      if (anchorPaneId && !liveInTab.some((p) => p.pane === anchorPaneId)) {
        anchorPaneId = liveInTab.find((p) => p.focused)?.pane ?? liveInTab[0].pane;
      }
    }

    if (plan.targetSpaceId) run("space.select", { id: plan.targetSpaceId });
    if (plan.targetTabId) run("tab.select", { id: plan.targetTabId });
    if (anchorPaneId) run("pane.focus", { pane: anchorPaneId });

    let partial = false;
    let partialWarning = null;
    for (const pane of planPanes) {
      const currentPanes = panes?.() ?? [];
      if (planPanes.length > 1 && currentPanes.length > 0) {
        if (!currentPanes.some((p) => p.tab === plan.targetTabId)) {
          partial = true;
          partialWarning =
            "復元先タブのペインが失われたため、一部のペインを復元できず履歴に残しました。";
          warnings.push(partialWarning);
          break;
        }
      }
      const beforePaneIds = new Set(
        currentPanes.filter((p) => p.tab === plan.targetTabId).map((p) => p.pane),
      );
      if (pane.mod) {
        run("pane.split", {
          direction: "right",
          ...(anchorPaneId ? { pane: anchorPaneId } : {}),
          mod: pane.mod,
          ...(pane.props != null ? { props: pane.props } : {}),
        });
      } else {
        const resolved = await resolveFolderForExecution(
          pane.cwd ?? plan.spaceFolder,
          plan.spaceFolder,
          plan.machine,
          checkPathExists,
        );
        if (resolved.warning) warnings.push(resolved.warning);
        run("terminal.open", {
          place: "right",
          ...(resolved.folder ? { folder: resolved.folder } : {}),
          ...(pane.argv ? { argv: pane.argv } : {}),
        });
      }
      if (pane.paneName || planPanes.length > 1) {
        const created = await pollUntil(
          () =>
            (panes?.() ?? []).find(
              (p) => p.tab === plan.targetTabId && !beforePaneIds.has(p.pane),
            ) ?? null,
          sleep,
        );
        if (created) {
          anchorPaneId = created.pane;
          if (pane.paneName) {
            run("pane.rename", { pane: created.pane, name: pane.paneName });
          }
          run("pane.focus", { pane: created.pane });
        } else if (planPanes.length > 1) {
          partial = true;
          partialWarning = "一部のペインの復元を確認できなかったため、履歴に残しました。";
          warnings.push(partialWarning);
          break;
        } else {
          warnings.push(
            "ペインの作成を確認できなかったため、ペイン名の復元をスキップしました。",
          );
        }
      }
    }

    return finishRestore({
      partial,
      partialWarning,
      warnings,
      spaceId: plan.targetSpaceId ?? null,
      tabId: plan.targetTabId ?? null,
      notify,
    });
  }

  if (plan.mode === "same-space-tab") {
    const beforeSpace = (spaces?.() ?? []).find((s) => s.id === plan.targetSpaceId);
    const beforeTabIds = new Set((beforeSpace?.tabs ?? []).map((t) => t.id));
    const beforePaneIds = new Set((panes?.() ?? []).map((p) => p.pane));

    if (firstPane.mod) {
      run("tab.new", {
        space: plan.targetSpaceId,
        mod: firstPane.mod,
        ...(firstPane.props != null ? { props: firstPane.props } : {}),
        ...(plan.tabName ? { name: plan.tabName } : {}),
      });
    } else {
      const resolved = await resolveFolderForExecution(
        firstPane.cwd ?? plan.spaceFolder,
        plan.spaceFolder,
        plan.machine,
        checkPathExists,
      );
      if (resolved.warning) warnings.push(resolved.warning);
      run("tab.new", {
        space: plan.targetSpaceId,
        ...(plan.tabName ? { name: plan.tabName } : {}),
        ...(resolved.folder ? { folder: resolved.folder } : {}),
        ...(firstPane.argv ? { argv: firstPane.argv } : {}),
      });
    }

    let createdTab = null;
    let partial = false;
    let partialWarning = null;
    const needsTabId =
      plan.tabIndex != null || planPanes.length > 1 || Boolean(firstPane.paneName);
    if (needsTabId) {
      createdTab = await pollUntil(() => {
        const sp = (spaces?.() ?? []).find((s) => s.id === plan.targetSpaceId);
        return (sp?.tabs ?? []).find((t) => !beforeTabIds.has(t.id)) ?? null;
      }, sleep);

      if (!createdTab) {
        if (planPanes.length > 1) {
          partial = true;
          partialWarning =
            "新しいタブの作成を確認できなかったため、一部のペイン/タブの復元を確認できず履歴に残しました。";
          warnings.push(partialWarning);
        } else {
          const skipped = [];
          if (plan.tabIndex != null) skipped.push("タブ位置の移動");
          if (firstPane.paneName) skipped.push("ペイン名の設定");
          warnings.push(
            `新しいタブの作成を確認できなかったため、${skipped.join("と")}をスキップしました。`,
          );
        }
      } else {
        if (plan.tabIndex != null) {
          const sp = (spaces?.() ?? []).find((s) => s.id === plan.targetSpaceId);
          const tabCount = sp?.tabs?.length ?? 1;
          const clamped = Math.max(1, Math.min(plan.tabIndex, tabCount));
          if (clamped !== createdTab.index) {
            run("tab.move", { id: createdTab.id, index: clamped });
          }
        }

        if (firstPane.paneName) {
          await renameFirstPaneInTab(
            createdTab.id,
            firstPane.paneName,
            beforePaneIds,
            deps,
            warnings,
          );
        }

        if (planPanes.length > 1) {
          run("space.select", { id: plan.targetSpaceId });
          run("tab.select", { id: createdTab.id });
          const extraRes = await openAdditionalPanes(
            planPanes.slice(1),
            createdTab.id,
            plan,
            deps,
            warnings,
          );
          if (!extraRes.ok) {
            partial = true;
            partialWarning = extraRes.error;
          }
        }
      }
    }

    return finishRestore({
      partial,
      partialWarning,
      warnings,
      spaceId: plan.targetSpaceId ?? null,
      tabId: createdTab?.id ?? null,
      notify,
    });
  }

  // "recreate-space"
  const planTabs =
    Array.isArray(plan?.tabs) && plan.tabs.length > 0
      ? plan.tabs.map((tab, idx) => ({
          tabName: tab?.tabNamed === false ? null : nonEmpty(tab?.tabName),
          tabIndex:
            Number.isFinite(tab?.tabIndex) && tab.tabIndex > 0 ? tab.tabIndex : idx + 1,
          active: Boolean(tab?.active),
          panes: Array.isArray(tab?.panes) && tab.panes.length > 0 ? tab.panes : [{}],
        }))
      : [
          {
            tabName: plan?.tabNamed === false ? null : nonEmpty(plan?.tabName),
            tabIndex: 1,
            active: true,
            panes: planPanes,
          },
        ];

  const firstTab = planTabs[0];
  const firstTabPanes = firstTab.panes;
  const leadFirstPane = firstTabPanes[0];
  const extraTabs = planTabs.slice(1);

  const beforeSpaceIds = new Set((spaces?.() ?? []).map((s) => s.id));
  const beforePaneIds = new Set((panes?.() ?? []).map((p) => p.pane));

  let createdSpace = null;
  let firstCreatedTab = null;
  let activeCreatedTabId = null;
  let partial = false;
  let partialWarning = null;

  if (leadFirstPane.mod) {
    const resolved = await resolveFolderForExecution(
      plan.spaceFolder ?? leadFirstPane.cwd,
      plan.spaceFolder,
      plan.machine,
      checkPathExists,
    );
    if (resolved.warning) warnings.push(resolved.warning);
    run("space.new", {
      ...(plan.spaceName ? { name: plan.spaceName } : {}),
      ...(resolved.folder ? { folder: resolved.folder } : {}),
      machine: plan.machine ?? "",
    });
    createdSpace = await pollUntil(
      () => (spaces?.() ?? []).find((s) => !beforeSpaceIds.has(s.id)) ?? null,
      sleep,
    );
    if (!createdSpace) {
      partial = true;
      partialWarning =
        "新しいスペースの作成を確認できなかったため、一部のペイン/タブの復元を確認できず履歴に残しました。";
      warnings.push(partialWarning);
    } else {
      const placeholderTabId = createdSpace.tabs?.[0]?.id ?? null;
      const beforeModTabIds = new Set((createdSpace.tabs ?? []).map((t) => t.id));
      const beforeModPaneIds = new Set((panes?.() ?? []).map((p) => p.pane));
      run("tab.new", {
        space: createdSpace.id,
        mod: leadFirstPane.mod,
        ...(leadFirstPane.props != null ? { props: leadFirstPane.props } : {}),
        ...(firstTab.tabName ? { name: firstTab.tabName } : {}),
      });
      const modTab = await pollUntil(() => {
        const sp = (spaces?.() ?? []).find((s) => s.id === createdSpace.id);
        return (sp?.tabs ?? []).find((t) => !beforeModTabIds.has(t.id)) ?? null;
      }, sleep);
      if (!modTab) {
        partial = true;
        partialWarning =
          "Mod タブの作成を確認できなかったため、一部のペイン/タブの復元を確認できず履歴に残しました。";
        warnings.push(partialWarning);
      } else {
        firstCreatedTab = modTab;
        if (placeholderTabId) {
          run("tab.close", { id: placeholderTabId, confirmed: true });
        }
        if (leadFirstPane.paneName) {
          await renameFirstPaneInTab(
            modTab.id,
            leadFirstPane.paneName,
            beforeModPaneIds,
            deps,
            warnings,
          );
        }
        if (firstTabPanes.length > 1) {
          run("space.select", { id: createdSpace.id });
          run("tab.select", { id: modTab.id });
          const extraRes = await openAdditionalPanes(
            firstTabPanes.slice(1),
            modTab.id,
            plan,
            deps,
            warnings,
          );
          if (!extraRes.ok) {
            partial = true;
            partialWarning = extraRes.error;
          }
        }
      }
    }
  } else {
    const resolved = await resolveFolderForExecution(
      leadFirstPane.cwd ?? plan.spaceFolder,
      plan.spaceFolder,
      plan.machine,
      checkPathExists,
    );
    if (resolved.warning) warnings.push(resolved.warning);

    run("space.new", {
      ...(plan.spaceName ? { name: plan.spaceName } : {}),
      ...(resolved.folder ? { folder: resolved.folder } : {}),
      ...(firstTab.tabName ? { tab: firstTab.tabName } : {}),
      ...(leadFirstPane.argv ? { argv: leadFirstPane.argv } : {}),
      machine: plan.machine ?? "",
    });

    const needsSpacePoll =
      planTabs.length > 1 || firstTabPanes.length > 1 || Boolean(leadFirstPane.paneName);
    if (needsSpacePoll) {
      const found = await pollUntil(() => {
        const sp = (spaces?.() ?? []).find((s) => !beforeSpaceIds.has(s.id)) ?? null;
        const tb = sp?.tabs?.[0] ?? null;
        return sp && tb ? { space: sp, tab: tb } : null;
      }, sleep);

      if (!found) {
        createdSpace = (spaces?.() ?? []).find((s) => !beforeSpaceIds.has(s.id)) ?? null;
        firstCreatedTab = createdSpace?.tabs?.[0] ?? null;
        if (planTabs.length > 1 || firstTabPanes.length > 1) {
          partial = true;
          partialWarning =
            "新しいスペースの作成を確認できなかったため、一部のペイン/タブの復元を確認できず履歴に残しました。";
          warnings.push(partialWarning);
        } else {
          warnings.push(
            "新しいスペースの作成を確認できなかったため、ペイン名の復元をスキップしました。",
          );
        }
      } else {
        createdSpace = found.space;
        firstCreatedTab = found.tab;
        if (leadFirstPane.paneName) {
          await renameFirstPaneInTab(
            firstCreatedTab.id,
            leadFirstPane.paneName,
            beforePaneIds,
            deps,
            warnings,
          );
        }
        if (firstTabPanes.length > 1) {
          run("space.select", { id: createdSpace.id });
          run("tab.select", { id: firstCreatedTab.id });
          const extraRes = await openAdditionalPanes(
            firstTabPanes.slice(1),
            firstCreatedTab.id,
            plan,
            deps,
            warnings,
          );
          if (!extraRes.ok) {
            partial = true;
            partialWarning = extraRes.error;
          }
        }
      }
    }
  }

  if (extraTabs.length > 0 && createdSpace && !partial) {
    for (const tab of extraTabs) {
      const spSnap = (spaces?.() ?? []).find((s) => s.id === createdSpace.id);
      const beforeExtraTabIds = new Set((spSnap?.tabs ?? []).map((t) => t.id));
      const beforeExtraPaneIds = new Set((panes?.() ?? []).map((p) => p.pane));
      const tabPanes = tab.panes;
      const leadPane = tabPanes[0];

      if (leadPane.mod) {
        run("tab.new", {
          space: createdSpace.id,
          mod: leadPane.mod,
          ...(leadPane.props != null ? { props: leadPane.props } : {}),
          ...(tab.tabName ? { name: tab.tabName } : {}),
        });
      } else {
        const resolvedTab = await resolveFolderForExecution(
          leadPane.cwd ?? plan.spaceFolder,
          plan.spaceFolder,
          plan.machine,
          checkPathExists,
        );
        if (resolvedTab.warning) warnings.push(resolvedTab.warning);
        run("tab.new", {
          space: createdSpace.id,
          ...(tab.tabName ? { name: tab.tabName } : {}),
          ...(resolvedTab.folder ? { folder: resolvedTab.folder } : {}),
          ...(leadPane.argv ? { argv: leadPane.argv } : {}),
        });
      }

      const nextTab = await pollUntil(() => {
        const sp = (spaces?.() ?? []).find((s) => s.id === createdSpace.id);
        return (sp?.tabs ?? []).find((t) => !beforeExtraTabIds.has(t.id)) ?? null;
      }, sleep);

      if (!nextTab) {
        partial = true;
        partialWarning =
          "追加タブの作成を確認できなかったため、一部のペイン/タブの復元を確認できず履歴に残しました。";
        warnings.push(partialWarning);
        break;
      }

      if (tab.active && !activeCreatedTabId) {
        activeCreatedTabId = nextTab.id;
      }

      if (leadPane.paneName) {
        await renameFirstPaneInTab(
          nextTab.id,
          leadPane.paneName,
          beforeExtraPaneIds,
          deps,
          warnings,
        );
      }

      if (tabPanes.length > 1) {
        run("space.select", { id: createdSpace.id });
        run("tab.select", { id: nextTab.id });
        const extraRes = await openAdditionalPanes(
          tabPanes.slice(1),
          nextTab.id,
          plan,
          deps,
          warnings,
        );
        if (!extraRes.ok) {
          partial = true;
          partialWarning = extraRes.error;
          break;
        }
      }
    }
  }

  if (planTabs.length > 1 && !partial) {
    const activeTabIndex = planTabs.findIndex((t) => t.active);
    if (activeTabIndex === 0 && firstCreatedTab) {
      run("tab.select", { id: firstCreatedTab.id });
    } else if (activeTabIndex > 0 && activeCreatedTabId) {
      run("tab.select", { id: activeCreatedTabId });
    }
  }

  return finishRestore({
    partial,
    partialWarning,
    warnings,
    spaceId: createdSpace?.id ?? null,
    tabId: activeCreatedTabId ?? firstCreatedTab?.id ?? null,
    notify,
  });
}

/**
 * Removes an entry by ID from stored closed history, keeping version 1 and max cap.
 * @param {{ version?: number, items?: Array<any> } | null | undefined} storedHistory
 * @param {string} entryId
 * @returns {{ version: 1, items: Array<any> }}
 */
export function popClosedEntry(storedHistory, entryId) {
  const items = Array.isArray(storedHistory?.items) ? storedHistory.items : [];
  return {
    version: 1,
    items: items
      .filter((item) => item && item.id !== entryId)
      .slice(0, MAX_CLOSED_HISTORY),
  };
}

/**
 * Records a terminal address in the dismissed list (deduplicated, newest-first, capped at 100).
 * @param {Array<string> | null | undefined} dismissedList
 * @param {string | Array<string>} terminalAddress
 * @returns {string[]}
 */
export function addDismissedTerminal(dismissedList, terminalAddress) {
  const existing = Array.isArray(dismissedList)
    ? dismissedList.filter((addr) => typeof addr === "string" && addr.trim())
    : [];
  const incoming = Array.isArray(terminalAddress) ? terminalAddress : [terminalAddress];
  const validIncoming = incoming
    .filter((addr) => typeof addr === "string" && addr.trim())
    .map((addr) => addr.trim());
  const seen = new Set(validIncoming);
  const deduped = [...validIncoming];
  for (const addr of existing) {
    const trimmed = addr.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      deduped.push(trimmed);
    }
  }
  return deduped.slice(0, MAX_DISMISSED_TERMINALS);
}

/**
 * Replaces leading homeDir with `~` for display.
 * @param {string | null | undefined} fullPath
 * @param {string | null | undefined} homeDir
 * @returns {string}
 */
export function shortPath(fullPath, homeDir) {
  if (typeof fullPath !== "string" || !fullPath) return "";
  const normHome = normalizePath(homeDir);
  const normPath = fullPath.replace(/\\/g, "/");
  if (normHome && normHome !== "/" && (normPath === normHome || normPath.startsWith(`${normHome}/`))) {
    return `~${normPath.slice(normHome.length)}` || "~";
  }
  return fullPath;
}

/**
 * Formats a timestamp as a concise Japanese relative duration.
 * @param {number} ms
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
export function formatRelativeTime(ms, nowMs = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 45) return "たった今";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}時間前`;
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays < 30) return `${diffDays}日前`;
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) return `${diffMonths}か月前`;
  return `${Math.floor(diffDays / 365)}年前`;
}

/**
 * Computes a concise display heading for a closed history entry.
 * @param {any} entry
 * @param {any | null} [matchedTranscript=null]
 * @returns {string}
 */
export function closedEntryHeading(entry, matchedTranscript = null) {
  const panes = Array.isArray(entry?.panes) ? entry.panes : [];
  if (entry?.closedKind === "space") {
    return entry.spaceName || "閉じたスペース";
  }
  if (panes.length > 1) {
    const first = panes[0];
    const namedTab = entry?.tabNamed ? nonEmpty(entry.tabName) : null;
    const base =
      namedTab || first?.paneName || first?.programName || entry?.tabName || "タブ";
    return `${base} (+${panes.length - 1}ペイン)`;
  }
  const pane = panes[0];
  if (!pane) return entry?.tabName || entry?.spaceName || "閉じたセッション";
  if (matchedTranscript) {
    const heading = sessionHeading(matchedTranscript);
    if (heading) return heading;
  }
  if (pane.paneName) return pane.paneName;
  if (pane.mod) return pane.mod;
  const namedTab = entry?.tabNamed ? nonEmpty(entry.tabName) : null;
  if (namedTab) return namedTab;
  if (pane.title && !isPathLikeTitle(pane.title)) {
    const cleaned = cleanAgentTitle(pane.title);
    if (cleaned) {
      return truncateText(cleaned, 60);
    }
  }
  if (pane.argv && pane.argv.length > 0) {
    return truncateText(pane.argv.join(" "), 60);
  }
  return pane.programName || nonEmpty(entry?.tabName) || "シェル";
}

/**
 * Case-insensitive multi-token search matcher across candidate text fields.
 * @param {string} query
 * @param {Array<string | null | undefined>} fields
 * @returns {boolean}
 */
export function matchesSearchQuery(query, fields) {
  const q = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (!q) return true;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return true;
  const haystack = (fields ?? []).filter(Boolean).join(" ").toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}
