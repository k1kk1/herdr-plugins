import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdtemp, realpath } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { parseArgs, requestReview } from '../request.mjs';
import { annotatorProps, resultEnvelope, requireLocalSpace } from '../bridge/protocol.js';
import { reviewEvidence } from '../../herdr-app-annotator/review-evidence.js';
import { enqueue, queuePath as bridgeQueuePath } from '../bridge/queue.js';
import { queuePath as annotatorQueuePath } from '../../herdr-app-annotator/review-queue.js';

test('arguments and local Space validation', () => {
  assert.equal(parseArgs(['--enqueue', '--file', 'a.js']).enqueue, true);
  assert.equal(parseArgs(['--presentation', 'down', '--timeout', '5']).timeout, 5);
  assert.throws(() => parseArgs(['--timeout', '0']));
  assert.equal(requireLocalSpace({ space: 's1' }, [{ id: 's1', active: true, machine: null }]), 's1');
  assert.throws(() => requireLocalSpace({ space: 's1' }, [{ id: 's1', active: true, machine: 'remote' }]));
  assert.throws(() => requireLocalSpace({ space: 's1' }, [{ id: 's1', active: true }]));
});

test('bridge enqueues a literal local diff using the same CAS path and rejects context changes', async () => {
  const root = '/repo'; let raw = null, calls = 0, valid = true;
  assert.equal(bridgeQueuePath('/home', root), annotatorQueuePath('/home', root));
  const opts = {root,file:'a.js',home:'/home',valid:()=>valid,read:async()=>raw,
    write:async (_path,next,expected)=>{assert.equal(raw,expected);raw=next;},
    exec:async (_cmd, argv, options)=>{assert.equal(Object.hasOwn(options,'on'),false);calls++;return {code:0,stdout:argv.includes('rev-parse') ? root+'\n' : 'diff --git a/a b/a\n@@ -1 +1 @@\n-a\n+b\n'};}};
  assert.equal((await enqueue(opts)).changed,true);
  assert.equal((await enqueue(opts)).changed,false);
  assert.equal(JSON.parse(raw).items[0].path,'a.js');
  valid = false; await assert.rejects(enqueue(opts), /Space/); assert.equal(calls,4);
});
function bundleFor(r) {
  const key = JSON.stringify([r.repoRoot, null]);
  const state = { location: { cwd: r.repoRoot, on: null, spaceId: 's1' }, context: { locKey: key, scopeKey: `${key}|head`, on: null }, activeSpace: { id: 's1', active: true, machine: null }, repo: { root: r.repoRoot, isGitRepo: true, scope: 'head' }, scope: 'head', surface: r.surface, mdLoading: false, mdLoadError: null, mdIsSample: false, mdDoc: {}, mdMachine: null, mdFilePath: r.file, files: [], diffLoading: false, diffError: null, selectedFile: null };
  return { kind: 'herdr.annotator.review_bundle', deliveryPolicy: 'explicit_only', target: { repoRoot: r.repoRoot, scope: 'head' }, promptMarkdown: 'review', reviewEvidence: reviewEvidence(r, state) };
}
test('Markdown and diff request return validated evidence to caller', async () => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'annotator-test-')));
  const file = path.join(cwd, 'plan.md'); await writeFile(file, '# plan');
  for (const selectedFile of [file, null]) {
    const result = await requestReview({ cwd, file: selectedFile, presentation: 'down', timeout: 2 }, {
      gitRoot: () => cwd,
      invoke: async args => {
        const r = JSON.parse(args[2]).props; assert.deepEqual(annotatorProps(r).handoffRequest, { id: r.id, repoRoot: cwd, surface: selectedFile ? 'markdown' : 'diff', file: selectedFile });
        await writeFile(r.resultPath, JSON.stringify(resultEnvelope(r, bundleFor(r))));
      },
    });
    assert.equal(result.outcome, 'reviewed'); assert.equal(result.bundle.reviewEvidence.file, selectedFile);
  }
});
test('missing, wrong file, remote, incomplete and stale bundles are rejected', () => {
  const r = { id: 'a'.repeat(48), repoRoot: '/repo', surface: 'markdown', file: '/repo/plan.md' };
  const good = bundleFor(r); assert.equal(resultEnvelope(r, good).outcome, 'reviewed');
  for (const patch of [{ reviewEvidence: null }, { reviewEvidence: { ...good.reviewEvidence, file: '/repo/other.md' } }, { reviewEvidence: { ...good.reviewEvidence, machine: 'remote' } }, { reviewEvidence: { ...good.reviewEvidence, loaded: false } }, { reviewEvidence: { ...good.reviewEvidence, requestId: 'b'.repeat(48) } }, { target: { repoRoot: '/other', scope: 'head' } }]) {
    assert.throws(() => resultEnvelope(r, { ...good, ...patch }));
  }
});
test('CLI rejects stale reviewed envelope, explicit rejection and timeout', async () => {
  const cwd = await realpath(await mkdtemp(path.join(tmpdir(), 'annotator-test-')));
  for (const outcome of ['reviewed', 'rejected']) {
    await assert.rejects(requestReview({ cwd, file: null, presentation: 'popup', timeout: 1 }, { gitRoot: () => cwd, invoke: async args => {
      const r = JSON.parse(args[2]).props; await writeFile(r.resultPath, JSON.stringify({ version: 1, requestId: r.id, outcome, error: 'rejected', bundle: { kind: 'herdr.annotator.review_bundle', target: { repoRoot: cwd } } }));
    } }));
  }
  await assert.rejects(requestReview({ cwd, file: null, presentation: 'right', timeout: 1 }, { gitRoot: () => cwd, invoke: async () => {} }), /timed out/);
});
