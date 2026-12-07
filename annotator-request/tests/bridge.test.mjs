import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const bridgeState = {
  checking: false,
  props: {},
  focused: null,
  spaces: [],
  panes: [],
  overlays: [],
  runs: [],
  writes: [],
  writeImpl: async (filePath, text, expected) => {
    bridgeState.writes.push({ filePath, text, expected });
  },
  readImpl: async () => null,
  execImpl: async () => ({ code: 1, stdout: '', stderr: 'stub exec' }),
};

function resetBridgeState() {
  bridgeState.checking = false;
  bridgeState.props = {};
  bridgeState.focused = null;
  bridgeState.spaces = [];
  bridgeState.panes = [];
  bridgeState.overlays = [];
  bridgeState.runs = [];
  bridgeState.writes = [];
  bridgeState.writeImpl = async (filePath, text, expected) => {
    bridgeState.writes.push({ filePath, text, expected });
  };
  bridgeState.readImpl = async () => null;
  bridgeState.execImpl = async () => ({ code: 1, stdout: '', stderr: 'stub exec' });
}

class StubView {}

function makeNode(tag) {
  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        return () => proxy;
      },
    }
  );
  return proxy;
}

const themeColors = {
  background: '#111111',
  foreground: '#eeeeee',
  muted: '#aaaaaa',
  ansi1: '#ff5555',
};

globalThis.__ANNOTATOR_BRIDGE_TEST_STUBS__ = {
  gpuiKit: {
    View: StubView,
    div: () => makeNode('div'),
  },
  herdr: {
    appHome: () => '/tmp/herdr-bridge-test-home',
    checking: () => bridgeState.checking,
    exec: (cmd, args, opts) => bridgeState.execImpl(cmd, args, opts),
    focused: () => bridgeState.focused,
    openOverlay: (spec) => {
      bridgeState.overlays.push(spec);
      return 'ov-bridge';
    },
    panes: () => bridgeState.panes,
    props: () => bridgeState.props,
    readTextFile: (filePath, opts) => bridgeState.readImpl(filePath, opts),
    run: (cmd, args) => {
      bridgeState.runs.push([cmd, args]);
    },
    spaces: () => bridgeState.spaces,
    theme: () => themeColors,
    writeTextFile: (filePath, text, expected) => bridgeState.writeImpl(filePath, text, expected),
  },
};

const STUB_EXPORTS = {
  'gpui-kit': ['View', 'div'],
  herdr: Object.keys(globalThis.__ANNOTATOR_BRIDGE_TEST_STUBS__.herdr),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUB_EXPORTS) return { shortCircuit: true, url: `stub-bridge:///${specifier}` };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub-bridge:///')) {
      const name = url.slice('stub-bridge:///'.length);
      const key = name === 'gpui-kit' ? 'gpuiKit' : 'herdr';
      const source = STUB_EXPORTS[name]
        .map((sym) => `export const ${sym} = globalThis.__ANNOTATOR_BRIDGE_TEST_STUBS__.${key}.${sym};`)
        .join('\n');
      return { shortCircuit: true, format: 'module', source };
    }
    return nextLoad(url, context);
  },
});

const { default: AnnotatorRequestBridge, findOwnBridgePaneId } = await import('../bridge/main.js');

function makeBridgeCx() {
  const timers = [];
  const tasks = new Set();
  const cx = {
    notify: () => {},
    timer: {
      after: (_ms, fn) => {
        timers.push(fn);
      },
    },
    spawn: (fn) => {
      const p = Promise.resolve()
        .then(() => fn(cx))
        .finally(() => tasks.delete(p));
      tasks.add(p);
    },
  };
  const flush = async () => {
    while (timers.length > 0 || tasks.size > 0) {
      while (timers.length > 0) {
        const fn = timers.shift();
        fn(cx);
      }
      if (tasks.size > 0) {
        await Promise.allSettled([...tasks]);
      }
    }
  };
  return { cx, flush };
}

test('findOwnBridgePaneId returns pane id only when exactly one non-terminal bridge pane exists', () => {
  assert.equal(findOwnBridgePaneId(null), null);
  assert.equal(findOwnBridgePaneId([]), null);
  assert.equal(
    findOwnBridgePaneId([{ pane: 'p-term', tab: 't1', mod: 'annotator-request-bridge', terminal: 'term-1' }]),
    null
  );
  assert.equal(
    findOwnBridgePaneId([
      { pane: 'p1', tab: 't1', terminal: 'term-1' },
      { pane: 'p-bridge-1', tab: 't1', mod: 'annotator-request-bridge', terminal: null },
    ]),
    'p-bridge-1'
  );
  // Multiple bridge panes must return null instead of guessing from focus or tab
  assert.equal(
    findOwnBridgePaneId(
      [
        { pane: 'p-bridge-1', tab: 't1', mod: 'annotator-request-bridge', terminal: null },
        { pane: 'p-bridge-2', tab: 't2', mod: 'annotator-request-bridge', terminal: null },
      ],
      { space: 's1', tab: 't1', pane: 'p-bridge-1' }
    ),
    null
  );
});

test('AnnotatorRequestBridge propagates handoffSpaceId, writes bridgeAckPath, and closes single own pane', async () => {
  resetBridgeState();
  const reqId = 'a'.repeat(48);
  const req = {
    id: reqId,
    repoRoot: '/repo-a',
    surface: 'diff',
    file: null,
    presentation: 'popup',
    ackPath: '/tmp/s1/ack.json',
    bridgeAckPath: '/tmp/s1/bridge-ack.json',
    resultPath: '/tmp/s1/result.json',
  };
  bridgeState.props = req;
  bridgeState.spaces = [{ id: 's1', active: true, machine: null }];
  bridgeState.focused = { space: 's1', tab: 't1', pane: 'p-bridge-1' };
  bridgeState.panes = [
    { pane: 'p-term', tab: 't1', terminal: 'term-1' },
    { pane: 'p-bridge-1', tab: 't1', mod: 'annotator-request-bridge', terminal: null },
  ];

  const { cx, flush } = makeBridgeCx();
  const view = new AnnotatorRequestBridge();
  view.init(req, cx);
  await flush();

  assert.equal(bridgeState.overlays.length, 1);
  assert.equal(bridgeState.overlays[0].props.handoffSpaceId, 's1');
  assert.equal(bridgeState.writes.length, 1);
  assert.equal(bridgeState.writes[0].filePath, req.bridgeAckPath);
  assert.equal(bridgeState.writes[0].expected, null);
  assert.deepEqual(JSON.parse(bridgeState.writes[0].text), {
    version: 1,
    requestId: reqId,
    outcome: 'launched',
    mode: 'popup',
  });
  assert.deepEqual(bridgeState.runs, [['pane.close', { pane: 'p-bridge-1' }]]);
});

test('AnnotatorRequestBridge rejects remote Space and closes single own pane', async () => {
  resetBridgeState();
  const reqId = 'b'.repeat(48);
  const req = {
    id: reqId,
    repoRoot: '/repo-a',
    surface: 'diff',
    file: null,
    presentation: 'popup',
    ackPath: '/tmp/s-rem/ack.json',
    bridgeAckPath: '/tmp/s-rem/bridge-ack.json',
    resultPath: '/tmp/s-rem/result.json',
  };
  bridgeState.props = req;
  bridgeState.spaces = [{ id: 's-rem', active: true, machine: 'vps' }];
  bridgeState.focused = { space: 's-rem', tab: 't1', pane: 'p-bridge-rem' };
  bridgeState.panes = [{ pane: 'p-bridge-rem', tab: 't1', mod: 'annotator-request-bridge', terminal: null }];

  const { cx, flush } = makeBridgeCx();
  const view = new AnnotatorRequestBridge();
  view.init(req, cx);
  await flush();

  assert.equal(bridgeState.overlays.length, 0);
  assert.equal(bridgeState.writes.length, 1);
  assert.equal(bridgeState.writes[0].filePath, req.resultPath);
  assert.equal(JSON.parse(bridgeState.writes[0].text).outcome, 'rejected');
  assert.deepEqual(bridgeState.runs, [['pane.close', { pane: 'p-bridge-rem' }]]);
});

test('AnnotatorRequestBridge never closes any pane when multiple bridge panes exist concurrently', async () => {
  resetBridgeState();
  const reqId = 'c'.repeat(48);
  const req = {
    id: reqId,
    repoRoot: '/repo-a',
    surface: 'diff',
    file: null,
    presentation: 'popup',
    ackPath: '/tmp/s-multi/ack.json',
    bridgeAckPath: '/tmp/s-multi/bridge-ack.json',
    resultPath: '/tmp/s-multi/result.json',
  };
  bridgeState.props = req;
  bridgeState.spaces = [{ id: 's1', active: true, machine: null }];
  bridgeState.focused = { space: 's1', tab: 't1', pane: 'p-bridge-self' };
  bridgeState.panes = [
    { pane: 'p-bridge-self', tab: 't1', mod: 'annotator-request-bridge', terminal: null },
    { pane: 'p-bridge-other', tab: 't2', mod: 'annotator-request-bridge', terminal: null },
  ];
  // Even if CLI closes our own pane mid-write leaving only p-bridge-other, closeSelf() must not touch p-bridge-other
  bridgeState.writeImpl = async (filePath, text, expected) => {
    bridgeState.writes.push({ filePath, text, expected });
    bridgeState.panes = [{ pane: 'p-bridge-other', tab: 't2', mod: 'annotator-request-bridge', terminal: null }];
  };

  const { cx, flush } = makeBridgeCx();
  const view = new AnnotatorRequestBridge();
  view.init(req, cx);
  await flush();

  assert.equal(bridgeState.overlays.length, 1);
  assert.equal(bridgeState.overlays[0].props.handoffSpaceId, 's1');
  assert.equal(bridgeState.writes.length, 1);
  assert.equal(bridgeState.writes[0].filePath, req.bridgeAckPath);
  assert.equal(bridgeState.runs.length, 0);
});
