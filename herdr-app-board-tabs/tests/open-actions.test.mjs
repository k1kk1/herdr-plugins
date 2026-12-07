import test from "node:test";
import assert from "node:assert/strict";
import {
  HERDR_STRIP_ENV_VARS,
  buildEnvStrippedCommand,
  resolveBoardOpenContext,
  runBoardOpenAction,
  shortenPath,
  validateLocalPath,
} from "../open-actions.js";

test("HERDR_STRIP_ENV_VARS and buildEnvStrippedCommand strip every HERDR_* variable with -u", () => {
  assert.deepEqual(HERDR_STRIP_ENV_VARS, [
    "HERDR_ENV",
    "HERDR_PANE_ID",
    "HERDR_SOCKET_PATH",
    "HERDR_SESSION",
    "HERDR_TERMINAL",
    "HERDR_APP_HOME",
    "HERDR_CORE_SOCKET",
  ]);

  for (const platform of ["macos", "linux"]) {
    const tricky = "/Users/kikki/my repo/it's \"quoted\" $(id) `uname`; true";
    const plan = buildEnvStrippedCommand("code", [tricky], platform);
    assert.equal(plan.command, "/usr/bin/env");
    const expectedFlags = HERDR_STRIP_ENV_VARS.flatMap((v) => ["-u", v]);
    assert.deepEqual(plan.args, [...expectedFlags, "code", tricky]);
    for (let i = 0; i < HERDR_STRIP_ENV_VARS.length; i++) {
      assert.equal(plan.args[i * 2], "-u");
      assert.equal(plan.args[i * 2 + 1], HERDR_STRIP_ENV_VARS[i]);
    }
  }

  assert.deepEqual(buildEnvStrippedCommand("code", ["C:\\work"], "windows"), {
    command: "code",
    args: ["C:\\work"],
  });
  assert.throws(() => buildEnvStrippedCommand("", []));
  assert.equal(validateLocalPath("relative/dir").ok, false);
  assert.equal(validateLocalPath("/tmp/bad\0path").ok, false);
  assert.equal(validateLocalPath("/Users/kikki/proj").ok, true);
  assert.equal(shortenPath("/Users/kikki/proj/a", "/Users/kikki"), "~/proj/a");
});

test("resolveBoardOpenContext follows focusedPane.cwd > focused.cwd > activeSpace.folder", () => {
  const sp = [{ id: "s1", name: "proj", folder: "/space/dir", machine: null, active: true }];
  const pn = [{ pane: "p1", cwd: "/pane/dir", focused: true }];
  const fc = { space: "s1", pane: "p1", cwd: "/focused/dir" };

  assert.equal(resolveBoardOpenContext({ spaces: () => sp, panes: () => pn, focused: () => fc }).cwd, "/pane/dir");
  assert.equal(
    resolveBoardOpenContext({ spaces: sp, panes: [{ pane: "p1", cwd: null, focused: true }], focused: fc }).cwd,
    "/focused/dir",
  );
  assert.equal(
    resolveBoardOpenContext({ spaces: sp, panes: [], focused: { space: "s1", pane: null, cwd: null } }).cwd,
    "/space/dir",
  );
});

test("runBoardOpenAction guards remote spaces for vscode/finder while allowing copy-path", async () => {
  const remoteSpaces = [
    { id: "vps/s1", name: "remote-app", folder: "/srv/app", machine: "vps", active: true },
  ];
  const remotePanes = [{ pane: "vps/p1", cwd: "/srv/app/api", focused: true }];
  let execCount = 0;
  const notices = [];
  const copied = [];

  const resVs = await runBoardOpenAction("vscode", {
    spaces: remoteSpaces,
    panes: remotePanes,
    focused: { space: "vps/s1", pane: "vps/p1" },
    exec: async () => {
      execCount++;
      return { code: 0, stdout: "", stderr: "" };
    },
    notify: (n) => notices.push(n),
  });
  assert.equal(resVs.ok, false);
  assert.equal(resVs.reason, "remote_space");
  assert.equal(execCount, 0);
  assert.equal(notices[0].level, "warning");

  const resFinder = await runBoardOpenAction("finder", {
    spaces: remoteSpaces,
    panes: remotePanes,
    focused: { space: "vps/s1", pane: "vps/p1" },
    exec: async () => {
      execCount++;
      return { code: 0, stdout: "", stderr: "" };
    },
    notify: (n) => notices.push(n),
  });
  assert.equal(resFinder.ok, false);
  assert.equal(resFinder.reason, "remote_space");
  assert.equal(execCount, 0);

  const resCopy = await runBoardOpenAction("copy-path", {
    spaces: remoteSpaces,
    panes: remotePanes,
    focused: { space: "vps/s1", pane: "vps/p1" },
    writeClipboard: (text) => copied.push(text),
    notify: (n) => notices.push(n),
  });
  assert.equal(resCopy.ok, true);
  assert.equal(resCopy.method, "clipboard");
  assert.deepEqual(copied, ["/srv/app/api"]);
  assert.equal(notices[notices.length - 1].level, "success");
});

test("runBoardOpenAction('vscode') falls back across code CLI candidates and macOS open -a, stopping on real errors", async () => {
  const calls = [];
  const resFallback = await runBoardOpenAction("vscode", {
    spaces: [{ id: "s1", folder: "/Users/kikki/my repo", machine: null, active: true }],
    panes: [],
    platform: "macos",
    exec: async (cmd, args) => {
      calls.push([cmd, args]);
      if (calls.length < 4) {
        return { code: 127, stdout: "", stderr: "env: code: No such file or directory" };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.method, 'open -a "Visual Studio Code"');
  assert.equal(calls.length, 4);
  assert.equal(calls[0][0], "/usr/bin/env");
  assert.deepEqual(calls[0][1].slice(-2), ["code", "/Users/kikki/my repo"]);
  assert.deepEqual(calls[1][1].slice(-2), ["/opt/homebrew/bin/code", "/Users/kikki/my repo"]);
  assert.deepEqual(calls[2][1].slice(-2), ["/usr/local/bin/code", "/Users/kikki/my repo"]);
  assert.deepEqual(calls[3][1].slice(-5), [
    "open",
    "-a",
    "Visual Studio Code",
    "--args",
    "/Users/kikki/my repo",
  ]);

  const linuxCalls = [];
  const linuxNotices = [];
  const resLinuxMissing = await runBoardOpenAction("vscode", {
    spaces: [{ id: "s1", folder: "/home/u/repo", machine: null, active: true }],
    platform: "linux",
    exec: async (cmd, args) => {
      linuxCalls.push([cmd, args]);
      return { code: 127, stdout: "", stderr: "not found" };
    },
    notify: (n) => linuxNotices.push(n),
  });
  assert.equal(resLinuxMissing.ok, false);
  assert.equal(resLinuxMissing.reason, "missing_binary");
  assert.equal(linuxCalls.length, 3);
  assert.equal(linuxNotices[0].level, "error");

  const realErrCalls = [];
  const resNonZero = await runBoardOpenAction("vscode", {
    spaces: [{ id: "s1", folder: "/repo", machine: null, active: true }],
    platform: "macos",
    exec: async (cmd, args) => {
      realErrCalls.push([cmd, args]);
      return { code: 1, stdout: "", stderr: "Permission denied" };
    },
  });
  assert.equal(resNonZero.ok, false);
  assert.equal(resNonZero.reason, "nonzero_exit");
  assert.equal(realErrCalls.length, 1);
});

test("runBoardOpenAction('finder') runs env-stripped open/xdg-open and notifies on failure", async () => {
  const calls = [];
  const target = "/Users/kikki/space dir/it's $(safe)";
  const resMac = await runBoardOpenAction("finder", {
    spaces: [{ id: "s1", folder: target, machine: null, active: true }],
    platform: "macos",
    exec: async (cmd, args) => {
      calls.push([cmd, args]);
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(resMac.ok, true);
  assert.equal(calls[0][0], "/usr/bin/env");
  assert.deepEqual(calls[0][1].slice(-2), ["open", target]);

  const notices = [];
  const resLinuxErr = await runBoardOpenAction("finder", {
    spaces: [{ id: "s1", folder: "/home/u/repo", machine: null, active: true }],
    platform: "linux",
    exec: async (cmd, args) => {
      calls.push([cmd, args]);
      return { code: 1, stdout: "", stderr: "xdg-open failed" };
    },
    notify: (n) => notices.push(n),
  });
  assert.equal(resLinuxErr.ok, false);
  assert.deepEqual(calls[1][1].slice(-2), ["xdg-open", "/home/u/repo"]);
  assert.equal(notices[0].level, "error");
  assert.match(notices[0].body, /xdg-open failed/);
});

test("runBoardOpenAction('copy-path') falls back to safe pbcopy/exec when writeClipboard is missing or throws", async () => {
  const tricky = "/Users/kikki/dir with spaces/quote's $(whoami) `id`";
  const execCalls = [];
  const notices = [];

  // Missing writeClipboard (e.g. AsyncAppContext without write_to_clipboard)
  const resNoFn = await runBoardOpenAction("copy-path", {
    spaces: [{ id: "s1", folder: tricky, machine: null, active: true }],
    homeDir: "/Users/kikki",
    platform: "macos",
    writeClipboard: null,
    exec: async (cmd, args, opts) => {
      execCalls.push({ cmd, args, opts });
      return { code: 0, stdout: "", stderr: "" };
    },
    notify: (n) => notices.push(n),
  });
  assert.equal(resNoFn.ok, true);
  assert.equal(resNoFn.method, "pbcopy");
  assert.deepEqual(execCalls[0], {
    cmd: "sh",
    args: ["-c", 'printf %s "$1" | pbcopy', "sh", tricky],
    opts: { timeout: 5000 },
  });
  assert.equal(notices[0].level, "success");
  assert.equal(notices[0].body, "~/dir with spaces/quote's $(whoami) `id`");

  // Throwing writeClipboard triggers pbcopy fallback cleanly
  const resThrow = await runBoardOpenAction("copy-path", {
    spaces: [{ id: "s1", folder: "/tmp/a", machine: null, active: true }],
    platform: "macos",
    writeClipboard: () => {
      throw new Error("not available in async context");
    },
    exec: async (cmd, args) => {
      execCalls.push({ cmd, args });
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(resThrow.ok, true);
  assert.equal(resThrow.method, "pbcopy");

  // Missing folder notifies error
  const emptyNotices = [];
  const resEmpty = await runBoardOpenAction("copy-path", {
    spaces: [],
    panes: [],
    notify: (n) => emptyNotices.push(n),
  });
  assert.equal(resEmpty.ok, false);
  assert.equal(resEmpty.reason, "missing_path");
  assert.equal(emptyNotices[0].level, "error");
});

test("resolveBoardOpenContext and runBoardOpenAction treat empty-string machine as remote", async () => {
  const emptyMachineSpaces = [
    { id: "remote/s1", name: "empty-machine", folder: "/srv/app", machine: "", active: true },
  ];
  const emptyMachinePanes = [{ pane: "remote/p1", cwd: "/srv/app", focused: true }];
  const ctx = resolveBoardOpenContext({
    spaces: emptyMachineSpaces,
    panes: emptyMachinePanes,
  });
  assert.equal(ctx.isRemote, true);
  assert.equal(ctx.machine, "");

  let execCount = 0;
  const notices = [];
  const resVs = await runBoardOpenAction("vscode", {
    spaces: emptyMachineSpaces,
    panes: emptyMachinePanes,
    exec: async () => {
      execCount++;
      return { code: 0, stdout: "", stderr: "" };
    },
    notify: (n) => notices.push(n),
  });
  assert.equal(resVs.ok, false);
  assert.equal(resVs.reason, "remote_space");
  assert.equal(execCount, 0);
  assert.equal(notices[0].level, "warning");

  const resFinder = await runBoardOpenAction("finder", {
    spaces: emptyMachineSpaces,
    panes: emptyMachinePanes,
    exec: async () => {
      execCount++;
      return { code: 0, stdout: "", stderr: "" };
    },
    notify: (n) => notices.push(n),
  });
  assert.equal(resFinder.ok, false);
  assert.equal(resFinder.reason, "remote_space");
  assert.equal(execCount, 0);

  const copied = [];
  const resCopy = await runBoardOpenAction("copy-path", {
    spaces: emptyMachineSpaces,
    panes: emptyMachinePanes,
    writeClipboard: (text) => copied.push(text),
    notify: (n) => notices.push(n),
  });
  assert.equal(resCopy.ok, true);
  assert.deepEqual(copied, ["/srv/app"]);
});

test("runBoardOpenAction('vscode') falls back on broken CLI wrapper exit 1 messages while stopping on genuine exit 1", async () => {
  for (const wrapperErr of [
    "No such file",
    "/opt/homebrew/bin/code: line 12: /Applications/Visual Studio Code.app/Contents/MacOS/Electron: not found",
    "Cannot find Electron binary",
  ]) {
    const calls = [];
    const res = await runBoardOpenAction("vscode", {
      spaces: [{ id: "s1", folder: "/Users/kikki/proj", machine: null, active: true }],
      platform: "macos",
      exec: async (cmd, args) => {
        calls.push([cmd, args]);
        if (calls.length < 4) {
          return { code: 1, stdout: "", stderr: wrapperErr };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.method, 'open -a "Visual Studio Code"');
    assert.equal(calls.length, 4);
  }

  for (const genuineErr of ["Permission denied", ""]) {
    const calls = [];
    const res = await runBoardOpenAction("vscode", {
      spaces: [{ id: "s1", folder: "/Users/kikki/proj", machine: null, active: true }],
      platform: "macos",
      exec: async (cmd, args) => {
        calls.push([cmd, args]);
        return { code: 1, stdout: "", stderr: genuineErr };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "nonzero_exit");
    assert.equal(calls.length, 1);
  }
});
