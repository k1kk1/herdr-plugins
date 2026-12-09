// End to end: bin/herdr-cos as a process, with stub `cos` and `herdr-app`
// programs (tests/stubs) standing in for the core and the window.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCli } from "../lib/cli.js";
import { WS, errorReply, projectReply, taskReply } from "./fakes.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const BIN = join(here, "..", "bin", "herdr-cos");
const STUB_COS = join(here, "stubs", "cos");
const STUB_APP = join(here, "stubs", "herdr-app");
const STUB_HC = join(here, "stubs", "hc");

let dir;

function setup(core, spaces = []) {
  writeFileSync(join(dir, "core.json"), JSON.stringify(core));
  writeFileSync(join(dir, "window.json"), JSON.stringify({ spaces }));
}

function log(name) {
  const p = join(dir, name);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function run(args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BIN, ...args],
      { env: { ...process.env, STUB_DIR: dir, HERDR_COS_CORE: STUB_COS, HERDR_COS_HERDR_APP: STUB_APP, HERDR_COS_HC: STUB_HC } },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
  });
}

describe("bin/herdr-cos with stubbed core and window", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "herdr-cos-test-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("project open makes the space and orchestrator tab once, then selects", async () => {
    setup({ "project show": projectReply("demo") });
    const first = await run(["project", "open", "demo", "--json"]);
    assert.equal(first.code, 0, first.stderr);
    const out = JSON.parse(first.stdout);
    assert.equal(out.schema, "herdr-cos.project/1");
    assert.equal(out.orchestrator, "started");
    const window = JSON.parse(readFileSync(join(dir, "window.json"), "utf8"));
    assert.equal(window.spaces.length, 1);
    assert.equal(window.spaces[0].folder, `${WS}/demo`);
    assert.deepEqual(window.spaces[0].tabs[0].argv, [STUB_COS, "start", "--project", "demo"]);
    assert.equal(window.spaces[0].tabs[0].name, "orchestrator");

    // The orchestrator's lock is held by the process in that tab's terminal (hc get gives its pid).
    writeFileSync(join(dir, "pids.json"), JSON.stringify({ [window.spaces[0].tabs[0].terminals[0].terminal]: 4242 }));
    setup({ "project show": projectReply("demo", { orchestrator: { running: true, pid: 4242 } }) }, window.spaces);
    const second = await run(["project", "open", "demo", "--json"]);
    assert.equal(second.code, 0);
    assert.equal(JSON.parse(second.stdout).orchestrator, "running");
    const created = log("herdr.log").filter((c) => c[0] === "do" && c[1].endsWith(".new"));
    assert.equal(created.length, 1);
  });

  it("task new opens the task tab with the lead in the project space", async () => {
    const spaces = [{ id: "sp1", name: "demo", folder: `${WS}/demo`, machine: null, tabs: [{ id: "tb1", name: "orchestrator" }] }];
    setup({ "task new": taskReply("fix-20261209", "demo"), "project show": projectReply("demo") }, spaces);
    const res = await run(["task", "new", "fix-20261209", "--project", "demo", "--title", "Fix", "--json"]);
    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.schema, "herdr-cos.task/1");
    assert.equal(out.lead, "started");
    const window = JSON.parse(readFileSync(join(dir, "window.json"), "utf8"));
    const tab = window.spaces[0].tabs.find((t) => t.name === "fix-20261209");
    assert.deepEqual(tab.argv, [STUB_COS, "task", "start", "fix-20261209", "--project", "demo", "--role", "lead"]);
    assert.deepEqual(log("cos.log")[0], ["task", "new", "fix-20261209", "--project", "demo", "--title", "Fix", "--json"]);
  });

  it("passes the core's exit code through and never calls herdr-app when the core fails", async () => {
    setup({ "task new": errorReply("conflict", 4, "tasks/fix-20261209 already exists") });
    const res = await run(["task", "new", "fix-20261209", "--project", "demo", "--json"]);
    assert.equal(res.code, 4);
    const out = JSON.parse(res.stdout);
    assert.equal(out.schema, "herdr-cos.error/1");
    assert.equal(out.error.code, "conflict");
    assert.deepEqual(log("herdr.log"), []);

    setup({ "project show": errorReply("not_found", 2, "未登録") });
    const human = await run(["project", "open", "ghost"]);
    assert.equal(human.code, 2);
    assert.match(human.stderr, /未登録/);
    assert.deepEqual(log("herdr.log"), []);
  });

  it("prints one line for people without --json", async () => {
    setup({ "project show": projectReply("demo") });
    const res = await run(["project", "open", "demo"]);
    assert.equal(res.code, 0);
    assert.match(res.stdout, /^demo: スペース demo（新規） \/ タブ orchestrator（新規） — オーケストレーターを起動しました\n$/);
  });
});

describe("argument parsing", () => {
  it("rejects options that do not belong to the command, --global and odd names", () => {
    for (const argv of [
      ["project", "open", "x", "--title", "t"],
      ["task", "open", "x", "--global"],
      ["task", "new"],
      ["project", "new", "x", "--root", "/a", "--clone", "u"],
      ["project", "open", "a/b"],
      ["task", "open", "t", "extra"],
      ["space", "open", "x"],
    ]) {
      assert.throws(() => parseCli(argv), (e) => e.code === "usage" && e.exit === 2, argv.join(" "));
    }
  });

  it("collects repeated --repo and the flags", () => {
    const cli = parseCli(["task", "new", "--title", "T", "--repo", "a", "--repo", "b", "--no-worktree", "--json"]);
    assert.equal(cli.target, null);
    assert.deepEqual(cli.opts.repo, ["a", "b"]);
    assert.equal(cli.opts.noWorktree, true);
    assert.equal(cli.json, true);
  });
});
