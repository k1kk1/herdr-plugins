/**
 * Pure logic for the herdr-cos Mod dialog: the four operations, turning the
 * form into `herdr-cos` arguments, finding node, running the CLI and reading
 * its JSON. The Mod holds no COS logic of its own; everything goes through
 * bin/herdr-cos.
 */

export const MOD_NAME = "herdr-cos";

export const OPERATIONS = [
  { key: "1", id: "project-open", label: "プロジェクトを開く", group: "project", verb: "open" },
  { key: "2", id: "project-new", label: "プロジェクトを作る", group: "project", verb: "new" },
  { key: "3", id: "task-open", label: "タスクを開く", group: "task", verb: "open" },
  { key: "4", id: "task-new", label: "タスクを作る", group: "task", verb: "new" },
];

/** Field labels per operation; `name` is the slug or the task ID. */
export function fieldsFor(opId) {
  switch (opId) {
    case "project-open":
    case "project-new":
      return { name: "プロジェクト（slug）", project: null, title: null };
    case "task-open":
      return { name: "タスク ID", project: "プロジェクト（slug）", title: null };
    case "task-new":
      return { name: "タスク ID（省略時はタイトルから）", project: "プロジェクト（slug）", title: "タイトル" };
    default:
      return { name: null, project: null, title: null };
  }
}

const trim = (v) => (typeof v === "string" ? v.trim() : "");

/**
 * Builds the CLI arguments from the dialog fields.
 * @param {string} opId
 * @param {{ name?: string, project?: string, title?: string }} fields
 * @returns {{ ok: true, args: string[] } | { ok: false, error: string }}
 */
export function buildCliArgs(opId, fields) {
  const op = OPERATIONS.find((o) => o.id === opId);
  if (!op) return { ok: false, error: "操作を選んでください" };
  const name = trim(fields?.name);
  const project = trim(fields?.project);
  const title = trim(fields?.title);
  for (const v of [name, project]) {
    if (v && (v.startsWith("-") || /[\s/]/.test(v))) {
      return { ok: false, error: `名前に空白・/・先頭の - は使えません: ${v}` };
    }
  }
  const args = [op.group, op.verb];
  if (op.group === "project") {
    if (!name) return { ok: false, error: "プロジェクトの slug を入力してください" };
    args.push(name);
  } else {
    if (!project) return { ok: false, error: "プロジェクトの slug を入力してください" };
    if (op.verb === "open" && !name) return { ok: false, error: "タスク ID を入力してください" };
    if (op.verb === "new" && !name && !title) return { ok: false, error: "タスク ID かタイトルを入力してください" };
    if (name) args.push(name);
    args.push("--project", project);
    if (op.verb === "new" && title) args.push("--title", title);
  }
  args.push("--json");
  return { ok: true, args };
}

/**
 * The project slug a space belongs to, from its folder `…/COS/projects/<slug>[/…]`.
 * @param {string|null|undefined} folder
 */
export function guessProjectSlug(folder) {
  if (typeof folder !== "string") return null;
  const m = /\/COS\/projects\/([^/]+)(?:\/|$)/.exec(folder);
  return m ? m[1] : null;
}

/**
 * Node programs to try, in order: PATH, then the usual install places (the
 * macOS GUI PATH often lacks mise/Homebrew), then a login shell.
 * @param {string} homeDir
 * @param {string[]} scriptArgs bin path and its arguments
 */
export function nodeCandidates(homeDir, scriptArgs) {
  const h = String(homeDir ?? "").replace(/\/+$/, "");
  const list = [{ command: "node", args: [...scriptArgs] }];
  if (h) {
    list.push({ command: `${h}/.local/share/mise/installs/node/latest/bin/node`, args: [...scriptArgs] });
    list.push({ command: `${h}/.local/share/mise/shims/node`, args: [...scriptArgs] });
  }
  list.push({ command: "/opt/homebrew/bin/node", args: [...scriptArgs] });
  list.push({ command: "/usr/local/bin/node", args: [...scriptArgs] });
  if (h) {
    list.push({ command: `${h}/.volta/bin/node`, args: [...scriptArgs] });
    list.push({ command: `${h}/.asdf/shims/node`, args: [...scriptArgs] });
  }
  list.push({ command: "/bin/zsh", args: ["-lc", 'exec node "$@"', "zsh", ...scriptArgs] });
  return list;
}

/**
 * Runs bin/herdr-cos with the first node that starts, and reads its JSON.
 * @param {{ exec: (cmd: string, args: string[], opts?: any) => Promise<{code: number, stdout: string, stderr: string}>,
 *   homeDir: string, binPath: string, args: string[], timeout?: number }} input
 * @returns {Promise<{ ok: true, result: any } | { ok: false, error: string, result: any }>}
 */
export async function runCli({ exec, homeDir, binPath, args, timeout = 600000 }) {
  let lastError = "node が見つかりません";
  for (const c of nodeCandidates(homeDir, [binPath, ...args])) {
    let res;
    try {
      res = await exec(c.command, c.args, { timeout });
    } catch (err) {
      lastError = String(err?.message ?? err);
      continue;
    }
    // A login shell without node exits 127; try nothing further after it.
    if (res.code === 127 && c.command === "/bin/zsh") {
      return { ok: false, error: "node が見つかりません", result: null };
    }
    let result = null;
    try {
      result = JSON.parse(String(res.stdout ?? "").trim());
    } catch {}
    if (result && result.ok === true) return { ok: true, result };
    if (result && result.ok === false) {
      const hint = result.error?.hint ? `\n${result.error.hint}` : "";
      return { ok: false, error: `${result.error?.message ?? "失敗しました"}${hint}`, result };
    }
    return {
      ok: false,
      error: String(res.stderr ?? "").trim().slice(-400) || `herdr-cos が終了コード ${res.code} で終わりました`,
      result: null,
    };
  }
  return { ok: false, error: lastError, result: null };
}

const LEAD = {
  started: "リードを起動しました",
  running: "リードは稼働中です",
  stopped: "既存のタブを選びました（リードは停止中）",
  running_elsewhere: "リードは別の場所で稼働中です",
  running_unlocated: "リードは稼働中です（タブは特定できませんでした）",
};
const ORCH = {
  started: "オーケストレーターを起動しました",
  running: "オーケストレーターは稼働中です",
  running_elsewhere: "オーケストレーターは別の場所で稼働中です",
  running_unlocated: "オーケストレーターは稼働中です（タブは特定できませんでした）",
};

/** Title and body for the success toast. */
export function successNotice(result) {
  const where = [
    result.space ? `スペース ${result.space.name}${result.space.created ? "（新規）" : ""}` : null,
    result.tab ? `タブ ${result.tab.name}${result.tab.created ? "（新規）" : ""}` : null,
  ]
    .filter(Boolean)
    .join(" / ");
  if (result.schema === "herdr-cos.task/1") {
    return { title: `タスク ${result.task.id}`, body: [where, LEAD[result.lead] ?? result.lead].filter(Boolean).join("\n") };
  }
  return {
    title: `プロジェクト ${result.project.slug}`,
    body: [where, ORCH[result.orchestrator] ?? result.orchestrator].filter(Boolean).join("\n"),
  };
}
