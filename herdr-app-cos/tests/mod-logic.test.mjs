import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MOD_NAME, OPERATIONS, buildCliArgs, guessProjectSlug, runCli, successNotice } from "../mod-logic.js";

const here = dirname(fileURLToPath(import.meta.url));

describe("mod dialog", () => {
  it("lists the four operations and one palette entry that opens the dialog", () => {
    assert.deepEqual(
      OPERATIONS.map((o) => `${o.group} ${o.verb}`),
      ["project open", "project new", "task open", "task new"],
    );
    const mod = JSON.parse(readFileSync(join(here, "..", "mod.json"), "utf8"));
    assert.deepEqual(mod.palette.map((p) => [p.command, p.args]), [["mod.open", { name: MOD_NAME }]]);
  });

  it("builds CLI arguments and refuses missing or odd names", () => {
    assert.deepEqual(buildCliArgs("project-open", { name: " cos " }), {
      ok: true,
      args: ["project", "open", "cos", "--json"],
    });
    assert.deepEqual(buildCliArgs("task-new", { name: "", project: "cos", title: "Fix login" }), {
      ok: true,
      args: ["task", "new", "--project", "cos", "--title", "Fix login", "--json"],
    });
    assert.deepEqual(buildCliArgs("task-open", { name: "t-1", project: "cos", title: "ignored" }).args, [
      "task", "open", "t-1", "--project", "cos", "--json",
    ]);
    assert.equal(buildCliArgs("project-new", { name: "" }).ok, false);
    assert.equal(buildCliArgs("task-open", { name: "t", project: "" }).ok, false);
    assert.equal(buildCliArgs("task-new", { project: "cos" }).ok, false);
    assert.equal(buildCliArgs("project-open", { name: "--json" }).ok, false);
    assert.equal(buildCliArgs("project-open", { name: "a b" }).ok, false);
  });

  it("guesses the project from a COS project folder", () => {
    assert.equal(guessProjectSlug("/Users/k/COS/projects/chief-of-staff"), "chief-of-staff");
    assert.equal(guessProjectSlug("/Users/k/COS/projects/cos/tasks/t/repos/cos"), "cos");
    assert.equal(guessProjectSlug("/Users/k/src/app"), null);
  });

  it("falls back to another node when bare node cannot start, and reads the JSON", async () => {
    const tried = [];
    const exec = async (cmd, args) => {
      tried.push(cmd);
      if (cmd === "node") throw new Error("cannot run node: No such file or directory");
      assert.deepEqual(args, ["/app/mods/herdr-cos/bin/herdr-cos", "project", "open", "cos", "--json"]);
      return { code: 0, stdout: JSON.stringify({ schema: "herdr-cos.project/1", ok: true }), stderr: "" };
    };
    const res = await runCli({
      exec,
      homeDir: "/Users/k/",
      binPath: "/app/mods/herdr-cos/bin/herdr-cos",
      args: ["project", "open", "cos", "--json"],
    });
    assert.equal(res.ok, true);
    assert.deepEqual(tried, ["node", "/Users/k/.local/share/mise/installs/node/latest/bin/node"]);
  });

  it("shows the CLI's error message and hint", async () => {
    const exec = async () => ({
      code: 4,
      stdout: JSON.stringify({ ok: false, error: { message: "tasks/x already exists", hint: "別の ID" } }),
      stderr: "",
    });
    const res = await runCli({ exec, homeDir: "/h", binPath: "/b", args: [] });
    assert.deepEqual([res.ok, res.error], [false, "tasks/x already exists\n別の ID"]);
  });

  it("summarizes the outcome for the toast", () => {
    const n = successNotice({
      schema: "herdr-cos.task/1",
      task: { id: "t-1" },
      space: { name: "cos", created: false },
      tab: { name: "t-1", created: true },
      lead: "started",
    });
    assert.deepEqual(n, { title: "タスク t-1", body: "スペース cos / タブ t-1（新規）\nリードを起動しました" });
  });
});
