/**
 * Self-contained closed-session tracking, transcript matching, and structural
 * restoration logic for `herdr-app-board-tabs`.
 * Pure ESM with zero host/Node imports so it runs in both GPUI VM and Node tests.
 */

export const CLOSED_HISTORY_KEY = "herdr-reopen.closed-history";
export const DISMISSED_TERMINALS_KEY = "herdr-reopen.dismissed-terminals";
export const MAX_CLOSED_HISTORY = 40;
export const MAX_DISMISSED_TERMINALS = 100;

const CLAUDE_TAIL_BYTES = 64 * 1024;
const CODEX_HEAD_BYTES = 256 * 1024;
const CODEX_SCAN_LINES = 400;
const DEFAULT_SCAN_LIMIT = 60;
const MAX_SCAN_LIMIT = 500;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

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

function readDep(valueOrFn) {
  return typeof valueOrFn === "function" ? valueOrFn() : valueOrFn;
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

/**
 * Validates and trims a session ID so it is safe to pass as a CLI argument.
 * Rejects empty strings, leading dashes, "." / "..", and unsafe chars.
 * @param {unknown} id
 * @returns {string | null}
 */
export function sanitizeSessionId(id) {
  if (typeof id !== "string") return null;
  const trimmed = id.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.startsWith("-")) {
    return null;
  }
  return SAFE_SESSION_ID_RE.test(trimmed) ? trimmed : null;
}

/**
 * Extracts a sanitized session ID from `<uuid>.jsonl` or `rollout-...-<uuid>.jsonl`.
 * @param {unknown} filename
 * @returns {string | null}
 */
export function idFromFilename(filename) {
  if (typeof filename !== "string" || !filename) return null;
  const base = filename.replace(/\\/g, "/").split("/").pop() ?? "";
  if (!base) return null;
  const stem = base.endsWith(".jsonl") ? base.slice(0, -6) : base;
  if (!stem) return null;
  const parts = stem.split("-");
  if (parts.length >= 5) {
    const tail = parts.slice(-5);
    if (tail[0].length === 8 && tail[4].length === 12) {
      const uuid = sanitizeSessionId(tail.join("-"));
      if (uuid) return uuid;
    }
  }
  return sanitizeSessionId(stem);
}

export function stripAttachmentMarkers(line) {
  let rest = String(line ?? "");
  while (rest.startsWith("[")) {
    const end = rest.indexOf("]");
    if (end === -1) break;
    rest = rest.slice(end + 1).trimStart();
  }
  return rest;
}

export function firstMeaningfulLine(text) {
  if (typeof text !== "string" || !text) return "";
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripAttachmentMarkers(rawLine.trim());
    if (cleaned) return cleaned;
  }
  return "";
}

export function truncateText(text, max) {
  const s = String(text ?? "");
  if (!max || max <= 0) return "";
  const chars = [...s];
  if (chars.length <= max) return s;
  if (max === 1) return "…";
  return `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

export function sessionHeading(session) {
  const title = nonEmpty(session?.title);
  if (title) return title;
  const line = firstMeaningfulLine(session?.lastPrompt);
  if (line) return truncateText(line, 60);
  return session?.id ?? "";
}

export function parseClaudeTail(text, fallbackId = null, partial = false) {
  let id = null;
  let title = null;
  let lastPrompt = null;
  let cwd = null;
  let branch = null;

  const rawLines = typeof text === "string" ? text.split(/\r?\n/) : [];
  const lines = partial ? rawLines.slice(1) : rawLines;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;

    if (record.type === "ai-title") {
      const nextTitle = nonEmpty(record.aiTitle);
      if (nextTitle) title = nextTitle;
    } else if (record.type === "last-prompt") {
      const nextPrompt = nonEmpty(record.lastPrompt);
      if (nextPrompt) lastPrompt = nextPrompt;
    }

    const sid = sanitizeSessionId(record.sessionId);
    if (sid) id = sid;
    const nextCwd = nonEmpty(record.cwd);
    if (nextCwd) cwd = nextCwd;
    const nextBranch = nonEmpty(record.gitBranch);
    if (nextBranch) branch = nextBranch;
  }

  return {
    id: id ?? sanitizeSessionId(fallbackId),
    title,
    lastPrompt,
    cwd,
    branch,
  };
}

function isCodexInjectedContext(text) {
  return text.startsWith("<") || text.startsWith("# AGENTS.md");
}

export function parseCodexHead(text, fallbackId = null) {
  let id = null;
  let lastPrompt = null;
  let cwd = null;
  let branch = null;

  const rawLines = typeof text === "string" ? text.split(/\r?\n/) : [];
  const limit = Math.min(rawLines.length, CODEX_SCAN_LINES);

  for (let i = 0; i < limit; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) continue;

    const payload =
      record.payload && typeof record.payload === "object" && !Array.isArray(record.payload)
        ? record.payload
        : null;

    if (record.type === "session_meta" && payload) {
      const sid = sanitizeSessionId(payload.session_id ?? payload.id);
      if (sid) id = sid;
      const nextCwd = nonEmpty(payload.cwd);
      if (nextCwd) cwd = nextCwd;
      const nextBranch = nonEmpty(payload.git?.branch);
      if (nextBranch) branch = nextBranch;
    } else if (record.type === "event_msg" && payload) {
      if (payload.type === "user_message") {
        const msg = nonEmpty(payload.message);
        if (msg) {
          lastPrompt = msg;
          break;
        }
      }
    } else if (record.type === "response_item" && payload) {
      if (payload.type === "message" && payload.role === "user" && Array.isArray(payload.content)) {
        for (const part of payload.content) {
          const partText = nonEmpty(part?.text);
          if (partText && !isCodexInjectedContext(partText)) {
            lastPrompt = partText;
            break;
          }
        }
        if (lastPrompt) break;
      }
    }
  }

  return {
    id: id ?? sanitizeSessionId(fallbackId),
    title: null,
    lastPrompt,
    cwd,
    branch,
  };
}

export function isAcceptedClaudeTranscript(rootDir, filePath) {
  if (typeof rootDir !== "string" || typeof filePath !== "string") return false;
  const normRoot = rootDir.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  const normPath = filePath.replace(/\\/g, "/");
  const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
  if (!normPath.startsWith(prefix)) return false;
  const rel = normPath.slice(prefix.length);
  const segments = rel.split("/");
  if (segments.length !== 2) return false;
  const [slug, fileName] = segments;
  if (!slug || slug === "." || slug === "..") return false;
  if (!fileName || fileName === "." || fileName === "..") return false;
  return fileName.endsWith(".jsonl") && fileName.length > 6;
}

export function isAcceptedCodexTranscript(fileName) {
  if (typeof fileName !== "string" || !fileName) return false;
  const base = fileName.replace(/\\/g, "/").split("/").pop() ?? "";
  return base.startsWith("rollout-") && base.endsWith(".jsonl") && base.length > 14;
}

export function buildResumeArgv(kind, sessionId) {
  const safeId = sanitizeSessionId(sessionId);
  if (!safeId) return null;
  if (kind === "claude") return ["claude", "--resume", safeId];
  if (kind === "codex") return ["codex", "resume", safeId];
  return null;
}

/**
 * Self-contained Node script executed via `exec("node", ["-e", SCAN_TRANSCRIPTS_SCRIPT, homeDir, String(limit)])`.
 * Stats and sorts newest-first per tool BEFORE truncating to `limit`, then reads bounded byte slices.
 */
export const SCAN_TRANSCRIPTS_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const CLAUDE_TAIL = ${CLAUDE_TAIL_BYTES};
const CODEX_HEAD = ${CODEX_HEAD_BYTES};
const CODEX_LINES = ${CODEX_SCAN_LINES};
const SAFE_ID = /^[A-Za-z0-9._-]+$/;

const homeDir = process.argv[1] || os.homedir();
const rawLimit = Number(process.argv[2]);
const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), ${MAX_SCAN_LIMIT}) : ${DEFAULT_SCAN_LIMIT};

function sanitizeId(id) {
  if (typeof id !== "string") return null;
  const s = id.trim();
  if (!s || s === "." || s === ".." || s.startsWith("-")) return null;
  return SAFE_ID.test(s) ? s : null;
}

function str(v) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s ? s : null;
}

function idFromFile(filePath) {
  const base = path.basename(filePath);
  const stem = base.endsWith(".jsonl") ? base.slice(0, -6) : base;
  if (!stem) return null;
  const parts = stem.split("-");
  if (parts.length >= 5) {
    const tail = parts.slice(-5);
    if (tail[0].length === 8 && tail[4].length === 12) {
      const u = sanitizeId(tail.join("-"));
      if (u) return u;
    }
  }
  return sanitizeId(stem);
}

function readTail(filePath, size) {
  const partial = size > CLAUDE_TAIL;
  const len = partial ? CLAUDE_TAIL : size;
  const offset = partial ? size - CLAUDE_TAIL : 0;
  if (len <= 0) return { text: "", partial: false };
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(filePath, "r");
  let n = 0;
  try {
    n = fs.readSync(fd, buf, 0, len, offset);
  } finally {
    fs.closeSync(fd);
  }
  return { text: buf.subarray(0, n).toString("utf8"), partial };
}

function readHead(filePath, size) {
  const len = Math.min(size, CODEX_HEAD);
  if (len <= 0) return "";
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(filePath, "r");
  let n = 0;
  try {
    n = fs.readSync(fd, buf, 0, len, 0);
  } finally {
    fs.closeSync(fd);
  }
  return buf.subarray(0, n).toString("utf8");
}

function parseClaude(text, fallbackId, partial) {
  let id = null, title = null, lastPrompt = null, cwd = null, branch = null;
  const raw = text.split(/\\r?\\n/);
  const lines = partial ? raw.slice(1) : raw;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    if (rec.type === "ai-title") {
      const t = str(rec.aiTitle);
      if (t) title = t;
    } else if (rec.type === "last-prompt") {
      const p = str(rec.lastPrompt);
      if (p) lastPrompt = p;
    }
    const sid = sanitizeId(rec.sessionId);
    if (sid) id = sid;
    const c = str(rec.cwd);
    if (c) cwd = c;
    const b = str(rec.gitBranch);
    if (b) branch = b;
  }
  return { id: id || sanitizeId(fallbackId), title, lastPrompt, cwd, branch };
}

function parseCodex(text, fallbackId) {
  let id = null, lastPrompt = null, cwd = null, branch = null;
  const raw = text.split(/\\r?\\n/);
  const maxLines = Math.min(raw.length, CODEX_LINES);
  for (let i = 0; i < maxLines; i++) {
    const trimmed = raw[i].trim();
    if (!trimmed) continue;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    const payload = rec.payload && typeof rec.payload === "object" && !Array.isArray(rec.payload) ? rec.payload : null;
    if (rec.type === "session_meta" && payload) {
      const sid = sanitizeId(payload.session_id ?? payload.id);
      if (sid) id = sid;
      const c = str(payload.cwd);
      if (c) cwd = c;
      const b = str(payload.git && payload.git.branch);
      if (b) branch = b;
    } else if (rec.type === "event_msg" && payload) {
      if (payload.type === "user_message") {
        const m = str(payload.message);
        if (m) { lastPrompt = m; break; }
      }
    } else if (rec.type === "response_item" && payload) {
      if (payload.type === "message" && payload.role === "user" && Array.isArray(payload.content)) {
        for (const part of payload.content) {
          const txt = str(part && part.text);
          if (txt && !txt.startsWith("<") && !txt.startsWith("# AGENTS.md")) {
            lastPrompt = txt;
            break;
          }
        }
        if (lastPrompt) break;
      }
    }
  }
  return { id: id || sanitizeId(fallbackId), title: null, lastPrompt, cwd, branch };
}

function collectClaudeFiles(rootDir) {
  const out = [];
  let projDirs;
  try { projDirs = fs.readdirSync(rootDir, { withFileTypes: true }); } catch { return out; }
  for (const dirEnt of projDirs) {
    if (!dirEnt.isDirectory()) continue;
    const slugDir = path.join(rootDir, dirEnt.name);
    let entries;
    try { entries = fs.readdirSync(slugDir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (!ent.name.endsWith(".jsonl") || ent.name.length <= 6) continue;
      const filePath = path.join(slugDir, ent.name);
      try {
        const st = fs.statSync(filePath);
        if (st.isFile()) out.push({ path: filePath, size: st.size, modifiedMs: st.mtimeMs });
      } catch {}
    }
  }
  return out;
}

function collectCodexFiles(rootDir) {
  const out = [];
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop();
    if (depth > 6) continue;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push({ dir: fullPath, depth: depth + 1 });
      } else if (ent.isFile() && ent.name.startsWith("rollout-") && ent.name.endsWith(".jsonl") && ent.name.length > 14) {
        try {
          const st = fs.statSync(fullPath);
          if (st.isFile()) out.push({ path: fullPath, size: st.size, modifiedMs: st.mtimeMs });
        } catch {}
      }
    }
  }
  return out;
}

const results = [];

const claudeRoot = path.join(homeDir, ".claude", "projects");
const claudeFiles = collectClaudeFiles(claudeRoot);
claudeFiles.sort((a, b) => b.modifiedMs - a.modifiedMs);
for (const file of claudeFiles.slice(0, limit)) {
  try {
    const { text, partial } = readTail(file.path, file.size);
    const parsed = parseClaude(text, idFromFile(file.path), partial);
    if (!parsed.id) continue;
    results.push({
      kind: "claude",
      id: parsed.id,
      title: parsed.title,
      lastPrompt: parsed.lastPrompt,
      cwd: parsed.cwd,
      branch: parsed.branch,
      modifiedMs: Math.round(file.modifiedMs),
      path: file.path,
    });
  } catch {}
}

const codexRoot = path.join(homeDir, ".codex", "sessions");
const codexFiles = collectCodexFiles(codexRoot);
codexFiles.sort((a, b) => b.modifiedMs - a.modifiedMs);
for (const file of codexFiles.slice(0, limit)) {
  try {
    const text = readHead(file.path, file.size);
    const parsed = parseCodex(text, idFromFile(file.path));
    if (!parsed.id) continue;
    results.push({
      kind: "codex",
      id: parsed.id,
      title: null,
      lastPrompt: parsed.lastPrompt,
      cwd: parsed.cwd,
      branch: parsed.branch,
      modifiedMs: Math.round(file.modifiedMs),
      path: file.path,
    });
  } catch {}
}

results.sort((a, b) => b.modifiedMs - a.modifiedMs);
process.stdout.write(JSON.stringify(results));
`;

const MISSING_EXEC_ERROR_RE = /enoent|no such file|cannot run|not found|permission denied/i;
const MISSING_BINARY_STDERR_RE = /command not found|no such file/i;

function isMissingExecError(err) {
  if (!err) return false;
  if (err.code === "ENOENT" || err.code === "EACCES") return true;
  return MISSING_EXEC_ERROR_RE.test(String(err?.message ?? err));
}

function isMissingBinaryResult(res) {
  if (!res || res.code === 0) return false;
  if (res.code === 126 || res.code === 127) return true;
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  return MISSING_BINARY_STDERR_RE.test(stderr);
}

/**
 * Builds ordered command/argv candidates for running the bounded transcript scan
 * across environments where GUI launchd PATH lacks mise/Homebrew/Volta/asdf node.
 * @param {string} homeDir
 * @param {number} [limit=DEFAULT_SCAN_LIMIT]
 * @returns {Array<{ command: string, args: string[] }>}
 */
export function nodeScanCandidates(homeDir, limit = DEFAULT_SCAN_LIMIT) {
  const rawLimit = Number(limit);
  const clampedLimit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.floor(rawLimit), MAX_SCAN_LIMIT)
      : DEFAULT_SCAN_LIMIT;
  const rawHome = typeof homeDir === "string" ? homeDir.trim() : "";
  const normHome = rawHome.replace(/\/+$/, "");
  const scriptArgs = ["-e", SCAN_TRANSCRIPTS_SCRIPT, rawHome, String(clampedLimit)];
  const candidates = [{ command: "node", args: [...scriptArgs] }];
  if (normHome) {
    candidates.push(
      {
        command: `${normHome}/.local/share/mise/installs/node/latest/bin/node`,
        args: [...scriptArgs],
      },
      {
        command: `${normHome}/.local/share/mise/shims/node`,
        args: [...scriptArgs],
      },
    );
  }
  candidates.push(
    { command: "/opt/homebrew/bin/node", args: [...scriptArgs] },
    { command: "/usr/local/bin/node", args: [...scriptArgs] },
  );
  if (normHome) {
    candidates.push(
      { command: `${normHome}/.volta/bin/node`, args: [...scriptArgs] },
      { command: `${normHome}/.asdf/shims/node`, args: [...scriptArgs] },
    );
  }
  candidates.push({
    command: "/bin/zsh",
    args: ["-lc", 'exec node "$@"', "zsh", ...scriptArgs],
  });
  return candidates;
}

/**
 * Scans Claude Code and Codex transcripts via bounded Node subprocess.
 * @param {{ exec: Function, homeDir: string, limit?: number }} options
 */
export async function scanTranscripts({ exec, homeDir, limit = DEFAULT_SCAN_LIMIT }) {
  if (typeof exec !== "function") {
    return { ok: false, sessions: [], error: "exec 関数が利用できません。" };
  }
  if (typeof homeDir !== "string" || !homeDir.trim()) {
    return { ok: false, sessions: [], error: "ホームディレクトリが不明です。" };
  }

  const candidates = nodeScanCandidates(homeDir, limit);
  let res = null;
  let lastError = null;

  for (const candidate of candidates) {
    try {
      const attempt = await exec(candidate.command, candidate.args, {
        timeout: 8000,
      });
      if (attempt && attempt.code === 0) {
        res = attempt;
        break;
      }
      const detail = (attempt?.stderr || attempt?.stdout || "").trim();
      const errMsg =
        detail || `会話履歴スキャンが終了コード ${attempt?.code ?? "unknown"} で失敗しました。`;
      if (isMissingBinaryResult(attempt)) {
        lastError = errMsg;
        continue;
      }
      return {
        ok: false,
        sessions: [],
        error: errMsg,
      };
    } catch (err) {
      const errMsg = `会話履歴スキャンに失敗しました: ${String(err?.message ?? err)}`;
      if (isMissingExecError(err)) {
        lastError = errMsg;
        continue;
      }
      return {
        ok: false,
        sessions: [],
        error: errMsg,
      };
    }
  }

  if (!res) {
    return {
      ok: false,
      sessions: [],
      error: lastError || "会話履歴スキャンに失敗しました: node が見つかりません。",
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(res.stdout || "[]");
  } catch (err) {
    return {
      ok: false,
      sessions: [],
      error: `会話履歴の JSON 解析に失敗しました: ${String(err?.message ?? err)}`,
    };
  }

  if (!Array.isArray(parsed)) {
    return { ok: false, sessions: [], error: "会話履歴の形式が不正です。" };
  }

  const sessions = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const kind = item.kind === "claude" || item.kind === "codex" ? item.kind : null;
    const id = sanitizeSessionId(item.id);
    if (!kind || !id) continue;
    sessions.push({
      kind,
      id,
      title: nonEmpty(item.title),
      lastPrompt: nonEmpty(item.lastPrompt),
      cwd: nonEmpty(item.cwd),
      branch: nonEmpty(item.branch),
      modifiedMs: Number.isFinite(item.modifiedMs) ? item.modifiedMs : 0,
      path: nonEmpty(item.path) ?? "",
    });
  }

  sessions.sort((a, b) => b.modifiedMs - a.modifiedMs);
  return { ok: true, sessions, error: null };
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
 * @param {any} term
 * @param {Array<any>} [liveSpaces=[]]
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
  const argv = Array.isArray(pane.argv) ? pane.argv.map((x) => String(x)) : null;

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
 * Returns true for ephemeral request-bridge panes that should never be tracked or restored.
 * @param {any} pane
 * @returns {boolean}
 */
export function isIgnoredPane(pane) {
  if (!pane || typeof pane !== "object") return true;
  if (pane.mod === "annotator-request-bridge") return true;
  const p = pane.props && typeof pane.props === "object" ? pane.props : null;
  if (!p) return false;
  if (p.mod === "annotator-request-bridge") return true;
  if (
    p.bridge === true ||
    p.annotatorRequestBridge === true ||
    p.isAnnotatorRequestBridge === true ||
    p.__bridge === true
  ) {
    return true;
  }
  if (typeof p.bridgeAckPath === "string" && p.bridgeAckPath.trim().length > 0) {
    return true;
  }
  return false;
}

function machineKey(machine) {
  return typeof machine === "string" && machine.trim().length > 0 ? machine.trim() : null;
}

function buildPaneSnapshotRecord(pane, termByAddress) {
  const paneId = nonEmpty(pane?.pane) ?? nonEmpty(pane?.paneId);
  const terminal = nonEmpty(pane?.terminal);
  const mod = nonEmpty(pane?.mod);
  const props = pane?.props && typeof pane.props === "object" ? { ...pane.props } : null;

  if (mod && !terminal) {
    return {
      paneId,
      paneName: nonEmpty(pane?.name) ?? nonEmpty(pane?.paneName),
      terminal: null,
      mod,
      props,
      cwd: nonEmpty(pane?.cwd) ?? nonEmpty(props?.cwd) ?? null,
      argv: null,
      rawArgv: [],
      title: nonEmpty(pane?.title),
      programKey: nonEmpty(pane?.program?.key) ?? "mod",
      programName: nonEmpty(pane?.program?.name) ?? mod,
      app: null,
      isAgent: false,
      resumeKind: null,
      resumeSessionId: null,
    };
  }

  const term = terminal ? termByAddress.get(terminal) ?? null : null;
  const rawArgv = Array.isArray(term?.argv)
    ? term.argv.map((x) => String(x))
    : Array.isArray(pane?.argv)
      ? pane.argv.map((x) => String(x))
      : [];
  const rawApp =
    nonEmpty(pane?.app) ??
    nonEmpty(term?.app) ??
    nonEmpty(term?.report?.app) ??
    null;
  const program = pane?.program ?? term?.program ?? null;
  const foreground = term?.foreground ?? pane?.foreground ?? null;
  const unwrapped = unwrapTerminalArgv(rawArgv, foreground, program, rawApp);

  const resumeKind = unwrapped.resumeKind;
  const programKey =
    nonEmpty(program?.key) ??
    resumeKind ??
    (unwrapped.isPlainShell
      ? "shell"
      : unwrapped.argv?.[0]
        ? baseName(unwrapped.argv[0])
        : "program");
  const programName =
    nonEmpty(program?.name) ??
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
  const isAgent = Boolean(program?.agent || resumeKind || app);

  return {
    paneId,
    paneName: nonEmpty(pane?.name) ?? nonEmpty(pane?.paneName) ?? nonEmpty(term?.name),
    terminal,
    mod,
    props,
    cwd: nonEmpty(pane?.cwd) ?? nonEmpty(term?.cwd) ?? null,
    argv: unwrapped.argv,
    rawArgv,
    title: nonEmpty(pane?.title) ?? nonEmpty(term?.title),
    programKey,
    programName,
    app,
    isAgent,
    resumeKind,
    resumeSessionId: unwrapped.resumeSessionId,
  };
}

/**
 * Builds a structured snapshot of live spaces, tabs, panes, and machine layout readiness.
 * @param {{ spaces?: Array<any>, panes?: Array<any>, terminals?: Array<any>, machines?: Array<any> }} [input]
 */
export function createSnapshot({
  spaces = [],
  panes = [],
  terminals = [],
  machines,
} = {}) {
  const spaceList = Array.isArray(spaces) ? spaces : [];
  const paneList = Array.isArray(panes) ? panes : [];
  const termList = Array.isArray(terminals) ? terminals : [];

  const hasMachinesInfo = Array.isArray(machines);
  const machineStates = new Map();
  if (hasMachinesInfo) {
    for (const m of machines) {
      if (!m || typeof m !== "object") continue;
      machineStates.set(machineKey(m.name), m.layout);
    }
  }

  const termByAddress = new Map();
  for (const term of termList) {
    const addr = nonEmpty(term?.address);
    if (addr) termByAddress.set(addr, term);
  }

  const panesByTab = new Map();
  for (const pane of paneList) {
    const tabId = nonEmpty(pane?.tab);
    if (!tabId) continue;
    let bucket = panesByTab.get(tabId);
    if (!bucket) {
      bucket = [];
      panesByTab.set(tabId, bucket);
    }
    bucket.push(pane);
  }

  const paneIds = new Set();
  const snapshotSpaces = [];

  for (const space of spaceList) {
    const spaceId = nonEmpty(space?.id);
    if (!spaceId) continue;
    const rawTabs = Array.isArray(space.tabs) ? [...space.tabs] : [];
    rawTabs.sort((a, b) => {
      const ia = Number.isFinite(a?.index) ? a.index : Number.MAX_SAFE_INTEGER;
      const ib = Number.isFinite(b?.index) ? b.index : Number.MAX_SAFE_INTEGER;
      return ia - ib;
    });

    const tabs = [];
    for (let i = 0; i < rawTabs.length; i++) {
      const tab = rawTabs[i];
      const tabId = nonEmpty(tab?.id);
      if (!tabId) continue;
      const index = Number.isFinite(tab.index) && tab.index > 0 ? tab.index : i + 1;
      const tabPanes = (panesByTab.get(tabId) ?? []).map((p) => {
        const rec = buildPaneSnapshotRecord(p, termByAddress);
        if (rec.paneId) paneIds.add(rec.paneId);
        return rec;
      });
      tabs.push({
        id: tabId,
        index,
        name: nonEmpty(tab.name) ?? String(index),
        named: Boolean(tab.named),
        active: Boolean(tab.active),
        panes: tabPanes,
      });
    }

    snapshotSpaces.push({
      id: spaceId,
      name: nonEmpty(space.name) ?? fallbackSpaceName(space.folder),
      named: Boolean(space.named),
      folder: nonEmpty(space.folder),
      machine: machineKey(space.machine),
      active: Boolean(space.active),
      tabs,
    });
  }

  return {
    spaces: snapshotSpaces,
    machineStates,
    hasMachinesInfo,
    paneIds,
  };
}

function isMachineReady(snapshot, machine, overrideMachinesList) {
  const key = machineKey(machine);
  if (Array.isArray(overrideMachinesList)) {
    const found = overrideMachinesList.find((m) => m && machineKey(m.name) === key);
    return found?.layout === "ready";
  }
  if (snapshot?.hasMachinesInfo) {
    return snapshot.machineStates.get(key) === "ready";
  }
  return true;
}

/**
 * Diffs two live snapshots to detect closed panes, tabs, and spaces.
 * Skips machines that are loading or unavailable in either snapshot,
 * ignores empty tabs and `annotator-request-bridge` panes, and returns `[]` on steady state.
 * @param {ReturnType<typeof createSnapshot> | null} prev
 * @param {ReturnType<typeof createSnapshot> | null} curr
 * @param {{ now?: number, machinesList?: Array<any>, seqRef?: { current: number } }} [options]
 */
export function diffSnapshots(prev, curr, { now = Date.now(), machinesList, seqRef } = {}) {
  if (!prev || !curr || !Array.isArray(prev.spaces) || !Array.isArray(curr.spaces)) {
    return [];
  }

  const currSpaceById = new Map(curr.spaces.map((s) => [s.id, s]));
  const currAllPaneIds = curr.paneIds instanceof Set ? curr.paneIds : new Set();

  let localSeq = 0;
  const nextId = () => {
    let n;
    if (seqRef && typeof seqRef === "object") {
      seqRef.current = (Number.isFinite(seqRef.current) ? seqRef.current : 0) + 1;
      n = seqRef.current;
    } else {
      localSeq += 1;
      n = localSeq;
    }
    return `closed-${now}-${n}`;
  };

  const entries = [];

  for (const prevSpace of prev.spaces) {
    const m = prevSpace.machine ?? null;
    if (!isMachineReady(prev, m, undefined) || !isMachineReady(curr, m, machinesList)) {
      continue;
    }

    const currSpace = currSpaceById.get(prevSpace.id);

    if (!currSpace) {
      const orderedNonEmptyTabs = prevSpace.tabs
        .map((tab) => ({
          tab,
          panes: tab.panes.filter(
            (p) => !isIgnoredPane(p) && (!p.paneId || !currAllPaneIds.has(p.paneId)),
          ),
        }))
        .filter((item) => item.panes.length > 0)
        .sort((a, b) => {
          const ia = Number.isFinite(a.tab.index) ? a.tab.index : Number.MAX_SAFE_INTEGER;
          const ib = Number.isFinite(b.tab.index) ? b.tab.index : Number.MAX_SAFE_INTEGER;
          return ia - ib;
        });

      if (orderedNonEmptyTabs.length === 0) continue;

      const primary =
        orderedNonEmptyTabs.find((item) => item.tab.active) ?? orderedNonEmptyTabs[0];

      const tabs = orderedNonEmptyTabs.map((item) => ({
        tabId: item.tab.id,
        tabName: item.tab.name,
        tabNamed: Boolean(item.tab.named),
        tabIndex: item.tab.index,
        active: Boolean(item.tab.active),
        panes: item.panes,
      }));

      entries.push({
        id: nextId(),
        closedAt: now,
        closedKind: "space",
        spaceId: prevSpace.id,
        spaceName: prevSpace.name,
        spaceNamed: prevSpace.named,
        spaceFolder: prevSpace.folder,
        machine: prevSpace.machine,
        tabId: primary.tab.id,
        tabName: primary.tab.name,
        tabNamed: primary.tab.named,
        tabIndex: primary.tab.index,
        panes: primary.panes,
        tabs,
      });
      continue;
    }

    const currTabById = new Map(currSpace.tabs.map((t) => [t.id, t]));

    for (const prevTab of prevSpace.tabs) {
      const recordablePanes = prevTab.panes.filter((p) => !isIgnoredPane(p));
      if (recordablePanes.length === 0) continue;

      const currTab = currTabById.get(prevTab.id);

      if (!currTab) {
        const closedPanes = recordablePanes.filter(
          (p) => !p.paneId || !currAllPaneIds.has(p.paneId),
        );
        if (closedPanes.length === 0) continue;

        entries.push({
          id: nextId(),
          closedAt: now,
          closedKind: "tab",
          spaceId: prevSpace.id,
          spaceName: prevSpace.name,
          spaceNamed: prevSpace.named,
          spaceFolder: prevSpace.folder,
          machine: prevSpace.machine,
          tabId: prevTab.id,
          tabName: prevTab.name,
          tabNamed: prevTab.named,
          tabIndex: prevTab.index,
          panes: closedPanes,
        });
        continue;
      }

      const currTabPaneIds = new Set(
        currTab.panes.map((p) => p.paneId).filter(Boolean),
      );
      const currTabTerminals = new Set(
        currTab.panes.map((p) => p.terminal).filter(Boolean),
      );

      for (const pane of recordablePanes) {
        if (
          pane.paneId &&
          (currTabPaneIds.has(pane.paneId) || currAllPaneIds.has(pane.paneId))
        ) {
          continue;
        }
        if (!pane.paneId && pane.terminal && currTabTerminals.has(pane.terminal)) {
          continue;
        }

        entries.push({
          id: nextId(),
          closedAt: now,
          closedKind: "pane",
          spaceId: prevSpace.id,
          spaceName: prevSpace.name,
          spaceNamed: prevSpace.named,
          spaceFolder: prevSpace.folder,
          machine: prevSpace.machine,
          tabId: prevTab.id,
          tabName: prevTab.name,
          tabNamed: prevTab.named,
          tabIndex: prevTab.index,
          panes: [pane],
        });
      }
    }
  }

  return entries;
}

/**
 * Deduplicates and prepends newly closed entries onto `{ version: 1, items }` capped at 40.
 * @param {{ version?: number, items?: Array<any> } | null | undefined} storedHistory
 * @param {Array<any>} newEntries
 */
export function prependClosedEntries(storedHistory, newEntries) {
  const existing = Array.isArray(storedHistory?.items)
    ? storedHistory.items.filter((x) => x && typeof x === "object" && nonEmpty(x.id))
    : [];

  const existingIds = new Set();
  const existingPaneIds = new Set();
  const existingTerminals = new Set();

  const registerItem = (item) => {
    if (item?.id) existingIds.add(item.id);
    for (const p of collectEntryPanes(item)) {
      if (p?.paneId) existingPaneIds.add(p.paneId);
      if (p?.terminal) existingTerminals.add(p.terminal);
    }
  };

  for (const item of existing) registerItem(item);

  const accepted = [];
  for (const entry of Array.isArray(newEntries) ? newEntries : []) {
    if (!entry || typeof entry !== "object" || !nonEmpty(entry.id)) continue;
    if (existingIds.has(entry.id)) continue;

    const panes = collectEntryPanes(entry);
    const paneIds = panes.map((p) => p?.paneId).filter(Boolean);
    const termAddrs = panes.map((p) => p?.terminal).filter(Boolean);

    if (paneIds.length > 0 && paneIds.every((id) => existingPaneIds.has(id))) {
      continue;
    }
    if (
      paneIds.length === 0 &&
      termAddrs.length > 0 &&
      termAddrs.every((addr) => existingTerminals.has(addr))
    ) {
      continue;
    }
    if (termAddrs.length > 0 && termAddrs.every((addr) => existingTerminals.has(addr))) {
      continue;
    }

    accepted.push(entry);
    registerItem(entry);
  }

  const nextItems = [...accepted, ...existing].slice(0, MAX_CLOSED_HISTORY);
  return {
    changed: accepted.length > 0,
    addedCount: accepted.length,
    history: {
      version: 1,
      items: nextItems,
    },
  };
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
  const tabName = entry.tabNamed ? nonEmpty(entry.tabName) : null;
  const spaceName = entry.spaceNamed ? nonEmpty(entry.spaceName) : null;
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

export function popClosedEntry(storedHistory, entryId) {
  const items = Array.isArray(storedHistory?.items) ? storedHistory.items : [];
  return {
    version: 1,
    items: items
      .filter((item) => item && item.id !== entryId)
      .slice(0, MAX_CLOSED_HISTORY),
  };
}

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

function selectTargetEntry(storedHistory, allTerminals, liveSpaces, dismissedList) {
  const dismissedSet = new Set(
    Array.isArray(dismissedList)
      ? dismissedList.filter((addr) => typeof addr === "string" && addr.trim())
      : [],
  );

  const recordedItems = Array.isArray(storedHistory?.items) ? storedHistory.items : [];
  const recordedCandidates = [];
  for (let i = 0; i < recordedItems.length; i++) {
    const entry = normalizeStoredEntry(recordedItems[i]);
    if (!entry) continue;
    const termAddrs = collectEntryPanes(entry).map((p) => p.terminal).filter(Boolean);
    if (termAddrs.length > 0 && termAddrs.every((addr) => dismissedSet.has(addr))) {
      continue;
    }
    recordedCandidates.push({ entry, order: i });
  }

  if (recordedCandidates.length > 0) {
    recordedCandidates.sort((a, b) => {
      if (b.entry.closedAt !== a.entry.closedAt) return b.entry.closedAt - a.entry.closedAt;
      return a.order - b.order;
    });
    return recordedCandidates[0].entry;
  }

  const coreCandidates = [];
  for (const term of Array.isArray(allTerminals) ? allTerminals : []) {
    if (!term || term.state !== "finished" || !nonEmpty(term.address)) continue;
    const addr = term.address.trim();
    if (dismissedSet.has(addr)) continue;
    const entry = normalizeFinishedTerminal(term, liveSpaces);
    if (entry) coreCandidates.push(entry);
  }

  if (coreCandidates.length === 0) return null;
  coreCandidates.sort((a, b) => b.closedAt - a.closedAt);
  return coreCandidates[0];
}

/**
 * Restores the newest closed pane/tab/space from `CLOSED_HISTORY_KEY`
 * (or falls back to the newest non-dismissed `finished` terminal in `terminals()`).
 * Pops/dismisses the entry and shows a Japanese toast via `notify`.
 * @param {{
 *   shared?: Function,
 *   setShared?: Function,
 *   spaces?: Array<any> | (() => Array<any>),
 *   panes?: Array<any> | (() => Array<any>),
 *   terminals?: Array<any> | (() => Array<any>),
 *   agents?: Array<any> | (() => Array<any>),
 *   focused?: any | (() => any),
 *   run?: Function,
 *   exec?: Function,
 *   home?: string | (() => string),
 *   notify?: Function,
 *   sleep?: Function,
 *   checkPathExists?: Function,
 * }} [deps]
 */
export async function reopenLastClosed({
  shared,
  setShared,
  spaces = [],
  panes = [],
  terminals = [],
  agents = [],
  focused = null,
  run,
  exec,
  home = "",
  notify,
  sleep,
  checkPathExists,
} = {}) {
  const safeNotify = (payload) => {
    if (typeof notify !== "function") return;
    try {
      notify(payload);
    } catch {}
  };

  const spacesGetter = () => {
    const val = readDep(spaces);
    return Array.isArray(val) ? val : [];
  };
  const panesGetter = () => {
    const val = readDep(panes);
    return Array.isArray(val) ? val : [];
  };
  const terminalsGetter = () => {
    const val = readDep(terminals);
    return Array.isArray(val) ? val : [];
  };

  const liveSpaces = spacesGetter();
  const livePanes = panesGetter();
  const allTerminals = terminalsGetter();
  const focusedState = readDep(focused) ?? null;
  const homeDir = String(readDep(home) ?? "");
  const storedHistory = typeof shared === "function" ? shared(CLOSED_HISTORY_KEY) : null;
  const dismissedList =
    (typeof shared === "function" ? shared(DISMISSED_TERMINALS_KEY) : null) ?? [];

  const entry = selectTargetEntry(storedHistory, allTerminals, liveSpaces, dismissedList);
  if (!entry) {
    safeNotify({
      title: "閉じたセッションはありません",
      body: "開き直せる履歴がありません",
      level: "info",
      timeout: 2500,
    });
    return { ok: false, reason: "empty" };
  }

  let transcripts = [];
  const needsTranscriptMatch =
    (entry.machine ?? null) === null &&
    collectEntryPanes(entry).some(
      (p) => Boolean(p?.resumeKind) && !sanitizeSessionId(p?.resumeSessionId),
    );
  if (needsTranscriptMatch && typeof exec === "function" && homeDir) {
    const scan = await scanTranscripts({ exec, homeDir, limit: DEFAULT_SCAN_LIMIT });
    if (scan.ok) transcripts = scan.sessions;
  }

  const rawAgents = readDep(agents);
  const paneById = new Map(livePanes.map((p) => [p.pane, p]));
  const liveAgents =
    Array.isArray(rawAgents) && rawAgents.length > 0
      ? rawAgents.map((a) => ({
          ...a,
          cwd: a?.cwd ?? paneById.get(a?.pane)?.cwd ?? null,
        }))
      : livePanes
          .filter((p) => p && (p.program?.agent || p.app))
          .map((p) => ({
            program: p.program ?? null,
            app: p.app ?? null,
            cwd: p.cwd ?? null,
            title: p.title ?? "",
          }));

  const plan = resolveRestorePlan(entry, liveSpaces, livePanes, {
    placement: "original",
    useResume: true,
    transcripts,
    liveAgents,
    focused: focusedState,
  });

  const res = await executeRestorePlan(plan, {
    run,
    spaces: spacesGetter,
    panes: panesGetter,
    sleep,
    checkPathExists,
  });

  if (!res.ok || res.partial) {
    const isPartial = Boolean(res.partial);
    safeNotify({
      title: isPartial
        ? "一部の復元を確認できませんでした"
        : "セッションを開き直せませんでした",
      body:
        res.error ||
        res.warning ||
        (isPartial
          ? "一部のペイン/タブの復元を確認できなかったため、履歴に残しました"
          : "復元に失敗しました"),
      level: isPartial ? "warning" : "error",
    });
    return {
      ok: false,
      partial: isPartial,
      reason: isPartial ? "partial_restore" : "execute_failed",
      entry,
      plan,
      result: res,
    };
  }

  if (typeof setShared === "function") {
    if (entry.source === "recorded") {
      const currentHistory = typeof shared === "function" ? shared(CLOSED_HISTORY_KEY) : storedHistory;
      setShared(CLOSED_HISTORY_KEY, popClosedEntry(currentHistory, entry.id));
    }
    const termAddrs = collectEntryPanes(entry).map((p) => p.terminal).filter(Boolean);
    if (termAddrs.length > 0) {
      const currentDismissed =
        (typeof shared === "function" ? shared(DISMISSED_TERMINALS_KEY) : dismissedList) ?? [];
      setShared(
        DISMISSED_TERMINALS_KEY,
        addDismissedTerminal(currentDismissed, termAddrs),
      );
    }
  }

  const matched =
    plan.panes.find((p) => p.matchedTranscript)?.matchedTranscript ?? null;
  const heading = closedEntryHeading(entry, matched);
  const resumed = plan.panes.some((p) => Boolean(p.resumed && p.resumeSessionId));

  if (res.warning) {
    safeNotify({
      title: "セッションを開き直しました（注意）",
      body: `${heading} — ${res.warning}`,
      level: "warning",
      timeout: 4000,
    });
  } else {
    safeNotify({
      title: resumed ? "会話を再開しました" : "セッションを開き直しました",
      body: `${heading} — ${plan.destinationLabel}`,
      level: "success",
      timeout: 3000,
    });
  }

  return { ok: true, entry, plan, result: res };
}
