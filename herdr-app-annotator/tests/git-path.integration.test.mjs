import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { discoverRepoMarkdownFiles, loadFileDiff } from '../git.js';

const execFileAsync = promisify(execFile);

test('a filename containing git pathspec metacharacters selects exactly that file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'annotator-path-'));
  const git = (...args) => execFileAsync('git', args, { cwd: root });
  try {
    await git('init', '-q');
    await git('config', 'user.name', 'Test');
    await git('config', 'user.email', 'test@example.invalid');
    await writeFile(join(root, 'a*.txt'), 'original literal\n');
    await writeFile(join(root, 'ab.txt'), 'original other\n');
    await writeFile(join(root, 'README.md'), '# Tracked markdown\n');
    await git('add', '--all');
    await git('commit', '-qm', 'baseline');
    await writeFile(join(root, 'a*.txt'), 'changed literal\n');
    await writeFile(join(root, 'ab.txt'), 'changed other\n');
    const exec = async (command, args, options) => {
      try {
        const result = await execFileAsync(command, args, { cwd: options.cwd });
        return { code: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
      }
    };
    const result = await loadFileDiff({ exec, readTextFile: readFile, root, file: { path: 'a*.txt', status: 'M' } });
    const body = JSON.stringify(result.rows);
    assert.match(body, /changed literal/);
    assert.doesNotMatch(body, /changed other/);
    const markdown = await discoverRepoMarkdownFiles({ exec, cwd: root });
    assert.ok(markdown.some((item) => (typeof item === 'string' ? item : item.path) === 'README.md'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
