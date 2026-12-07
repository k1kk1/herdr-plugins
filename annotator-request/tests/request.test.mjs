import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs, requestReview } from '../request.mjs';
import { annotatorProps, requireLocalSpace, resultEnvelope, validateRequest } from '../bridge/protocol.js';
import { enqueue, queuePath as bridgeQueuePath } from '../bridge/queue.js';
import { reviewEvidence } from '../../herdr-app-annotator/review-evidence.js';
import { queuePath as annotatorQueuePath } from '../../herdr-app-annotator/review-queue.js';
import { handleAnnotatorRequest, queuePath as boardTabsQueuePath } from '../../herdr-app-board-tabs/request-handler.js';

async function writeAtomic(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, filePath);
}

function bundleFor(r) {
  const key = JSON.stringify([r.repoRoot, null]);
  const state = {
    location: { cwd: r.repoRoot, on: null, spaceId: 's1' },
    context: { locKey: key, scopeKey: `${key}|head`, on: null },
    activeSpace: { id: 's1', active: true, machine: null },
    repo: { root: r.repoRoot, isGitRepo: true, scope: 'head' },
    scope: 'head',
    surface: r.surface,
    mdLoading: false,
    mdLoadError: null,
    mdIsSample: false,
    mdDoc: {},
    mdMachine: null,
    mdFilePath: r.file,
    files: [],
    diffLoading: false,
    diffError: null,
    selectedFile: null,
  };
  return {
    kind: 'herdr.annotator.review_bundle',
    deliveryPolicy: 'explicit_only',
    target: { repoRoot: r.repoRoot, scope: 'head' },
    promptMarkdown: 'review',
    reviewEvidence: reviewEvidence(r, state),
  };
}

async function exists(filePath) {
  try { await access(filePath); return true; } catch { return false; }
}

test('arguments, protocol validation, handoffResultPath props, and local Space validation', () => {
  assert.equal(parseArgs(['--enqueue', '--file', 'a.js']).enqueue, true);
  assert.equal(parseArgs([]).presentation, 'panel');
  assert.equal(parseArgs([]).presentationExplicit, false);
  assert.equal(parseArgs(['--presentation', 'panel']).presentationExplicit, true);
  assert.equal(parseArgs(['--presentation', 'panel']).presentation, 'panel');
  assert.equal(parseArgs(['--presentation', 'right']).presentation, 'right');
  assert.equal(parseArgs(['--presentation', 'down', '--timeout', '5']).timeout, 5);
  assert.throws(() => parseArgs(['--presentation', 'left']));
  assert.throws(() => parseArgs(['--timeout', '0']));

  const validBase = {
    id: 'a'.repeat(48),
    repoRoot: '/repo',
    surface: 'diff',
    file: null,
    presentation: 'panel',
    ackPath: '/tmp/s1/ack.json',
    bridgeAckPath: '/tmp/s1/bridge-ack.json',
    resultPath: '/tmp/s1/result.json',
  };
  assert.equal(validateRequest(validBase).presentation, 'panel');
  assert.equal(annotatorProps(validBase).handoffResultPath, '/tmp/s1/result.json');
  assert.equal(annotatorProps(validBase, { handoffSpaceId: 's1' }).handoffSpaceId, 's1');
  assert.throws(() => validateRequest({ ...validBase, ackPath: 'relative/ack.json' }));
  assert.throws(() => validateRequest({ ...validBase, ackPath: '/tmp/s1/not-ack.json' }));
  assert.throws(() => validateRequest({ ...validBase, bridgeAckPath: 'relative/bridge-ack.json' }));
  assert.throws(() => validateRequest({ ...validBase, bridgeAckPath: '/tmp/s1/ack.json' }));

  assert.equal(requireLocalSpace({ space: 's1' }, [{ id: 's1', active: true, machine: null }]), 's1');
  assert.throws(() => requireLocalSpace({ space: 's1' }, [{ id: 's1', active: true, machine: 'remote' }]));
  assert.throws(() => requireLocalSpace({ space: 's1' }, [{ id: 's1', active: true }]));
});

test('bridge enqueues a literal local diff using the same CAS path and rejects context changes', async () => {
  const root = '/repo'; let raw = null, calls = 0, valid = true;
  assert.equal(bridgeQueuePath('/home', root), annotatorQueuePath('/home', root));
  assert.equal(boardTabsQueuePath('/home', root), annotatorQueuePath('/home', root));
  const opts = {
    root,
    file: 'a.js',
    home: '/home',
    valid: () => valid,
    read: async () => raw,
    write: async (_path, next, expected) => { assert.equal(raw, expected); raw = next; },
    exec: async (_cmd, argv, options) => {
      assert.equal(Object.hasOwn(options, 'on'), false);
      calls++;
      return { code: 0, stdout: argv.includes('rev-parse') ? root + '\n' : 'diff --git a/a b/a\n@@ -1 +1 @@\n-a\n+b\n' };
    },
  };
  assert.equal((await enqueue(opts)).changed, true);
  assert.equal((await enqueue(opts)).changed, false);
  assert.equal(JSON.parse(raw).items[0].path, 'a.js');
  valid = false; await assert.rejects(enqueue(opts), /Space/); assert.equal(calls, 4);
});

test('right and down launch herdr-annotator directly via pane.split without board-tabs, bridge, or inbox', async () => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'annotator-direct-')));
  const herdrHome = path.join(cwd, '.herdr-home');
  const file = path.join(cwd, 'plan.md');
  await writeFile(file, '# plan');

  for (const [presentation, selectedFile] of [['right', file], ['down', null]]) {
    const calls = [];
    const result = await requestReview({ cwd, file: selectedFile, presentation, timeout: 2 }, {
      gitRoot: () => cwd,
      herdrHome,
      resultPollMs: 10,
      invoke: async (args) => {
        calls.push(args);
        assert.equal(args[0], 'do');
        assert.equal(args[1], 'pane.split');
        const payload = JSON.parse(args[2]);
        assert.equal(payload.direction, presentation);
        assert.equal(payload.mod, 'herdr-annotator');
        const r = payload.props.handoffRequest;
        assert.equal(payload.props.handoffResultPath.endsWith('/result.json'), true);
        await writeFile(payload.props.handoffResultPath, JSON.stringify(resultEnvelope(r, bundleFor(r))));
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(await exists(path.join(herdrHome, 'data', 'annotator-request-inbox')), false);
    assert.equal(result.outcome, 'reviewed');
    assert.equal(result.bundle.reviewEvidence.file, selectedFile);
  }
});

test('popup and panel route through resident board-tabs, enforce inbox permissions, and clean up inbox', async () => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'annotator-resident-')));
  const herdrHome = path.join(cwd, '.herdr-home');
  const file = path.join(cwd, 'spec.md');
  await writeFile(file, '# spec');

  for (const presentation of ['popup', 'panel']) {
    const calls = [];
    let observedInboxFile = null;
    const result = await requestReview({ cwd, file, presentation, timeout: 2 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 200,
      ackPollMs: 10,
      resultPollMs: 10,
      invoke: async (args) => {
        calls.push(args);
        assert.equal(args[0], 'do');
        assert.match(args[1], /^board-tabs\.annotator-req:[a-f0-9]{48}$/);
        const reqId = args[1].split(':')[1];
        const inboxDir = path.join(herdrHome, 'data', 'annotator-request-inbox');
        observedInboxFile = path.join(inboxDir, `${reqId}.json`);
        assert.equal((await stat(inboxDir)).mode & 0o777, 0o700);
        assert.equal((await stat(observedInboxFile)).mode & 0o777, 0o600);
        const req = JSON.parse(await (await import('node:fs/promises')).readFile(observedInboxFile, 'utf8'));
        await writeFile(req.ackPath, JSON.stringify({ version: 1, requestId: req.id, outcome: 'launched', mode: presentation }));
        await writeFile(req.resultPath, JSON.stringify(resultEnvelope(req, bundleFor(req))));
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(result.outcome, 'reviewed');
    assert.equal(await exists(observedInboxFile), false);
  }
});

test('enqueue routes through resident board-tabs handler end-to-end without bridge pane', async () => {
  const repo = await realpath(await mkdtemp(path.join(tmpdir(), 'annotator-enq-repo-')));
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  const target = path.join(repo, 'app.js');
  await writeFile(target, 'const x = 1;\n');
  execFileSync('git', ['add', 'app.js'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  await writeFile(target, 'const x = 2;\n');

  const herdrHome = path.join(repo, '.herdr-home');
  const { readFile, mkdir } = await import('node:fs/promises');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execAsync = promisify(execFile);

  const calls = [];
  let inboxFileUsed = null;
  const result = await requestReview({ cwd: repo, enqueue: true, file: 'app.js', presentation: 'popup', timeout: 2 }, {
    herdrHome,
    ackTimeoutMs: 300,
    ackPollMs: 10,
    resultPollMs: 10,
    invoke: async (args) => {
      calls.push(args);
      const reqId = args[1].split(':')[1];
      inboxFileUsed = path.join(herdrHome, 'data', 'annotator-request-inbox', `${reqId}.json`);
      const handlerRes = await handleAnnotatorRequest(reqId, {
        appHome: () => herdrHome,
        readTextFile: async (p) => {
          try { return await readFile(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
        },
        writeTextFile: async (p, content, expected) => {
          let cur = null;
          try { cur = await readFile(p, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          assert.equal(cur, expected);
          await mkdir(path.dirname(p), { recursive: true });
          await writeFile(p, content, 'utf8');
        },
        exec: async (cmd, argv, opts) => {
          try {
            const out = await execAsync(cmd, argv, { cwd: opts?.cwd });
            return { code: 0, stdout: out.stdout, stderr: out.stderr };
          } catch (e) {
            return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
          }
        },
        focused: () => ({ space: 's1' }),
        spaces: () => [{ id: 's1', active: true, machine: null }],
        openOverlay: () => { throw Error('enqueue must not open overlay'); },
        setShared: () => { throw Error('enqueue must not touch shared'); },
        run: () => { throw Error('enqueue must not run layout commands'); },
      });
      assert.equal(handlerRes.ok, true);
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(result.outcome, 'queued');
  assert.equal(result.changed, true);
  assert.equal(result.file, 'app.js');
  assert.equal(await exists(inboxFileUsed), false);
  const queueJson = JSON.parse(await readFile(annotatorQueuePath(herdrHome, repo), 'utf8'));
  assert.equal(queueJson.items[0].path, 'app.js');
});

test('fallback when board-tabs is unresponsive: panel errors without bridge, popup and enqueue auto-close bridge pane once', async () => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'annotator-fallback-')));
  const herdrHome = path.join(cwd, '.herdr-home');

  // 1. panel fails cleanly without opening annotator-request-bridge
  const panelCalls = [];
  await assert.rejects(
    requestReview({ cwd, file: null, presentation: 'panel', timeout: 1 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 40,
      ackPollMs: 10,
      invoke: async (args) => {
        panelCalls.push(args);
        if (args[1].startsWith('board-tabs.')) throw Error('unknown command');
      },
    }),
    /右パネル起動/
  );
  assert.equal(panelCalls.length, 1);

  // 2. popup falls back to bridge on ack timeout, claims ackPath with fallback, closes bridge pane ONCE on bridgeAckPath, then returns reviewed
  const popupCalls = [];
  const resPopup = await requestReview({ ...parseArgs([]), cwd, timeout: 2 }, {
    gitRoot: () => cwd,
    herdrHome,
    ackTimeoutMs: 30,
    ackPollMs: 10,
    resultPollMs: 10,
    invoke: async (args) => {
      popupCalls.push(args);
      if (args[1].startsWith('board-tabs.')) return { stdout: '' }; // unresponsive board-tabs
      if (args[1] === 'pane.split') {
        const payload = JSON.parse(args[2]);
        assert.equal(payload.mod, 'annotator-request-bridge');
        assert.equal(payload.props.presentation, 'popup');
        const r = payload.props;
        assert.equal(r.bridgeAckPath.endsWith('/bridge-ack.json'), true);
        const ackClaim = JSON.parse(await readFile(r.ackPath, 'utf8'));
        assert.deepEqual(ackClaim, { version: 1, requestId: r.id, outcome: 'fallback' });
        setTimeout(async () => {
          await writeAtomic(r.bridgeAckPath, JSON.stringify({ version: 1, requestId: r.id, outcome: 'launched', mode: 'popup' }));
        }, 15);
        setTimeout(async () => {
          await writeAtomic(r.resultPath, JSON.stringify(resultEnvelope(r, bundleFor(r))));
        }, 60);
        return { stdout: '{"pane":"p-bridge-pop"}\n' };
      }
      if (args[1] === 'pane.close') {
        assert.deepEqual(JSON.parse(args[2]), { pane: 'p-bridge-pop' });
        return { stdout: '' };
      }
      throw Error(`unexpected command: ${args.join(' ')}`);
    },
  });
  assert.equal(resPopup.outcome, 'reviewed');
  assert.equal(popupCalls.filter((c) => c[1] === 'pane.close').length, 1);

  // 3. enqueue falls back to bridge when board-tabs fails, closes bridge pane ONCE on queued resultPath
  const enqCalls = [];
  const resEnq = await requestReview({ cwd, enqueue: true, file: 'a.js', presentation: 'popup', timeout: 2 }, {
    gitRoot: () => cwd,
    herdrHome,
    ackTimeoutMs: 30,
    ackPollMs: 10,
    resultPollMs: 10,
    invoke: async (args) => {
      enqCalls.push(args);
      if (args[1].startsWith('board-tabs.')) throw Error('board-tabs unavailable');
      if (args[1] === 'pane.split') {
        const r = JSON.parse(args[2]).props;
        assert.equal(r.bridgeAckPath.endsWith('/bridge-ack.json'), true);
        setTimeout(async () => {
          await writeAtomic(r.resultPath, JSON.stringify({ version: 1, requestId: r.id, outcome: 'queued', changed: true, file: 'a.js' }));
        }, 20);
        return { stdout: JSON.stringify({ pane: 'p-bridge-enq' }) };
      }
    },
  });
  assert.equal(resEnq.outcome, 'queued');
  assert.equal(enqCalls.filter((c) => c[1] === 'pane.close').length, 1);

  // 4. timeout & rejected during fallback still close bridge pane ONCE and clean inbox
  const rejCalls = [];
  await assert.rejects(
    requestReview({ cwd, file: null, presentation: 'popup', timeout: 1 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 20,
      ackPollMs: 10,
      resultPollMs: 10,
      invoke: async (args) => {
        rejCalls.push(args);
        if (args[1] === 'pane.split') {
          const r = JSON.parse(args[2]).props;
          await writeFile(r.resultPath, JSON.stringify({ version: 1, requestId: r.id, outcome: 'rejected', error: 'remote space' }));
          return { stdout: JSON.stringify({ pane: 'p-bridge-rej' }) };
        }
      },
    }),
    /remote space/
  );
  assert.equal(rejCalls.filter((c) => c[1] === 'pane.close').length, 1);

  const timeoutCalls = [];
  await assert.rejects(
    requestReview({ cwd, file: null, presentation: 'popup', timeout: 1 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 20,
      ackPollMs: 20,
      resultPollMs: 20,
      invoke: async (args) => {
        timeoutCalls.push(args);
        if (args[1] === 'pane.split') return { stdout: JSON.stringify({ pane: 'p-bridge-to' }) };
      },
    }),
    /timed out/
  );
  assert.equal(timeoutCalls.filter((c) => c[1] === 'pane.close').length, 1);
});

test('missing, wrong file, remote, incomplete and stale bundles are rejected', () => {
  const r = { id: 'a'.repeat(48), repoRoot: '/repo', surface: 'markdown', file: '/repo/plan.md' };
  const good = bundleFor(r); assert.equal(resultEnvelope(r, good).outcome, 'reviewed');
  for (const patch of [
    { reviewEvidence: null },
    { reviewEvidence: { ...good.reviewEvidence, file: '/repo/other.md' } },
    { reviewEvidence: { ...good.reviewEvidence, machine: 'remote' } },
    { reviewEvidence: { ...good.reviewEvidence, loaded: false } },
    { reviewEvidence: { ...good.reviewEvidence, requestId: 'b'.repeat(48) } },
    { target: { repoRoot: '/other', scope: 'head' } },
  ]) {
    assert.throws(() => resultEnvelope(r, { ...good, ...patch }));
  }
});

test('CLI rejects stale reviewed envelope, explicit rejection and timeout', async () => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'annotator-test-')));
  const herdrHome = path.join(cwd, '.herdr-home');
  for (const outcome of ['reviewed', 'rejected']) {
    await assert.rejects(requestReview({ cwd, file: null, presentation: 'popup', timeout: 1 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 20,
      ackPollMs: 10,
      resultPollMs: 10,
      invoke: async args => {
        if (args[1] !== 'pane.split') return;
        const r = JSON.parse(args[2]).props;
        await writeFile(r.resultPath, JSON.stringify({
          version: 1,
          requestId: r.id,
          outcome,
          error: 'rejected',
          bundle: { kind: 'herdr.annotator.review_bundle', target: { repoRoot: cwd } },
        }));
      },
    }));
  }
  await assert.rejects(
    requestReview({ cwd, file: null, presentation: 'right', timeout: 1 }, { gitRoot: () => cwd, herdrHome, resultPollMs: 20, invoke: async () => {} }),
    /timed out/
  );
});

function makeCasBoardTabsDeps(herdrHome, { onOverlay, onSetShared, onRun } = {}) {
  return {
    appHome: () => herdrHome,
    readTextFile: async (p) => {
      try { return await readFile(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    writeTextFile: async (p, content, expected) => {
      await mkdir(path.dirname(p), { recursive: true });
      if (expected === null) {
        await writeFile(p, content, { encoding: 'utf8', flag: 'wx' });
        return;
      }
      let cur = null;
      try { cur = await readFile(p, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      assert.equal(cur, expected);
      await writeAtomic(p, content);
    },
    exec: async () => { throw Error('exec should not run'); },
    focused: () => ({ space: 's1' }),
    spaces: () => [{ id: 's1', active: true, machine: null }],
    openOverlay: (spec) => { onOverlay?.(spec); return 'ov-1'; },
    setShared: (k, v) => onSetShared?.(k, v),
    run: (cmd, args) => onRun?.(cmd, args),
  };
}

test('ackPath wx claim prevents concurrent board-tabs and bridge execution in both race orders', async () => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'annotator-ack-race-')));
  const herdrHome = path.join(cwd, '.herdr-home');

  // 1. EEXIST race: board-tabs claims ackPath right after ackTimeoutMs and before CLI wx claim
  for (const presentation of ['popup', 'panel']) {
    const calls = [];
    let launchedByBoardTabs = 0;
    let ackPathObserved = null;
    let reqIdObserved = null;
    const result = await requestReview({ cwd, file: null, presentation, timeout: 2 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 20,
      ackPollMs: 10,
      resultPollMs: 10,
      invoke: async (args) => {
        calls.push(args);
        if (args[1] === 'pane.split') throw Error('bridge must not spawn on EEXIST');
      },
      beforeFallbackClaim: async (r) => {
        ackPathObserved = r.ackPath;
        reqIdObserved = r.id;
        const res = await handleAnnotatorRequest(r.id, makeCasBoardTabsDeps(herdrHome, {
          onOverlay: () => { launchedByBoardTabs += 1; },
          onSetShared: () => { launchedByBoardTabs += 1; },
        }));
        assert.equal(res.ok, true);
        assert.equal(res.mode, presentation);
        setTimeout(async () => {
          await writeAtomic(r.resultPath, JSON.stringify(resultEnvelope(r, bundleFor(r))));
        }, 15);
      },
    });
    assert.equal(result.outcome, 'reviewed');
    assert.equal(launchedByBoardTabs, 1);
    assert.equal(calls.some((c) => c[1] === 'pane.split'), false);
    const ack = JSON.parse(await readFile(ackPathObserved, 'utf8'));
    assert.deepEqual(ack, { version: 1, requestId: reqIdObserved, outcome: 'accepted' });
  }

  // 2. CLI-wins-wx race: board-tabs reads inbox before cleanup, pauses until CLI wins wx & spawns bridge, then late board-tabs aborts with zero side effects
  const calls = [];
  let lateHandlerPromise = null;
  let releaseLateHandler = null;
  const lateHandlerPaused = new Promise((resolve) => { releaseLateHandler = resolve; });
  let boardTabsSideEffects = 0;
  let inboxFileObserved = null;

  const resCliWins = await requestReview({ cwd, file: null, presentation: 'popup', timeout: 2 }, {
    gitRoot: () => cwd,
    herdrHome,
    ackTimeoutMs: 20,
    ackPollMs: 10,
    resultPollMs: 10,
    invoke: async (args) => {
      calls.push(args);
      if (args[1].startsWith('board-tabs.')) {
        const reqId = args[1].split(':')[1];
        inboxFileObserved = path.join(herdrHome, 'data', 'annotator-request-inbox', `${reqId}.json`);
        const baseDeps = makeCasBoardTabsDeps(herdrHome, {
          onOverlay: () => { boardTabsSideEffects += 1; },
          onSetShared: () => { boardTabsSideEffects += 1; },
          onRun: () => { boardTabsSideEffects += 1; },
        });
        const realRead = baseDeps.readTextFile;
        lateHandlerPromise = handleAnnotatorRequest(reqId, {
          ...baseDeps,
          readTextFile: async (p) => {
            const raw = await realRead(p);
            await lateHandlerPaused;
            return raw;
          },
        });
        return { stdout: '' };
      }
      if (args[1] === 'pane.split') {
        const payload = JSON.parse(args[2]);
        assert.equal(payload.mod, 'annotator-request-bridge');
        const r = payload.props;
        assert.equal(JSON.parse(await readFile(r.ackPath, 'utf8')).outcome, 'fallback');
        releaseLateHandler();
        const lateRes = await lateHandlerPromise;
        assert.deepEqual(lateRes, { ok: false, outcome: 'claimed' });
        assert.equal(boardTabsSideEffects, 0);
        setTimeout(async () => {
          await writeAtomic(r.bridgeAckPath, JSON.stringify({ version: 1, requestId: r.id, outcome: 'launched', mode: 'popup' }));
        }, 15);
        setTimeout(async () => {
          await writeAtomic(r.resultPath, JSON.stringify(resultEnvelope(r, bundleFor(r))));
        }, 45);
        return { stdout: JSON.stringify({ pane: 'p-bridge-cli-won' }) };
      }
      if (args[1] === 'pane.close') {
        assert.deepEqual(JSON.parse(args[2]), { pane: 'p-bridge-cli-won' });
        return { stdout: '' };
      }
    },
  });

  assert.equal(resCliWins.outcome, 'reviewed');
  assert.equal(boardTabsSideEffects, 0);
  assert.equal(calls.filter((c) => c[1] === 'pane.close').length, 1);
  assert.equal(await exists(inboxFileObserved), false);
});

test('requestReview cleans up bridge pane, inbox, and signal listeners on SIGINT, SIGTERM, and AbortSignal', async () => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'annotator-sig-')));
  const herdrHome = path.join(cwd, '.herdr-home');
  const baseSigInt = process.listenerCount('SIGINT');
  const baseSigTerm = process.listenerCount('SIGTERM');

  // 1. SIGINT while waiting with open fallback bridge pane
  const calls1 = [];
  let inbox1 = null;
  await assert.rejects(
    requestReview({ cwd, file: null, presentation: 'popup', timeout: 60 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 20,
      ackPollMs: 10,
      resultPollMs: 5000,
      invoke: async (args) => {
        calls1.push(args);
        if (args[1].startsWith('board-tabs.')) {
          inbox1 = path.join(herdrHome, 'data', 'annotator-request-inbox', `${args[1].split(':')[1]}.json`);
          return { stdout: '' };
        }
        if (args[1] === 'pane.split') {
          return { stdout: JSON.stringify({ pane: 'p-bridge-sigint' }) };
        }
      },
      onWaiting: () => {
        process.emit('SIGINT');
      },
    }),
    (err) => err?.code === 'ABORT_ERR' && err?.signal === 'SIGINT'
  );
  assert.deepEqual(
    calls1.filter((c) => c[1] === 'pane.close').map((c) => JSON.parse(c[2])),
    [{ pane: 'p-bridge-sigint' }]
  );
  assert.equal(await exists(inbox1), false);
  assert.equal(process.listenerCount('SIGINT'), baseSigInt);
  assert.equal(process.listenerCount('SIGTERM'), baseSigTerm);

  // 2. SIGINT during ackTimeoutMs cleans up inbox and never spawns bridge
  const calls2 = [];
  let inbox2 = null;
  await assert.rejects(
    requestReview({ cwd, file: null, presentation: 'popup', timeout: 60 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 2000,
      ackPollMs: 10,
      resultPollMs: 5000,
      invoke: async (args) => {
        calls2.push(args);
        if (args[1].startsWith('board-tabs.')) {
          inbox2 = path.join(herdrHome, 'data', 'annotator-request-inbox', `${args[1].split(':')[1]}.json`);
          assert.equal(await exists(inbox2), true);
          setTimeout(() => process.emit('SIGINT'), 15);
          return { stdout: '' };
        }
      },
    }),
    (err) => err?.code === 'ABORT_ERR' && err?.signal === 'SIGINT'
  );
  assert.equal(calls2.some((c) => c[1] === 'pane.split'), false);
  assert.equal(await exists(inbox2), false);
  assert.equal(process.listenerCount('SIGINT'), baseSigInt);
  assert.equal(process.listenerCount('SIGTERM'), baseSigTerm);

  // 3. SIGTERM while waiting with open fallback bridge pane
  const calls3 = [];
  await assert.rejects(
    requestReview({ cwd, file: null, presentation: 'popup', timeout: 60 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 20,
      ackPollMs: 10,
      resultPollMs: 5000,
      invoke: async (args) => {
        calls3.push(args);
        if (args[1] === 'pane.split') return { stdout: JSON.stringify({ pane: 'p-bridge-sigterm' }) };
      },
      onWaiting: () => {
        process.emit('SIGTERM');
      },
    }),
    (err) => err?.code === 'ABORT_ERR' && err?.signal === 'SIGTERM'
  );
  assert.deepEqual(
    calls3.filter((c) => c[1] === 'pane.close').map((c) => JSON.parse(c[2])),
    [{ pane: 'p-bridge-sigterm' }]
  );
  assert.equal(process.listenerCount('SIGINT'), baseSigInt);
  assert.equal(process.listenerCount('SIGTERM'), baseSigTerm);

  // 4. dependencies.signal (AbortController) cleanup
  const ac = new AbortController();
  const calls4 = [];
  await assert.rejects(
    requestReview({ cwd, file: null, presentation: 'popup', timeout: 60 }, {
      gitRoot: () => cwd,
      herdrHome,
      ackTimeoutMs: 20,
      ackPollMs: 10,
      resultPollMs: 5000,
      signal: ac.signal,
      invoke: async (args) => {
        calls4.push(args);
        if (args[1] === 'pane.split') return { stdout: JSON.stringify({ pane: 'p-bridge-abort' }) };
      },
      onWaiting: () => ac.abort(),
    }),
    (err) => err?.code === 'ABORT_ERR'
  );
  assert.deepEqual(
    calls4.filter((c) => c[1] === 'pane.close').map((c) => JSON.parse(c[2])),
    [{ pane: 'p-bridge-abort' }]
  );
  assert.equal(process.listenerCount('SIGINT'), baseSigInt);
  assert.equal(process.listenerCount('SIGTERM'), baseSigTerm);

  // 5. SIGINT during direct right/down wait aborts immediately and cleans listeners
  await assert.rejects(
    requestReview({ cwd, file: null, presentation: 'right', timeout: 60 }, {
      gitRoot: () => cwd,
      herdrHome,
      resultPollMs: 5000,
      invoke: async () => {},
      onWaiting: () => process.emit('SIGINT'),
    }),
    (err) => err?.code === 'ABORT_ERR' && err?.signal === 'SIGINT'
  );
  assert.equal(process.listenerCount('SIGINT'), baseSigInt);
  assert.equal(process.listenerCount('SIGTERM'), baseSigTerm);
});
