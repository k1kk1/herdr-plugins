import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createAnnotation } from '../annotations.js';

const runtimeState = {
  checking: true,
  agents: [],
  panes: [],
  spaces: [],
  focused: null,
  props: {},
  settings: { font_size: 13, font_family: 'JetBrains Mono', zoom: 1 },
  window: { visible: true },
  hcCalls: [],
  hcImpl: async (args) => {
    runtimeState.hcCalls.push(args);
    throw new Error('real hc must never be called in tests');
  },
  notifications: 0,
};

const NODE_META = Symbol('nodeMeta');

function makeNode(tag, initialProps = {}) {
  const meta = {
    tag,
    id: initialProps.id ?? null,
    calls: [],
    children: [],
    onClick: null,
    props: initialProps,
  };
  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === NODE_META) return meta;
        if (prop === 'then') return undefined;
        return (...args) => {
          meta.calls.push([String(prop), ...args]);
          if (prop === 'id') {
            meta.id = args[0];
          } else if (prop === 'on_click') {
            meta.onClick = args[0];
          } else if (prop === 'when') {
            const [cond, fn] = args;
            if (cond && typeof fn === 'function') fn(proxy);
          } else if (prop === 'child') {
            const [child] = args;
            if (child !== null && child !== undefined && child !== false) {
              meta.children.push(child);
            }
          } else if (prop === 'children') {
            const [items] = args;
            if (Array.isArray(items)) {
              for (const item of items) {
                if (item !== null && item !== undefined && item !== false) {
                  meta.children.push(item);
                }
              }
            }
          }
          return proxy;
        };
      },
    }
  );
  return proxy;
}

function getMeta(node) {
  return node?.[NODE_META] ?? null;
}

function makeTextInputState(opts = {}) {
  let val = String(opts.value ?? '');
  const listeners = new Map();
  return {
    value: () => val,
    set_value: (next) => { val = String(next ?? ''); },
    set_text: (next) => { val = String(next ?? ''); },
    focus: () => {},
    blur: () => {},
    release: () => {},
    on: (evt, fn) => { listeners.set(evt, fn); },
    emit: (evt, payload, cx) => listeners.get(evt)?.(payload, cx),
  };
}

class StubView {}

const themeColors = {
  background: '#111111',
  surface: '#181818',
  raised: '#222222',
  chrome: '#151515',
  border: '#333333',
  foreground: '#eeeeee',
  muted: '#aaaaaa',
  dim: '#777777',
  accent: '#4ea1ff',
  accent_foreground: '#ffffff',
  selected: '#263445',
  hover: '#2a2a2a',
  solid: '#4ea1ff',
  solid_foreground: '#ffffff',
  ansi1: '#ff5555',
  ansi2: '#50fa7b',
  ansi3: '#f1fa8c',
  ansi4: '#8be9fd',
  ansi5: '#bd93f9',
  ansi6: '#8be9fd',
};

globalThis.__ANNOTATOR_TEST_STUBS__ = {
  gpuiKit: {
    View: StubView,
    div: () => makeNode('div'),
  },
  gpuiBase: {
    Editor: { new: (state) => makeNode('Editor', { state }) },
    EditorState: { new: (opts) => makeTextInputState(opts) },
    ScrollHandle: { new: () => ({ scroll_to_item: () => {}, release: () => {} }) },
    Scrollbar: { vertical: (id) => makeNode('Scrollbar', { id }) },
    TextView: { markdown: (id, text) => makeNode('TextView', { id, text }) },
    Textarea: { new: (state) => makeNode('Textarea', { state }) },
    TextareaState: { new: (opts) => makeTextInputState(opts) },
    VirtualListScrollHandle: { new: () => ({ scroll_to_item: () => {}, release: () => {} }) },
    h_flex: () => makeNode('h_flex'),
    v_flex: () => makeNode('v_flex'),
    v_virtual_list: (id, count, _height, _keyFn, _renderRange) => makeNode('v_virtual_list', { id, count }),
  },
  herdr: {
    agents: () => runtimeState.agents,
    appHome: () => '/tmp/herdr-annotator-test-home',
    checking: () => runtimeState.checking,
    closeOverlay: () => {},
    exec: async () => ({ code: 1, stdout: '', stderr: 'stub exec' }),
    focused: () => runtimeState.focused,
    hc: (args) => runtimeState.hcImpl(args),
    nextCommand: async () => new Promise(() => {}),
    notify: () => {},
    openOverlay: () => {},
    panes: () => runtimeState.panes,
    pickFiles: async () => [],
    props: () => runtimeState.props,
    readTextFile: async () => null,
    run: () => {},
    setShared: () => {},
    settings: () => runtimeState.settings,
    shared: () => undefined,
    spaces: () => runtimeState.spaces,
    theme: () => themeColors,
    watchFolder: () => ({ cancel: () => {}, [Symbol.asyncIterator]: async function* () {} }),
    window: () => runtimeState.window,
    writeTextFile: async () => {},
  },
};

const STUB_EXPORTS = {
  'gpui-kit': ['View', 'div'],
  'gpui-base': [
    'Editor',
    'EditorState',
    'ScrollHandle',
    'Scrollbar',
    'TextView',
    'Textarea',
    'TextareaState',
    'VirtualListScrollHandle',
    'h_flex',
    'v_flex',
    'v_virtual_list',
  ],
  herdr: Object.keys(globalThis.__ANNOTATOR_TEST_STUBS__.herdr),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUB_EXPORTS) {
      return { shortCircuit: true, url: `stub:///${specifier}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:///')) {
      const name = url.slice('stub:///'.length);
      const key = name === 'gpui-kit' ? 'gpuiKit' : name === 'gpui-base' ? 'gpuiBase' : 'herdr';
      const source = STUB_EXPORTS[name]
        .map((sym) => `export const ${sym} = globalThis.__ANNOTATOR_TEST_STUBS__.${key}.${sym};`)
        .join('\n');
      return { shortCircuit: true, format: 'module', source };
    }
    return nextLoad(url, context);
  },
});

const { default: HerdrAnnotator } = await import('../main.js');
const { renderRightPanel, renderUnifiedComposer } = await import('../ui-sidebar.js');
const { computeLayoutMode } = await import('../workspace-state.js');
const { listCandidateAgents } = await import('../dispatch.js');

function makeCx() {
  return {
    focus_handle: () => ({ focus: () => {} }),
    notify: () => { runtimeState.notifications += 1; },
    spawn: () => {},
    timer: { after: () => {} },
    write_to_clipboard: () => {},
    read_from_clipboard: () => '',
    stop_propagation: () => {},
  };
}

function makeView({ repoRoot = '/repo-a', spaceId = 's1', panes = [], spaces = [], agents = [] } = {}) {
  runtimeState.checking = true;
  runtimeState.hcCalls = [];
  runtimeState.notifications = 0;
  runtimeState.agents = agents;
  runtimeState.panes = panes;
  runtimeState.spaces = spaces;
  runtimeState.focused = spaceId ? { space: spaceId, pane: panes[0]?.pane ?? null, tab: panes[0]?.tab ?? 'tab1' } : null;
  runtimeState.props = {};

  const cx = makeCx();
  const view = new HerdrAnnotator();
  view.init({}, cx);
  runtimeState.checking = false;

  view.repo = { root: repoRoot, repoName: repoRoot.split('/').pop(), branch: 'main', isGitRepo: true, files: [], totalAdd: 0, totalDel: 0 };
  view.context = {
    locKey: JSON.stringify([repoRoot, null]),
    scopeKey: `${JSON.stringify([repoRoot, null])}|head`,
    on: null,
    cwd: repoRoot,
    dirtyAt: 0,
    loadedAt: Date.now(),
  };
  view.lastKnownLocation = { cwd: repoRoot, on: null, spaceId, tabId: 'tab1', sourceKind: 'pane' };
  view.storeReady = true;
  view.store = { save: async () => ({ ok: true, persistedTo: 'file' }) };
  return { view, cx };
}

function findNodeById(root, id) {
  const meta = getMeta(root);
  if (!meta) return null;
  if (meta.id === id) return root;
  for (const child of meta.children) {
    const found = findNodeById(child, id);
    if (found) return found;
  }
  return null;
}

function hasCall(node, name, ...expectedArgs) {
  const meta = getMeta(node);
  return (meta?.calls ?? []).some(
    ([callName, ...args]) =>
      callName === name &&
      (expectedArgs.length === 0 || expectedArgs.every((val, idx) => args[idx] === val))
  );
}

function makeAnn(id, body, repoRoot = '/repo-a') {
  return createAnnotation({
    id,
    body,
    repoRoot,
    target: { kind: 'file-line', file: 'a.js', startLine: 1, endLine: 1 },
  });
}

test('locationChanged clears selectedAgentAddress, singleSendId, allowRepoMismatch and delivery flags', () => {
  const { view, cx } = makeView({
    repoRoot: '/repo-a',
    spaceId: 's1',
    spaces: [
      { id: 's1', folder: '/repo-a', active: true },
      { id: 's2', folder: '/repo-b', active: false },
    ],
    panes: [
      { pane: 'pA', tab: 't1', terminal: 'tA', cwd: '/repo-a' },
      { pane: 'pB', tab: 't2', terminal: 'tB', cwd: '/repo-b' },
    ],
    agents: [
      { address: 'tA', status: 'idle', space: 's1', pane: 'pA', program: { name: 'Codex', key: 'codex' } },
      { address: 'tB', status: 'idle', space: 's2', pane: 'pB', program: { name: 'Codex', key: 'codex' } },
    ],
  });

  view.annotations = [makeAnn('a1', 'comment A', '/repo-a')];
  view.activeAnnotationId = 'a1';
  view.selectedAgentAddress = 'tA';
  view.singleSendId = 'a1';
  view.allowRepoMismatch = true;
  view.allowDuplicateResend = true;
  view.acknowledgeUncertain = true;
  view.pendingDelivery = { token: 'tok', promptText: 'p', targetAddress: 'tA', targetStatus: 'idle' };
  view.deliveryStatus = { ok: true, uncertain: false, singleSend: true, message: '送信完了: tA' };

  // Switch Space/repo from s1 (/repo-a) to s2 (/repo-b)
  runtimeState.spaces = [
    { id: 's1', folder: '/repo-a', active: false },
    { id: 's2', folder: '/repo-b', active: true },
  ];
  runtimeState.focused = { space: 's2', pane: 'pB', tab: 't2' };
  view.refresh(cx, true);

  assert.equal(view.selectedAgentAddress, null);
  assert.equal(view.singleSendId, null);
  assert.equal(view.allowRepoMismatch, false);
  assert.equal(view.pendingDelivery, null);
  assert.equal(view.allowDuplicateResend, false);
  assert.equal(view.acknowledgeUncertain, false);
  assert.equal(view.deliveryStatus, null);

  // Sending a single comment in Space B must NOT carry over Space A's target or arm pendingDelivery
  view.repo = { root: '/repo-b', repoName: 'repo-b', branch: 'main', isGitRepo: true, files: [], totalAdd: 0, totalDel: 0 };
  view.annotations = [makeAnn('b1', 'comment B', '/repo-b')];
  view.activeAnnotationId = 'b1';
  view.composerTarget = { kind: 'file-line', file: 'b.js', startLine: 2, endLine: 2 };
  view.composerOpen = true;
  view.commentInput.set_value('comment B updated');
  view.sendSavedComment(cx);

  assert.equal(view.rightTab, 'review');
  assert.equal(view.pendingDelivery, null);
  assert.equal(runtimeState.hcCalls.length, 0);
});

test('sendSavedComment auto-prepares only when selected agent is match, deliverable, and in active space', () => {
  const baseSetup = {
    repoRoot: '/repo-a',
    spaceId: 's1',
    spaces: [
      { id: 's1', folder: null, active: true },
      { id: 's2', folder: '/repo-a', active: false },
    ],
    panes: [
      { pane: 'p-match', tab: 't1', terminal: 't-match', cwd: '/repo-a' },
      { pane: 'p-unknown', tab: 't1', terminal: 't-unknown', cwd: '' },
      { pane: 'p-mismatch', tab: 't1', terminal: 't-mismatch', cwd: '/repo-other' },
      { pane: 'p-blocked', tab: 't1', terminal: 't-blocked', cwd: '/repo-a' },
      { pane: 'p-s2', tab: 't2', terminal: 't-s2', cwd: '/repo-a' },
    ],
    agents: [
      { address: 't-match', status: 'idle', space: 's1', pane: 'p-match', program: { name: 'Codex', key: 'codex' } },
      { address: 't-unknown', status: 'idle', space: 's1', pane: 'p-unknown', program: { name: 'Codex', key: 'codex' } },
      { address: 't-mismatch', status: 'idle', space: 's1', pane: 'p-mismatch', program: { name: 'Codex', key: 'codex' } },
      { address: 't-blocked', status: 'blocked', space: 's1', pane: 'p-blocked', program: { name: 'Codex', key: 'codex' } },
      { address: 't-s2', status: 'idle', space: 's2', pane: 'p-s2', program: { name: 'Codex', key: 'codex' } },
    ],
  };

  for (const addr of ['t-unknown', 't-mismatch', 't-blocked', 't-s2', 't-nonexistent', null]) {
    const { view, cx } = makeView(baseSetup);
    view.annotations = [makeAnn('a1', 'hello'), makeAnn('a2', 'second private')];
    view.selectedAgentAddress = addr;
    view.composerOpen = true;
    view.editingId = 'a1';
    view.composerTarget = view.annotations[0].target;
    view.commentInput.set_value('edited first');
    view.sendSavedComment(cx);

    assert.equal(view.singleSendId, 'a1', `singleSendId set for ${addr}`);
    assert.equal(view.pendingDelivery, null, `must NOT auto-arm pendingDelivery for ${addr}`);
    assert.equal(view.deliveryStatus, null, `must NOT auto-fail deliveryStatus for ${addr}`);
    assert.equal(runtimeState.hcCalls.length, 0);
  }

  // Same-space matching deliverable candidate SHOULD auto-prepare single comment only
  const { view, cx } = makeView(baseSetup);
  view.annotations = [makeAnn('a1', 'hello'), makeAnn('a2', 'second private')];
  view.selectedAgentAddress = 't-match';
  view.composerOpen = true;
  view.editingId = 'a1';
  view.composerTarget = view.annotations[0].target;
  view.commentInput.set_value('only this comment');
  view.sendSavedComment(cx);

  assert.equal(view.singleSendId, 'a1');
  assert.ok(view.pendingDelivery, 'should arm pendingDelivery for valid same-space matching candidate');
  assert.equal(view.pendingDelivery.targetAddress, 't-match');
  assert.match(view.pendingDelivery.promptText, /only this comment/);
  assert.doesNotMatch(view.pendingDelivery.promptText, /second private/);
  assert.equal(runtimeState.hcCalls.length, 0);
});

test('narrow review tab, right-tab-review, deleteAnnotation, and clearAllAnnotations exit singleSendId', () => {
  const { view, cx } = makeView();
  view.annotations = [makeAnn('a1', 'first'), makeAnn('a2', 'second')];
  view.singleSendId = 'a1';
  view.pendingDelivery = { token: 'tok', promptText: 'p', targetAddress: 't1', targetStatus: 'idle' };
  view.deliveryStatus = { ok: true, uncertain: false, singleSend: true, message: '送信完了: t1' };
  view.narrowPanel = 'main';
  view.rightTab = 'annotations';

  const layoutNarrow = computeLayoutMode({ width: 368, height: 700, presentationMode: 'pane', narrowPanel: 'main' });
  const bar = view.renderNarrowBar(themeColors, layoutNarrow, { diff: 2, markdown: 0, total: 2, open: 2 });
  const narrowReviewBtn = findNodeById(bar, 'narrow-tab-review');
  assert.ok(narrowReviewBtn, 'narrow-tab-review should exist');
  getMeta(narrowReviewBtn).onClick({}, cx);

  assert.equal(view.singleSendId, null);
  assert.equal(view.pendingDelivery, null);
  assert.equal(view.deliveryStatus, null);
  assert.equal(view.narrowPanel, 'review');
  assert.equal(view.rightTab, 'review');

  // Clicking right-tab-review even when rightTab is ALREADY 'review' must also clear singleSendId
  view.singleSendId = 'a1';
  view.pendingDelivery = { token: 'tok2', promptText: 'p2', targetAddress: 't1', targetStatus: 'idle' };
  view.deliveryStatus = { ok: true, uncertain: false, singleSend: true, message: '送信完了: t1' };
  const layoutMedium = computeLayoutMode({ width: 900, height: 700, presentationMode: 'pane' });
  const panel = renderRightPanel(view, themeColors, [], { empty: false, count: 1, diffCount: 1, markdownCount: 0, charCount: 10, text: 'x' }, {}, layoutMedium, false);
  const rightReviewBtn = findNodeById(panel, 'right-tab-review');
  assert.ok(rightReviewBtn, 'right-tab-review should exist in non-narrow mode');
  getMeta(rightReviewBtn).onClick({}, cx);

  assert.equal(view.singleSendId, null);
  assert.equal(view.pendingDelivery, null);
  assert.equal(view.deliveryStatus, null);

  // Deleting the targeted comment clears singleSendId; deleting another keeps it; clearAllAnnotations clears it
  view.singleSendId = 'a1';
  view.deleteAnnotation('a2', cx);
  assert.equal(view.singleSendId, 'a1');
  view.deleteAnnotation('a1', cx);
  assert.equal(view.singleSendId, null);

  view.annotations = [makeAnn('a3', 'third')];
  view.singleSendId = 'a3';
  view.clearAllAnnotations(cx);
  assert.equal(view.singleSendId, null);
  assert.equal(view.annotations.length, 0);
});

test('clear-after-send is hidden during and after single-comment delivery, but shown for full-review delivery', async () => {
  const { view, cx } = makeView({
    repoRoot: '/repo-a',
    spaceId: 's1',
    spaces: [{ id: 's1', folder: '/repo-a', active: true }],
    panes: [{ pane: 'p1', tab: 't1', terminal: 't1', cwd: '/repo-a' }],
    agents: [{ address: 't1', status: 'idle', space: 's1', pane: 'p1', program: { name: 'Codex', key: 'codex' } }],
  });
  view.annotations = [makeAnn('a1', 'single target'), makeAnn('a2', 'unsent other')];
  view.selectedAgentAddress = 't1';
  view.rightTab = 'review';
  view.narrowPanel = 'review';

  const layout = computeLayoutMode({ width: 900, height: 700, presentationMode: 'pane' });
  const candidates = listCandidateAgents(runtimeState.agents, {
    activeSpaceId: 's1',
    panes: runtimeState.panes,
    spaces: runtimeState.spaces,
    repoRoot: '/repo-a',
  });

  // 1. Run confirmAgentSend in single-send mode with a mocked in-memory hc response (no real hc)
  view.singleSendId = 'a1';
  view.prepareAgentSend(candidates, view.currentCommentPrompt(), cx);
  assert.ok(view.pendingDelivery);

  const spawnedTasks = [];
  const spawnCx = { ...cx, spawn: (fn) => spawnedTasks.push(fn(spawnCx)) };
  const prevHcImpl = runtimeState.hcImpl;
  try {
    runtimeState.hcImpl = async (args) => {
      runtimeState.hcCalls.push(args);
      return { code: 0, stdout: JSON.stringify({ turn: 3 }), stderr: '' };
    };
    view.confirmAgentSend(spawnCx);
    await Promise.all(spawnedTasks);
  } finally {
    runtimeState.hcImpl = prevHcImpl;
  }

  assert.equal(runtimeState.hcCalls.length, 1);
  assert.equal(view.deliveryStatus?.ok, true);
  assert.equal(view.deliveryStatus?.singleSend, true);

  const reviewTreeSingle = renderRightPanel(view, themeColors, candidates, view.currentCommentPrompt(), {}, layout, false);
  assert.equal(findNodeById(reviewTreeSingle, 'clear-after-send'), null, 'clear-after-send hidden in singleSendId mode');

  // Even if singleSendId is cleared directly while stale singleSend deliveryStatus remains, clear-after-send stays hidden
  view.singleSendId = null;
  const reviewTreeStaleSingleStatus = renderRightPanel(view, themeColors, candidates, view.currentCommentPrompt(), {}, layout, false);
  assert.equal(findNodeById(reviewTreeStaleSingleStatus, 'clear-after-send'), null, 'clear-after-send stays hidden when deliveryStatus.singleSend is true');

  // Full-review send completion DOES show clear-after-send
  view.deliveryStatus = { ok: true, uncertain: false, singleSend: false, message: '送信完了: t1 (turn 4)' };
  const reviewTreeFull = renderRightPanel(view, themeColors, candidates, view.currentCommentPrompt(), {}, layout, false);
  assert.ok(findNodeById(reviewTreeFull, 'clear-after-send'), 'clear-after-send shown after full review send');
});

test('composer action row wraps cleanly without overflow at 260px and 272px inner widths', () => {
  const { view } = makeView();
  view.composerOpen = true;
  view.composerTarget = { kind: 'file-line', file: 'a.js', startLine: 1, endLine: 1 };

  const conservativeWidths = {
    'composer-delete': 48,
    'composer-review-send': 130,
    'composer-cancel': 82,
    'composer-save': 88,
  };

  function simulateWrapRows(buttonIds, maxWidth, gap = 6) {
    const rows = [];
    let current = [];
    let currentWidth = 0;
    for (const id of buttonIds) {
      const w = conservativeWidths[id];
      const nextWidth = current.length === 0 ? w : currentWidth + gap + w;
      if (current.length > 0 && nextWidth > maxWidth) {
        rows.push({ ids: current, width: currentWidth });
        current = [id];
        currentWidth = w;
      } else {
        current.push(id);
        currentWidth = nextWidth;
      }
    }
    if (current.length > 0) rows.push({ ids: current, width: currentWidth });
    return rows;
  }

  for (const editingId of [null, 'a1']) {
    view.editingId = editingId;
    const tree = renderUnifiedComposer(view, themeColors, false);
    const actionsRow = findNodeById(tree, 'composer-actions');
    assert.ok(actionsRow, 'composer-actions row must exist');
    assert.ok(hasCall(actionsRow, 'flex_wrap'), 'composer-actions must use flex_wrap()');
    assert.ok(hasCall(actionsRow, 'justify_end'), 'composer-actions must use justify_end()');
    assert.ok(hasCall(actionsRow, 'w_full'), 'composer-actions must use w_full()');
    assert.ok(hasCall(actionsRow, 'min_w', 0), 'composer-actions must use min_w(0)');
    assert.ok(hasCall(actionsRow, 'gap', 6), 'composer-actions must use gap(6)');

    // Ensure no legacy flex_1() spacer remains in composer-actions
    const actionChildren = getMeta(actionsRow).children;
    const spacer = actionChildren.find((ch) => !getMeta(ch)?.id && hasCall(ch, 'flex_1'));
    assert.equal(spacer, undefined, 'composer-actions must not contain a flex_1 spacer');

    const expectedButtons = editingId
      ? ['composer-delete', 'composer-review-send', 'composer-cancel', 'composer-save']
      : ['composer-review-send', 'composer-cancel', 'composer-save'];

    assert.deepEqual(
      actionChildren.map((ch) => getMeta(ch)?.id),
      expectedButtons
    );

    for (const btn of actionChildren) {
      const btnId = getMeta(btn)?.id;
      assert.ok(hasCall(btn, 'flex_none'), `${btnId} must have flex_none()`);
      assert.ok(hasCall(btn, 'whitespace_nowrap'), `${btnId} must have whitespace_nowrap()`);
      if (btnId === 'composer-delete') {
        assert.ok(hasCall(btn, 'mr_auto'), 'composer-delete must have mr_auto()');
      }
    }

    for (const innerWidth of [260, 272]) {
      const wrapped = simulateWrapRows(expectedButtons, innerWidth, 6);
      for (const row of wrapped) {
        assert.ok(
          row.width <= innerWidth,
          `wrapped row ${row.ids.join('+')} (${row.width}px) exceeds inner width ${innerWidth}px`
        );
      }
    }
  }
});
