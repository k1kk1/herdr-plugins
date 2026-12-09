// Stand-ins for the core (`cos ... --json`) and the window (`herdr-app ls|do`).
// The fake window applies space.new / tab.new / *.select to its own state so a
// second run sees what the first one made.

export const WS = "/home/u/COS/projects";

export function projectReply(slug, extra = {}) {
  return {
    schema: "cos.project/1",
    ok: true,
    created: false,
    project: {
      slug,
      name: slug,
      workspace: `${WS}/${slug}`,
      root: `${WS}/${slug}/repos/${slug}`,
      repos: [slug],
      memory_id: null,
      orchestrator: { running: false, pid: null, agent: null, started_at: null },
      tasks: { active: 0 },
      ...extra,
    },
  };
}

export function taskReply(id, project, extra = {}) {
  return {
    schema: "cos.task/1",
    ok: true,
    created: true,
    task: {
      schema: "cos.task/1",
      id,
      scope: "project",
      project,
      title: "t",
      status: "planned",
      worktrees: [],
      sessions: [],
      events: [],
      ...extra,
    },
  };
}

export function errorReply(code, exit, message = "failed") {
  return { schema: "cos.error/1", ok: false, error: { code, message, hint: "h" }, exit };
}

let counter = 0;
const nextId = (prefix) => `${prefix}${++counter}`;

/**
 * @param {{ spaces?: any[], core?: Record<string, any> | ((args: string[]) => any), failDo?: string }} init
 */
export function makeFakes(init = {}) {
  const state = { spaces: structuredClone(init.spaces ?? []), pids: { ...(init.pids ?? {}) } };
  const calls = { cos: [], herdr: [] };

  const runCos = async (args) => {
    calls.cos.push(args);
    const reply = typeof init.core === "function" ? init.core(args) : init.core?.[args.slice(0, 2).join(" ")];
    if (!reply) return { code: 2, stdout: JSON.stringify(errorReply("usage", 2, `no fake for ${args.join(" ")}`)), stderr: "" };
    const code = reply.ok === false ? reply.exit : 0;
    return { code, stdout: JSON.stringify(reply), stderr: "" };
  };

  const herdrApp = async (args) => {
    calls.herdr.push(args);
    if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ spaces: state.spaces }), stderr: "" };
    if (args[0] !== "do") return { code: 1, stdout: "", stderr: "bad" };
    const [, command, json] = args;
    const a = JSON.parse(json);
    if (init.failDo === command) return { code: 1, stdout: JSON.stringify({ error: `${command} broke` }), stderr: "" };
    if (command === "space.new") {
      const space = { id: nextId("sp"), name: a.name ?? null, folder: a.folder, machine: null, active: true, tabs: [] };
      const terminal = nextId("t");
      const tab = { id: nextId("tb"), name: a.tab ?? "1", active: true, settled: false, terminals: [{ terminal }], argv: a.argv ?? null };
      space.tabs.push(tab);
      state.spaces.push(space);
      return { code: 0, stdout: JSON.stringify({ pane: nextId("p"), terminal }), stderr: "" };
    }
    if (command === "tab.new") {
      const space = state.spaces.find((s) => s.id === a.space);
      if (!space) return { code: 1, stdout: JSON.stringify({ error: "no such space" }), stderr: "" };
      const terminal = nextId("t");
      space.tabs.push({ id: nextId("tb"), name: a.name ?? String(space.tabs.length + 1), terminals: [{ terminal }], argv: a.argv ?? null });
      return { code: 0, stdout: JSON.stringify({ pane: nextId("p"), terminal }), stderr: "" };
    }
    if (command === "space.select" || command === "tab.select") return { code: 0, stdout: "{}", stderr: "" };
    return { code: 1, stdout: JSON.stringify({ error: `unknown ${command}` }), stderr: "" };
  };

  // hc get: a terminal's shell pid (state.pids); ps: the lock holder's parents (init.ancestors).
  const terminalInfo = async (address) => {
    calls.hc = (calls.hc ?? []).concat([address]);
    return address in state.pids ? { pid: state.pids[address], foregroundPid: null } : null;
  };
  const processAncestors = async (pid) => (init.ancestors ?? {})[pid] ?? [];
  const deps = {
    runCos,
    herdrApp,
    terminalInfo,
    processAncestors,
    cosBin: "cos",
    homeDir: "/home/u",
    now: () => new Date(2026, 11, 9),
  };
  const creating = () => calls.herdr.filter((c) => c[0] === "do" && /\.new$/.test(c[1]));
  return { deps, calls, state, creating };
}
