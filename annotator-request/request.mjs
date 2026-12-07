#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, realpath, stat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { validateRequest, resultEnvelope } from './bridge/protocol.js';

const execFileAsync = promisify(execFile);
export function parseArgs(args) {
  const result = { presentation: 'popup', timeout: 1800, file: null, cwd: process.cwd() };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--enqueue') { result.enqueue = true; continue; }
    if (!['--file', '--cwd', '--presentation', '--timeout'].includes(key) || i + 1 >= args.length) throw Error(`unknown or incomplete option: ${key}`);
    result[key.slice(2)] = args[++i];
  }
  result.timeout = Number(result.timeout);
  if (!Number.isInteger(result.timeout) || result.timeout < 1 || result.timeout > 86400) throw Error('timeout must be 1..86400 seconds');
  if (!['popup', 'right', 'down'].includes(result.presentation)) throw Error('presentation must be popup, right or down');
  return result;
}
export async function requestReview(options, dependencies = {}) {
  const requestedCwd = await realpath(options.cwd);
  const repoRoot = await realpath((dependencies.gitRoot ?? ((cwd) => execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })))(requestedCwd).trim());
  let file = null;
  let queueFile = null;
  if (options.enqueue) {
    if (!options.file) throw Error('--enqueue requires --file');
    queueFile = path.relative(repoRoot, path.resolve(requestedCwd, options.file));
    if (!queueFile || queueFile === '..' || queueFile.startsWith('..' + path.sep) || path.isAbsolute(queueFile)) throw Error('file must be inside repository');
  }
  if (options.file && !options.enqueue) {
    file = await realpath(path.resolve(requestedCwd, options.file));
    if (!/\.(md|markdown|mdx)$/i.test(file) || !(await stat(file)).isFile() || (file !== repoRoot && !file.startsWith(repoRoot + path.sep))) throw Error('Markdown file must be a file inside the repository');
  }
  const sessionDir = await mkdtemp(path.join(tmpdir(), 'annotator-review-'));
  const request = validateRequest({ id: randomBytes(24).toString('hex'), repoRoot, surface: file ? 'markdown' : 'diff', file, ...(options.enqueue ? {action:'enqueue',queueFile} : {}), presentation: options.presentation, resultPath: path.join(sessionDir, 'result.json') });
  const invoke = dependencies.invoke ?? (async args => execFileAsync('herdr-app', args));
  await invoke(['do', 'pane.split', JSON.stringify({ direction: 'right', mod: 'annotator-request-bridge', props: request })]);
  const deadline = Date.now() + options.timeout * 1000;
  (dependencies.onWaiting ?? (() => {}))(sessionDir);
  while (Date.now() < deadline) {
    let raw;
    try { raw = await readFile(request.resultPath, 'utf8'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (raw !== undefined) {
      const result = JSON.parse(raw);
      if (result.version === 1 && result.requestId === request.id && result.outcome === 'rejected') throw Error(`review rejected: ${String(result.error ?? 'unverified result')}`);
      if (options.enqueue && result.version === 1 && result.requestId === request.id && result.outcome === 'queued' && result.file === queueFile && typeof result.changed === 'boolean') return result;
      if (result.version !== 1 || result.requestId !== request.id || result.outcome !== 'reviewed') throw Error('invalid review result');
      resultEnvelope(request, result.bundle);
      return result;

    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw Error(`review timed out; no result was returned (session: ${sessionDir})`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = await requestReview(options, { onWaiting: () => process.stderr.write(options.enqueue ? 'ローカル Space で差分を確認し待ちに追加します。\n' : 'Annotator でレビューし「統合渡す」を押してください。\n') });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (e) { process.stderr.write(`annotator-request: ${e.message}\n`); process.exitCode = 1; }
}
