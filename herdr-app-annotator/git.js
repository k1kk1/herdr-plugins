// Strictly read-only Git adapter using dependency-injected `exec` and `readTextFile`.
// Every git call uses `--no-optional-locks`, disables fsmonitor and auto-index-refresh,
// and passes an explicit allowlist of read-only subcommands.

import {
  mergeFileSummaries,
  parseNumstat,
  parsePorcelainStatus,
  parseUnifiedDiff,
  synthesizeAddedFileDiff,
} from "./diff.js";
import { isMarkdownPath } from "./workspace-state.js";

export const READ_ONLY_GIT_FLAGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "diff.autoRefreshIndex=false",
];

const ALLOWED_SUBCOMMANDS = new Set(["rev-parse", "status", "diff", "ls-files"]);

function joinPath(root, relPath) {
  return `${root.endsWith("/") ? root : root + "/"}${relPath}`;
}

function basename(path) {
  const clean = String(path ?? "").replace(/\/+$/, "");
  return clean.split("/").pop() || clean;
}

/**
 * Executes a strictly allowlisted read-only git command via injected `exec`.
 */
export async function runReadOnlyGit(exec, cwd, args, options = {}) {
  const subcommand = args?.[0];
  if (!ALLOWED_SUBCOMMANDS.has(subcommand)) {
    throw new Error(`Refusing non-read-only git subcommand: ${String(subcommand)}`);
  }
  const pathFlags = options.literalPathspecs ? ["--literal-pathspecs"] : [];
  return exec("git", [...READ_ONLY_GIT_FLAGS, ...pathFlags, ...args], {
    cwd,
    on: options.on ?? null,
    timeout: options.timeout ?? 15000,
  });
}

/**
 * Loads repository metadata, branch name, and changed file summaries for the chosen scope.
 */
export async function loadRepoSnapshot({ exec, cwd, on = null, scope = "head" }) {
  if (!cwd) {
    return {
      isGitRepo: false,
      root: null,
      repoName: null,
      branch: null,
      hasHead: false,
      scope,
      files: [],
      totalAdd: 0,
      totalDel: 0,
      limited: false,
      error: "作業フォルダが見つかりません",
    };
  }

  const top = await runReadOnlyGit(exec, cwd, ["rev-parse", "--show-toplevel"], { on });
  if (top.code !== 0) {
    return {
      isGitRepo: false,
      root: null,
      repoName: null,
      branch: null,
      hasHead: false,
      scope,
      files: [],
      totalAdd: 0,
      totalDel: 0,
      limited: false,
      error: "Git リポジトリではありません",
    };
  }

  const root = top.stdout.trim();
  const headCheck = await runReadOnlyGit(exec, root, ["rev-parse", "--verify", "HEAD"], { on });
  const hasHead = headCheck.code === 0;

  let branch = "HEAD (初期コミット前)";
  if (hasHead) {
    const branchRes = await runReadOnlyGit(exec, root, ["rev-parse", "--abbrev-ref", "HEAD"], { on });
    const rawBranch = branchRes.code === 0 ? branchRes.stdout.trim() : "";
    if (rawBranch && rawBranch !== "HEAD") {
      branch = rawBranch;
    } else {
      const shaRes = await runReadOnlyGit(exec, root, ["rev-parse", "--short", "HEAD"], { on });
      branch = shaRes.code === 0 && shaRes.stdout.trim() ? `detached@${shaRes.stdout.trim()}` : "HEAD";
    }
  }

  const statusRes = await runReadOnlyGit(
    exec,
    root,
    ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
    { on }
  );
  if (statusRes.code !== 0) {
    throw new Error(statusRes.stderr || "git status failed");
  }

  const allEntries = parsePorcelainStatus(statusRes.stdout);
  const limited = allEntries.length > 1000;
  const shownEntries = allEntries.slice(0, 1000);

  let numstatMap = {};
  const hasTracked = shownEntries.some((entry) => !entry.untracked);
  if (hasTracked) {
    const queries = [];
    if (scope === "staged") {
      queries.push(["diff", "--cached", "--numstat", "-z", "--no-renames"]);
    } else if (scope === "unstaged") {
      queries.push(["diff", "--numstat", "-z", "--no-renames"]);
    } else if (hasHead) {
      queries.push(["diff", "HEAD", "--numstat", "-z", "--no-renames"]);
    } else {
      queries.push(["diff", "--cached", "--numstat", "-z", "--no-renames"]);
      queries.push(["diff", "--numstat", "-z", "--no-renames"]);
    }

    for (const q of queries) {
      const statRes = await runReadOnlyGit(exec, root, q, { on });
      if (statRes.code !== 0) {
        throw new Error(statRes.stderr || "git diff --numstat failed");
      }
      numstatMap = parseNumstat(statRes.stdout, numstatMap);
    }
  }

  const files = mergeFileSummaries(shownEntries, numstatMap, scope);
  const totalAdd = files.reduce((sum, f) => sum + (f.add || 0), 0);
  const totalDel = files.reduce((sum, f) => sum + (f.del || 0), 0);

  return {
    isGitRepo: true,
    root,
    repoName: basename(root),
    branch,
    hasHead,
    scope,
    files,
    totalAdd,
    totalDel,
    limited,
    error: null,
  };
}

/**
 * Loads parsed diff rows for a single changed or untracked file.
 */
export async function loadFileDiff({
  exec,
  readTextFile,
  root,
  on = null,
  hasHead = true,
  scope = "head",
  file,
}) {
  if (!root || !file) return { rows: [], addedLines: 0, binary: false };

  const shouldSynthesize =
    (file.untracked && scope !== "staged") ||
    (!hasHead && file.status === "A" && scope !== "unstaged");

  if (shouldSynthesize) {
    const text = await readTextFile(joinPath(root, file.path), { on }).catch(() => null);
    const synthesized = synthesizeAddedFileDiff(text);
    if (!synthesized.binary && synthesized.addedLines > 0 && file.add === 0) {
      file.add = synthesized.addedLines;
    }
    return { ...synthesized, readFailed: text === null };
  }

  let args;
  if (scope === "staged") {
    args = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--", file.path];
  } else if (scope === "unstaged") {
    args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--", file.path];
  } else if (hasHead) {
    args = ["diff", "HEAD", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--", file.path];
  } else {
    args = ["diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", "-U3", "--", file.path];
  }

  const res = await runReadOnlyGit(exec, root, args, { on, literalPathspecs: true });
  if (res.code !== 0) {
    throw new Error(res.stderr || "git diff failed");
  }

  return {
    rows: parseUnifiedDiff(res.stdout, { binary: file.binary }),
    rawPatch: res.stdout,
    addedLines: file.add ?? 0,
    binary: Boolean(file.binary),
  };
}

/**
 * Discovers Markdown files in a repository via read-only `git ls-files` and changed status entries.
 */
export async function discoverRepoMarkdownFiles({
  exec,
  cwd,
  on = null,
  statusFiles = [],
  limit = 80,
} = {}) {
  const deletedSet = new Set(
    (statusFiles ?? [])
      .filter((f) => f && f.status === "D" && f.path)
      .map((f) => f.path)
  );
  const found = new Set();

  for (const f of statusFiles ?? []) {
    if (f?.path && f.status !== "D" && isMarkdownPath(f.path)) {
      found.add(f.path);
    }
  }

  if (exec && cwd) {
    try {
      const res = await runReadOnlyGit(
        exec,
        cwd,
        [
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
          "--",
          "*.md",
          "*.markdown",
          "*.mdx",
        ],
        { on, timeout: 10000 }
      );
      if (res.code === 0 && res.stdout) {
        const tokens = res.stdout.includes("\0")
          ? res.stdout.split("\0")
          : res.stdout.split(/\r?\n/);
        for (const token of tokens) {
          const clean = token.trim();
          if (clean && isMarkdownPath(clean) && !deletedSet.has(clean)) {
            found.add(clean);
          }
        }
      }
    } catch {
      // Non-git folder or ls-files failure safely returns changed/known markdown paths only.
    }
  }

  return [...found].sort((a, b) => a.localeCompare(b)).slice(0, limit);
}
