import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HerdrCosError,
  deriveTaskId,
  errorResult,
  leadRunning,
  planProjectOpen,
  planTaskOpen,
  projectNew,
  projectOpen,
  readCoreReply,
  taskNew,
  taskOpen,
  uniqueName,
  locateTabByPid,
} from "../lib/herdr-cos.js";
import { WS, errorReply, makeFakes, projectReply, taskReply } from "./fakes.mjs";

const reply = (obj, code = 0) => ({ code, stdout: JSON.stringify(obj), stderr: "" });

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return errorResult(err);
  }
  assert.fail("expected a failure");
}

describe("core JSON contract", () => {
  it("accepts the expected schema and rejects an unknown major version", () => {
    assert.equal(readCoreReply(reply(projectReply("a")), "cos.project", "x").project.slug, "a");
    assert.throws(
      () => readCoreReply(reply({ ...projectReply("a"), schema: "cos.project/2" }), "cos.project", "x"),
      (e) => e instanceof HerdrCosError && e.code === "schema",
    );
    assert.throws(
      () => readCoreReply(reply(taskReply("t", "a")), "cos.project", "x"),
      (e) => e.code === "schema",
    );
  });

  it("carries the core's error code and exit code", () => {
    assert.throws(
      () => readCoreReply(reply(errorReply("conflict", 4, "exists"), 4), "cos.task", "x"),
      (e) => e.code === "conflict" && e.exit === 4 && e.message === "exists" && e.core.exit === 4,
    );
  });

  it("treats non-JSON output as a failure with the exit code kept", () => {
    assert.throws(
      () => readCoreReply({ code: 3, stdout: "busy", stderr: "lock" }, "cos.task", "x"),
      (e) => e.code === "core_output" && e.exit === 3,
    );
  });

  it("reads a running lead from lead.running or a running lead session", () => {
    assert.equal(leadRunning({ lead: { running: true } }), true);
    assert.equal(leadRunning({ lead: { running: false }, sessions: [{ role: "lead", running: true }] }), false);
    assert.equal(leadRunning({ sessions: [{ role: "lead", running: true }] }), true);
    assert.equal(leadRunning({ sessions: [{ role: "lead", ended_at: null }] }), false);
  });
});

describe("naming (6.2 / 6.3)", () => {
  it("numbers from -2 upward when the name is taken", () => {
    assert.equal(uniqueName("cos", ["a"]), "cos");
    assert.equal(uniqueName("cos", ["cos", "cos-2", null]), "cos-3");
  });

  it("derives a task ID from an ASCII title and refuses titles without one", () => {
    const d = new Date(2026, 11, 9);
    assert.equal(deriveTaskId("Fix the Login Bug!", d), "fix-the-login-bug-20261209");
    assert.equal(deriveTaskId("herdr 連携の設計", d), "herdr-20261209");
    assert.equal(deriveTaskId("連携の設計", d), null);
  });
});

describe("planProjectOpen", () => {
  const project = projectReply("cos").project;

  it("makes the space with an orchestrator tab when none has the folder", () => {
    const plan = planProjectOpen({ project, spaces: [], cosBin: "cos" });
    assert.deepEqual(plan.steps, [
      {
        command: "space.new",
        args: { name: "cos", folder: `${WS}/cos`, tab: "orchestrator", argv: ["cos", "start", "--project", "cos"] },
      },
    ]);
    assert.equal(plan.orchestrator, "started");
  });

  it("numbers the space when the slug names a space with another folder", () => {
    const spaces = [{ id: "sp1", name: "cos", folder: "/elsewhere", tabs: [] }];
    const plan = planProjectOpen({ project, spaces, cosBin: "cos" });
    assert.equal(plan.steps[0].command, "space.new");
    assert.equal(plan.steps[0].args.name, "cos-2");
  });

  it("selects a renamed space by folder and leaves its name alone", () => {
    const spaces = [
      { id: "sp1", name: "my cos", folder: `${WS}/cos/`, machine: null, tabs: [{ id: "tb1", name: "orchestrator" }] },
    ];
    const running = { ...project, orchestrator: { running: true } };
    const plan = planProjectOpen({ project: running, spaces, cosBin: "cos", runningTabId: "tb1" });
    assert.deepEqual(plan.steps, [
      { command: "space.select", args: { id: "sp1" } },
      { command: "tab.select", args: { id: "tb1" } },
    ]);
    assert.equal(plan.space.name, "my cos");
    assert.equal(plan.orchestrator, "running");
  });

  it("ignores a remote space with the same folder", () => {
    const spaces = [{ id: "sp1", name: "cos", folder: `${WS}/cos`, machine: "vps", tabs: [] }];
    const plan = planProjectOpen({ project, spaces, cosBin: "cos" });
    assert.equal(plan.steps[0].command, "space.new");
    assert.equal(plan.steps[0].args.name, "cos-2");
  });

  it("opens orchestrator-2 beside a stopped orchestrator tab", () => {
    const spaces = [{ id: "sp1", name: "cos", folder: `${WS}/cos`, tabs: [{ id: "tb1", name: "orchestrator" }] }];
    const plan = planProjectOpen({ project, spaces, cosBin: "cos" });
    assert.deepEqual(plan.steps[1], {
      command: "tab.new",
      args: { space: "sp1", name: "orchestrator-2", folder: `${WS}/cos`, argv: ["cos", "start", "--project", "cos"] },
    });
  });

  it("does not start a second orchestrator when one runs elsewhere", () => {
    const running = { ...project, orchestrator: { running: true } };
    const plan = planProjectOpen({ project: running, spaces: [], cosBin: "cos" });
    assert.deepEqual(plan.steps, [{ command: "space.new", args: { name: "cos", folder: `${WS}/cos` } }]);
    assert.equal(plan.orchestrator, "running_elsewhere");
  });
});

describe("planTaskOpen", () => {
  const project = projectReply("cos").project;
  const task = taskReply("fix-20261209", "cos").task;
  const lead = ["cos", "task", "start", "fix-20261209", "--project", "cos", "--role", "lead"];

  it("adds a tab named after the task in the project space and starts the lead", () => {
    const spaces = [{ id: "sp1", name: "cos", folder: `${WS}/cos`, tabs: [{ id: "tb1", name: "orchestrator" }] }];
    const plan = planTaskOpen({ task, project, spaces, cosBin: "cos" });
    assert.deepEqual(plan.steps, [
      { command: "space.select", args: { id: "sp1" } },
      { command: "tab.new", args: { space: "sp1", name: "fix-20261209", folder: `${WS}/cos`, argv: lead } },
    ]);
    assert.equal(plan.lead, "started");
  });

  it("only selects an existing task tab: the located one while running, the named one when stopped", () => {
    const spaces = [{ id: "sp1", name: "cos", folder: `${WS}/cos`, tabs: [{ id: "tb9", name: "fix-20261209" }] }];
    for (const [t, state, runningTabId] of [
      [{ ...task, lead: { running: true } }, "running", "tb9"],
      [task, "stopped", null],
    ]) {
      const plan = planTaskOpen({ task: t, project, spaces, cosBin: "cos", runningTabId });
      assert.deepEqual(plan.steps.map((s) => s.command), ["space.select", "tab.select"]);
      assert.equal(plan.lead, state);
    }
  });

  it("makes no tab when the lead runs elsewhere", () => {
    const t = { ...task, lead: { running: true } };
    const spaces = [{ id: "sp1", name: "cos", folder: `${WS}/cos`, tabs: [] }];
    assert.deepEqual(planTaskOpen({ task: t, project, spaces, cosBin: "cos" }).steps, [
      { command: "space.select", args: { id: "sp1" } },
    ]);
    assert.deepEqual(planTaskOpen({ task: t, project, spaces: [], cosBin: "cos" }).steps, []);
  });

  it("makes the project space with the task tab when the space is missing", () => {
    const plan = planTaskOpen({ task, project, spaces: [], cosBin: "cos" });
    assert.deepEqual(plan.steps, [
      { command: "space.new", args: { name: "cos", folder: `${WS}/cos`, tab: "fix-20261209", argv: lead } },
    ]);
  });
});

describe("commands against stubbed core and window", () => {
  it("project open twice: the second run only selects", async () => {
    const f = makeFakes({ core: { "project show": projectReply("cos") } });
    const first = await projectOpen(f.deps, "cos");
    assert.equal(first.space.created, true);
    assert.equal(f.creating().length, 1);
    // The orchestrator now holds its lock; its cos process is a child of the tab's shell.
    const tab = f.state.spaces[0].tabs[0];
    f.state.pids[tab.terminals[0].terminal] = 500;
    f.calls.herdr.length = 0;
    const f2core = projectReply("cos", { orchestrator: { running: true, pid: 501 } });
    f.deps.processAncestors = async (pid) => (pid === 501 ? [500, 1] : []);
    f.deps.runCos = async (args) => ({ code: 0, stdout: JSON.stringify(f2core), stderr: "" });
    const second = await projectOpen(f.deps, "cos");
    assert.equal(f.creating().length, 0);
    assert.equal(second.space.created, false);
    assert.equal(second.tab.name, "orchestrator");
    assert.equal(second.orchestrator, "running");
    assert.equal(f.state.spaces.length, 1);
  });

  it("task open twice: the second run selects the tab instead of starting another lead", async () => {
    const spaces = [{ id: "sp1", name: "cos", folder: `${WS}/cos`, machine: null, tabs: [] }];
    const f = makeFakes({
      spaces,
      core: { "task show": taskReply("fix-20261209", "cos"), "project show": projectReply("cos") },
    });
    const first = await taskOpen(f.deps, "fix-20261209", { project: "cos" });
    assert.equal(first.lead, "started");
    assert.deepEqual(f.calls.cos[0], ["task", "show", "fix-20261209", "--project", "cos", "--json"]);
    assert.deepEqual(f.calls.cos[1], ["project", "show", "cos", "--json"]);
    const second = await taskOpen(f.deps, "fix-20261209", { project: "cos" });
    assert.equal(second.tab.created, false);
    assert.equal(f.creating().length, 1);
    assert.equal(f.state.spaces[0].tabs.length, 1);
  });

  it("opens nothing when the core fails", async () => {
    for (const [run, args] of [
      [projectOpen, ["missing"]],
      [projectNew, ["cos", { root: "/x" }]],
      [taskOpen, ["nope", { project: "cos" }]],
      [taskNew, ["dup-20261209", { project: "cos" }]],
    ]) {
      const f = makeFakes({
        core: (a) =>
          a[1] === "new" ? errorReply("conflict", 4, "exists") : errorReply("not_found", 2, "missing"),
      });
      const out = await failure(run(f.deps, ...args));
      assert.equal(out.ok, false);
      assert.ok(out.exit === 4 || out.exit === 2);
      assert.deepEqual(f.calls.herdr, [], `${run.name} touched the window`);
    }
  });

  it("does not number a task ID the core refuses (6.3)", async () => {
    const f = makeFakes({ core: () => errorReply("conflict", 4, "tasks/dup exists") });
    const out = await failure(taskNew(f.deps, "dup-20261209", { project: "cos", title: "Dup" }));
    assert.equal(out.error.code, "conflict");
    assert.equal(out.exit, 4);
    assert.equal(f.calls.cos.length, 1);
  });

  it("task new passes the options to the core and derives the ID from the title", async () => {
    const f = makeFakes({
      core: (a) => (a[0] === "task" ? taskReply(a[2], "cos") : projectReply("cos")),
    });
    const out = await taskNew(f.deps, null, {
      project: "cos",
      title: "Login fix",
      repo: ["a", "b"],
      base: "main",
      noWorktree: true,
      brief: "/tmp/brief.md",
    });
    assert.deepEqual(f.calls.cos[0], [
      "task", "new", "login-fix-20261209", "--project", "cos", "--title", "Login fix",
      "--repo", "a", "--repo", "b", "--base", "main", "--no-worktree", "--brief", "/tmp/brief.md", "--json",
    ]);
    assert.equal(out.task.id, "login-fix-20261209");
    assert.equal(out.lead, "started");
  });

  it("project new uses the project the core returns without a second lookup", async () => {
    const f = makeFakes({ core: { "project new": { ...projectReply("cos"), created: true } } });
    const out = await projectNew(f.deps, "cos", { name: "COS", memory: true });
    assert.deepEqual(f.calls.cos, [["project", "new", "cos", "--name", "COS", "--memory", "--json"]]);
    assert.equal(out.core.created, true);
    assert.equal(out.action, "project new");
  });

  it("refuses global tasks after the core answers, without touching the window", async () => {
    const f = makeFakes({ core: { "task show": taskReply("g-1", null, { scope: "global", project: null }) } });
    const out = await failure(taskOpen(f.deps, "g-1"));
    assert.equal(out.error.code, "unsupported");
    assert.deepEqual(f.calls.herdr, []);
  });

  it("reports the steps already done when a window command fails", async () => {
    const spaces = [{ id: "sp1", name: "cos", folder: `${WS}/cos`, tabs: [] }];
    const f = makeFakes({ spaces, core: { "project show": projectReply("cos") }, failDo: "tab.new" });
    const out = await failure(projectOpen(f.deps, "cos"));
    assert.equal(out.error.code, "herdr_failed");
    assert.match(out.error.message, /tab\.new broke/);
    assert.deepEqual(out.steps.map((s) => s.command), ["space.select"]);
  });

  it("fails cleanly when the window is not there", async () => {
    const f = makeFakes({ core: { "project show": projectReply("cos") } });
    f.deps.herdrApp = async () => ({ code: 1, stdout: "", stderr: "no window" });
    const out = await failure(projectOpen(f.deps, "cos"));
    assert.equal(out.error.code, "herdr_unavailable");
    assert.equal(out.exit, 1);
  });
});

describe("running orchestrator beside a stopped orchestrator tab (review fix)", () => {
  const spaces = [
    {
      id: "sp1",
      name: "cos",
      folder: `${WS}/cos`,
      machine: null,
      tabs: [
        { id: "tb1", name: "orchestrator", terminals: [{ terminal: "t1" }] },
        { id: "tb2", name: "orchestrator-2", terminals: [{ terminal: "t2" }] },
      ],
    },
  ];

  it("selects the tab whose terminal holds the lock pid, not the one named orchestrator", async () => {
    const f = makeFakes({
      spaces,
      pids: { t1: 100, t2: 200 },
      ancestors: { 300: [200, 1] },
      core: { "project show": projectReply("cos", { orchestrator: { running: true, pid: 300 } }) },
    });
    const out = await projectOpen(f.deps, "cos");
    assert.equal(out.orchestrator, "running");
    assert.deepEqual(out.tab, { id: "tb2", name: "orchestrator-2", created: false });
    assert.deepEqual(out.steps.map((s) => [s.command, s.args.id]), [["space.select", "sp1"], ["tab.select", "tb2"]]);
    assert.equal(f.creating().length, 0);
  });

  it("claims no tab when no terminal in the space holds the lock", async () => {
    const f = makeFakes({
      spaces,
      pids: { t1: 100, t2: 200 },
      core: { "project show": projectReply("cos", { orchestrator: { running: true, pid: 999 } }) },
    });
    const out = await projectOpen(f.deps, "cos");
    assert.equal(out.orchestrator, "running_unlocated");
    assert.equal(out.tab, null);
    assert.deepEqual(out.steps.map((s) => s.command), ["space.select"]);
    assert.equal(f.creating().length, 0);
  });

  it("reproduces the review steps: stopped orchestrator, open starts orchestrator-2, reopen selects it", async () => {
    const f = makeFakes({
      spaces: [{ id: "sp1", name: "cos", folder: `${WS}/cos`, machine: null, tabs: [{ id: "tb1", name: "orchestrator", terminals: [{ terminal: "t1" }] }] }],
      pids: { t1: 100 },
      core: { "project show": projectReply("cos") },
    });
    const first = await projectOpen(f.deps, "cos");
    assert.equal(first.tab.name, "orchestrator-2");
    const tab2 = f.state.spaces[0].tabs.find((t) => t.name === "orchestrator-2");
    f.state.pids[tab2.terminals[0].terminal] = 200;
    f.deps.processAncestors = async (pid) => (pid === 201 ? [200, 1] : []);
    f.deps.runCos = async () => ({
      code: 0,
      stdout: JSON.stringify(projectReply("cos", { orchestrator: { running: true, pid: 201 } })),
      stderr: "",
    });
    const second = await projectOpen(f.deps, "cos");
    assert.equal(second.orchestrator, "running");
    assert.equal(second.tab.id, tab2.id);
    assert.equal(f.creating().length, 1);
  });
});

describe("task open matches the lead by pid (review Low1)", () => {
  const task = (lead) => taskReply("fix-a", "cos", { status: "active", lead });

  it("does not claim a stopped same-named tab when the lead runs in another terminal", async () => {
    const f = makeFakes({
      spaces: [{ id: "sp1", name: "cos", folder: `${WS}/cos`, machine: null, tabs: [{ id: "tb1", name: "fix-a", terminals: [{ terminal: "t1" }] }] }],
      pids: { t1: 100 },
      core: { "task show": task({ running: true, pid: 900 }), "project show": projectReply("cos") },
    });
    const out = await taskOpen(f.deps, "fix-a", { project: "cos" });
    assert.equal(out.lead, "running_unlocated");
    assert.equal(out.tab, null);
    assert.deepEqual(out.steps.map((s) => s.command), ["space.select"]);
    assert.equal(f.creating().length, 0);
  });

  it("finds a renamed tab whose terminal runs the lead instead of making a new one", async () => {
    const f = makeFakes({
      spaces: [
        {
          id: "sp1",
          name: "cos",
          folder: `${WS}/cos`,
          machine: null,
          tabs: [
            { id: "tb1", name: "orchestrator", terminals: [{ terminal: "t1" }] },
            { id: "tb2", name: "login work", terminals: [{ terminal: "t2" }] },
          ],
        },
      ],
      pids: { t1: 100, t2: 200 },
      ancestors: { 201: [200, 1] },
      core: { "task show": task({ running: true, pid: 201 }), "project show": projectReply("cos") },
    });
    const out = await taskOpen(f.deps, "fix-a", { project: "cos" });
    assert.equal(out.lead, "running");
    assert.deepEqual(out.tab, { id: "tb2", name: "login work", created: false });
    assert.equal(f.creating().length, 0);
  });

  it("selects the named tab of a stopped lead without asking hc", async () => {
    const f = makeFakes({
      spaces: [{ id: "sp1", name: "cos", folder: `${WS}/cos`, machine: null, tabs: [{ id: "tb1", name: "fix-a", terminals: [{ terminal: "t1" }] }] }],
      core: { "task show": task({ running: false, pid: null }), "project show": projectReply("cos") },
    });
    const out = await taskOpen(f.deps, "fix-a", { project: "cos" });
    assert.equal(out.lead, "stopped");
    assert.equal(out.tab.id, "tb1");
    assert.equal(f.calls.hc, undefined);
  });
});

describe("pid lookup is bounded (review Low2)", () => {
  it("asks every terminal at once and gives up after the overall limit", async () => {
    const asked = [];
    const deps = {
      locateTimeoutMs: 50,
      terminalInfo: (address) => {
        asked.push(address);
        return new Promise(() => {}); // hc never answers
      },
      processAncestors: () => new Promise(() => {}),
    };
    const space = {
      tabs: Array.from({ length: 6 }, (_, i) => ({ id: `tb${i}`, name: `t${i}`, terminals: [{ terminal: `t${i}` }] })),
    };
    const started = Date.now();
    assert.equal(await locateTabByPid(deps, space, 42), null);
    assert.ok(Date.now() - started < 1000);
    assert.equal(asked.length, 6);
  });

  it("prefers the preferred name when several tabs match", async () => {
    const deps = { terminalInfo: async () => ({ pid: 7, foregroundPid: null }) };
    const space = { tabs: [{ id: "a", name: "x", terminals: [{ terminal: "t1" }] }, { id: "b", name: "fix-a", terminals: [{ terminal: "t2" }] }] };
    assert.equal(await locateTabByPid(deps, space, 7, (n) => n === "fix-a"), "b");
  });
});
