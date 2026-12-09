/**
 * herdr-cos: the Herdr App side of COS projects and tasks.
 *
 * Every command runs in the same order: ask the core (`cos ... --json`), then
 * arrange Herdr App spaces and tabs (`herdr-app ls` / `herdr-app do`), then
 * print one JSON object. The core decides locks, conflicts and records; this
 * layer only finds or makes the space and tab and starts `cos` inside them.
 *
 * Planning functions are pure (plain data in, plain data out) so the tests can
 * check naming, collisions and idempotency without a running window.
 */

export const RESULT_SCHEMA_PROJECT = "herdr-cos.project/1";
export const RESULT_SCHEMA_TASK = "herdr-cos.task/1";
export const RESULT_SCHEMA_ERROR = "herdr-cos.error/1";

export const ORCHESTRATOR_TAB = "orchestrator";

/** Core schemas this layer understands, by name → supported major version. */
export const SUPPORTED_CORE_SCHEMAS = {
  "cos.project": 1,
  "cos.task": 1,
  "cos.error": 1,
};

export const EXIT = { ok: 0, runtime: 1, usage: 2, locked: 3, conflict: 4 };

export class HerdrCosError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ exit?: number, hint?: string, core?: any }} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message);
    this.code = code;
    this.exit = extra.exit ?? EXIT.runtime;
    this.hint = extra.hint ?? null;
    this.core = extra.core ?? null;
  }
}

// ---------------------------------------------------------------------------
// Core JSON contract
// ---------------------------------------------------------------------------

/**
 * Splits `"cos.task/1"` into `{ name: "cos.task", major: 1 }`.
 * @param {unknown} schema
 */
export function parseSchema(schema) {
  if (typeof schema !== "string") return null;
  const m = /^([a-z0-9][a-z0-9.-]*)\/(\d+)$/.exec(schema);
  if (!m) return null;
  return { name: m[1], major: Number(m[2]) };
}

/**
 * Reads one core `--json` reply. Returns the parsed object when it is the
 * expected schema with ok:true and exit 0; throws HerdrCosError otherwise
 * (carrying the core's exit code and error object when it sent one).
 * @param {{ code: number, stdout: string, stderr: string }} res
 * @param {string} expected e.g. "cos.project"
 * @param {string} label the command, for messages
 */
export function readCoreReply(res, expected, label) {
  const exitCode = typeof res?.code === "number" ? res.code : EXIT.runtime;
  let data = null;
  try {
    data = JSON.parse(String(res?.stdout ?? "").trim());
  } catch {
    data = null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    const stderr = String(res?.stderr ?? "").trim();
    throw new HerdrCosError(
      "core_output",
      `${label} が JSON を返しませんでした（終了コード ${exitCode}）`,
      { exit: exitCode === 0 ? EXIT.runtime : exitCode, hint: stderr ? stderr.slice(-400) : null },
    );
  }

  const schema = parseSchema(data.schema);
  if (!schema || !(schema.name in SUPPORTED_CORE_SCHEMAS)) {
    throw new HerdrCosError("schema", `${label} の schema を解釈できません: ${String(data.schema)}`, {
      exit: EXIT.runtime,
    });
  }
  if (schema.major !== SUPPORTED_CORE_SCHEMAS[schema.name]) {
    throw new HerdrCosError(
      "schema",
      `${label} の schema ${data.schema} には対応していません（対応: ${schema.name}/${SUPPORTED_CORE_SCHEMAS[schema.name]}）`,
      { exit: EXIT.runtime, hint: "herdr-plugins と chief-of-staff の版を揃えてください" },
    );
  }

  if (schema.name === "cos.error" || data.ok === false || exitCode !== 0) {
    const err = data.error && typeof data.error === "object" ? data.error : {};
    const exit = Number.isInteger(data.exit) && data.exit !== 0 ? data.exit : exitCode || EXIT.runtime;
    throw new HerdrCosError(
      typeof err.code === "string" ? err.code : "core_failed",
      typeof err.message === "string" && err.message ? err.message : `${label} が失敗しました`,
      { exit, hint: typeof err.hint === "string" ? err.hint : null, core: data },
    );
  }

  if (schema.name !== expected) {
    throw new HerdrCosError("schema", `${label} は ${expected} を返すはずが ${data.schema} でした`, {
      exit: EXIT.runtime,
    });
  }
  return data;
}

/** The project record inside a `cos.project/1` reply (nested or flat). */
export function projectOf(reply) {
  const p = reply?.project && typeof reply.project === "object" ? reply.project : reply;
  if (!p || typeof p.slug !== "string" || !p.slug) {
    throw new HerdrCosError("core_output", "cos.project に slug がありません");
  }
  if (typeof p.workspace !== "string" || !p.workspace.startsWith("/")) {
    throw new HerdrCosError("core_output", `cos.project の workspace が絶対パスではありません: ${String(p.workspace)}`);
  }
  return p;
}

/** The task record inside a `cos.task/1` reply (nested under `task`, or the task.json itself). */
export function taskOf(reply) {
  const t = reply?.task && typeof reply.task === "object" ? reply.task : reply;
  if (!t || typeof t.id !== "string" || !t.id) {
    throw new HerdrCosError("core_output", "cos.task に id がありません");
  }
  return t;
}

/** Whether the core says the orchestrator of this project is running (its lock is held). */
export function orchestratorRunning(project) {
  return project?.orchestrator?.running === true;
}

/**
 * Whether the core says the task's lead is running. The core checks the lead
 * lock; it reports it as `lead.running` (same shape as `orchestrator`) or, in
 * the session list, as a lead session with `running: true`.
 * @returns {boolean}
 */
export function leadRunning(task) {
  if (task?.lead && typeof task.lead === "object" && typeof task.lead.running === "boolean") {
    return task.lead.running;
  }
  const sessions = Array.isArray(task?.sessions) ? task.sessions : [];
  return sessions.some((s) => s && s.role === "lead" && s.running === true);
}

// ---------------------------------------------------------------------------
// Naming (design 6.2 / 6.3)
// ---------------------------------------------------------------------------

/**
 * `base`, else `base-2`, `base-3`, … whichever no name in `taken` uses.
 * @param {string} base
 * @param {Iterable<string|null|undefined>} taken
 */
export function uniqueName(base, taken) {
  const used = new Set();
  for (const n of taken) if (typeof n === "string") used.add(n);
  if (!used.has(base)) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Task ID from a title when the person gives none: `<short-ascii-name>-<YYYYMMDD>`.
 * Returns null when the title has no ASCII letters or digits to build a name from.
 * @param {string} title
 * @param {Date} date local date
 */
export function deriveTaskId(title, date) {
  const words = String(title ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (words.length === 0) return null;
  let name = "";
  for (const w of words.slice(0, 4)) {
    const next = name ? `${name}-${w}` : w;
    if (next.length > 32) break;
    name = next;
  }
  if (!name) name = words[0].slice(0, 32);
  const stamp = `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`;
  return `${name}-${stamp}`;
}

// ---------------------------------------------------------------------------
// Finding spaces and tabs in `herdr-app ls`
// ---------------------------------------------------------------------------

/** Normalizes a folder for comparison: absolute, no trailing slash. */
export function normalizeFolder(folder, homeDir = "") {
  if (typeof folder !== "string" || !folder) return null;
  let f = folder;
  if (homeDir && (f === "~" || f.startsWith("~/"))) f = homeDir.replace(/\/+$/, "") + f.slice(1);
  if (f.length > 1) f = f.replace(/\/+$/, "");
  return f;
}

function isLocal(space) {
  return space?.machine == null || space.machine === "";
}

/**
 * The space that belongs to a project folder: a local space whose folder is the
 * workspace. Among several, the one named after the slug wins, then the first.
 * The name alone never matches (design 6.3: decide by folder/ID, names are for display).
 * @param {any[]} spaces from `herdr-app ls`
 * @param {string} workspace
 * @param {string} slug
 * @param {{ homeDir?: string, sameFolder?: (a: string, b: string) => boolean }} [opts]
 */
export function findProjectSpace(spaces, workspace, slug, opts = {}) {
  const want = normalizeFolder(workspace, opts.homeDir);
  const same = opts.sameFolder ?? ((a, b) => a === b);
  const matches = (Array.isArray(spaces) ? spaces : []).filter(
    (s) => isLocal(s) && want && same(normalizeFolder(s.folder, opts.homeDir) ?? "", want),
  );
  if (matches.length === 0) return null;
  return matches.find((s) => s.name === slug) ?? matches[0];
}

/** A tab in a space by exact name. */
export function findTab(space, name) {
  return (Array.isArray(space?.tabs) ? space.tabs : []).find((t) => t?.name === name) ?? null;
}

function spaceNames(spaces) {
  return (Array.isArray(spaces) ? spaces : []).map((s) => s?.name);
}

function tabNames(space) {
  return (Array.isArray(space?.tabs) ? space.tabs : []).map((t) => t?.name);
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

/** `orchestrator` or a numbered `orchestrator-N` this layer may have made. */
export function isOrchestratorTabName(name) {
  return typeof name === "string" && /^orchestrator(-\d+)?$/.test(name);
}

/** Upper bound for a whole pid lookup (hc get for every terminal, ps for the parents). */
export const LOCATE_TIMEOUT_MS = 5000;

/**
 * The tab of `space` whose terminal runs the process holding a core lock
 * (`pid` from cos.project `orchestrator` or cos.task `lead`). A terminal
 * matches when its own pid or its foreground pid is the lock pid or one of its
 * ancestors. Tabs for which `prefer(name)` is true win a tie. All terminals are
 * asked at once and the whole lookup gives up after `deps.locateTimeoutMs`
 * (default LOCATE_TIMEOUT_MS), so a silent hc server costs one bounded wait.
 * Returns null when nothing matches or the host can't be asked (the caller then
 * claims no tab).
 * @param {{ terminalInfo?: (address: string) => Promise<{pid?: number|null, foregroundPid?: number|null}|null>,
 *   processAncestors?: (pid: number) => Promise<number[]>, locateTimeoutMs?: number }} deps
 * @param {(name: string) => boolean} [prefer]
 */
export async function locateTabByPid(deps, space, pid, prefer = () => false) {
  if (!space || !Number.isInteger(pid) || typeof deps.terminalInfo !== "function") return null;
  const limit = Number.isFinite(deps.locateTimeoutMs) ? deps.locateTimeoutMs : LOCATE_TIMEOUT_MS;
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), limit);
  });
  try {
    return await Promise.race([deadline, matchTab(deps, space, pid, prefer)]);
  } finally {
    clearTimeout(timer);
  }
}

async function matchTab(deps, space, pid, prefer) {
  const ancestors =
    typeof deps.processAncestors === "function"
      ? deps.processAncestors(pid).catch(() => [])
      : Promise.resolve([]);
  const entries = [];
  for (const tab of Array.isArray(space.tabs) ? space.tabs : []) {
    for (const term of Array.isArray(tab?.terminals) ? tab.terminals : []) {
      if (typeof term?.terminal === "string") entries.push({ tab, address: term.terminal });
    }
  }
  const [chain, infos] = await Promise.all([
    ancestors,
    Promise.all(entries.map((e) => Promise.resolve().then(() => deps.terminalInfo(e.address)).catch(() => null))),
  ]);
  const owners = new Set([pid, ...(Array.isArray(chain) ? chain : [])].filter(Number.isInteger));
  const hits = entries
    .filter((e, i) => infos[i] && (owners.has(infos[i].pid) || owners.has(infos[i].foregroundPid)))
    .map((e) => e.tab);
  if (hits.length === 0) return null;
  return (hits.find((t) => prefer(t?.name)) ?? hits[0]).id;
}

/** The orchestrator's tab by its lock pid (orchestrator-named tabs first). */
export function locateOrchestratorTab(deps, space, pid) {
  return locateTabByPid(deps, space, pid, isOrchestratorTabName);
}

/** The lead's pid from cos.task (`lead.pid`, else a running lead session's `pid`). */
export function leadPid(task) {
  if (Number.isInteger(task?.lead?.pid)) return task.lead.pid;
  const sessions = Array.isArray(task?.sessions) ? task.sessions : [];
  const s = sessions.find((x) => x && x.role === "lead" && x.running === true && Number.isInteger(x.pid));
  return s ? s.pid : null;
}

/** argv that starts the orchestrator inside a tab. */
export function orchestratorArgv(cosBin, slug) {
  return [cosBin, "start", "--project", slug];
}

/** argv that starts the task's lead inside a tab (design 7.4 method B). */
export function leadArgv(cosBin, taskId, slug) {
  return [cosBin, "task", "start", taskId, "--project", slug, "--role", "lead"];
}

/**
 * What `project open` does to the window.
 * `runningTabId` is the tab whose terminal holds the orchestrator's process
 * (found by `locateOrchestratorTab` from the core's lock pid); the tab name is
 * never trusted for this, since a stopped `orchestrator` tab can sit beside a
 * running `orchestrator-2`.
 * @param {{ project: any, spaces: any[], cosBin: string, runningTabId?: string|null, homeDir?: string, sameFolder?: Function }} input
 * @returns {{ steps: {command: string, args: Record<string, unknown>}[], space: any, tab: any, orchestrator: string }}
 */
export function planProjectOpen({ project, spaces, cosBin, runningTabId = null, homeDir, sameFolder }) {
  const slug = project.slug;
  const workspace = normalizeFolder(project.workspace, homeDir);
  const running = orchestratorRunning(project);
  const argv = orchestratorArgv(cosBin, slug);
  const space = findProjectSpace(spaces, workspace, slug, { homeDir, sameFolder });

  if (space) {
    const steps = [{ command: "space.select", args: { id: space.id } }];
    const spaceOut = { id: space.id, name: space.name, folder: workspace, created: false };
    if (running) {
      const runningTab = runningTabId
        ? (Array.isArray(space.tabs) ? space.tabs : []).find((t) => t?.id === runningTabId) ?? null
        : null;
      if (runningTab) {
        steps.push({ command: "tab.select", args: { id: runningTab.id } });
        return {
          steps,
          space: spaceOut,
          tab: { id: runningTab.id, name: runningTab.name, created: false },
          orchestrator: "running",
        };
      }
      // Running, but no tab in this space holds it: elsewhere (another host
      // or space) or not traceable. Select the space only and claim no tab.
      const hasOrchTab = (Array.isArray(space.tabs) ? space.tabs : []).some((t) => isOrchestratorTabName(t?.name));
      return { steps, space: spaceOut, tab: null, orchestrator: hasOrchTab ? "running_unlocated" : "running_elsewhere" };
    }
    // Not running: open a fresh orchestrator tab. A stopped `orchestrator` tab
    // is left as it is and the new one gets the next free number (6.3).
    const name = uniqueName(ORCHESTRATOR_TAB, tabNames(space));
    steps.push({ command: "tab.new", args: { space: space.id, name, folder: workspace, argv } });
    return {
      steps,
      space: spaceOut,
      tab: { id: null, name, created: true },
      orchestrator: "started",
    };
  }

  const name = uniqueName(slug, spaceNames(spaces));
  if (running) {
    // The orchestrator runs somewhere else (another host); open the space with a shell only.
    return {
      steps: [{ command: "space.new", args: { name, folder: workspace } }],
      space: { id: null, name, folder: workspace, created: true },
      tab: null,
      orchestrator: "running_elsewhere",
    };
  }
  return {
    steps: [{ command: "space.new", args: { name, folder: workspace, tab: ORCHESTRATOR_TAB, argv } }],
    space: { id: null, name, folder: workspace, created: true },
    tab: { id: null, name: ORCHESTRATOR_TAB, created: true },
    orchestrator: "started",
  };
}

/**
 * What `task open` does to the window.
 * `runningTabId` is the tab whose terminal holds the lead's lock pid (from
 * `locateTabByPid`). While the lead runs, only that tab is selected; a tab that
 * merely carries the task's name may be a stopped one and is not claimed. When
 * the lead is stopped, a tab named after the task is selected as it is.
 * @param {{ task: any, project: any, spaces: any[], cosBin: string, runningTabId?: string|null, homeDir?: string, sameFolder?: Function }} input
 */
export function planTaskOpen({ task, project, spaces, cosBin, runningTabId = null, homeDir, sameFolder }) {
  const slug = project.slug;
  const workspace = normalizeFolder(project.workspace, homeDir);
  const running = leadRunning(task);
  const argv = leadArgv(cosBin, task.id, slug);
  const space = findProjectSpace(spaces, workspace, slug, { homeDir, sameFolder });

  if (space) {
    const steps = [{ command: "space.select", args: { id: space.id } }];
    const spaceOut = { id: space.id, name: space.name, folder: workspace, created: false };
    const namedTab = findTab(space, task.id);
    if (running) {
      const runningTab = runningTabId
        ? (Array.isArray(space.tabs) ? space.tabs : []).find((t) => t?.id === runningTabId) ?? null
        : null;
      if (runningTab) {
        steps.push({ command: "tab.select", args: { id: runningTab.id } });
        return {
          steps,
          space: spaceOut,
          tab: { id: runningTab.id, name: runningTab.name, created: false },
          lead: "running",
        };
      }
      // The lead holds its lock but no terminal here runs it: never claim the
      // same-named tab (it may be a stopped one) and never start a second lead.
      return { steps, space: spaceOut, tab: null, lead: namedTab ? "running_unlocated" : "running_elsewhere" };
    }
    if (namedTab) {
      steps.push({ command: "tab.select", args: { id: namedTab.id } });
      return {
        steps,
        space: spaceOut,
        tab: { id: namedTab.id, name: namedTab.name, created: false },
        lead: "stopped",
      };
    }
    steps.push({ command: "tab.new", args: { space: space.id, name: task.id, folder: workspace, argv } });
    return {
      steps,
      space: spaceOut,
      tab: { id: null, name: task.id, created: true },
      lead: "started",
    };
  }

  if (running) {
    return { steps: [], space: null, tab: null, lead: "running_elsewhere" };
  }
  const name = uniqueName(slug, spaceNames(spaces));
  return {
    steps: [{ command: "space.new", args: { name, folder: workspace, tab: task.id, argv } }],
    space: { id: null, name, folder: workspace, created: true },
    tab: { id: null, name: task.id, created: true },
    lead: "started",
  };
}

// ---------------------------------------------------------------------------
// Running against the core and the window
// ---------------------------------------------------------------------------

/**
 * @typedef {{ code: number, stdout: string, stderr: string }} ExecResult
 * @typedef {{
 *   runCos: (args: string[]) => Promise<ExecResult>,
 *   herdrApp: (args: string[]) => Promise<ExecResult>,
 *   cosBin: string,
 *   homeDir?: string,
 *   sameFolder?: (a: string, b: string) => boolean,
 *   now?: () => Date,
 * }} Deps
 */

/** Reads the window's spaces (`herdr-app ls`). */
export async function listSpaces(deps) {
  let res;
  try {
    res = await deps.herdrApp(["ls"]);
  } catch (err) {
    throw new HerdrCosError("herdr_unavailable", `herdr-app を実行できません: ${String(err?.message ?? err)}`, {
      hint: "Herdr App の中（またはインストール済みの端末）で実行してください",
    });
  }
  let data = null;
  try {
    data = JSON.parse(String(res.stdout ?? "").trim());
  } catch {}
  if (res.code !== 0 || !data || !Array.isArray(data.spaces)) {
    throw new HerdrCosError(
      "herdr_unavailable",
      `herdr-app ls が失敗しました: ${String(data?.error ?? res.stderr ?? "").trim() || `終了コード ${res.code}`}`,
      { hint: "Herdr App のウィンドウが開いているか確かめてください" },
    );
  }
  return data.spaces;
}

/** Runs one `herdr-app do <command> <json>` and returns its parsed reply. */
export async function runHerdr(deps, command, args) {
  let res;
  try {
    res = await deps.herdrApp(["do", command, JSON.stringify(args)]);
  } catch (err) {
    throw new HerdrCosError("herdr_failed", `herdr-app do ${command} を実行できません: ${String(err?.message ?? err)}`);
  }
  let data = null;
  try {
    data = JSON.parse(String(res.stdout ?? "").trim());
  } catch {}
  if (res.code !== 0 || (data && typeof data === "object" && "error" in data)) {
    const msg = String(data?.error ?? res.stderr ?? "").trim() || `終了コード ${res.code}`;
    throw new HerdrCosError("herdr_failed", `herdr-app do ${command} が失敗しました: ${msg}`);
  }
  return data ?? {};
}

async function executeSteps(deps, plan) {
  const done = [];
  for (const step of plan.steps) {
    try {
      const reply = await runHerdr(deps, step.command, step.args);
      done.push({ command: step.command, args: step.args, reply });
      if (step.command === "space.new" && plan.space) {
        if (typeof reply.space === "string") plan.space.id = reply.space;
        if (plan.tab && typeof reply.tab === "string") plan.tab.id = reply.tab;
      }
      if (step.command === "tab.new" && plan.tab && typeof reply.tab === "string") plan.tab.id = reply.tab;
    } catch (err) {
      if (err instanceof HerdrCosError) err.steps = done;
      throw err;
    }
  }
  return done;
}

/** Calls `cos <args> --json` and reads the reply as `expected`. */
export async function callCore(deps, args, expected) {
  const full = [...args, "--json"];
  let res;
  try {
    res = await deps.runCos(full);
  } catch (err) {
    throw new HerdrCosError("core_unavailable", `cos を実行できません: ${String(err?.message ?? err)}`, {
      hint: "chief-of-staff の cos をインストールするか HERDR_COS_CORE でパスを指定してください",
    });
  }
  return readCoreReply(res, expected, `cos ${args.slice(0, 2).join(" ")}`);
}

function coreSummary(reply) {
  const out = { schema: reply.schema };
  if (typeof reply.created === "boolean") out.created = reply.created;
  return out;
}

/** Opens (or selects) the project's space and its orchestrator tab, from a cos.project reply. */
export async function openProjectFrom(deps, reply, action) {
  const project = projectOf(reply);
  const spaces = await listSpaces(deps);
  let runningTabId = null;
  if (orchestratorRunning(project)) {
    const space = findProjectSpace(spaces, normalizeFolder(project.workspace, deps.homeDir), project.slug, {
      homeDir: deps.homeDir,
      sameFolder: deps.sameFolder,
    });
    runningTabId = await locateOrchestratorTab(deps, space, project.orchestrator?.pid);
  }
  const plan = planProjectOpen({
    project,
    spaces,
    runningTabId,
    cosBin: deps.cosBin,
    homeDir: deps.homeDir,
    sameFolder: deps.sameFolder,
  });
  const steps = await executeSteps(deps, plan);
  return {
    schema: RESULT_SCHEMA_PROJECT,
    ok: true,
    action,
    project: { slug: project.slug, workspace: project.workspace },
    core: coreSummary(reply),
    space: plan.space,
    tab: plan.tab,
    orchestrator: plan.orchestrator,
    steps,
  };
}

/** Opens (or selects) the task's tab and starts its lead, from a cos.task reply. */
export async function openTaskFrom(deps, reply, action) {
  const task = taskOf(reply);
  if (task.scope === "global" || !task.project) {
    throw new HerdrCosError("unsupported", "全体用タスク（--global）は Herdr App のタブに対応していません", {
      exit: EXIT.usage,
      hint: "プロジェクトのタスクとして作るか cos task start を端末で使ってください",
    });
  }
  const projectReply = await callCore(deps, ["project", "show", task.project], "cos.project");
  const project = projectOf(projectReply);
  const spaces = await listSpaces(deps);
  let runningTabId = null;
  if (leadRunning(task)) {
    const space = findProjectSpace(spaces, normalizeFolder(project.workspace, deps.homeDir), project.slug, {
      homeDir: deps.homeDir,
      sameFolder: deps.sameFolder,
    });
    runningTabId = await locateTabByPid(deps, space, leadPid(task), (name) => name === task.id);
  }
  const plan = planTaskOpen({
    task,
    project,
    spaces,
    runningTabId,
    cosBin: deps.cosBin,
    homeDir: deps.homeDir,
    sameFolder: deps.sameFolder,
  });
  const steps = await executeSteps(deps, plan);
  return {
    schema: RESULT_SCHEMA_TASK,
    ok: true,
    action,
    task: { id: task.id, project: task.project, status: task.status ?? null, title: task.title ?? null },
    project: { slug: project.slug, workspace: project.workspace },
    core: coreSummary(reply),
    space: plan.space,
    tab: plan.tab,
    lead: plan.lead,
    steps,
  };
}

export async function projectOpen(deps, slug) {
  const reply = await callCore(deps, ["project", "show", slug], "cos.project");
  return openProjectFrom(deps, reply, "project open");
}

/** @param {{ name?: string, root?: string, clone?: string, memory?: boolean }} opts */
export async function projectNew(deps, slug, opts = {}) {
  const args = ["project", "new", slug];
  if (opts.name) args.push("--name", opts.name);
  if (opts.root) args.push("--root", opts.root);
  if (opts.clone) args.push("--clone", opts.clone);
  if (opts.memory) args.push("--memory");
  const reply = await callCore(deps, args, "cos.project");
  return openProjectFrom(deps, reply, "project new");
}

function projectArgs(opts) {
  return opts.project ? ["--project", opts.project] : [];
}

/** @param {{ project?: string }} opts */
export async function taskOpen(deps, taskId, opts = {}) {
  const reply = await callCore(deps, ["task", "show", taskId, ...projectArgs(opts)], "cos.task");
  return openTaskFrom(deps, reply, "task open");
}

/**
 * @param {string|null} taskId null: derive from the title (6.2)
 * @param {{ project?: string, title?: string, repo?: string[], base?: string, branch?: string,
 *   noWorktree?: boolean, brief?: string }} opts
 */
export async function taskNew(deps, taskId, opts = {}) {
  let id = taskId;
  if (!id) {
    id = opts.title ? deriveTaskId(opts.title, (deps.now ?? (() => new Date()))()) : null;
    if (!id) {
      throw new HerdrCosError("usage", "タスク ID を指定してください（タイトルから英数字の名前を作れません）", {
        exit: EXIT.usage,
      });
    }
  }
  const args = ["task", "new", id, ...projectArgs(opts)];
  if (opts.title) args.push("--title", opts.title);
  for (const r of opts.repo ?? []) args.push("--repo", r);
  if (opts.base) args.push("--base", opts.base);
  if (opts.branch) args.push("--branch", opts.branch);
  if (opts.noWorktree) args.push("--no-worktree");
  if (opts.brief) args.push("--brief", opts.brief);
  const reply = await callCore(deps, args, "cos.task");
  return openTaskFrom(deps, reply, "task new");
}

/** The JSON printed for a failure. */
export function errorResult(err) {
  if (err instanceof HerdrCosError) {
    return {
      schema: RESULT_SCHEMA_ERROR,
      ok: false,
      error: { code: err.code, message: err.message, hint: err.hint },
      exit: err.exit,
      core: err.core ?? null,
      steps: err.steps ?? [],
    };
  }
  return {
    schema: RESULT_SCHEMA_ERROR,
    ok: false,
    error: { code: "internal", message: String(err?.stack ?? err), hint: null },
    exit: EXIT.runtime,
    core: null,
    steps: [],
  };
}

const LEAD_TEXT = {
  started: "リードを起動しました",
  running: "リードは稼働中です（既存のタブを選びました）",
  running_unlocated: "リードは稼働中ですが、そのタブを特定できませんでした（スペースだけ選びました）",
  stopped: "既存のタブを選びました（リードは停止中）",
  running_elsewhere: "リードは別の場所で稼働中です（タブは作っていません）",
};
const ORCH_TEXT = {
  started: "オーケストレーターを起動しました",
  running: "オーケストレーターは稼働中です（既存のタブを選びました）",
  running_elsewhere: "オーケストレーターは別の場所で稼働中です（タブは作っていません）",
  running_unlocated: "オーケストレーターは稼働中ですが、そのタブを特定できませんでした（スペースだけ選びました）",
};

/** One or two lines for people (without --json). */
export function humanSummary(result) {
  if (!result.ok) {
    const lines = [`herdr-cos: ${result.error.message}`];
    if (result.error.hint) lines.push(`  ${result.error.hint}`);
    return lines.join("\n");
  }
  const spaceText = result.space
    ? `スペース ${result.space.name}${result.space.created ? "（新規）" : ""}`
    : "スペースなし";
  const tabText = result.tab ? ` / タブ ${result.tab.name}${result.tab.created ? "（新規）" : ""}` : "";
  if (result.schema === RESULT_SCHEMA_TASK) {
    return `${result.task.id}: ${spaceText}${tabText} — ${LEAD_TEXT[result.lead] ?? result.lead}`;
  }
  return `${result.project.slug}: ${spaceText}${tabText} — ${ORCH_TEXT[result.orchestrator] ?? result.orchestrator}`;
}
