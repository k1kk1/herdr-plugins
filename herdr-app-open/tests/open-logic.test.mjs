import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  HERDR_STRIP_ENV_VARS,
  buildEnvStrippedCommand,
  buildVsCodePlan,
  openInVsCode,
  resolveGitRoot,
  resolveOpenContext,
  revealInFinder,
  shortenPath,
  validateLocalPath,
} from "../open-logic.js";

describe("HERDR_STRIP_ENV_VARS & buildEnvStrippedCommand", () => {
  it("strips every HERDR_* env var with a preceding -u flag on macOS and Linux", () => {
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
      const plan = buildEnvStrippedCommand("code", ["/tmp/my project"], platform);
      assert.equal(plan.command, "/usr/bin/env");
      const expectedFlags = HERDR_STRIP_ENV_VARS.flatMap((v) => ["-u", v]);
      assert.deepEqual(plan.args, [...expectedFlags, "code", "/tmp/my project"]);
      for (let i = 0; i < HERDR_STRIP_ENV_VARS.length; i++) {
        assert.equal(plan.args[i * 2], "-u");
        assert.equal(plan.args[i * 2 + 1], HERDR_STRIP_ENV_VARS[i]);
      }
    }
  });

  it("passes special characters verbatim without shell quoting or escaping", () => {
    const trickyPath =
      "/Users/kikki/dir with spaces/it's \"quoted\" $(whoami) `id` $HOME; rm -rf /";
    const plan = buildEnvStrippedCommand("open", ["-R", trickyPath], "macos");
    assert.equal(plan.command, "/usr/bin/env");
    assert.equal(plan.args[plan.args.length - 2], "-R");
    assert.equal(plan.args[plan.args.length - 1], trickyPath);
  });

  it("returns command and args directly on Windows", () => {
    const plan = buildEnvStrippedCommand("code", ["C:\\work\\repo"], "windows");
    assert.deepEqual(plan, { command: "code", args: ["C:\\work\\repo"] });
  });

  it("throws when command is empty", () => {
    assert.throws(() => buildEnvStrippedCommand("", []));
  });
});

describe("validateLocalPath", () => {
  it("rejects empty, non-string, relative, and NUL-containing paths", () => {
    for (const bad of ["", "   ", null, undefined, 42, "foo/bar", "./a", "../b", "~/src", "/tmp/a\0b"]) {
      const res = validateLocalPath(bad);
      assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(bad)}`);
      assert.ok(typeof res.error === "string" && res.error.length > 0);
    }
  });

  it("accepts valid absolute paths including spaces, quotes, shell metachars, and non-ASCII", () => {
    for (const good of [
      "/",
      "/Users/kikki/src/project",
      "/tmp/a 'b' \"c\" $(x) `y`",
      "/Users/kikki/日本語フォルダ/ファイル.md",
    ]) {
      assert.deepEqual(validateLocalPath(good), { ok: true, path: good });
    }
  });
});

describe("resolveOpenContext", () => {
  it("follows priority props.cwd > focusedPane.cwd > focused.cwd > activeSpace.folder", () => {
    const spaces = [
      { id: "s1", name: "Space One", folder: "/space/folder", machine: null, active: true },
    ];
    const panes = [
      { pane: "p1", cwd: "/pane/cwd", focused: true },
    ];
    const focused = { space: "s1", pane: "p1", cwd: "/focused/cwd" };

    assert.equal(
      resolveOpenContext({ spaces, panes, focused, props: { cwd: "/props/cwd" } }).cwd,
      "/props/cwd",
    );
    assert.equal(
      resolveOpenContext({ spaces, panes, focused, props: {} }).cwd,
      "/pane/cwd",
    );
    assert.equal(
      resolveOpenContext({ spaces, panes: [{ pane: "p1", cwd: null, focused: true }], focused, props: {} }).cwd,
      "/focused/cwd",
    );
    assert.equal(
      resolveOpenContext({ spaces, panes: [], focused: { space: "s1", pane: null, cwd: null }, props: {} }).cwd,
      "/space/folder",
    );
  });

  it("extracts props.file with positive integer line and ignores invalid lines", () => {
    const base = {
      spaces: [{ id: "s1", name: "Work", folder: "/repo", machine: null, active: true }],
      panes: [],
      focused: null,
    };

    assert.deepEqual(
      resolveOpenContext({ ...base, props: { file: "/repo/a.js", line: 42 } }),
      {
        cwd: "/repo",
        file: "/repo/a.js",
        line: 42,
        isFileTarget: true,
        isRemote: false,
        machine: null,
        spaceName: "Work",
      },
    );

    for (const badLine of [0, -5, 1.5, "42", null, undefined]) {
      const ctx = resolveOpenContext({
        ...base,
        props: { file: "/repo/a.js", line: badLine },
      });
      assert.equal(ctx.isFileTarget, true);
      assert.equal(ctx.line, null);
    }

    const noFile = resolveOpenContext({ ...base, props: { line: 10 } });
    assert.equal(noFile.isFileTarget, false);
    assert.equal(noFile.file, null);
    assert.equal(noFile.line, null);
  });

  it("detects remote spaces and handles empty inputs cleanly", () => {
    const remote = resolveOpenContext({
      spaces: [
        { id: "s1", name: "Local", folder: "/local", machine: null, active: false },
        { id: "s2", name: "Devbox", folder: "/home/dev/repo", machine: "devbox", active: true },
      ],
      panes: [],
      focused: null,
      props: null,
    });
    assert.deepEqual(remote, {
      cwd: "/home/dev/repo",
      file: null,
      line: null,
      isFileTarget: false,
      isRemote: true,
      machine: "devbox",
      spaceName: "Devbox",
    });

    assert.deepEqual(resolveOpenContext(), {
      cwd: null,
      file: null,
      line: null,
      isFileTarget: false,
      isRemote: false,
      machine: null,
      spaceName: null,
    });
  });

  it("treats empty-string machine on activeSpace or props as remote", () => {
    const emptySpace = resolveOpenContext({
      spaces: [{ id: "s1", name: "RemoteEmpty", folder: "/srv/repo", machine: "", active: true }],
      panes: [],
      focused: null,
      props: null,
    });
    assert.equal(emptySpace.isRemote, true);
    assert.equal(emptySpace.machine, "");

    const whitespaceSpace = resolveOpenContext({
      spaces: [{ id: "s1", name: "RemoteSpaces", folder: "/srv/repo", machine: "   ", active: true }],
      panes: [],
      focused: null,
      props: null,
    });
    assert.equal(whitespaceSpace.isRemote, true);
    assert.equal(whitespaceSpace.machine, "");

    const emptyPropsMachine = resolveOpenContext({
      spaces: [{ id: "s1", name: "Local", folder: "/local/repo", machine: null, active: true }],
      panes: [],
      focused: null,
      props: { machine: "" },
    });
    assert.equal(emptyPropsMachine.isRemote, true);
    assert.equal(emptyPropsMachine.machine, "");

    const emptyPropsOn = resolveOpenContext({
      spaces: [{ id: "s1", name: "Local", folder: "/local/repo", machine: null, active: true }],
      panes: [],
      focused: null,
      props: { on: "" },
    });
    assert.equal(emptyPropsOn.isRemote, true);
    assert.equal(emptyPropsOn.machine, "");

    const overrideWithEmpty = resolveOpenContext({
      spaces: [{ id: "s1", name: "Devbox", folder: "/srv/repo", machine: "devbox", active: true }],
      panes: [],
      focused: null,
      props: { machine: "" },
    });
    assert.equal(overrideWithEmpty.isRemote, true);
    assert.equal(overrideWithEmpty.machine, "");
  });
});

describe("resolveGitRoot", () => {
  it("runs git rev-parse with --no-optional-locks and returns trimmed path on exit 0", async () => {
    const calls = [];
    const execFn = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { code: 0, stdout: "/Users/kikki/repo\n", stderr: "" };
    };
    const root = await resolveGitRoot("/Users/kikki/repo/sub", execFn);
    assert.equal(root, "/Users/kikki/repo");
    assert.deepEqual(calls, [
      {
        cmd: "git",
        args: ["--no-optional-locks", "rev-parse", "--show-toplevel"],
        opts: { cwd: "/Users/kikki/repo/sub", timeout: 5000 },
      },
    ]);
  });

  it("returns null on non-git failure, empty output, thrown error, or invalid cwd", async () => {
    assert.equal(
      await resolveGitRoot("/tmp/nongit", async () => ({ code: 128, stdout: "", stderr: "not a git repository" })),
      null,
    );
    assert.equal(
      await resolveGitRoot("/tmp/empty", async () => ({ code: 0, stdout: "   \n", stderr: "" })),
      null,
    );
    assert.equal(
      await resolveGitRoot("/tmp/boom", async () => {
        throw new Error("spawn failed");
      }),
      null,
    );
    let called = false;
    assert.equal(
      await resolveGitRoot("relative/path", async () => {
        called = true;
        return { code: 0, stdout: "/repo\n" };
      }),
      null,
    );
    assert.equal(called, false);
  });
});

describe("buildVsCodePlan & openInVsCode", () => {
  it("uses -g path:line for file targets with valid line and [path] otherwise", () => {
    const withLine = buildVsCodePlan({
      targetPath: "/repo/a b/file's.js",
      line: 42,
      isFile: true,
    });
    assert.equal(withLine.command, "/usr/bin/env");
    assert.deepEqual(withLine.args.slice(-3), ["code", "-g", "/repo/a b/file's.js:42"]);

    const fileNoLine = buildVsCodePlan({
      targetPath: "/repo/file.js",
      line: null,
      isFile: true,
    });
    assert.deepEqual(fileNoLine.args.slice(-2), ["code", "/repo/file.js"]);

    const dirWithLine = buildVsCodePlan({
      targetPath: "/repo",
      line: 10,
      isFile: false,
    });
    assert.deepEqual(dirWithLine.args.slice(-2), ["code", "/repo"]);
  });

  it("succeeds directly with code CLI when available", async () => {
    const calls = [];
    const res = await openInVsCode({
      targetPath: "/Users/kikki/src/repo",
      execFn: async (cmd, args) => {
        calls.push([cmd, args]);
        return { code: 0, stdout: "", stderr: "" };
      },
      platform: "macos",
    });
    assert.equal(res.ok, true);
    assert.equal(res.method, "code");
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], "/usr/bin/env");
    assert.deepEqual(calls[0][1].slice(-2), ["code", "/Users/kikki/src/repo"]);
  });

  it("falls back from code (spawn error or exit 127) to /opt/homebrew/bin/code", async () => {
    const calls = [];
    const res1 = await openInVsCode({
      targetPath: "/repo",
      execFn: async (cmd, args) => {
        calls.push([cmd, args]);
        if (calls.length === 1) throw new Error("ENOENT");
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.method, "/opt/homebrew/bin/code");
    assert.deepEqual(calls[1][1].slice(-2), ["/opt/homebrew/bin/code", "/repo"]);

    const calls2 = [];
    const res2 = await openInVsCode({
      targetPath: "/repo",
      execFn: async (cmd, args) => {
        calls2.push([cmd, args]);
        if (calls2.length === 1) return { code: 127, stdout: "", stderr: "env: code: No such file or directory" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.method, "/opt/homebrew/bin/code");
  });

  it("falls back through /usr/local/bin/code to macOS open -a Visual Studio Code", async () => {
    const calls = [];
    const res = await openInVsCode({
      targetPath: "/repo/foo bar.ts",
      line: 18,
      isFile: true,
      platform: "macos",
      execFn: async (cmd, args) => {
        calls.push([cmd, args]);
        if (calls.length < 4) {
          return { code: 127, stdout: "", stderr: "not found" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.method, 'open -a "Visual Studio Code"');
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[0][1].slice(-3), ["code", "-g", "/repo/foo bar.ts:18"]);
    assert.deepEqual(calls[1][1].slice(-3), ["/opt/homebrew/bin/code", "-g", "/repo/foo bar.ts:18"]);
    assert.deepEqual(calls[2][1].slice(-3), ["/usr/local/bin/code", "-g", "/repo/foo bar.ts:18"]);
    assert.deepEqual(calls[3][1].slice(-6), [
      "open",
      "-a",
      "Visual Studio Code",
      "--args",
      "-g",
      "/repo/foo bar.ts:18",
    ]);
  });

  it("does not try macOS open -a on Linux and reports missing binary cleanly", async () => {
    const calls = [];
    const res = await openInVsCode({
      targetPath: "/repo",
      platform: "linux",
      execFn: async (cmd, args) => {
        calls.push([cmd, args]);
        return { code: 127, stdout: "", stderr: "not found" };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "missing_binary");
    assert.equal(calls.length, 3);
  });

  it("stops immediately on genuine non-zero exit without masking via fallback", async () => {
    const calls = [];
    const res = await openInVsCode({
      targetPath: "/repo",
      platform: "macos",
      execFn: async (cmd, args) => {
        calls.push([cmd, args]);
        return { code: 1, stdout: "", stderr: "Permission denied" };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "nonzero_exit");
    assert.equal(res.exitCode, 1);
    assert.equal(res.error, "Permission denied");
    assert.equal(calls.length, 1);

    const callsInvalid = [];
    const resInvalid = await openInVsCode({
      targetPath: "/repo",
      platform: "macos",
      execFn: async (cmd, args) => {
        callsInvalid.push([cmd, args]);
        return { code: 1, stdout: "", stderr: "invalid workspace file" };
      },
    });
    assert.equal(resInvalid.ok, false);
    assert.equal(resInvalid.reason, "nonzero_exit");
    assert.equal(resInvalid.error, "invalid workspace file");
    assert.equal(callsInvalid.length, 1);

    const callsEmpty = [];
    const resEmpty = await openInVsCode({
      targetPath: "/repo",
      platform: "macos",
      execFn: async (cmd, args) => {
        callsEmpty.push([cmd, args]);
        return { code: 1, stdout: "", stderr: "" };
      },
    });
    assert.equal(resEmpty.ok, false);
    assert.equal(resEmpty.reason, "nonzero_exit");
    assert.equal(callsEmpty.length, 1);
  });

  it("retries broken wrapper exit 1 when stderr reports missing binary", async () => {
    const calls1 = [];
    const res1 = await openInVsCode({
      targetPath: "/repo",
      platform: "macos",
      execFn: async (cmd, args) => {
        calls1.push([cmd, args]);
        if (calls1.length === 1) {
          return { code: 1, stdout: "", stderr: "/usr/local/bin/code: No such file or directory" };
        }
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.method, "/opt/homebrew/bin/code");
    assert.equal(calls1.length, 2);

    const calls2 = [];
    const res2 = await openInVsCode({
      targetPath: "/repo",
      platform: "macos",
      execFn: async (cmd, args) => {
        calls2.push([cmd, args]);
        if (calls2.length === 1) return { code: 1, stdout: "", stderr: "cannot find code binary" };
        if (calls2.length === 2) return { code: 1, stdout: "", stderr: "not found" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.method, "/usr/local/bin/code");
    assert.equal(calls2.length, 3);
  });

  it("reports missing_binary when macOS open -a cannot find Visual Studio Code", async () => {
    let idx = 0;
    const res = await openInVsCode({
      targetPath: "/repo",
      platform: "macos",
      execFn: async () => {
        idx++;
        if (idx < 4) return { code: 127, stdout: "", stderr: "env: code: No such file or directory" };
        return { code: 1, stdout: "", stderr: "Unable to find application named 'Visual Studio Code'" };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "missing_binary");
    assert.equal(res.attempts.length, 4);
  });

  it("rejects invalid paths without invoking execFn", async () => {
    let called = false;
    const res = await openInVsCode({
      targetPath: "relative/dir",
      execFn: async () => {
        called = true;
        return { code: 0 };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "invalid_path");
    assert.equal(called, false);
  });
});

describe("revealInFinder", () => {
  it("runs open -R for files and open for directories on macOS, env-stripped", async () => {
    const calls = [];
    const execFn = async (cmd, args) => {
      calls.push([cmd, args]);
      return { code: 0, stdout: "", stderr: "" };
    };

    const trickyFile = "/tmp/dir with spaces/quote's $(x) `y`.txt";
    const fileRes = await revealInFinder({
      targetPath: trickyFile,
      isFile: true,
      execFn,
      platform: "macos",
    });
    assert.equal(fileRes.ok, true);
    assert.equal(calls[0][0], "/usr/bin/env");
    assert.deepEqual(calls[0][1].slice(-3), ["open", "-R", trickyFile]);

    const dirRes = await revealInFinder({
      targetPath: "/tmp/dir with spaces",
      isFile: false,
      execFn,
      platform: "macos",
    });
    assert.equal(dirRes.ok, true);
    assert.deepEqual(calls[1][1].slice(-2), ["open", "/tmp/dir with spaces"]);
  });

  it("uses xdg-open on Linux, opening parent directory when isFile is true", async () => {
    const calls = [];
    const execFn = async (cmd, args) => {
      calls.push([cmd, args]);
      return { code: 0, stdout: "", stderr: "" };
    };

    await revealInFinder({
      targetPath: "/home/u/repo",
      isFile: false,
      execFn,
      platform: "linux",
    });
    assert.deepEqual(calls[0][1].slice(-2), ["xdg-open", "/home/u/repo"]);

    await revealInFinder({
      targetPath: "/home/u/repo/main.js",
      isFile: true,
      execFn,
      platform: "linux",
    });
    assert.deepEqual(calls[1][1].slice(-2), ["xdg-open", "/home/u/repo"]);

    await revealInFinder({
      targetPath: "/file.txt",
      isFile: true,
      execFn,
      platform: "linux",
    });
    assert.deepEqual(calls[2][1].slice(-2), ["xdg-open", "/"]);
  });

  it("rejects invalid paths and reports spawn or non-zero failures cleanly", async () => {
    let called = false;
    const badPath = await revealInFinder({
      targetPath: "/tmp/bad\0path",
      execFn: async () => {
        called = true;
        return { code: 0 };
      },
    });
    assert.equal(badPath.ok, false);
    assert.equal(badPath.reason, "invalid_path");
    assert.equal(called, false);

    const spawnErr = await revealInFinder({
      targetPath: "/tmp/ok",
      execFn: async () => {
        throw new Error("spawn failed");
      },
    });
    assert.equal(spawnErr.ok, false);
    assert.equal(spawnErr.reason, "spawn_error");

    const exitErr = await revealInFinder({
      targetPath: "/tmp/missing",
      execFn: async () => ({ code: 1, stdout: "", stderr: "The file does not exist." }),
    });
    assert.equal(exitErr.ok, false);
    assert.equal(exitErr.reason, "nonzero_exit");
    assert.equal(exitErr.exitCode, 1);
    assert.equal(exitErr.error, "The file does not exist.");
  });
});

describe("shortenPath", () => {
  it("shortens matching home directory prefixes and leaves others unchanged", () => {
    assert.equal(shortenPath("/Users/kikki", "/Users/kikki"), "~");
    assert.equal(shortenPath("/Users/kikki", "/Users/kikki/"), "~");
    assert.equal(shortenPath("/Users/kikki/COS/projects", "/Users/kikki"), "~/COS/projects");
    assert.equal(shortenPath("/Users/kikki/COS/projects", "/Users/kikki/"), "~/COS/projects");
    assert.equal(shortenPath("/Users/kikki2/foo", "/Users/kikki"), "/Users/kikki2/foo");
    assert.equal(shortenPath("/opt/homebrew/bin", "/Users/kikki"), "/opt/homebrew/bin");
    assert.equal(shortenPath("/Users/kikki/foo", ""), "/Users/kikki/foo");
    assert.equal(shortenPath(null, "/Users/kikki"), "");
  });
});
