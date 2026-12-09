/**
 * Command line for herdr-cos: argument parsing, finding `cos` and `herdr-app`,
 * and printing. The work itself is in ./herdr-cos.js.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { parseArgs } from "node:util";
import {
  EXIT,
  HerdrCosError,
  errorResult,
  humanSummary,
  projectNew,
  projectOpen,
  taskNew,
  taskOpen,
} from "./herdr-cos.js";

export const USAGE = `herdr-cos — COS のプロジェクトとタスクを Herdr App のスペース・タブで開く

使い方:
  herdr-cos project new <slug> [--name <名前>] [--root <path> | --clone <url>] [--memory] [--json]
  herdr-cos project open <slug> [--json]
  herdr-cos task new [<task>] [--project <slug>] [--title <題名>] [--repo <name>]...
                     [--base <ref>] [--branch <name>] [--no-worktree] [--brief <file>] [--json]
  herdr-cos task open <task> [--project <slug>] [--json]

  project new|open  cos project new|show を呼び、スペース（folder = 作業場所）と
                    タブ orchestrator（cos start --project <slug>）を用意する
  task new|open     cos task new|show を呼び、プロジェクトのスペースにタブ <task> を開いて
                    cos task start <task> --role lead を起動する
                    既存のスペース・タブ・稼働中のリードがあれば選ぶだけ

  --json            結果を 1 つの JSON（herdr-cos.project/1・herdr-cos.task/1・herdr-cos.error/1）で出す

環境変数:
  HERDR_COS_CORE       cos の実行ファイル（既定: PATH の cos、なければ ~/.local/bin/cos）
  HERDR_COS_HERDR_APP  herdr-app の実行ファイル（既定: PATH の herdr-app、なければ ~/.local/bin/herdr-app）
  HERDR_COS_HC         hc の実行ファイル（稼働中のオーケストレーターのタブを探すのに使う）

終了コード: 0 成功・1 実行時の失敗・2 引数の誤り・3/4 はコアの終了コードをそのまま返す
`;

function isExecutable(p) {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds a program: the env override, then PATH, then ~/.local/bin (the GUI
 * PATH of a Mod may lack it).
 */
export function resolveBin(name, override, env = process.env, homeDir = homedir()) {
  if (override) return override;
  for (const dir of String(env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    if (isExecutable(p)) return p;
  }
  const fallback = join(homeDir, ".local", "bin", name);
  if (isExecutable(fallback)) return fallback;
  return name;
}

function runProgram(bin, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && typeof err.code !== "number") {
        reject(err);
        return;
      }
      resolve({ code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function sameFolder(a, b) {
  if (a === b) return true;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/** Deps for the real machine. */
export function realDeps(env = process.env) {
  const homeDir = homedir();
  const cosBin = resolveBin("cos", env.HERDR_COS_CORE, env, homeDir);
  const herdrBin = resolveBin("herdr-app", env.HERDR_COS_HERDR_APP, env, homeDir);
  const hcBin = resolveBin("hc", env.HERDR_COS_HC, env, homeDir);
  return {
    cosBin,
    homeDir,
    sameFolder,
    runCos: (args) => runProgram(cosBin, args, 10 * 60 * 1000),
    herdrApp: (args) => runProgram(herdrBin, args, 60 * 1000),
    terminalInfo: async (address) => {
      const res = await runProgram(hcBin, ["get", address, "--json"], 15 * 1000);
      if (res.code !== 0) return null;
      const data = JSON.parse(res.stdout);
      return { pid: data?.pid ?? null, foregroundPid: data?.foreground?.pid ?? null };
    },
    processAncestors: async (pid) => {
      const chain = [];
      let current = pid;
      for (let i = 0; i < 32; i++) {
        const res = await runProgram("/bin/ps", ["-o", "ppid=", "-p", String(current)], 5 * 1000);
        const parent = Number.parseInt(String(res.stdout).trim(), 10);
        if (res.code !== 0 || !Number.isInteger(parent) || parent <= 1) break;
        chain.push(parent);
        current = parent;
      }
      return chain;
    },
    now: () => new Date(),
  };
}

const OPTIONS = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  name: { type: "string" },
  root: { type: "string" },
  clone: { type: "string" },
  memory: { type: "boolean" },
  project: { type: "string" },
  global: { type: "boolean" },
  title: { type: "string" },
  repo: { type: "string", multiple: true },
  base: { type: "string" },
  branch: { type: "string" },
  "no-worktree": { type: "boolean" },
  brief: { type: "string" },
};

const ALLOWED = {
  "project new": ["name", "root", "clone", "memory"],
  "project open": [],
  "task new": ["project", "global", "title", "repo", "base", "branch", "no-worktree", "brief"],
  "task open": ["project", "global"],
};

function usageError(message) {
  return new HerdrCosError("usage", message, { exit: EXIT.usage, hint: "herdr-cos --help" });
}

/**
 * Parses argv into `{ command, target, opts, json, help }`. Throws usage errors.
 * @param {string[]} argv
 */
export function parseCli(argv) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    throw usageError(String(err?.message ?? err));
  }
  const { values, positionals } = parsed;
  const json = Boolean(values.json);
  if (values.help || positionals.length === 0) return { help: true, json };

  const [group, verb, target, ...rest] = positionals;
  const command = `${group} ${verb ?? ""}`.trim();
  if (!(command in ALLOWED)) throw usageError(`不明なコマンドです: ${command}`);
  if (rest.length > 0) throw usageError(`余分な引数があります: ${rest.join(" ")}`);

  for (const key of Object.keys(values)) {
    if (key === "json" || key === "help") continue;
    if (!ALLOWED[command].includes(key)) throw usageError(`${command} に --${key} は使えません`);
  }
  if (values.global) {
    throw usageError("全体用タスク（--global）は Herdr App のタブに対応していません");
  }
  if (values.root && values.clone) throw usageError("--root と --clone は同時に使えません");
  if (command !== "task new" && !target) throw usageError(`${command} には名前が必要です`);
  if (command === "task new" && !target && !values.title) {
    throw usageError("task new にはタスク ID か --title が必要です");
  }
  // Names become folder, space and tab names; the core checks them fully.
  for (const v of [target, values.project]) {
    if (typeof v === "string" && (v.startsWith("-") || /[\s/]/.test(v))) {
      throw usageError(`名前に使えない文字があります: ${v}`);
    }
  }

  return {
    help: false,
    json,
    command,
    target: target ?? null,
    opts: {
      name: values.name,
      root: values.root,
      clone: values.clone,
      memory: values.memory,
      project: values.project,
      title: values.title,
      repo: values.repo,
      base: values.base,
      branch: values.branch,
      noWorktree: values["no-worktree"],
      brief: values.brief,
    },
  };
}

/** Runs one parsed command. */
export async function dispatch(deps, cli) {
  switch (cli.command) {
    case "project new":
      return projectNew(deps, cli.target, cli.opts);
    case "project open":
      return projectOpen(deps, cli.target);
    case "task new":
      return taskNew(deps, cli.target, cli.opts);
    case "task open":
      return taskOpen(deps, cli.target, cli.opts);
    default:
      throw usageError(`不明なコマンドです: ${cli.command}`);
  }
}

/**
 * Entry point. Returns the exit code; writes to the given streams.
 * @param {string[]} argv
 * @param {{ deps?: any, stdout?: { write: (s: string) => void }, stderr?: { write: (s: string) => void } }} [io]
 */
export async function main(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  let json = argv.includes("--json");
  let result;
  try {
    const cli = parseCli(argv);
    json = cli.json;
    if (cli.help) {
      stdout.write(USAGE);
      return EXIT.ok;
    }
    result = await dispatch(io.deps ?? realDeps(), cli);
  } catch (err) {
    result = errorResult(err);
  }
  if (json) {
    stdout.write(JSON.stringify(result) + "\n");
  } else if (result.ok) {
    stdout.write(humanSummary(result) + "\n");
  } else {
    stderr.write(humanSummary(result) + "\n");
  }
  return result.ok ? EXIT.ok : result.exit;
}
