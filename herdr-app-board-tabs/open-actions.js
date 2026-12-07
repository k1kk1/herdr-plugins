/**
 * Self-contained quick open/copy actions for `herdr-app-board-tabs`.
 * Pure ESM with zero host/Node imports so it runs in both GPUI VM and Node tests.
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

function readDep(valueOrFn) {
  return typeof valueOrFn === "function" ? valueOrFn() : valueOrFn;
}

function classifyExecFailure(err, result) {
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

/**
 * Wraps `command` and `args` in `/usr/bin/env -u <VAR> ...` so `HERDR_*`
 * variables never leak into externally launched apps.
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
 * Resolves active space, focused pane, cwd, and remote status from Herdr state.
 * Accepts plain arrays/objects or getter functions.
 * @param {{ spaces?: any[] | (() => any[]), panes?: any[] | (() => any[]), focused?: any | (() => any) }} [input]
 */
export function resolveBoardOpenContext({
  spaces = [],
  panes = [],
  focused = null,
} = {}) {
  const rawSpaces = readDep(spaces);
  const rawPanes = readDep(panes);
  const rawFocused = readDep(focused);

  const spaceList = Array.isArray(rawSpaces) ? rawSpaces : [];
  const paneList = Array.isArray(rawPanes) ? rawPanes : [];
  const f = rawFocused && typeof rawFocused === "object" ? rawFocused : null;

  const activeSpace =
    (f?.space ? spaceList.find((s) => s?.id === f.space) : null) ??
    spaceList.find((s) => s?.active) ??
    null;

  const focusedPane =
    (f?.pane ? paneList.find((pane) => pane?.pane === f.pane) : null) ??
    paneList.find((pane) => pane?.focused) ??
    null;

  const cwd =
    nonEmpty(focusedPane?.cwd) ??
    nonEmpty(f?.cwd) ??
    nonEmpty(activeSpace?.folder) ??
    null;

  const hasMachineField =
    activeSpace != null &&
    activeSpace.machine !== null &&
    activeSpace.machine !== undefined;
  const machine = hasMachineField ? activeSpace.machine : null;
  const isRemote = hasMachineField;

  return {
    cwd,
    machine,
    isRemote,
    spaceName: nonEmpty(activeSpace?.name) ?? null,
  };
}

async function copyTextWithFallback(text, { writeClipboard, exec, platform }) {
  let clipboardErr = null;
  if (typeof writeClipboard === "function") {
    try {
      await writeClipboard(text);
      return { ok: true, method: "clipboard" };
    } catch (err) {
      clipboardErr = err;
    }
  }

  if (typeof exec !== "function") {
    const reason = clipboardErr
      ? String(clipboardErr?.message ?? clipboardErr)
      : "クリップボード API と exec の両方が利用できません";
    return { ok: false, error: reason };
  }

  const attempts =
    platform === "macos"
      ? [{ label: "pbcopy", script: 'printf %s "$1" | pbcopy' }]
      : platform === "linux"
        ? [
            { label: "wl-copy", script: 'printf %s "$1" | wl-copy' },
            { label: "xclip", script: 'printf %s "$1" | xclip -selection clipboard' },
          ]
        : [];

  if (attempts.length === 0) {
    return {
      ok: false,
      error: clipboardErr
        ? String(clipboardErr?.message ?? clipboardErr)
        : "この環境ではクリップボードへコピーできません",
    };
  }

  let lastError = clipboardErr ? String(clipboardErr?.message ?? clipboardErr) : "";
  for (const item of attempts) {
    try {
      const res = await exec("sh", ["-c", item.script, "sh", text], {
        timeout: 5000,
      });
      if (res && res.code === 0) {
        return { ok: true, method: item.label };
      }
      const stderr = typeof res?.stderr === "string" ? res.stderr.trim() : "";
      lastError = stderr || `${item.label} failed (exit ${res?.code ?? "unknown"})`;
    } catch (err) {
      lastError = String(err?.message ?? err);
    }
  }

  return {
    ok: false,
    error: lastError || "クリップボードへのコピーに失敗しました",
  };
}

async function openFolderInVsCode(targetPath, { exec, platform }) {
  if (typeof exec !== "function") {
    return {
      ok: false,
      reason: "spawn_error",
      error: "exec が利用できません",
      attempts: [],
    };
  }

  const candidates = [
    {
      label: "code",
      plan: buildEnvStrippedCommand("code", [targetPath], platform),
    },
    {
      label: "/opt/homebrew/bin/code",
      plan: buildEnvStrippedCommand("/opt/homebrew/bin/code", [targetPath], platform),
    },
    {
      label: "/usr/local/bin/code",
      plan: buildEnvStrippedCommand("/usr/local/bin/code", [targetPath], platform),
    },
  ];
  if (platform === "macos") {
    candidates.push({
      label: 'open -a "Visual Studio Code"',
      plan: buildEnvStrippedCommand(
        "open",
        ["-a", "Visual Studio Code", "--args", targetPath],
        platform,
      ),
    });
  }

  const attempts = [];
  for (const candidate of candidates) {
    let result = null;
    let err = null;
    try {
      result = await exec(candidate.plan.command, candidate.plan.args, {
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

async function openFolderInFinder(targetPath, { exec, platform }) {
  if (typeof exec !== "function") {
    return {
      ok: false,
      reason: "spawn_error",
      error: "exec が利用できません",
    };
  }

  const plan =
    platform === "macos"
      ? buildEnvStrippedCommand("open", [targetPath], platform)
      : buildEnvStrippedCommand("xdg-open", [targetPath], platform);

  let result = null;
  let err = null;
  try {
    result = await exec(plan.command, plan.args, { timeout: 10000 });
  } catch (e) {
    err = e;
  }

  const failure = classifyExecFailure(err, result);
  if (failure.reason === "ok") {
    return {
      ok: true,
      command: plan.command,
      args: plan.args,
    };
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
 * Executes `"vscode"`, `"finder"`, or `"copy-path"` on the active workspace/pane folder.
 * @param {"vscode" | "finder" | "copy-path"} kind
 * @param {{
 *   spaces?: any[] | (() => any[]),
 *   panes?: any[] | (() => any[]),
 *   focused?: any | (() => any),
 *   exec?: Function | null,
 *   writeClipboard?: ((text: string) => unknown) | null,
 *   notify?: Function | null,
 *   platform?: string,
 *   homeDir?: string | (() => string),
 * }} [options]
 */
export async function runBoardOpenAction(
  kind,
  {
    spaces = [],
    panes = [],
    focused = null,
    exec = null,
    writeClipboard = null,
    notify = null,
    platform = "macos",
    homeDir = "",
  } = {},
) {
  const safeNotify = (payload) => {
    if (typeof notify !== "function") return;
    try {
      notify(payload);
    } catch {}
  };

  if (kind !== "vscode" && kind !== "finder" && kind !== "copy-path") {
    const error = `未対応のアクションです: ${String(kind)}`;
    safeNotify({ title: "アクションを実行できません", body: error, level: "error" });
    return { ok: false, action: kind, reason: "invalid_action", error };
  }

  const ctx = resolveBoardOpenContext({ spaces, panes, focused });
  if (!ctx.cwd) {
    const error = "開く対象のフォルダが見つかりません";
    safeNotify({ title: "パスを取得できません", body: error, level: "error" });
    return { ok: false, action: kind, reason: "missing_path", error };
  }

  if (kind === "copy-path") {
    if (ctx.cwd.includes("\0")) {
      const error = "パスに NUL 文字が含まれています";
      safeNotify({ title: "パスをコピーできませんでした", body: error, level: "error" });
      return { ok: false, action: kind, reason: "invalid_path", error };
    }
    const resolvedHome = String(readDep(homeDir) ?? "");
    const copyRes = await copyTextWithFallback(ctx.cwd, {
      writeClipboard,
      exec,
      platform,
    });
    if (copyRes.ok) {
      safeNotify({
        title: "パスをコピーしました",
        body: shortenPath(ctx.cwd, resolvedHome),
        level: "success",
        timeout: 2500,
      });
      return {
        ok: true,
        action: "copy-path",
        path: ctx.cwd,
        method: copyRes.method,
      };
    }
    safeNotify({
      title: "パスをコピーできませんでした",
      body: copyRes.error,
      level: "error",
    });
    return {
      ok: false,
      action: "copy-path",
      reason: "clipboard_error",
      error: copyRes.error,
    };
  }

  if (ctx.isRemote) {
    const error = "リモート Space ではローカルの VS Code / Finder を開けません";
    safeNotify({
      title: kind === "vscode" ? "VS Code で開けません" : "Finder で表示できません",
      body: `${error}（パスコピーのみ利用可）`,
      level: "warning",
    });
    return { ok: false, action: kind, reason: "remote_space", error };
  }

  const valid = validateLocalPath(ctx.cwd);
  if (!valid.ok) {
    safeNotify({ title: "無効なパスです", body: valid.error, level: "error" });
    return { ok: false, action: kind, reason: "invalid_path", error: valid.error };
  }

  if (kind === "vscode") {
    const res = await openFolderInVsCode(valid.path, { exec, platform });
    if (!res.ok) {
      safeNotify({
        title: "VS Code で開けませんでした",
        body: res.error,
        level: "error",
      });
    }
    return { ...res, action: "vscode", path: valid.path };
  }

  const res = await openFolderInFinder(valid.path, { exec, platform });
  if (!res.ok) {
    safeNotify({
      title:
        platform === "macos"
          ? "Finder で表示できませんでした"
          : "ファイルマネージャで表示できませんでした",
      body: res.error,
      level: "error",
    });
  }
  return { ...res, action: "finder", path: valid.path };
}
