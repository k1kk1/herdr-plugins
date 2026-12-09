// Claude Code & Codex transcript scanning, parsing, and resume argv helpers.
// Pure ESM module with no host/Node imports so it runs in both GPUI VM and Node tests.

const CLAUDE_TAIL_BYTES = 64 * 1024;
const CODEX_HEAD_BYTES = 256 * 1024;
const CODEX_SCAN_LINES = 400;
const DEFAULT_SCAN_LIMIT = 60;
const MAX_SCAN_LIMIT = 500;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Validates and trims a session ID so it is safe to pass as a CLI argument.
 * Rejects empty strings, leading dashes (option injection), "." / "..", and unsafe chars.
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

/**
 * Returns trimmed non-empty string or null.
 * @param {unknown} value
 * @returns {string | null}
 */
function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Strips leading `[...]` attachment markers from a single line.
 * @param {string} line
 * @returns {string}
 */
export function stripAttachmentMarkers(line) {
  let rest = String(line ?? "");
  while (rest.startsWith("[")) {
    const end = rest.indexOf("]");
    if (end === -1) break;
    rest = rest.slice(end + 1).trimStart();
  }
  return rest;
}

/**
 * Returns the first meaningful non-empty line of a prompt after stripping markers.
 * @param {unknown} text
 * @returns {string}
 */
export function firstMeaningfulLine(text) {
  if (typeof text !== "string" || !text) return "";
  for (const rawLine of text.split(/\r?\n/)) {
    const cleaned = stripAttachmentMarkers(rawLine.trim());
    if (cleaned) return cleaned;
  }
  return "";
}

/**
 * Truncates text on Unicode code-point boundaries with an ellipsis.
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function truncateText(text, max) {
  const s = String(text ?? "");
  if (!max || max <= 0) return "";
  const chars = [...s];
  if (chars.length <= max) return s;
  if (max === 1) return "…";
  return `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/**
 * Computes display heading for a transcript session: title -> opening prompt line -> id.
 * @param {{ id?: string, title?: string | null, lastPrompt?: string | null }} session
 * @returns {string}
 */
export function sessionHeading(session) {
  const title = nonEmptyString(session?.title);
  if (title) return title;
  const line = firstMeaningfulLine(session?.lastPrompt);
  if (line) return truncateText(line, 60);
  return session?.id ?? "";
}

/**
 * Parses the tail of a Claude Code `.jsonl` transcript defensively.
 * @param {string} text
 * @param {string | null} [fallbackId=null]
 * @param {boolean} [partial=false]
 * @returns {{ id: string | null, title: string | null, lastPrompt: string | null, cwd: string | null, branch: string | null }}
 */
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
      const nextTitle = nonEmptyString(record.aiTitle);
      if (nextTitle) title = nextTitle;
    } else if (record.type === "last-prompt") {
      const nextPrompt = nonEmptyString(record.lastPrompt);
      if (nextPrompt) lastPrompt = nextPrompt;
    }

    const sid = sanitizeSessionId(record.sessionId);
    if (sid) id = sid;
    const nextCwd = nonEmptyString(record.cwd);
    if (nextCwd) cwd = nextCwd;
    const nextBranch = nonEmptyString(record.gitBranch);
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

/**
 * Checks if a Codex user-role text block is injected context rather than a user prompt.
 * @param {string} text
 * @returns {boolean}
 */
function isCodexInjectedContext(text) {
  return text.startsWith("<") || text.startsWith("# AGENTS.md");
}

/**
 * Parses the head of a Codex rollout `.jsonl` transcript (up to 400 lines).
 * Supports both `event_msg` (`user_message`) and `response_item` (`message` / `user`).
 * @param {string} text
 * @param {string | null} [fallbackId=null]
 * @returns {{ id: string | null, title: null, lastPrompt: string | null, cwd: string | null, branch: string | null }}
 */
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
      const nextCwd = nonEmptyString(payload.cwd);
      if (nextCwd) cwd = nextCwd;
      const nextBranch = nonEmptyString(payload.git?.branch);
      if (nextBranch) branch = nextBranch;
    } else if (record.type === "event_msg" && payload) {
      if (payload.type === "user_message") {
        const msg = nonEmptyString(payload.message);
        if (msg) {
          lastPrompt = msg;
          break;
        }
      }
    } else if (record.type === "response_item" && payload) {
      if (payload.type === "message" && payload.role === "user" && Array.isArray(payload.content)) {
        for (const part of payload.content) {
          const partText = nonEmptyString(part?.text);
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

/**
 * Accepts only direct project transcripts (`<rootDir>/<slug>/<id>.jsonl`),
 * excluding nested subagent transcripts (`<slug>/<id>/subagents/...`).
 * @param {string} rootDir
 * @param {string} filePath
 * @returns {boolean}
 */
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

/**
 * Accepts only Codex rollout transcripts (`rollout-*.jsonl`).
 * @param {string} fileName
 * @returns {boolean}
 */
export function isAcceptedCodexTranscript(fileName) {
  if (typeof fileName !== "string" || !fileName) return false;
  const base = fileName.replace(/\\/g, "/").split("/").pop() ?? "";
  return base.startsWith("rollout-") && base.endsWith(".jsonl") && base.length > 14;
}

/**
 * Builds the CLI argv array to resume a past Claude Code or Codex conversation.
 * Returns null if kind is unsupported or sessionId fails sanitization.
 * @param {string | null | undefined} kind
 * @param {string | null | undefined} sessionId
 * @returns {string[] | null}
 */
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
 * @returns {Promise<{ ok: boolean, sessions: Array<object>, error: string | null }>}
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
      title: nonEmptyString(item.title),
      lastPrompt: nonEmptyString(item.lastPrompt),
      cwd: nonEmptyString(item.cwd),
      branch: nonEmptyString(item.branch),
      modifiedMs: Number.isFinite(item.modifiedMs) ? item.modifiedMs : 0,
      path: nonEmptyString(item.path) ?? "",
    });
  }

  sessions.sort((a, b) => b.modifiedMs - a.modifiedMs);
  return { ok: true, sessions, error: null };
}
