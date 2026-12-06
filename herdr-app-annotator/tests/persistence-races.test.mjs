import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnnotation } from '../annotations.js';
import { createUnifiedAnnotationStore, reconcilePendingEdits } from '../store.js';
import { shouldDeferLocationChange } from '../workspace-state.js';
import { recoveryBackup, canRestoreAfterBackup, recoveryLoadIsCurrent } from '../recovery.js';

const repoRoot = '/repo';
const ann = (id, body = id) => createAnnotation({ id, repoRoot, body, now: 1, target: { kind: 'file-line', file: `${id}.js`, startLine: 1, endLine: 1 } });
function memoryStorage() {
  const values = new Map();
  return { getItem: k => values.get(k) ?? null, setItem: (k,v) => values.set(k,v), removeItem: k => values.delete(k) };
}

test('fallback survives a stale file and a later empty fallback is also restored', async () => {
  let raw = null, fail = false;
  const storage = memoryStorage();
  const args = { appHomeDir: '/home', repoRoot, fallbackStorage: storage, readTextFile: async () => raw, writeTextFile: async (_p, next, expected) => { if (fail) throw Error('disk'); if (raw !== expected) throw Error('CAS'); raw = next; } };
  const one = createUnifiedAnnotationStore(args); await one.load();
  await one.save({ annotations: [ann('old')] });
  fail = true;
  assert.equal((await one.save({ annotations: [ann('new')] })).persistedTo, 'fallback');
  const two = createUnifiedAnnotationStore(args); const loaded = await two.load();
  assert.equal(loaded.source, 'fallback'); assert.deepEqual(loaded.annotations.map(x => x.id), ['new', 'old']);
  fail = false; assert.equal((await two.save(loaded)).persistedTo, 'file');
  assert.equal((await createUnifiedAnnotationStore(args).load()).source, 'file');
  fail = true; await two.save({ annotations: [], summary: '' });
  const empty = await createUnifiedAnnotationStore(args).load();
  assert.equal(empty.source, 'fallback'); assert.deepEqual(empty.annotations.map(x => x.id), ['new', 'old']);
  assert.match(empty.warning, /削除の競合/);
});

test('edits made while loading are applied to loaded annotations', () => {
  const base = { annotations: [], summary: '' };
  const incoming = { annotations: [ann('remote')], summary: 'remote summary' };
  const current = { annotations: [ann('local')], summary: 'typed' };
  const result = reconcilePendingEdits(base, current, incoming);
  assert.deepEqual(result.annotations.map(x => x.id), ['local', 'remote']);
  assert.equal(result.summary, 'typed');
  assert.deepEqual(reconcilePendingEdits(base, current, incoming, { cleared: true }).annotations.map(x => x.id), ['local']);
});

test('edits and deletes made while CAS is pending survive the merge', () => {
  const base = { annotations: [ann('old'), ann('delete')], summary: 'before' };
  const current = { annotations: [ann('old', 'changed'), ann('new')], summary: 'typed later' };
  const incoming = { annotations: [ann('old'), ann('delete'), ann('other')], summary: 'before' };
  const result = reconcilePendingEdits(base, current, incoming);
  assert.deepEqual(result.annotations.map(x => x.id), ['new', 'old', 'other']);
  assert.equal(result.annotations.find(x => x.id === 'old').body, 'changed');
  assert.equal(result.summary, 'typed later');
});

test('delayed CAS conflict merges another writer and saves edits made during the wait', async () => {
  let raw = null, release;
  const gate = new Promise(resolve => { release = resolve; });
  let pause = false, reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const args = { appHomeDir: '/home', repoRoot, fallbackStorage: null, readTextFile: async () => raw,
    writeTextFile: async (_p, next, expected) => {
      if (pause) { pause = false; reached(); await gate; }
      if (raw !== expected) throw Error('CAS');
      raw = next;
    } };
  const a = createUnifiedAnnotationStore(args), b = createUnifiedAnnotationStore(args);
  await a.load(); await b.load();
  const snapshot = { annotations: [ann('first')], summary: '' };
  pause = true;
  const inFlight = a.save(snapshot);
  await waiting;
  assert.equal((await b.save({ annotations: [ann('other')] })).ok, true);
  const current = { annotations: [ann('first'), ann('later')], summary: 'later summary' };
  release();
  const result = await inFlight;
  assert.ok(result.mergedState);
  const merged = reconcilePendingEdits(snapshot, current, result.mergedState);
  assert.equal((await a.save(merged)).ok, true);
  const reloaded = await createUnifiedAnnotationStore(args).load();
  assert.deepEqual(reloaded.annotations.map(x => x.id), ['first', 'later', 'other']);
  assert.equal(reloaded.summary, 'later summary');
});

test('changing location waits for pending load edits, changing scope does not', () => {
  assert.equal(shouldDeferLocationChange('repo A', 'repo B', true, false), true);
  assert.equal(shouldDeferLocationChange('repo A', 'repo A', true, false), false);
  assert.equal(shouldDeferLocationChange('repo A', 'repo B', true, true), false);
  assert.equal(shouldDeferLocationChange('repo A', 'repo B', false, false), false);
});


test('fallback and newer file are preserved together; conflicting same-ID edits block saves', async () => {
  let raw = null, fail = false;
  const storage = memoryStorage();
  const args = { appHomeDir: '/home', repoRoot, fallbackStorage: storage, readTextFile: async () => raw,
    writeTextFile: async (_p, next, expected) => { if (fail || raw !== expected) throw Error('CAS'); raw = next; } };
  const a = createUnifiedAnnotationStore(args); await a.load();
  fail = true; await a.save({ annotations: [ann('fallback')] }); fail = false;
  const b = createUnifiedAnnotationStore({ ...args, fallbackStorage: null }); await b.load();
  await b.save({ annotations: [ann('file')] });
  const c = createUnifiedAnnotationStore(args); const loaded = await c.load();
  assert.deepEqual(loaded.annotations.map(x => x.id), ['fallback', 'file']);
  assert.equal((await c.save(loaded)).ok, true);
  assert.deepEqual((await createUnifiedAnnotationStore(args).load()).annotations.map(x => x.id), ['fallback', 'file']);
  fail = true; await c.save({ annotations: [ann('file', 'fallback version')] }); fail = false;
  const d = createUnifiedAnnotationStore(args); const conflicting = await d.load();
  assert.match(conflicting.warning, /競合/);
  assert.equal((await d.save(conflicting)).ok, false);
  assert.ok(storage.getItem(d.fallbackKey));
});

test('queued old snapshot cannot remove annotations merged during CAS', async () => {
  let raw = null, release, reached, pause = false;
  const gate = new Promise(r => { release = r; }), waiting = new Promise(r => { reached = r; });
  const args = { appHomeDir: '/home', repoRoot, fallbackStorage: null, readTextFile: async () => raw,
    writeTextFile: async (_p, next, expected) => { if (pause) { pause = false; reached(); await gate; } if (raw !== expected) throw Error('CAS'); raw = next; } };
  const a = createUnifiedAnnotationStore(args), b = createUnifiedAnnotationStore(args); await a.load(); await b.load();
  pause = true; const first = a.save({ annotations: [ann('first')] }); await waiting;
  const queued = a.save({ annotations: [ann('first')], prefs: { diffMode: 'split' } });
  await b.save({ annotations: [ann('remote')] }); release();
  assert.ok((await first).mergedState); assert.equal((await queued).ok, true);
  assert.deepEqual((await createUnifiedAnnotationStore(args).load()).annotations.map(x => x.id), ['first', 'remote']);
});

test('concurrent modified annotation cannot be deleted by a stale clear', async () => {
  let raw = null;
  const args = { appHomeDir: '/home', repoRoot, fallbackStorage: null, readTextFile: async () => raw,
    writeTextFile: async (_p, next, expected) => { if (raw !== expected) throw Error('CAS'); raw = next; } };
  const a = createUnifiedAnnotationStore(args); await a.load(); await a.save({ annotations: [ann('a')] });
  const b = createUnifiedAnnotationStore(args); await b.load();
  await b.save({ annotations: [ann('a', 'changed')] });
  const result = await a.save({ annotations: [] }, { cleared: true, deletedIds: ['a'] });
  assert.equal(result.ok, false); assert.match(result.error, /競合/);
  assert.equal((await createUnifiedAnnotationStore(args).load()).annotations[0].body, 'changed');
});

test('location change waits for saves and for failed saves to be resolved', () => {
  assert.equal(shouldDeferLocationChange('a', 'b', false, true, 1), true);
  assert.equal(shouldDeferLocationChange('a', 'b', false, true, 0, true), true);
  assert.equal(shouldDeferLocationChange('a', 'b', false, true, 0, false, true), true);
  assert.equal(shouldDeferLocationChange('a', 'b', false, true, 0, false), false);
});

test('remote delete versus stale edit stops before resurrecting the annotation', async () => {
  let raw = null;
  const args = { appHomeDir: '/home', repoRoot, fallbackStorage: null, readTextFile: async () => raw,
    writeTextFile: async (_p, next, expected) => { if (raw !== expected) throw Error('CAS'); raw = next; } };
  const seed = createUnifiedAnnotationStore(args); await seed.load(); await seed.save({ annotations: [ann('a')] });
  const a = createUnifiedAnnotationStore(args), b = createUnifiedAnnotationStore(args);
  await a.load(); await b.load();
  assert.equal((await a.save({ annotations: [] }, { deletedIds: ['a'] })).ok, true);
  const result = await b.save({ annotations: [ann('a', 'edited')] });
  assert.equal(result.ok, false); assert.match(result.error, /競合/);
  assert.deepEqual((await createUnifiedAnnotationStore(args).load()).annotations, []);
});

test('a corrupt file cannot be replaced by save or reservation with or without fallback', async () => {
  for (const withFallback of [false, true]) {
    let raw = '{broken'; const storage = withFallback ? memoryStorage() : null;
    const args = { appHomeDir: '/home', repoRoot, fallbackStorage: storage, readTextFile: async () => raw,
      writeTextFile: async (_p, next, expected) => { if (raw !== expected) throw Error('CAS'); raw = next; } };
    const store = createUnifiedAnnotationStore(args);
    if (storage) storage.setItem(store.fallbackKey, JSON.stringify({ annotations: [ann('safe')] }));
    assert.match((await store.load()).warning, /破損/);
    assert.equal((await store.save({ annotations: [ann('new')] })).ok, false);
    const reservation = { token: 't', targetAddress: 't1', attemptId: 'a1', knownAttempts: [] };
    assert.equal((await store.save({ deliveryLedger: [] }, { reservation, requireAtomicFile: true })).ok, false);
    assert.equal(raw, '{broken');
    if (storage) assert.ok(storage.getItem(store.fallbackKey));
  }
});


test('corrupt fallback without a file blocks normal writes and reservations', async () => {
  let raw = null, writes = 0; const storage = memoryStorage();
  const store = createUnifiedAnnotationStore({ appHomeDir: '/home', repoRoot, fallbackStorage: storage,
    readTextFile: async () => raw, writeTextFile: async (_p, value) => { writes++; raw = value; } });
  storage.setItem(store.fallbackKey, '{broken');
  assert.match((await store.load()).warning, /破損/);
  assert.equal((await store.save({ annotations: [ann('x')] })).ok, false);
  assert.equal((await store.save({ deliveryLedger: [] }, { reservation: { token: 't', targetAddress: 't1', attemptId: 'a', knownAttempts: [] }, requireAtomicFile: true })).ok, false);
  assert.equal(writes, 0); assert.equal(raw, null); assert.equal(storage.getItem(store.fallbackKey), '{broken');
});

test('recovery backup includes edits and ledger and becomes invalid on edits or clipboard changes', () => {
  const state = { repoRoot, annotations: [ann('pending')], summary: 'draft', deliveryLedger: [{ token: 't', status: 'uncertain' }], prefs: {} };
  const copied = recoveryBackup(state);
  assert.equal(JSON.parse(copied).annotations[0].id, 'pending');
  assert.equal(JSON.parse(copied).deliveryLedger[0].status, 'uncertain');
  assert.equal(canRestoreAfterBackup(state, copied, copied), true);
  assert.equal(canRestoreAfterBackup({ ...state, summary: 'changed' }, copied, copied), false);
  assert.equal(canRestoreAfterBackup(state, copied, 'other clipboard content'), false);
  assert.equal(canRestoreAfterBackup(state, null, copied), false);
});


test('malformed persisted fields block writes and reservations without changing fallback', async () => {
  for (const payload of [
    { annotations: { invalid: true } },
    { annotations: [], summary: { draft: "valuable" } },
    { annotations: [], summary: null },
    { annotations: [], deliveryLedger: {} },
    { annotations: [], deliveryLedger: [{ token: 't', status: 'invalid' }] },
    { annotations: [], deliveryLedger: [{ token: 't', status: 'delivered', targetAddress: 7 }] },
    { annotations: [], schemaVersion: 99 },
  ]) {
    const backing = memoryStorage(); let raw = null, writes = 0;
    const store = createUnifiedAnnotationStore({ appHomeDir: '/home', repoRoot, fallbackStorage: backing,
      readTextFile: async () => raw, writeTextFile: async (_p, next) => { writes++; raw = next; } });
    const original = JSON.stringify(payload); backing.setItem(store.fallbackKey, original);
    assert.ok((await store.load()).warning);
    assert.equal((await store.save({ annotations: [] })).ok, false);
    assert.equal((await store.save({}, { reservation: { token: 't', targetAddress: 'a', attemptId: 'b', knownAttempts: [] }, requireAtomicFile: true })).ok, false);
    assert.equal(backing.getItem(store.fallbackKey), original); assert.equal(writes, 0);
  }
});

test('valid legacy data loads and matching file and fallback allow recovery', async () => {
  const payload = JSON.stringify({ version: 1, annotations: [ann('legacy')] });
  const backing = memoryStorage(); let raw = payload;
  const args = { appHomeDir: '/home', repoRoot, fallbackStorage: backing, readTextFile: async () => raw,
    writeTextFile: async (_p, next, expected) => { if (raw !== expected) throw Error('CAS'); raw = next; } };
  const store = createUnifiedAnnotationStore(args); backing.setItem(store.fallbackKey, payload);
  const loaded = await store.load(); assert.equal(loaded.warning, null);
  assert.equal(loaded.annotations[0].id, 'legacy');
  assert.equal((await store.save(loaded)).ok, true);
  assert.equal(backing.getItem(store.fallbackKey), null);
});

test('recovery rejects X to Y to X even with unchanged final content and delayed saves', async () => {
  let generation = 1, inFlight = 0, value = 'X';
  const baseline = recoveryBackup({ summary: value }); const startGeneration = generation;
  let finishY; const delayedY = new Promise(resolve => { finishY = resolve; });
  value = 'Y'; generation++; inFlight++;
  const ySave = delayedY.then(() => { inFlight--; });
  value = 'X'; generation++;
  assert.equal(canRestoreAfterBackup({ summary: value }, baseline, baseline), true);
  assert.equal(recoveryLoadIsCurrent(startGeneration, generation, inFlight, false), false);
  finishY(); await ySave;
  assert.equal(recoveryLoadIsCurrent(startGeneration, generation, inFlight, false), false);
  assert.equal(recoveryLoadIsCurrent(generation, generation, 0, false), true);
});
