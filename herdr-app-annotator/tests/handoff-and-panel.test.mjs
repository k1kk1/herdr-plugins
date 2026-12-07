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
  sharedMap: new Map(),
  writes: [],
  writeImpl: async (filePath, text, expected) => {
    runtimeState.writes.push({ filePath, text, expected });
  },
  readImpl: async () => null,
  execImpl: async () => ({ code: 1, stdout: '', stderr: 'stub exec' }),
  pendingCommands: [],
  commandWaiters: [],
};

function resetRuntime() {
  runtimeState.checking = true;
  runtimeState.agents = [];
  runtimeState.panes = [];
  runtimeState.spaces = [];
  runtimeState.focused = null;
  runtimeState.props = {};
  runtimeState.sharedMap = new Map();
  runtimeState.writes = [];
  runtimeState.writeImpl = async (filePath, text, expected) => {
    runtimeState.writes.push({ filePath, text, expected });
  };
  runtimeState.readImpl = async () => null;
  runtimeState.execImpl = async () => ({ code: 1, stdout: '', stderr: 'stub exec' });
  runtimeState.pendingCommands = [];
  runtimeState.commandWaiters = [];
}

function pushCommand(cmd) {
  if (runtimeState.commandWaiters.length > 0) {
    const resolve = runtimeState.commandWaiters.shift();
    resolve(cmd);
  } else {
    runtimeState.pendingCommands.push(cmd);
  }
}

const NODE_META = Symbol('nodeMeta');

function makeNode(tag, initialProps = {}) {
  const meta = { tag, id: initialProps.id ?? null, children: [], onClick: null };
  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === NODE_META) return meta;
        if (prop === 'then') return undefined;
        return (...args) => {
          if (prop === 'id') meta.id = args[0];
          else if (prop === 'on_click') meta.onClick = args[0];
          else if (prop === 'when') {
            const [cond, fn] = args;
            if (cond && typeof fn === 'function') fn(proxy);
          } else if (prop === 'child') {
            const [child] = args;
            if (child !== null && child !== undefined && child !== false) meta.children.push(child);
          } else if (prop === 'children') {
            const [items] = args;
            if (Array.isArray(items)) {
              for (const item of items) {
                if (item !== null && item !== undefined && item !== false) meta.children.push(item);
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

function findNodeById(root, id) {
  const meta = root?.[NODE_META];
  if (!meta) return null;
  if (meta.id === id) return root;
  for (const child of meta.children) {
    const found = findNodeById(child, id);
    if (found) return found;
  }
  return null;
}

function makeTextInputState(opts = {}) {
  let val = String(opts.value ?? '');
  return {
    value: () => val,
    set_value: (next) => { val = String(next ?? ''); },
    set_text: (next) => { val = String(next ?? ''); },
    focus: () => {},
    blur: () => {},
    release: () => {},
    on: () => {},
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

globalThis.__ANNOTATOR_HANDOFF_TEST_STUBS__ = {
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
    v_virtual_list: (id, count) => makeNode('v_virtual_list', { id, count }),
  },
  herdr: {
    agents: () => runtimeState.agents,
    appHome: () => '/tmp/herdr-annotator-handoff-test-home',
    checking: () => runtimeState.checking,
    closeOverlay: () => {},
    exec: (cmd, args, opts) => runtimeState.execImpl(cmd, args, opts),
    focused: () => runtimeState.focused,
    hc: async () => ({ code: 1, stdout: '', stderr: 'no hc in test' }),
    nextCommand: () => {
      if (runtimeState.pendingCommands.length > 0) {
        return Promise.resolve(runtimeState.pendingCommands.shift());
      }
      return new Promise((resolve) => runtimeState.commandWaiters.push(resolve));
    },
    notify: () => {},
    openOverlay: () => {},
    panes: () => runtimeState.panes,
    pickFiles: async () => [],
    props: () => runtimeState.props,
    readTextFile: (filePath, opts) => runtimeState.readImpl(filePath, opts),
    run: () => {},
    setShared: (k, v) => { runtimeState.sharedMap.set(k, v); },
    settings: () => runtimeState.settings,
    shared: (k) => runtimeState.sharedMap.get(k),
    spaces: () => runtimeState.spaces,
    theme: () => themeColors,
    watchFolder: () => ({ cancel: () => {} }),
    window: () => runtimeState.window,
    writeTextFile: (filePath, text, expected) => runtimeState.writeImpl(filePath, text, expected),
  },
};

const STUB_EXPORTS = {
  'gpui-kit': ['View', 'div'],
  'gpui-base': [
    'Editor', 'EditorState', 'ScrollHandle', 'Scrollbar', 'TextView',
    'Textarea', 'TextareaState', 'VirtualListScrollHandle', 'h_flex', 'v_flex', 'v_virtual_list',
  ],
  herdr: Object.keys(globalThis.__ANNOTATOR_HANDOFF_TEST_STUBS__.herdr),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUB_EXPORTS) return { shortCircuit: true, url: `stub-handoff:///${specifier}` };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub-handoff:///')) {
      const name = url.slice('stub-handoff:///'.length);
      const key = name === 'gpui-kit' ? 'gpuiKit' : name === 'gpui-base' ? 'gpuiBase' : 'herdr';
      const source = STUB_EXPORTS[name]
        .map((sym) => `export const ${sym} = globalThis.__ANNOTATOR_HANDOFF_TEST_STUBS__.${key}.${sym};`)
        .join('\n');
      return { shortCircuit: true, format: 'module', source };
    }
    return nextLoad(url, context);
  },
});

const { default: HerdrAnnotator } = await import('../main.js');
const { renderRightPanel } = await import('../ui-sidebar.js');
const { computeLayoutMode } = await import('../workspace-state.js');

function makeSpawnTracker() {
  const active = new Set();
  const cx = {
    focus_handle: () => ({ focus: () => {} }),
    notify: () => {},
    spawn: (fn) => {
      const p = Promise.resolve()
        .then(() => fn(cx))
        .finally(() => active.delete(p));
      active.add(p);
    },
    timer: { after: () => {}, every: () => {} },
    write_to_clipboard: () => {},
    read_from_clipboard: () => '',
    stop_propagation: () => {},
  };
  const drain = async (exclude = new Set()) => {
    for (let i = 0; i < 20; i++) {
      const list = [...active].filter((p) => !exclude.has(p));
      if (list.length === 0) break;
      await Promise.allSettled(list);
    }
  };
  return { cx, active, drain };
}

function makeFakeGitExec(repos) {
  return async (cmd, args = [], opts = {}) => {
    if (cmd !== 'git') return { code: 1, stdout: '', stderr: 'not git' };
    const repo = repos[opts.cwd];
    if (!repo) return { code: 128, stdout: '', stderr: 'not a git repo' };
    if (args.includes('rev-parse') && args.includes('--show-toplevel')) {
      return { code: 0, stdout: `${repo.root}\n`, stderr: '' };
    }
    if (args.includes('--abbrev-ref')) return { code: 0, stdout: 'main\n', stderr: '' };
    if (args.includes('--verify') && args.includes('HEAD')) return { code: 0, stdout: 'deadbeef\n', stderr: '' };
    if (args.includes('status')) return { code: 0, stdout: repo.statusPorcelain ?? '', stderr: '' };
    if (args.includes('ls-files')) return { code: 0, stdout: repo.mdFiles.join('\0'), stderr: '' };
    if (args.includes('diff')) {
      if (args.includes('--numstat')) return { code: 0, stdout: repo.numstat ?? '', stderr: '' };
      if (args.includes('--name-status')) return { code: 0, stdout: repo.nameStatus ?? '', stderr: '' };
      return { code: 0, stdout: repo.diff ?? '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
}

test('submitExplicitHandoff writes result.json directly, guards double-write and checking(), and retries after error', async () => {
  resetRuntime();
  const reqId = 'a'.repeat(48);
  const resultPath = '/tmp/handoff-direct-1/result.json';
  runtimeState.spaces = [{ id: 's1', folder: '/repo-a', active: true, machine: null }];
  runtimeState.panes = [{ pane: 'p1', tab: 't1', terminal: 't1', cwd: '/repo-a' }];
  runtimeState.focused = { space: 's1', tab: 't1', pane: 'p1' };

  const { cx, drain } = makeSpawnTracker();
  const view = new HerdrAnnotator();
  view.init({}, cx);
  runtimeState.checking = false;

  view.initialProps = {
    cwd: '/repo-a',
    repoRoot: '/repo-a',
    surface: 'markdown',
    file: '/repo-a/plan.md',
    handoffResultPath: resultPath,
    handoffRequest: { id: reqId, repoRoot: '/repo-a', surface: 'markdown', file: '/repo-a/plan.md' },
  };
  view.handoffResultPath = resultPath;
  view.handoffSpaceId = 's1';
  view.surface = 'markdown';
  view.repo = { root: '/repo-a', repoName: 'repo-a', branch: 'main', isGitRepo: true, scope: 'head', error: null, files: [] };
  view.context = {
    locKey: JSON.stringify(['/repo-a', null]),
    scopeKey: `${JSON.stringify(['/repo-a', null])}|head`,
    on: null,
    cwd: '/repo-a',
    dirtyAt: 0,
    loadedAt: Date.now(),
  };
  view.lastKnownLocation = { cwd: '/repo-a', on: null, spaceId: 's1', tabId: 't1', sourceKind: 'props' };
  view.mdLoading = false;
  view.mdLoadError = null;
  view.mdIsSample = false;
  view.mdDoc = { blocks: [] };
  view.mdMachine = null;
  view.mdFilePath = '/repo-a/plan.md';
  view.annotations = [
    createAnnotation({
      id: 'ann-1',
      repoRoot: '/repo-a',
      body: 'please revise',
      target: { kind: 'file-line', file: 'plan.md', startLine: 1, endLine: 1 },
    }),
  ];

  // btn-explicit-handoff must render when handoffResultPath is set (even without onHandoff/handoffSharedKey)
  view.rightTab = 'review';
  const layout = computeLayoutMode({ width: 960, height: 700, presentationMode: 'pane' });
  const panelTree = renderRightPanel(view, themeColors, [], { empty: false, count: 1, diffCount: 0, markdownCount: 1, charCount: 12, text: 'review' }, {}, layout, false);
  const handoffBtn = findNodeById(panelTree, 'btn-explicit-handoff');
  assert.ok(handoffBtn, 'btn-explicit-handoff should render when handoffResultPath is configured');

  // 1. First write fails -> allows retry, does not set handoffWrittenKey
  runtimeState.writeImpl = async () => { throw Error('disk full'); };
  handoffBtn && view.submitExplicitHandoff(cx);
  await drain();
  assert.equal(view.deliveryStatus?.ok, false);
  assert.match(view.deliveryStatus?.message ?? '', /disk full/);
  assert.equal(view.handoffWrittenKey, null);
  assert.equal(view.handoffWriting, false);

  // 2. Retry succeeds -> writes exact envelope with expected === null
  runtimeState.writeImpl = async (filePath, text, expected) => {
    runtimeState.writes.push({ filePath, text, expected });
  };
  view.submitExplicitHandoff(cx);
  await drain();
  assert.equal(runtimeState.writes.length, 1);
  assert.equal(runtimeState.writes[0].filePath, resultPath);
  assert.equal(runtimeState.writes[0].expected, null);
  const envelope = JSON.parse(runtimeState.writes[0].text);
  assert.equal(envelope.version, 1);
  assert.equal(envelope.requestId, reqId);
  assert.equal(envelope.outcome, 'reviewed');
  assert.equal(envelope.bundle.reviewEvidence.spaceId, 's1');
  assert.equal(envelope.bundle.reviewEvidence.file, '/repo-a/plan.md');
  assert.equal(view.deliveryStatus?.ok, true);

  // 3. Second click after success is ignored by double-write guard
  view.submitExplicitHandoff(cx);
  await drain();
  assert.equal(runtimeState.writes.length, 1);
  assert.equal(view.deliveryStatus?.ok, true);

  // 4. checking() === true never writes
  runtimeState.checking = true;
  view.handoffWrittenKey = null;
  view.submitExplicitHandoff(cx);
  await drain();
  assert.equal(runtimeState.writes.length, 1);
  assert.equal(view.deliveryStatus?.ok, false);
});

test('submitExplicitHandoff rejects when active local Space differs from handoffSpaceId and keeps legacy shared/onHandoff compatibility', async () => {
  resetRuntime();
  const reqId = 'b'.repeat(48);
  runtimeState.spaces = [
    { id: 's1', folder: '/repo-a', active: false, machine: null },
    { id: 's2', folder: '/repo-a', active: true, machine: null },
  ];
  runtimeState.panes = [{ pane: 'p2', tab: 't2', terminal: 't2', cwd: '/repo-a' }];
  runtimeState.focused = { space: 's2', tab: 't2', pane: 'p2' };

  const { cx, drain } = makeSpawnTracker();
  const view = new HerdrAnnotator();
  view.init({}, cx);
  runtimeState.checking = false;

  view.initialProps = {
    cwd: '/repo-a',
    repoRoot: '/repo-a',
    surface: 'diff',
    handoffResultPath: '/tmp/handoff-space-mismatch/result.json',
    handoffRequest: { id: reqId, repoRoot: '/repo-a', surface: 'diff', file: null },
  };
  view.handoffResultPath = '/tmp/handoff-space-mismatch/result.json';
  view.handoffSpaceId = 's1';
  view.surface = 'diff';
  view.files = [];
  view.selectedFile = null;
  view.diffLoadedKey = null;
  view.repo = { root: '/repo-a', repoName: 'repo-a', branch: 'main', isGitRepo: true, scope: 'head', error: null, files: [] };
  view.context = {
    locKey: JSON.stringify(['/repo-a', null]),
    scopeKey: `${JSON.stringify(['/repo-a', null])}|head`,
    on: null,
    cwd: '/repo-a',
    dirtyAt: 0,
    loadedAt: Date.now(),
  };
  view.lastKnownLocation = { cwd: '/repo-a', on: null, spaceId: 's2', tabId: 't2', sourceKind: 'props' };

  view.submitExplicitHandoff(cx);
  await drain();
  assert.equal(runtimeState.writes.length, 0);
  assert.equal(view.deliveryStatus?.ok, false);
  assert.match(view.deliveryStatus?.message ?? '', /Space/);

  // Legacy onHandoff + handoffSharedKey without handoffResultPath
  let callbackPayload = null;
  view.handoffResultPath = null;
  view.handoffSpaceId = null;
  view.initialProps = { cwd: '/repo-a', repoRoot: '/repo-a', surface: 'diff' };
  view.onHandoff = (payload) => { callbackPayload = payload; };
  view.handoffSharedKey = 'legacy-key';
  view.submitExplicitHandoff(cx);
  assert.ok(callbackPayload);
  assert.equal(view.deliveryStatus?.ok, true);
  assert.equal(runtimeState.writes.length, 0);

  view.onHandoff = null;
  view.submitExplicitHandoff(cx);
  assert.equal(view.deliveryStatus?.ok, true);
  assert.equal(runtimeState.sharedMap.get('legacy-key')?.kind, 'herdr.annotator.review_bundle');
});

test('non-panel instances do not consume herdr-annotator.pending-request', async () => {
  resetRuntime();
  runtimeState.checking = false;
  runtimeState.spaces = [{ id: 's1', folder: '/repo-a', active: true, machine: null }];
  runtimeState.focused = { space: 's1', tab: 't1', pane: 'p1' };
  runtimeState.execImpl = makeFakeGitExec({
    '/repo-a': { root: '/repo-a', mdFiles: ['plan.md'] },
  });

  const pending = {
    id: 'c'.repeat(48),
    targetPresentation: 'panel',
    props: {
      cwd: '/repo-a',
      repoRoot: '/repo-a',
      surface: 'markdown',
      file: '/repo-a/plan.md',
      handoffResultPath: '/tmp/panel-ignore/result.json',
      handoffRequest: { id: 'c'.repeat(48), repoRoot: '/repo-a', surface: 'markdown', file: '/repo-a/plan.md' },
    },
  };
  runtimeState.sharedMap.set('herdr-annotator.pending-request', pending);

  // Popup instance
  runtimeState.props = { overlay: 'ov-1' };
  const popupTracker = makeSpawnTracker();
  const popupLoopStart = new Set(popupTracker.active);
  const popupView = new HerdrAnnotator();
  popupView.init({ overlay: 'ov-1' }, popupTracker.cx);
  const loopTasks = [...popupTracker.active].filter((p) => !popupLoopStart.has(p)).slice(0, 1);
  pushCommand('apply-request');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(runtimeState.sharedMap.get('herdr-annotator.pending-request'), pending);

  // Non-bare split pane instance
  runtimeState.props = { surface: 'diff' };
  const paneTracker = makeSpawnTracker();
  const paneView = new HerdrAnnotator();
  paneView.init({ surface: 'diff' }, paneTracker.cx);
  pushCommand('apply-request');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(runtimeState.sharedMap.get('herdr-annotator.pending-request'), pending);
  assert.equal(loopTasks.length, 1);
});

test('bare panel copy applies pending request on init() and on apply-request across Diff and Markdown switches', async () => {
  resetRuntime();
  runtimeState.checking = false;
  runtimeState.spaces = [{ id: 's1', folder: '/repo-a', active: true, machine: null }];
  runtimeState.panes = [{ pane: 'p1', tab: 't1', terminal: 't1', cwd: '/repo-a' }];
  runtimeState.focused = { space: 's1', tab: 't1', pane: 'p1' };
  runtimeState.readImpl = async (filePath) => {
    if (filePath === '/repo-a/plan.md') return '# Plan A\n\nInitial plan.';
    if (filePath === '/repo-a/docs/spec.md') return '# Spec A\n\nSwitched from diff.';
    return null;
  };
  runtimeState.execImpl = makeFakeGitExec({
    '/repo-a': {
      root: '/repo-a',
      mdFiles: ['plan.md', 'docs/spec.md'],
      statusPorcelain: ' M a.js\0',
      numstat: '1\t0\ta.js\0',
      nameStatus: 'M\ta.js\0',
      diff: 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-old\n+new\n',
    },
    '/repo-b': {
      root: '/repo-b',
      mdFiles: [],
      statusPorcelain: ' M b.js\0',
      numstat: '1\t1\tb.js\0',
      nameStatus: 'M\tb.js\0',
      diff: 'diff --git a/b.js b/b.js\n--- a/b.js\n+++ b/b.js\n@@ -1 +1 @@\n-b1\n+b2\n',
    },
  });

  const req1 = 'd'.repeat(48);
  runtimeState.props = { bare: true };
  runtimeState.sharedMap.set('herdr-annotator.pending-request', {
    id: req1,
    targetPresentation: 'panel',
    props: {
      cwd: '/repo-a',
      repoRoot: '/repo-a',
      surface: 'markdown',
      file: '/repo-a/plan.md',
      handoffResultPath: '/tmp/panel-r1/result.json',
      handoffRequest: { id: req1, repoRoot: '/repo-a', surface: 'markdown', file: '/repo-a/plan.md' },
    },
  });

  const tracker = makeSpawnTracker();
  const view = new HerdrAnnotator();
  view.init({ bare: true }, tracker.cx);
  // First spawned task in init() is the infinite nextCommand() loop; exclude it when draining.
  const commandLoopPromise = [...tracker.active][0];
  await tracker.drain(new Set([commandLoopPromise]));

  assert.equal(runtimeState.sharedMap.get('herdr-annotator.pending-request'), null);
  assert.equal(view.surface, 'markdown');
  assert.equal(view.mdIsSample, false);
  assert.equal(view.mdFilePath, '/repo-a/plan.md');
  assert.equal(view.handoffSpaceId, 's1');
  assert.equal(view.handoffResultPath, '/tmp/panel-r1/result.json');

  view.submitExplicitHandoff(tracker.cx);
  await tracker.drain(new Set([commandLoopPromise]));
  assert.equal(runtimeState.writes.length, 1);
  assert.equal(JSON.parse(runtimeState.writes[0].text).requestId, req1);

  // Switch via apply-request to Diff on /repo-b (stale file must be cleared)
  const req2 = 'e'.repeat(48);
  runtimeState.sharedMap.set('herdr-annotator.pending-request', {
    id: req2,
    targetPresentation: 'panel',
    props: {
      cwd: '/repo-b',
      repoRoot: '/repo-b',
      surface: 'diff',
      handoffResultPath: '/tmp/panel-r2/result.json',
      handoffRequest: { id: req2, repoRoot: '/repo-b', surface: 'diff', file: null },
    },
  });
  pushCommand('apply-request');
  await new Promise((r) => setTimeout(r, 10));
  await tracker.drain(new Set([commandLoopPromise]));

  assert.equal(runtimeState.sharedMap.get('herdr-annotator.pending-request'), null);
  assert.equal(view.surface, 'diff');
  assert.equal(view.initialProps.file, null);
  assert.equal(view.repo?.root, '/repo-b');
  assert.equal(view.selectedFile, 'b.js');
  assert.equal(view.handoffWrittenKey, null);

  view.submitExplicitHandoff(tracker.cx);
  await tracker.drain(new Set([commandLoopPromise]));
  assert.equal(runtimeState.writes.length, 2);
  const env2 = JSON.parse(runtimeState.writes[1].text);
  assert.equal(env2.requestId, req2);
  assert.equal(env2.bundle.reviewEvidence.surface, 'diff');
  assert.equal(env2.bundle.reviewEvidence.repoRoot, '/repo-b');

  // Switch back via apply-request to Markdown /repo-a/docs/spec.md across repo change
  const req3 = 'f'.repeat(48);
  runtimeState.sharedMap.set('herdr-annotator.pending-request', {
    id: req3,
    targetPresentation: 'panel',
    props: {
      cwd: '/repo-a',
      repoRoot: '/repo-a',
      surface: 'markdown',
      file: '/repo-a/docs/spec.md',
      handoffResultPath: '/tmp/panel-r3/result.json',
      handoffRequest: { id: req3, repoRoot: '/repo-a', surface: 'markdown', file: '/repo-a/docs/spec.md' },
    },
  });
  pushCommand('apply-request');
  await new Promise((r) => setTimeout(r, 10));
  await tracker.drain(new Set([commandLoopPromise]));

  assert.equal(view.surface, 'markdown');
  assert.equal(view.mdLoading, false);
  assert.equal(view.mdIsSample, false);
  assert.equal(view.mdFilePath, '/repo-a/docs/spec.md');
  assert.match(view.mdDoc?.source ?? '', /Switched from diff/);

  view.submitExplicitHandoff(tracker.cx);
  await tracker.drain(new Set([commandLoopPromise]));
  assert.equal(runtimeState.writes.length, 3);
  const env3 = JSON.parse(runtimeState.writes[2].text);
  assert.equal(env3.requestId, req3);
  assert.equal(env3.bundle.reviewEvidence.file, '/repo-a/docs/spec.md');
});

test('remote launch immediately rejects to handoffResultPath and refuses subsequent local Space switch', async () => {
  resetRuntime();
  runtimeState.checking = false;
  const reqId = '1'.repeat(48);
  const resultPath = '/tmp/handoff-remote-launch/result.json';
  runtimeState.spaces = [
    { id: 's-remote', folder: '/repo-a', active: true, machine: 'vps' },
    { id: 's-local', folder: '/repo-a', active: false, machine: null },
  ];
  runtimeState.panes = [{ pane: 'p-rem', tab: 't-rem', terminal: 't-rem', cwd: '/repo-a', on: 'vps' }];
  runtimeState.focused = { space: 's-remote', tab: 't-rem', pane: 'p-rem' };
  runtimeState.execImpl = makeFakeGitExec({
    '/repo-a': { root: '/repo-a', mdFiles: ['plan.md'] },
  });
  runtimeState.props = {
    cwd: '/repo-a',
    repoRoot: '/repo-a',
    surface: 'diff',
    handoffResultPath: resultPath,
    handoffRequest: { id: reqId, repoRoot: '/repo-a', surface: 'diff', file: null },
  };

  const tracker = makeSpawnTracker();
  const view = new HerdrAnnotator();
  view.init(runtimeState.props, tracker.cx);
  const commandLoopPromise = [...tracker.active][0];
  await tracker.drain(new Set([commandLoopPromise]));

  assert.equal(view.handoffSpaceId, null);
  assert.equal(view.handoffWrittenKey, null);
  assert.equal(view.deliveryStatus?.ok, false);
  assert.match(view.deliveryStatus?.message ?? '', /ローカル Space/);
  assert.equal(runtimeState.writes.length, 1);
  assert.equal(runtimeState.writes[0].filePath, resultPath);
  assert.equal(runtimeState.writes[0].expected, null);
  assert.deepEqual(JSON.parse(runtimeState.writes[0].text), {
    version: 1,
    requestId: reqId,
    outcome: 'rejected',
    error: 'ローカル Space を選択してください',
  });

  // Switching to a local Space afterwards must still fail buildExplicitHandoff & submitExplicitHandoff
  runtimeState.spaces = [
    { id: 's-remote', folder: '/repo-a', active: false, machine: 'vps' },
    { id: 's-local', folder: '/repo-a', active: true, machine: null },
  ];
  runtimeState.panes = [{ pane: 'p-loc', tab: 't-loc', terminal: 't-loc', cwd: '/repo-a' }];
  runtimeState.focused = { space: 's-local', tab: 't-loc', pane: 'p-loc' };
  view.repo = { root: '/repo-a', repoName: 'repo-a', branch: 'main', isGitRepo: true, scope: 'head', error: null, files: [] };
  view.context = {
    locKey: JSON.stringify(['/repo-a', null]),
    scopeKey: `${JSON.stringify(['/repo-a', null])}|head`,
    on: null,
    cwd: '/repo-a',
    dirtyAt: 0,
    loadedAt: Date.now(),
  };
  view.lastKnownLocation = { cwd: '/repo-a', on: null, spaceId: 's-local', tabId: 't-loc', sourceKind: 'props' };
  view.files = [];
  view.selectedFile = null;
  view.loading = false;
  view.error = null;
  view.diffLoading = false;
  view.diffError = null;

  assert.throws(() => view.buildExplicitHandoff(), /Space/);
  view.submitExplicitHandoff(tracker.cx);
  await tracker.drain(new Set([commandLoopPromise]));
  assert.equal(runtimeState.writes.length, 1);
  assert.equal(view.deliveryStatus?.ok, false);
  assert.match(view.deliveryStatus?.message ?? '', /Space/);
});

test('propagated handoffSpaceId overrides current focused Space for popup and panel pending-request', async () => {
  resetRuntime();
  runtimeState.checking = false;
  runtimeState.spaces = [
    { id: 's1', folder: '/repo-a', active: false, machine: null },
    { id: 's2', folder: '/repo-a', active: true, machine: null },
  ];
  runtimeState.panes = [{ pane: 'p2', tab: 't2', terminal: 't2', cwd: '/repo-a' }];
  runtimeState.focused = { space: 's2', tab: 't2', pane: 'p2' };
  runtimeState.execImpl = makeFakeGitExec({
    '/repo-a': { root: '/repo-a', mdFiles: [] },
  });

  // 1. Popup launched with handoffSpaceId='s1' while focus already moved to 's2'
  const reqPop = '2'.repeat(48);
  runtimeState.props = {
    overlay: 'ov-space',
    cwd: '/repo-a',
    repoRoot: '/repo-a',
    surface: 'diff',
    handoffSpaceId: 's1',
    handoffResultPath: '/tmp/handoff-prop-space/result.json',
    handoffRequest: { id: reqPop, repoRoot: '/repo-a', surface: 'diff', file: null },
  };
  const popTracker = makeSpawnTracker();
  const popView = new HerdrAnnotator();
  popView.init(runtimeState.props, popTracker.cx);
  const popCmdLoop = [...popTracker.active][0];
  await popTracker.drain(new Set([popCmdLoop]));

  assert.equal(popView.handoffSpaceId, 's1');
  assert.throws(() => popView.buildExplicitHandoff(), /Space/);
  popView.submitExplicitHandoff(popTracker.cx);
  await popTracker.drain(new Set([popCmdLoop]));
  assert.equal(runtimeState.writes.length, 0);
  assert.equal(popView.deliveryStatus?.ok, false);
  assert.match(popView.deliveryStatus?.message ?? '', /Space/);

  // 2. Panel pending-request with handoffSpaceId='s1' while focus already moved to 's2'
  const reqPanel = '3'.repeat(48);
  runtimeState.props = { bare: true };
  runtimeState.sharedMap.set('herdr-annotator.pending-request', {
    id: reqPanel,
    targetPresentation: 'panel',
    handoffSpaceId: 's1',
    props: {
      cwd: '/repo-a',
      repoRoot: '/repo-a',
      surface: 'diff',
      handoffSpaceId: 's1',
      handoffResultPath: '/tmp/handoff-panel-space/result.json',
      handoffRequest: { id: reqPanel, repoRoot: '/repo-a', surface: 'diff', file: null },
    },
  });
  const panelTracker = makeSpawnTracker();
  const panelView = new HerdrAnnotator();
  panelView.init({ bare: true }, panelTracker.cx);
  const panelCmdLoop = [...panelTracker.active][0];
  await panelTracker.drain(new Set([panelCmdLoop]));

  assert.equal(panelView.handoffSpaceId, 's1');
  assert.throws(() => panelView.buildExplicitHandoff(), /Space/);
  panelView.submitExplicitHandoff(panelTracker.cx);
  await panelTracker.drain(new Set([panelCmdLoop]));
  assert.equal(runtimeState.writes.length, 0);
  assert.equal(panelView.deliveryStatus?.ok, false);
  assert.match(panelView.deliveryStatus?.message ?? '', /Space/);
});
