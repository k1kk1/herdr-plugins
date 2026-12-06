import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadFileDiff, loadRepoSnapshot, runReadOnlyGit } from "../git.js";

const execFileAsync = promisify(execFile);

async function herdrExecAdapter(cmd, args = [], options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: options.cwd,
      timeout: options.timeout ?? 15000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? String(err.message ?? err),
    };
  }
}

async function readTextAdapter(filePath) {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

async function gitSetup(cwd, args) {
  await execFileAsync("git", args, { cwd });
}

test("runReadOnlyGit refuses write/mutating git subcommands", async () => {
  await assert.rejects(
    () => runReadOnlyGit(herdrExecAdapter, process.cwd(), ["commit", "-m", "nope"]),
    /Refusing non-read-only/
  );
  await assert.rejects(
    () => runReadOnlyGit(herdrExecAdapter, process.cwd(), ["add", "."]),
    /Refusing non-read-only/
  );
});

test("loadRepoSnapshot and loadFileDiff read head, staged, unstaged, deleted, and untracked changes without mutating git", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "annotator-git-test-"));
  try {
    await gitSetup(dir, ["init", "-b", "main"]);
    await gitSetup(dir, ["config", "user.name", "Test"]);
    await gitSetup(dir, ["config", "user.email", "test@example.com"]);

    await fs.writeFile(path.join(dir, "tracked.js"), "const a = 1;\nconst b = 2;\n", "utf8");
    await fs.writeFile(path.join(dir, "to-delete.js"), "old();\n", "utf8");
    await gitSetup(dir, ["add", "."]);
    await gitSetup(dir, ["commit", "-m", "init"]);

    // Staged + unstaged modifications
    await fs.writeFile(path.join(dir, "tracked.js"), "const a = 10;\nconst b = 2;\n", "utf8");
    await gitSetup(dir, ["add", "tracked.js"]);
    await fs.writeFile(path.join(dir, "tracked.js"), "const a = 10;\nconst b = 20;\n", "utf8");

    // Deleted staged file
    await fs.unlink(path.join(dir, "to-delete.js"));
    await gitSetup(dir, ["add", "to-delete.js"]);

    // Untracked text file and binary file
    await fs.writeFile(path.join(dir, "fresh.js"), "export const ok = true;\n", "utf8");
    await fs.writeFile(path.join(dir, "blob.bin"), Buffer.from([0x00, 0x01, 0x02]));

    const statusBefore = (await execFileAsync("git", ["status", "--porcelain=v1"], { cwd: dir })).stdout;

    // HEAD scope
    const headSnap = await loadRepoSnapshot({ exec: herdrExecAdapter, cwd: dir, scope: "head" });
    assert.equal(headSnap.isGitRepo, true);
    assert.equal(headSnap.branch, "main");
    assert.equal(headSnap.hasHead, true);
    assert.deepEqual(
      headSnap.files.map((f) => f.path).sort(),
      ["blob.bin", "fresh.js", "to-delete.js", "tracked.js"]
    );

    const trackedHeadDiff = await loadFileDiff({
      exec: herdrExecAdapter,
      readTextFile: readTextAdapter,
      root: headSnap.root,
      hasHead: headSnap.hasHead,
      scope: "head",
      file: headSnap.files.find((f) => f.path === "tracked.js"),
    });
    assert.ok(trackedHeadDiff.rows.some((r) => r.kind === "add" && r.rawText === "const b = 20;"));

    const freshDiff = await loadFileDiff({
      exec: herdrExecAdapter,
      readTextFile: readTextAdapter,
      root: headSnap.root,
      hasHead: headSnap.hasHead,
      scope: "head",
      file: headSnap.files.find((f) => f.path === "fresh.js"),
    });
    assert.equal(freshDiff.addedLines, 1);
    assert.ok(freshDiff.rows.some((r) => r.kind === "add" && r.rawText === "export const ok = true;"));

    const binDiff = await loadFileDiff({
      exec: herdrExecAdapter,
      readTextFile: readTextAdapter,
      root: headSnap.root,
      hasHead: headSnap.hasHead,
      scope: "head",
      file: headSnap.files.find((f) => f.path === "blob.bin"),
    });
    assert.equal(binDiff.binary, true);
    assert.equal(binDiff.rows[0].kind, "meta");

    // Staged scope
    const stagedSnap = await loadRepoSnapshot({ exec: herdrExecAdapter, cwd: dir, scope: "staged" });
    assert.deepEqual(
      stagedSnap.files.map((f) => f.path).sort(),
      ["to-delete.js", "tracked.js"]
    );
    const stagedDiff = await loadFileDiff({
      exec: herdrExecAdapter,
      readTextFile: readTextAdapter,
      root: stagedSnap.root,
      hasHead: stagedSnap.hasHead,
      scope: "staged",
      file: stagedSnap.files.find((f) => f.path === "tracked.js"),
    });
    assert.ok(stagedDiff.rows.some((r) => r.kind === "add" && r.rawText === "const a = 10;"));
    assert.equal(stagedDiff.rows.some((r) => r.rawText === "const b = 20;"), false);

    // Unstaged scope
    const unstagedSnap = await loadRepoSnapshot({ exec: herdrExecAdapter, cwd: dir, scope: "unstaged" });
    assert.deepEqual(
      unstagedSnap.files.map((f) => f.path).sort(),
      ["blob.bin", "fresh.js", "tracked.js"]
    );

    // Verify zero side effects on git repository
    const lockExists = await fs
      .access(path.join(dir, ".git", "index.lock"))
      .then(() => true)
      .catch(() => false);
    assert.equal(lockExists, false);
    const statusAfter = (await execFileAsync("git", ["status", "--porcelain=v1"], { cwd: dir })).stdout;
    assert.equal(statusAfter, statusBefore);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("loadRepoSnapshot handles unborn repos and non-git directories cleanly", async () => {
  const unbornDir = await fs.mkdtemp(path.join(os.tmpdir(), "annotator-unborn-"));
  const plainDir = await fs.mkdtemp(path.join(os.tmpdir(), "annotator-plain-"));
  try {
    await gitSetup(unbornDir, ["init"]);
    await fs.writeFile(path.join(unbornDir, "hello.txt"), "hi\n", "utf8");
    await gitSetup(unbornDir, ["add", "hello.txt"]);

    const unbornSnap = await loadRepoSnapshot({ exec: herdrExecAdapter, cwd: unbornDir, scope: "head" });
    assert.equal(unbornSnap.isGitRepo, true);
    assert.equal(unbornSnap.hasHead, false);
    assert.equal(unbornSnap.files.length, 1);
    assert.equal(unbornSnap.files[0].status, "A");

    const plainSnap = await loadRepoSnapshot({ exec: herdrExecAdapter, cwd: plainDir, scope: "head" });
    assert.equal(plainSnap.isGitRepo, false);
    assert.ok(plainSnap.error);
  } finally {
    await fs.rm(unbornDir, { recursive: true, force: true });
    await fs.rm(plainDir, { recursive: true, force: true });
  }
});
