/**
 * Pure domain logic for `herdr-app-open`: context resolution, safe argv
 * construction with `HERDR_*` env stripping, VS Code/Finder launch plans,
 * git root detection, and path formatting.
 */

export const HERDR_STRIP_ENV_VARS = [
  "HERDR_ENV",
  "HERDR_PANE_ID",
  "HERDR_SOCKET_PATH",
  "HERDR_SESSION",
  "HERDR_TERMINAL",
  "HERDR_APP_HOME",
  "HERDR_CORE_SOCKET",
];

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function parentDir(filePath) {
  const trimmed = filePath.length > 1 ? filePath.replace(/\/+$/, "") : filePath;
  if (!trimmed || trimmed === "/") return "/";
  const idx = trimmed.lastIndexOf("/");
  return idx > 0 ? trimmed.slice(0, idx) : "/";
}

function vsCodeArgs(targetPath, line, isFile) {
  return Boolean(isFile) && Number.isInteger(line) && line > 0
    ? ["-g", `${targetPath}:${line}`]
    : [targetPath];
}

export function classifyExecFailure(err, result) {
  if (err) {
    return {
      reason: "spawn_error",
      exitCode: null,
      stderr: String(err?.message ?? err),
      retryable: true,
    };
  }
  if (result && result.code === 0) {
    return { reason: "ok", exitCode: 0, stderr: "", retryable: false };
  }
  const exitCode = typeof result?.code === "number" ? result.code : -1;
  const stderr = typeof result?.stderr === "string" ? result.stderr.trim() : "";
  if (
    exitCode === 127 ||
    exitCode === 126 ||
    /no such file|not found|cannot find|\benoent\b/i.test(stderr)
  ) {
    return { reason: "missing_binary", exitCode, stderr, retryable: true };
  }
  return { reason: "nonzero_exit", exitCode, stderr, retryable: false };
}

/**
 * Validates that a local filesystem path is non-empty, absolute, and NUL-free.
 * @param {unknown} path
 * @returns {{ ok: true, path: string } | { ok: false, error: string }}
 */
export function validateLocalPath(path) {
  if (typeof path !== "string" || path.trim().length === 0) {
    return { ok: false, error: "パスが空です" };
  }
  if (path.includes("\0")) {
    return { ok: false, error: "パスに NUL 文字が含まれています" };
  }
  if (!path.startsWith("/")) {
    return { ok: false, error: "絶対パスを指定してください" };
  }
  return { ok: true, path };
}

/**
 * Wraps `command` and `args` in `/usr/bin/env -u <VAR> ...` so `HERDR_*`
 * variables never leak into externally launched apps or their terminals.
 * @param {string} command
 * @param {string[]} [args]
 * @param {string} [platform]
 * @returns {{ command: string, args: string[] }}
 */
export function buildEnvStrippedCommand(command, args = [], platform = "macos") {
  if (typeof command !== "string" || command.length === 0) {
    throw new Error("command must be a non-empty string");
  }
  const argList = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (platform === "windows") {
    return { command, args: argList };
  }
  return {
    command: "/usr/bin/env",
    args: [
      ...HERDR_STRIP_ENV_VARS.flatMap((v) => ["-u", v]),
      command,
      ...argList,
    ],
  };
}

/**
 * Resolves target file/directory, remote flag, and display metadata from Herdr state.
 * @param {{ spaces?: any[], panes?: any[], focused?: any, props?: any }} [input]
 */
export function resolveOpenContext({
  spaces = [],
  panes = [],
  focused = null,
  props = null,
} = {}) {
  const spaceList = Array.isArray(spaces) ? spaces : [];
  const paneList = Array.isArray(panes) ? panes : [];
  const p = props && typeof props === "object" ? props : {};
  const f = focused && typeof focused === "object" ? focused : null;

  const activeSpace =
    (p.space ? spaceList.find((s) => s?.id === p.space) : null) ??
    (f?.space ? spaceList.find((s) => s?.id === f.space) : null) ??
    spaceList.find((s) => s?.active) ??
    null;

  const focusedPane =
    (f?.pane ? paneList.find((pane) => pane?.pane === f.pane) : null) ??
    paneList.find((pane) => pane?.focused) ??
    null;

  const file = nonEmpty(p.file);
  const isFileTarget = Boolean(file);
  const line =
    isFileTarget && typeof p.line === "number" && Number.isInteger(p.line) && p.line > 0
      ? p.line
      : null;

  const cwd =
    nonEmpty(p.cwd) ??
    nonEmpty(focusedPane?.cwd) ??
    nonEmpty(f?.cwd) ??
    nonEmpty(activeSpace?.folder) ??
    null;

  const rawMachine = p.machine ?? p.on ?? activeSpace?.machine ?? null;
  const isRemote = rawMachine !== null && rawMachine !== undefined;
  const machine = isRemote ? String(rawMachine).trim() : null;
  const spaceName = nonEmpty(p.spaceName) ?? nonEmpty(activeSpace?.name) ?? null;

  return { cwd, file, line, isFileTarget, isRemote, machine, spaceName };
}

/**
 * Resolves the git repository top-level directory for `cwd`, or `null` outside git.
 * @param {string | null | undefined} cwd
 * @param {(cmd: string, args: string[], opts: { cwd: string, timeout: number }) => Promise<{ code: number, stdout?: string, stderr?: string }>} execFn
 * @returns {Promise<string | null>}
 */
export async function resolveGitRoot(cwd, execFn) {
  if (!validateLocalPath(cwd).ok || typeof execFn !== "function") {
    return null;
  }
  try {
    const res = await execFn(
      "git",
      ["--no-optional-locks", "rev-parse", "--show-toplevel"],
      { cwd, timeout: 5000 },
    );
    if (!res || res.code !== 0 || typeof res.stdout !== "string") {
      return null;
    }
    const root = res.stdout.trim();
    return validateLocalPath(root).ok ? root : null;
  } catch {
    return null;
  }
}

/**
 * Builds an env-stripped VS Code invocation plan.
 * @param {{ targetPath: string, line?: number | null, isFile?: boolean, codeBinary?: string, platform?: string }} params
 * @returns {{ command: string, args: string[] }}
 */
export function buildVsCodePlan({
  targetPath,
  line = null,
  isFile = false,
  codeBinary = "code",
  platform = "macos",
}) {
  const valid = validateLocalPath(targetPath);
  if (!valid.ok) {
    throw new Error(valid.error);
  }
  return buildEnvStrippedCommand(
    codeBinary,
    vsCodeArgs(valid.path, line, isFile),
    platform,
  );
}

/**
 * Opens `targetPath` in VS Code with CLI path fallbacks and macOS `open -a` fallback.
 * Distinguishes missing binaries/spawn errors (retried) from real non-zero exits.
 */
export async function openInVsCode({
  targetPath,
  line = null,
  isFile = false,
  execFn,
  platform = "macos",
}) {
  const valid = validateLocalPath(targetPath);
  if (!valid.ok) {
    return { ok: false, reason: "invalid_path", error: valid.error, attempts: [] };
  }
  if (typeof execFn !== "function") {
    return {
      ok: false,
      reason: "spawn_error",
      error: "execFn が指定されていません",
      attempts: [],
    };
  }

  const codeArgs = vsCodeArgs(valid.path, line, isFile);
  const candidates = [
    {
      label: "code",
      plan: buildVsCodePlan({
        targetPath: valid.path,
        line,
        isFile,
        codeBinary: "code",
        platform,
      }),
    },
    {
      label: "/opt/homebrew/bin/code",
      plan: buildVsCodePlan({
        targetPath: valid.path,
        line,
        isFile,
        codeBinary: "/opt/homebrew/bin/code",
        platform,
      }),
    },
    {
      label: "/usr/local/bin/code",
      plan: buildVsCodePlan({
        targetPath: valid.path,
        line,
        isFile,
        codeBinary: "/usr/local/bin/code",
        platform,
      }),
    },
  ];
  if (platform === "macos") {
    candidates.push({
      label: 'open -a "Visual Studio Code"',
      plan: buildEnvStrippedCommand(
        "open",
        ["-a", "Visual Studio Code", "--args", ...codeArgs],
        platform,
      ),
    });
  }

  const attempts = [];
  for (const candidate of candidates) {
    let result = null;
    let err = null;
    try {
      result = await execFn(candidate.plan.command, candidate.plan.args, {
        timeout: 10000,
      });
    } catch (e) {
      err = e;
    }

    const failure = classifyExecFailure(err, result);
    if (failure.reason === "ok") {
      return {
        ok: true,
        method: candidate.label,
        command: candidate.plan.command,
        args: candidate.plan.args,
        attempts,
      };
    }

    const isMissingApp =
      candidate.label.startsWith("open -a") &&
      /unable to find application/i.test(failure.stderr);
    const reason = isMissingApp ? "missing_binary" : failure.reason;

    attempts.push({
      method: candidate.label,
      command: candidate.plan.command,
      args: candidate.plan.args,
      reason,
      exitCode: failure.exitCode,
      stderr: failure.stderr,
    });

    if (!failure.retryable && !isMissingApp) {
      return {
        ok: false,
        reason: "nonzero_exit",
        exitCode: failure.exitCode,
        error:
          failure.stderr || `VS Code の起動に失敗しました (exit ${failure.exitCode})`,
        attempts,
      };
    }
  }

  const last = attempts[attempts.length - 1];
  if (
    attempts.every(
      (a) => a.reason === "missing_binary" || a.reason === "spawn_error",
    )
  ) {
    return {
      ok: false,
      reason: "missing_binary",
      exitCode: last?.exitCode ?? null,
      error:
        "VS Code が見つかりません（code CLI または Visual Studio Code.app をインストールしてください）",
      attempts,
    };
  }
  return {
    ok: false,
    reason: last?.reason ?? "nonzero_exit",
    exitCode: last?.exitCode ?? null,
    error: last?.stderr || "VS Code の起動に失敗しました",
    attempts,
  };
}

/**
 * Reveals a file or opens a folder in Finder (macOS) or xdg-open (Linux).
 */
export async function revealInFinder({
  targetPath,
  isFile = false,
  execFn,
  platform = "macos",
}) {
  const valid = validateLocalPath(targetPath);
  if (!valid.ok) {
    return { ok: false, reason: "invalid_path", error: valid.error };
  }
  if (typeof execFn !== "function") {
    return {
      ok: false,
      reason: "spawn_error",
      error: "execFn が指定されていません",
    };
  }

  const plan =
    platform === "macos"
      ? buildEnvStrippedCommand(
          "open",
          isFile ? ["-R", valid.path] : [valid.path],
          platform,
        )
      : buildEnvStrippedCommand(
          "xdg-open",
          [isFile ? parentDir(valid.path) : valid.path],
          platform,
        );

  let result = null;
  let err = null;
  try {
    result = await execFn(plan.command, plan.args, { timeout: 10000 });
  } catch (e) {
    err = e;
  }

  const failure = classifyExecFailure(err, result);
  if (failure.reason === "ok") {
    return { ok: true, command: plan.command, args: plan.args };
  }
  return {
    ok: false,
    reason: failure.reason,
    exitCode: failure.exitCode,
    error:
      failure.stderr ||
      (platform === "macos"
        ? "Finder で表示できませんでした"
        : "ファイルマネージャで表示できませんでした"),
    command: plan.command,
    args: plan.args,
  };
}

/**
 * Replaces a leading `homeDir` prefix with `~`.
 * @param {string | null | undefined} path
 * @param {string | null | undefined} homeDir
 * @returns {string}
 */
export function shortenPath(path, homeDir) {
  if (typeof path !== "string" || path.length === 0) {
    return "";
  }
  if (typeof homeDir !== "string" || homeDir.length === 0) {
    return path;
  }
  const normHome = homeDir.length > 1 ? homeDir.replace(/\/+$/, "") : homeDir;
  if (path === normHome) {
    return "~";
  }
  if (normHome !== "/" && path.startsWith(`${normHome}/`)) {
    return "~" + path.slice(normHome.length);
  }
  return path;
}
