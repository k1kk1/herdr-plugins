import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnnotation } from '../annotations.js';
import { buildUnifiedHandoffPayload } from '../formatter.js';
import { createUnifiedAnnotationStore } from '../store.js';
import { prepareDelivery, createDeliveryController, createFakeTransport } from '../dispatch.js';
import { resolvePresentationMode, resolveInitialSurface, resolveContextLocation, findOwnModPaneId } from '../workspace-state.js';

const root = '/repos/example';
const target = { address: 't1', status: 'idle', cwd: root, repoMatch: 'match', pane: 'p1', space: 's1', programKey: 'codex' };
function fixtures() {
  return [
    createAnnotation({ id: 'diff', repoRoot: root, category: 'issue', body: 'Fix the branch', now: 1, target: { kind: 'diff-line', file: 'src/a.js', side: 'new', startLine: 4, endLine: 4, snippet: ['+return false'] } }),
    createAnnotation({ id: 'md', repoRoot: root, category: 'question', body: 'Clarify the guide', now: 2, target: { kind: 'markdown-range', file: 'README.md', startOffset: 0, endOffset: 5, startLine: 1, endLine: 1, quote: 'Hello' } }),
  ];
}
function bundle(annotations) { return buildUnifiedHandoffPayload({ repoRoot: root, branch: 'main', annotations, summary: 'Review both', targetAgent: target }); }
function memoryStore() {
  let raw = null;
  const args = { appHomeDir: '/home/test', repoRoot: root, fallbackStorage: null, readTextFile: async () => raw, writeTextFile: async (_path, value, expected) => { if (raw !== expected) throw new Error('conflict'); raw = value; } };
  return () => createUnifiedAnnotationStore(args);
}

test('mixed annotations survive storage and produce a single review bundle', async () => {
  const makeStore = memoryStore();
  const first = makeStore();
  await first.load();
  const saved = await first.save({ annotations: fixtures(), summary: 'Review both', prefs: { docFontSize: 20 } });
  assert.equal(saved.ok, true);
  assert.equal(saved.persistedTo, 'file');
  const loaded = await makeStore().load();
  assert.equal(loaded.warning, null);
  assert.equal(loaded.summary, 'Review both');
  assert.equal(loaded.prefs.docFontSize, 20);
  const payload = bundle(loaded.annotations);
  assert.equal(payload.counts.diff, 1);
  assert.equal(payload.counts.markdown, 1);
  assert.equal(payload.targetAgent.address, 't1');
  for (const text of ['src/a.js', 'README.md', 'Fix the branch', 'Clarify the guide', 'Review both']) assert.ok(payload.reviewMarkdown.includes(text), text);
  assert.equal(payload.deliveryPolicy, 'explicit_only');
});

test('fake delivery requires confirmation, persists successful ledger and suppresses resend', async () => {
  const makeStore = memoryStore();
  const store = makeStore();
  await store.load();
  const promptText = bundle(fixtures()).promptMarkdown;
  const prep = prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root });
  assert.equal(prep.ok, true);
  const controller = createDeliveryController();
  const transport = createFakeTransport({ returnValue: { turn: 7 } });
  const persistLedger = (deliveryLedger, options) => store.save({ annotations: fixtures(), deliveryLedger }, options);
  const bad = await controller.execute(prep.plan, { confirmedToken: 'wrong', transport, resolveLiveTarget: () => target });
  assert.equal(bad.code, 'token_mismatch');
  assert.equal(transport.calls.length, 0);
  const sent = await controller.execute(prep.plan, { confirmedToken: prep.plan.token, transport, persistLedger, resolveLiveTarget: () => target });
  assert.equal(sent.ok, true);
  assert.equal(sent.turn, 7);
  assert.equal(transport.calls.length, 1);
  assert.equal((await store.save({ annotations: fixtures(), deliveryLedger: controller.getLedger() })).ok, true);
  const loaded = await makeStore().load();
  const duplicate = prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root, deliveryLedger: loaded.deliveryLedger });
  assert.equal(duplicate.code, 'already_delivered');
});

test('uncertain fake failure blocks retries after reload and changed target never sends', async () => {
  const makeStore = memoryStore();
  const store = makeStore(); await store.load();
  const promptText = bundle(fixtures()).promptMarkdown;
  const prep = prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root });
  const controller = createDeliveryController();
  const transport = createFakeTransport({ failWith: { code: 124, stderr: 'timed out', timedOut: true } });
  const persistLedger = (deliveryLedger, options) => store.save({ annotations: fixtures(), deliveryLedger }, options);
  const changed = await controller.execute(prep.plan, { confirmedToken: prep.plan.token, transport, persistLedger, resolveLiveTarget: () => ({ ...target, cwd: '/repos/other' }) });
  assert.equal(changed.code, 'target_identity_changed');
  assert.equal(transport.calls.length, 0);
  const failed = await controller.execute(prep.plan, { confirmedToken: prep.plan.token, transport, persistLedger, resolveLiveTarget: () => target });
  assert.equal(failed.outcome, 'uncertain');
  assert.equal(transport.calls.length, 1);
  assert.equal((await store.save({ annotations: fixtures(), deliveryLedger: controller.getLedger() })).ok, true);
  const loaded = await makeStore().load();
  assert.equal(prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root, deliveryLedger: loaded.deliveryLedger }).code, 'uncertain_previous_delivery');
});

test('popup and pane determine context without closing a terminal', () => {
  assert.equal(resolvePresentationMode({ overlay: 'overlay-1' }).mode, 'popup');
  assert.equal(resolvePresentationMode({}).mode, 'pane');
  assert.equal(resolveInitialSurface({ file: 'README.md' }), 'markdown');
  assert.equal(resolveInitialSurface({ surface: 'diff', file: 'README.md' }), 'diff');
  const panesList = [{ pane: 'mod', mod: 'herdr-annotator', tab: 'tab1', terminal: null }, { pane: 'terminal', tab: 'tab1', terminal: 't1', cwd: root }];
  const focusedState = { pane: 'mod', tab: 'tab1', space: 's1' };
  const location = resolveContextLocation({ focusedState, panesList, spacesList: [{ space: 's1', active: true, folder: '/other' }] });
  assert.equal(location.cwd, root);
  assert.equal(location.sourceKind, 'sibling_terminal_pane');
  assert.equal(findOwnModPaneId({ panesList, focusedState }), 'mod');
  assert.equal(findOwnModPaneId({ panesList: [panesList[1]], focusedState: { pane: 'terminal', tab: 'tab1' } }), null);
});

test('context resolves the focused space by the Herdr SpaceInfo id', () => {
  const location = resolveContextLocation({
    focusedState: { space: 's2', tab: 'tab2', pane: null, cwd: null },
    spacesList: [
      { id: 's1', active: true, folder: '/repos/first', machine: null },
      { id: 's2', active: false, folder: '/repos/second', machine: 'remote' },
    ],
  });
  assert.equal(location.cwd, '/repos/second');
  assert.equal(location.on, 'remote');
  assert.equal(location.spaceId, 's2');
  assert.equal(resolveContextLocation({ spacesList: [{ id: 's1', active: true, folder: root }] }).spaceId, 's1');
});

test('reservation is durable before transport, survives a simulated crash, and blocks stale confirmation', async () => {
  const makeStore = memoryStore(); const store = makeStore(); await store.load();
  const promptText = bundle(fixtures()).promptMarkdown;
  const prep = prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root });
  const controller = createDeliveryController();
  let release;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  const transport = { calls: 0, async send() {
    this.calls++;
    const disk = await makeStore().load();
    assert.equal(disk.deliveryLedger.at(-1).status, 'uncertain');
    entered(); await gate; return { turn: 2 };
  } };
  const persistLedger = (deliveryLedger, options) => store.save({ annotations: fixtures(), deliveryLedger }, options);
  const pending = controller.execute(prep.plan, { confirmedToken: prep.plan.token, transport, persistLedger, resolveLiveTarget: () => target });
  await started;
  const afterCrash = await makeStore().load();
  assert.equal(prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root, deliveryLedger: afterCrash.deliveryLedger }).code, 'uncertain_previous_delivery');
  release(); assert.equal((await pending).ok, true);
  assert.equal((await makeStore().load()).deliveryLedger.at(-1).status, 'delivered');
  const stale = await controller.execute(prep.plan, { confirmedToken: prep.plan.token, transport, persistLedger, resolveLiveTarget: () => target });
  assert.equal(stale.code, 'stale_confirmation'); assert.equal(transport.calls, 1);
});

test('failed reservation and competing CAS reservations cannot call transport', async () => {
  const promptText = bundle(fixtures()).promptMarkdown;
  const prep = prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root });
  const transport = createFakeTransport();
  const failed = await createDeliveryController().execute(prep.plan, { confirmedToken: prep.plan.token, transport, persistLedger: async () => ({ ok: false, error: 'disk full' }), resolveLiveTarget: () => target });
  assert.equal(failed.code, 'persistence_failed'); assert.equal(transport.calls.length, 0);
  const makeStore = memoryStore(); const first = makeStore(); const second = makeStore();
  await first.load(); await second.load();
  let release, entered; const gate = new Promise((r) => { release = r; }); const started = new Promise((r) => { entered = r; });
  const holding = { async send() { entered(); await gate; return {}; } };
  const save = (store) => (deliveryLedger, options) => store.save({ deliveryLedger }, options);
  const pending = createDeliveryController().execute(prep.plan, { confirmedToken: prep.plan.token, transport: holding, persistLedger: save(first), resolveLiveTarget: () => target });
  await started;
  const competitor = await createDeliveryController().execute(prep.plan, { confirmedToken: prep.plan.token, transport, persistLedger: save(second), resolveLiveTarget: () => target });
  assert.equal(competitor.code, 'persistence_failed'); assert.equal(transport.calls.length, 0);
  release(); assert.equal((await pending).ok, true);
});

test('terminal results replace uncertain through CAS and stale saves cannot erase them', async () => {
  const makeStore = memoryStore(); const first = makeStore(); const other = makeStore(); await first.load(); await other.load();
  const promptText = bundle(fixtures()).promptMarkdown;
  const prep = prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root });
  const persistLedger = (deliveryLedger, options) => first.save({ deliveryLedger }, options);
  const transport = createFakeTransport({ failWith: { code: 10, stderr: 'status mismatch' } });
  const result = await createDeliveryController().execute(prep.plan, { confirmedToken: prep.plan.token, transport, persistLedger, resolveLiveTarget: () => target });
  assert.equal(result.outcome, 'failed_not_sent');
  assert.equal((await other.save({ summary: 'concurrent', deliveryLedger: [] })).ok, true);
  const loaded = await makeStore().load();
  assert.equal(loaded.deliveryLedger.at(-1).status, 'failed_not_sent');
  assert.equal(prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root, deliveryLedger: loaded.deliveryLedger }).ok, true);
});

test('a failed final save leaves the durable reservation uncertain on restart', async () => {
  const makeStore = memoryStore(); const store = makeStore(); await store.load();
  const promptText = bundle(fixtures()).promptMarkdown;
  const prep = prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root });
  let saves = 0;
  const persistLedger = (deliveryLedger, options) => ++saves === 1 ? store.save({ deliveryLedger }, options) : Promise.resolve({ ok: false, error: 'disk full' });
  const result = await createDeliveryController().execute(prep.plan, { confirmedToken: prep.plan.token, transport: createFakeTransport(), persistLedger, resolveLiveTarget: () => target });
  assert.equal(result.ok, true); assert.equal(result.persistenceWarning, true);
  const loaded = await makeStore().load();
  assert.equal(loaded.deliveryLedger.at(-1).status, 'uncertain');
  assert.equal(prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root, deliveryLedger: loaded.deliveryLedger }).code, 'uncertain_previous_delivery');
});

test('an acknowledged uncertain attempt that becomes delivered invalidates the retry confirmation', async () => {
  const makeStore = memoryStore(), first = makeStore(); await first.load();
  const promptText = bundle(fixtures()).promptMarkdown;
  const prepare = (ledger = [], acknowledgeUncertain = false) => prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText, repoRoot: root, deliveryLedger: ledger, acknowledgeUncertain });
  const save = (store) => (deliveryLedger, options) => store.save({ deliveryLedger }, options);
  let release, started; const gate = new Promise(r => { release = r; }); const sent = new Promise(r => { started = r; });
  const plan = prepare().plan;
  const pending = createDeliveryController().execute(plan, { confirmedToken: plan.token, persistLedger: save(first), resolveLiveTarget: () => target, transport: { async send() { started(); await gate; return {}; } } });
  await sent;
  const second = makeStore(), loaded = await second.load();
  const retry = prepare(loaded.deliveryLedger, true); assert.equal(retry.ok, true);
  release(); assert.equal((await pending).ok, true);
  const fake = createFakeTransport();
  const result = await createDeliveryController({ initialLedger: loaded.deliveryLedger }).execute(retry.plan, { confirmedToken: retry.plan.token, persistLedger: save(second), resolveLiveTarget: () => target, transport: fake });
  assert.equal(result.ok, false); assert.equal(fake.calls.length, 0);
  assert.match(result.error, /送信/);
  assert.equal((await makeStore().load()).deliveryLedger[0].status, 'delivered');
});

test('corrupt on-disk store blocks a real reservation path before fake transport', async () => {
  let raw = '{broken';
  const store = createUnifiedAnnotationStore({ appHomeDir: '/home', repoRoot: root, fallbackStorage: null,
    readTextFile: async () => raw, writeTextFile: async (_path, next, expected) => { if (raw !== expected) throw Error('CAS'); raw = next; } });
  assert.match((await store.load()).warning, /破損/);
  const plan = prepareDelivery({ mode: 'herdr-agent', targetAgent: target, promptText: 'review', repoRoot: root }).plan;
  const fake = createFakeTransport();
  const result = await createDeliveryController().execute(plan, { confirmedToken: plan.token, transport: fake, resolveLiveTarget: () => target,
    persistLedger: (deliveryLedger, options) => store.save({ deliveryLedger }, options) });
  assert.equal(result.code, 'persistence_failed'); assert.equal(fake.calls.length, 0); assert.equal(raw, '{broken');
});
