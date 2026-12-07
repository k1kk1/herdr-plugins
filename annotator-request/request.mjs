#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { validateRequest, resultEnvelope, annotatorProps } from './bridge/protocol.js';

const execFileAsync = promisify(execFile);

export function parseArgs(args) {
  const result = { presentation: 'panel', presentationExplicit: false, timeout: 1800, file: null, cwd: process.cwd() };
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--enqueue') { result.enqueue = true; continue; }
    if (!['--file', '--cwd', '--presentation', '--timeout'].includes(key) || i + 1 >= args.length) throw Error(`unknown or incomplete option: ${key}`);
    result[key.slice(2)] = args[++i];
    if (key === '--presentation') result.presentationExplicit = true;
  }
  result.timeout = Number(result.timeout);
  if (!Number.isInteger(result.timeout) || result.timeout < 1 || result.timeout > 86400) throw Error('timeout must be 1..86400 seconds');
  if (!['popup', 'panel', 'right', 'down'].includes(result.presentation)) throw Error('presentation must be popup, panel, right or down');
  return result;
}

function extractPaneId(invokeResult) {
  if (!invokeResult) return null;
  if (typeof invokeResult === 'object' && typeof invokeResult.pane === 'string' && invokeResult.pane.trim()) {
    return invokeResult.pane.trim();
  }
  const text = typeof invokeResult === 'string' ? invokeResult : typeof invokeResult?.stdout === 'string' ? invokeResult.stdout : null;
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed.pane === 'string' && parsed.pane.trim()) return parsed.pane.trim();
  } catch {}
  for (const line of trimmed.split(/\r?\n/).reverse()) {
    const s = line.trim();
    if (!s) continue;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed.pane === 'string' && parsed.pane.trim()) return parsed.pane.trim();
    } catch {}
  }
  return null;
}

async function readOptionalFile(filePath) {
  try { return await readFile(filePath, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isValidAck(raw, requestId, allowedOutcomes = ['accepted', 'launched']) {
  if (!raw) return false;
  try {
    const ack = JSON.parse(raw);
    return Boolean(
      ack &&
      ack.version === 1 &&
      ack.requestId === requestId &&
      allowedOutcomes.includes(ack.outcome)
    );
  } catch {
    return false;
  }
}

async function waitForResult({
  request,
  options,
  sessionDir,
  onWaiting,
  ackPollMs,
  resultPollMs,
  bridgeAckPath = null,
  checkAck,
  onCloseBridge,
  signal,
  throwIfAborted,
}) {
  const deadline = Date.now() + options.timeout * 1000;
  (onWaiting ?? (() => {}))(sessionDir);
  while (Date.now() < deadline) {
    throwIfAborted?.();
    if (checkAck() && bridgeAckPath) {
      const ackRaw = await readOptionalFile(bridgeAckPath);
      throwIfAborted?.();
      if (isValidAck(ackRaw, request.id, ['launched'])) {
        await onCloseBridge();
        throwIfAborted?.();
      }
    }
    const raw = await readOptionalFile(request.resultPath);
    throwIfAborted?.();
    if (raw !== null) {
      await onCloseBridge();
      const result = JSON.parse(raw);
      if (result.version === 1 && result.requestId === request.id && result.outcome === 'rejected') throw Error(`review rejected: ${String(result.error ?? 'unverified result')}`);
      if (options.enqueue && result.version === 1 && result.requestId === request.id && result.outcome === 'queued' && result.file === request.queueFile && typeof result.changed === 'boolean') return result;
      if (result.version !== 1 || result.requestId !== request.id || result.outcome !== 'reviewed') throw Error('invalid review result');
      resultEnvelope(request, result.bundle);
      return result;
    }
    await sleep(checkAck() ? ackPollMs : resultPollMs, signal);
    throwIfAborted?.();
  }
  throw Error(`review timed out; no result was returned (session: ${sessionDir})`);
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
  const request = validateRequest({
    id: randomBytes(24).toString('hex'),
    repoRoot,
    surface: file ? 'markdown' : 'diff',
    file,
    ...(options.enqueue ? { action: 'enqueue', queueFile } : {}),
    presentation: options.presentation,
    ackPath: path.join(sessionDir, 'ack.json'),
    resultPath: path.join(sessionDir, 'result.json'),
  });
  const invoke = dependencies.invoke ?? (async args => execFileAsync('herdr-app', args));
  const ackPollMs = dependencies.ackPollMs ?? 50;
  const resultPollMs = dependencies.resultPollMs ?? 500;

  const controller = new AbortController();
  const signalTarget = dependencies.processEvents ?? process;
  const externalSignal = dependencies.signal ?? null;
  let abortedSignal = null;
  const abortWith = (sigName = null) => {
    if (!controller.signal.aborted) {
      abortedSignal = sigName;
      controller.abort();
    }
  };
  const onSigInt = () => abortWith('SIGINT');
  const onSigTerm = () => abortWith('SIGTERM');
  const onExternalAbort = () => abortWith(null);
  if (externalSignal) {
    if (externalSignal.aborted) {
      abortWith(null);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  signalTarget.on('SIGINT', onSigInt);
  signalTarget.on('SIGTERM', onSigTerm);

  const throwIfAborted = () => {
    if (!controller.signal.aborted) return;
    const err = Error(abortedSignal ? `review aborted by ${abortedSignal}` : 'review aborted');
    err.code = 'ABORT_ERR';
    if (abortedSignal) err.signal = abortedSignal;
    throw err;
  };

  let inboxFile = null;
  let bridgePaneId = null;
  let bridgeClosed = false;
  const cleanupInbox = async () => {
    if (!inboxFile) return;
    const target = inboxFile;
    inboxFile = null;
    try { await rm(target, { force: true }); } catch {}
  };
  const closeBridgePane = async () => {
    if (!bridgePaneId || bridgeClosed) return;
    bridgeClosed = true;
    try { await invoke(['do', 'pane.close', JSON.stringify({ pane: bridgePaneId })]); } catch {}
  };

  try {
    throwIfAborted();

    if (!options.enqueue && (options.presentation === 'right' || options.presentation === 'down')) {
      await invoke(['do', 'pane.split', JSON.stringify({ direction: options.presentation, mod: 'herdr-annotator', props: annotatorProps(request) })]);
      throwIfAborted();
      return await waitForResult({
        request,
        options,
        sessionDir,
        onWaiting: dependencies.onWaiting,
        ackPollMs,
        resultPollMs,
        checkAck: () => false,
        onCloseBridge: async () => {},
        signal: controller.signal,
        throwIfAborted,
      });
    }

    const herdrHome = dependencies.herdrHome ?? process.env.HERDR_APP_HOME ?? path.join(homedir(), '.config', 'herdr-app');
    const inboxDir = path.join(herdrHome, 'data', 'annotator-request-inbox');
    await mkdir(inboxDir, { recursive: true, mode: 0o700 });
    await chmod(inboxDir, 0o700);
    inboxFile = path.join(inboxDir, `${request.id}.json`);
    await writeFile(inboxFile, JSON.stringify(request), { encoding: 'utf8', mode: 0o600 });
    await chmod(inboxFile, 0o600);
    throwIfAborted();

    let boardTabsInvoked = true;
    try {
      await invoke(['do', `board-tabs.annotator-req:${request.id}`]);
    } catch {
      boardTabsInvoked = false;
    }
    throwIfAborted();

    let acked = false;
    let earlyResultRaw = null;
    if (boardTabsInvoked) {
      const ackDeadline = Date.now() + (dependencies.ackTimeoutMs ?? 1500);
      for (;;) {
        throwIfAborted();
        earlyResultRaw = await readOptionalFile(request.resultPath);
        throwIfAborted();
        if (earlyResultRaw !== null) break;
        const ackRaw = await readOptionalFile(request.ackPath);
        throwIfAborted();
        if (isValidAck(ackRaw, request.id, ['accepted', 'launched'])) { acked = true; break; }
        if (Date.now() >= ackDeadline) break;
        await sleep(ackPollMs, controller.signal);
        throwIfAborted();
      }
    }

    if (!acked && earlyResultRaw === null) {
      if (typeof dependencies.beforeFallbackClaim === 'function') {
        await dependencies.beforeFallbackClaim(request);
      }
      throwIfAborted();
      try {
        await writeFile(
          request.ackPath,
          JSON.stringify({ version: 1, requestId: request.id, outcome: 'fallback' }),
          { encoding: 'utf8', mode: 0o600, flag: 'wx' }
        );
      } catch (error) {
        if (error?.code === 'EEXIST') {
          acked = true;
        } else {
          throw error;
        }
      }
    }

    await cleanupInbox();
    throwIfAborted();

    let bridgeAckPath = null;
    if (!acked && earlyResultRaw === null) {
      if (!options.enqueue && options.presentation === 'panel' && options.presentationExplicit !== false) {
        throw Error('現在のレイアウトは右パネル起動 (--presentation panel) に対応していません（常駐 board-tabs が応答しませんでした）');
      }
      bridgeAckPath = path.join(sessionDir, 'bridge-ack.json');
      const bridgeRequest = validateRequest({ ...request, presentation: request.presentation === 'panel' ? 'popup' : request.presentation, bridgeAckPath });
      const splitRes = await invoke(['do', 'pane.split', JSON.stringify({ direction: 'right', mod: 'annotator-request-bridge', props: bridgeRequest })]);
      bridgePaneId = extractPaneId(splitRes);
      throwIfAborted();
    }

    return await waitForResult({
      request,
      options,
      sessionDir,
      onWaiting: dependencies.onWaiting,
      ackPollMs,
      resultPollMs,
      bridgeAckPath,
      checkAck: () => Boolean(bridgePaneId && !bridgeClosed && bridgeAckPath),
      onCloseBridge: closeBridgePane,
      signal: controller.signal,
      throwIfAborted,
    });
  } finally {
    signalTarget.off('SIGINT', onSigInt);
    signalTarget.off('SIGTERM', onSigTerm);
    externalSignal?.removeEventListener('abort', onExternalAbort);
    await closeBridgePane();
    await cleanupInbox();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(path.resolve(process.argv[1]))).href) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const result = await requestReview(options, { onWaiting: () => process.stderr.write(options.enqueue ? 'ローカル Space で差分を確認し待ちに追加します。\n' : 'Annotator でレビューし「統合渡す」を押してください。\n') });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (e) {
    process.stderr.write(`annotator-request: ${e.message}\n`);
    process.exitCode = e?.signal === 'SIGINT' ? 130 : e?.signal === 'SIGTERM' ? 143 : 1;
  }
}
