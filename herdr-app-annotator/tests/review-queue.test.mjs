import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadFileDiff } from '../git.js';
import { parseQueue, queuePath, queueStatus, updateQueue, queueContextIsCurrent, queueRemovalIntentMatches, queueDisplayItems, stageQueueIntent, queueIntentIsCurrent, verifyReviewedPatch } from '../review-queue.js';

function store() {
  let raw = null;
  return { read: async () => raw, write: async (_p, text, expected) => { if (raw !== expected) throw Error('CAS conflict'); raw = text; }, set: text => { raw = text; }, get: () => raw };
}
const args = { path: '/state', root: '/repo', action: 'add', file: 'src/a.js', snapshot: 'diff-v1' };

test('removal confirmation belongs to its repository, Space, snapshot and generation', () => {
  const a = {root:'/repo-a',locKey:'same',spaceId:'space',machine:null,spaceMachine:null,active:true};
  const b = {...a,root:'/repo-b'};
  const intent = {file:'same.js',snapshot:'same diff',context:a,generation:4};
  assert.equal(queueRemovalIntentMatches(intent,a,'same.js','same diff',4),true);
  assert.equal(queueRemovalIntentMatches(intent,b,'same.js','same diff',4),false);
  assert.equal(queueRemovalIntentMatches(intent,a,'same.js','same diff',5),false);
  assert.equal(queueRemovalIntentMatches(intent,a,'same.js','changed',4),false);
  assert.equal(queueRemovalIntentMatches(intent,{...a,spaceId:'other'},'same.js','same diff',4),false);
});

test('a delayed removal cannot write after an A to B to A context change', async () => {
  const s = store(); await updateQueue({...s,...args});
  const ctx = {root:'/repo',locKey:'a',spaceId:'space',machine:null,spaceMachine:null,active:true};
  let generation = 1, release;
  const intent = {file:args.file,snapshot:args.snapshot,context:ctx,generation};
  const gate = new Promise(resolve => { release = resolve; });
  const action = updateQueue({...args, action:'remove', read:async()=>{await gate;return s.get();},
    write:async (...params)=>{if (!queueRemovalIntentMatches(intent,ctx,args.file,args.snapshot,generation)) throw Error('context changed');return s.write(...params);}});
  generation += 2; release();
  await assert.rejects(action,/context changed/);
  assert.equal(parseQueue(s.get(),'/repo').items.length,1);
});

test('completion requires full displayed, queued and current patches to agree', () => {
  const patch = 'diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new\n';
  assert.equal(verifyReviewedPatch(patch, patch, patch), true);
  assert.throws(() => verifyReviewedPatch(patch, patch, patch, 'split'), /左右比較/);
  assert.throws(() => verifyReviewedPatch(patch, patch, null), /消滅/);
  assert.throws(() => verifyReviewedPatch(patch, patch, patch + ' '), /更新/);
  assert.throws(() => verifyReviewedPatch(patch, patch + ' ', patch), /更新/);
  const long = '@@ -1 +1 @@\n+' + 'x'.repeat(4001);
  assert.throws(() => verifyReviewedPatch(long, long, long), /省略/);
  const many = '@@ -1 +1 @@\n' + ' x\n'.repeat(2000);
  assert.throws(() => verifyReviewedPatch(many, many, many), /省略/);
});

test('actual local Git preview matches the queued snapshot and rejects a later edit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'queue-git-'));
  const git = (...args) => execFileSync('git', args, {cwd:root, encoding:'utf8'});
  try {
    git('init', '-q'); git('config','user.name','Queue Test'); git('config','user.email','queue@example.invalid');
    await writeFile(path.join(root,'a.txt'),'before\n'); git('add','a.txt'); git('commit','-qm','initial');
    await writeFile(path.join(root,'a.txt'),'after\n');
    const exec = async (cmd, argv, opts) => ({code:0, stdout:execFileSync(cmd, argv, {cwd:opts.cwd,encoding:'utf8'})});
    const preview = await loadFileDiff({exec, root, scope:'head', file:{path:'a.txt'}});
    const { currentQueueSnapshot } = await import('../review-queue.js');
    const args = {exec,root,file:'a.txt',machine:null,localSpace:true};
    const queued = await currentQueueSnapshot(args);
    assert.equal(verifyReviewedPatch(preview.rawPatch,queued,queued),true);
    await writeFile(path.join(root,'a.txt'),'changed again\n');
    assert.throws(() => verifyReviewedPatch(preview.rawPatch,queued,execFileSync('git',['diff','HEAD','--','a.txt'],{cwd:root,encoding:'utf8'})), /更新/);
  } finally { await rm(root,{recursive:true,force:true}); }
});

test('queue list refuses changed space, machine, or repository and keeps unavailable entries', () => {
  const c = { root: '/repo', locKey: 'local', spaceId: 'space', machine: null, spaceMachine: null, active: true };
  assert.equal(queueContextIsCurrent(c, c), true);
  for (const patch of [{root:'/other'}, {locKey:'remote'}, {spaceId:'other'}, {machine:'remote'}, {spaceMachine:'remote'}, {spaceMachine:undefined}, {active:false}]) {
    assert.equal(queueContextIsCurrent(c, { ...c, ...patch }), false);
  }
  assert.deepEqual(queueDisplayItems([{path:'a'}, {path:'gone'}], [{path:'a'}]), [{path:'a', available:true}, {path:'gone', available:false}]);
});

test('add, duplicate, changed and explicit reviewed', async () => {
  const s = store();
  assert.equal((await updateQueue({ ...s, ...args })).changed, true);
  assert.equal((await updateQueue({ ...s, ...args })).changed, false);
  const item = parseQueue(s.get(), '/repo').items[0];
  assert.equal(queueStatus(item, 'diff-v2'), 'changed');
  assert.equal(queueStatus(item, null), 'missing');
  await assert.rejects(updateQueue({ ...s, ...args, action: 'done', snapshot: 'diff-v2' }), /changed/);
  await assert.rejects(updateQueue({ ...s, ...args, snapshot: 'diff-v2' }), /changed/);
  await updateQueue({ ...s, ...args, action: 'done' });
  assert.deepEqual(parseQueue(s.get(), '/repo').items, []);
});

test('explicit removal accepts a stale or missing diff but refuses a concurrent replacement', async () => {
  const s = store(); await updateQueue({ ...s, ...args });
  await assert.rejects(updateQueue({ ...s, ...args, action:'remove', snapshot:'other' }), /changed/);
  assert.equal(parseQueue(s.get(), '/repo').items.length, 1);
  await updateQueue({ ...s, ...args, action:'remove' });
  assert.equal(parseQueue(s.get(), '/repo').items.length, 0);
  const conflict = {read:async()=>JSON.stringify({version:1,root:'/repo',items:[{path:args.file,snapshot:args.snapshot}]}),write:async()=>{throw Error('CAS conflict');}};
  await assert.rejects(updateQueue({...conflict,...args,action:'remove'}),/CAS conflict/);
});

test('corruption, wrong root and CAS conflicts never overwrite', async () => {
  const s = store(); s.set('{bad');
  await assert.rejects(updateQueue({ ...s, ...args }), /corrupt/);
  assert.equal(s.get(), '{bad');
  s.set(JSON.stringify({version:1,root:'/different',items:[]}));
  await assert.rejects(updateQueue({ ...s, ...args }), /repository/);
  const conflict = { read: async () => null, write: async () => { throw Error('CAS conflict'); } };
  await assert.rejects(updateQueue({ ...conflict, ...args }), /CAS conflict/);
  assert.throws(() => queuePath('/app','/'), /root/);
  await assert.rejects(updateQueue({ ...store(), ...args, file:'../other' }), /relative/);
});

test('fresh snapshot rejects remote, absent, binary and failed git output', async () => {
  const { currentQueueSnapshot } = await import('../review-queue.js');
  const options = { root:'/repo', file:'src/a.js', machine:null, localSpace:true };
  const exec = async (_cmd, argv, opts) => {
    assert.equal(opts.cwd, '/repo');
    assert.equal(Object.hasOwn(opts, 'on'), false);
    assert.ok(argv.includes('--literal-pathspecs'));
    assert.deepEqual(argv.slice(-2), ['--', 'src/a.js']);
    return { code: 0, stdout:'patch-v1' };
  };
  assert.equal(await currentQueueSnapshot({ ...options, exec }), 'patch-v1');
  await assert.rejects(currentQueueSnapshot({ ...options, exec, machine:'remote' }), /local/);
  await assert.rejects(currentQueueSnapshot({ ...options, exec, localSpace:false }), /local/);
  assert.equal(await currentQueueSnapshot({ ...options, exec:async () => ({code:0,stdout:''}) }), null);
  await assert.rejects(currentQueueSnapshot({ ...options, exec:async () => ({code:0,stdout:'GIT binary patch'}) }), /binary/);
  await assert.rejects(currentQueueSnapshot({ ...options, exec:async () => ({code:1,stdout:''}) }), /read/);
});

test('staged intent is never treated as current after target, scope or Space changes', () => {
  const ctx = {root:'/repo', locKey:'local', spaceId:'s', machine:null, spaceMachine:null, active:true};
  const files = [{path:'a.js'}];
  const intent = stageQueueIntent(ctx, 'a.js', 'head', files);
  assert.equal(queueIntentIsCurrent(intent, ctx, 'a.js', 'head', files), true);
  assert.equal(queueIntentIsCurrent(intent, {...ctx, spaceId:'other'}, 'a.js', 'head', files), false);
  assert.equal(queueIntentIsCurrent(intent, ctx, 'a.js', 'staged', files), false);
  assert.throws(() => stageQueueIntent(ctx, 'a.js', 'head', [{path:'a.js', untracked:true}]));
});
