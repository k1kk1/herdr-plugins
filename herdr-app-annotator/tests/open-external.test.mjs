import { test } from 'node:test';
import { deepStrictEqual, strictEqual, rejects } from 'node:assert';
import { registerHooks } from 'node:module';
import {
  HERDR_STRIP_ENV_VARS,
  buildEnvStrippedCommand,
  classifyExecFailure,
  resolveAnnotatorOpenTarget as resolve,
  openAnnotatorTargetInVsCode as vscode,
  revealAnnotatorTargetInFinder as finder,
} from '../open-external.js';

const runtimeState = {
  checking: true,
  agents: [],
  panes: [],
  spaces: [],
  focused: null,
  props: {},
  settings: { font_size: 13, font_family: 'JetBrains Mono', zoom: 1 },
  window: { visible: true, platform: 'macos' },
  execImpl: async () => ({ code: 1, stdout: '', stderr: 'stub exec' }),
  notifications: [],
};

const NODE_META = Symbol('nodeMeta');

function makeNode(tag, initialProps = {}) {
  const meta = {
    tag,
    id: initialProps.id ?? null,
    calls: [],
    children: [],
    onClick: null,
    onMouseDown: null,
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
          } else if (prop === 'on_mouse_down') {
            meta.onMouseDown = { button: args[0], handler: args[1] };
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

globalThis.__ANNOTATOR_OPEN_EXT_STUBS__ = {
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
    appHome: () => '/tmp/herdr-annotator-open-ext-test-home',
    checking: () => runtimeState.checking,
    closeOverlay: () => {},
    exec: (cmd, args, opts) => runtimeState.execImpl(cmd, args, opts),
    focused: () => runtimeState.focused,
    hc: async () => ({ code: 1, stdout: '', stderr: 'no hc in test' }),
    nextCommand: async () => new Promise(() => {}),
    notify: (payload) => { runtimeState.notifications.push(payload); },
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
    watchFolder: () => ({ cancel: () => {} }),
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
  herdr: Object.keys(globalThis.__ANNOTATOR_OPEN_EXT_STUBS__.herdr),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUB_EXPORTS) {
      return { shortCircuit: true, url: `stub-open-ext:///${specifier}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub-open-ext:///')) {
      const name = url.slice('stub-open-ext:///'.length);
      const key = name === 'gpui-kit' ? 'gpuiKit' : name === 'gpui-base' ? 'gpuiBase' : 'herdr';
      const source = STUB_EXPORTS[name]
        .map((sym) => `export const ${sym} = globalThis.__ANNOTATOR_OPEN_EXT_STUBS__.${key}.${sym};`)
        .join('\n');
      return { shortCircuit: true, format: 'module', source };
    }
    return nextLoad(url, context);
  },
});

const { default: HerdrAnnotator } = await import('../main.js');
const { renderDiffCenter } = await import('../ui-diff.js');
const { computeLayoutMode } = await import('../workspace-state.js');

function makeSpawnTracker() {
  const pending = [];
  const cx = {
    focus_handle: () => ({ focus: () => {} }),
    notify: () => {},
    spawn: (fn) => {
      const p = Promise.resolve().then(() => fn(cx));
      pending.push(p);
      return p;
    },
    timer: { after: () => {} },
    write_to_clipboard: () => {},
    read_from_clipboard: () => '',
    stop_propagation: () => {},
  };
  return {
    cx,
    flush: async () => {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await Promise.allSettled(batch);
      }
    },
  };
}

test('targets and path safety including repo-relative mdCanonicalFile', () => {
  deepStrictEqual(resolve({ surface: 'diff', repoRoot: '/repo', selectedFile: 'a.js', selectedLine: 3 }), {
    ok: true,
    path: '/repo/a.js',
    isFile: true,
    line: 3,
  });
  deepStrictEqual(resolve({ surface: 'diff', repoRoot: '/repo' }), {
    ok: true,
    path: '/repo',
    isFile: false,
    line: null,
  });
  strictEqual(resolve({ surface: 'diff', repoRoot: '/repo', selectedFile: '../secret' }).ok, false);
  deepStrictEqual(resolve({ surface: 'markdown', repoRoot: '/repo', mdIsSample: true }), {
    ok: true,
    path: '/repo',
    isFile: false,
    line: null,
  });
  strictEqual(resolve({ surface: 'markdown', mdFilePath: '/a.md' }).path, '/a.md');

  // Repo-relative mdCanonicalFile with absolute mdFilePath resolves mdFilePath
  deepStrictEqual(
    resolve({
      surface: 'markdown',
      repoRoot: '/repo',
      mdFilePath: '/repo/docs/guide.md',
      mdCanonicalFile: 'docs/guide.md',
      mdIsSample: false,
    }),
    { ok: true, path: '/repo/docs/guide.md', isFile: true, line: null }
  );

  // Repo-relative mdCanonicalFile with repoRoot and no mdFilePath resolves joined repo path
  deepStrictEqual(
    resolve({
      surface: 'markdown',
      repoRoot: '/repo/',
      mdFilePath: null,
      mdCanonicalFile: 'docs/guide.md',
      mdIsSample: false,
    }),
    { ok: true, path: '/repo/docs/guide.md', isFile: true, line: null }
  );

  // Absolute mdCanonicalFile without mdFilePath resolves directly
  deepStrictEqual(
    resolve({
      surface: 'markdown',
      repoRoot: '/repo',
      mdFilePath: null,
      mdCanonicalFile: '/external/note.md',
      mdIsSample: false,
    }),
    { ok: true, path: '/external/note.md', isFile: true, line: null }
  );

  // Unsafe relative mdCanonicalFile is rejected instead of falling back to repoRoot
  strictEqual(
    resolve({
      surface: 'markdown',
      repoRoot: '/repo',
      mdFilePath: null,
      mdCanonicalFile: '../secret.md',
      mdIsSample: false,
    }).ok,
    false
  );

  strictEqual(resolve({ surface: 'diff', isRemote: true }).ok, false);
});

test('commands strip environment and fall back only on missing binary or spawn errors', async () => {
  deepStrictEqual(
    buildEnvStrippedCommand('code', ['x']).args,
    [...HERDR_STRIP_ENV_VARS.flatMap(v => ['-u', v]), 'code', 'x']
  );
  deepStrictEqual(buildEnvStrippedCommand('code', ['x'], 'windows'), {
    command: 'code',
    args: ['x'],
  });

  // Exit 127 / broken wrapper exit 1 ("No such file or directory") / spawn error fall back cleanly
  const calls1 = [];
  await vscode(
    { path: '/a', isFile: true, line: 7 },
    {
      exec: async (c, a) => {
        calls1.push([c, a]);
        if (calls1.length === 1) return { code: 1, stderr: 'env: code: No such file or directory' };
        if (calls1.length === 2) return { code: 127, stderr: 'not found' };
        if (calls1.length === 3) throw new Error('ENOENT');
        return { code: 0, stderr: '' };
      },
    }
  );
  strictEqual(calls1.length, 4);
  deepStrictEqual(calls1[0][1].slice(-3), ['code', '-g', '/a:7']);
  deepStrictEqual(calls1[1][1].slice(-3), ['/opt/homebrew/bin/code', '-g', '/a:7']);
  deepStrictEqual(calls1[2][1].slice(-3), ['/usr/local/bin/code', '-g', '/a:7']);
  deepStrictEqual(calls1[3][1].slice(-6), ['open', '-a', 'Visual Studio Code', '--args', '-g', '/a:7']);

  // Genuine non-zero exit stops immediately without falling back to open -a
  const calls2 = [];
  await rejects(
    () =>
      vscode(
        { path: '/a', isFile: true, line: 7 },
        {
          exec: async (c, a) => {
            calls2.push([c, a]);
            return { code: 1, stderr: 'workspace broken' };
          },
        }
      ),
    /workspace broken/
  );
  strictEqual(calls2.length, 1);

  // Genuine non-zero exit with empty stderr also stops immediately
  const calls3 = [];
  await rejects(
    () =>
      vscode(
        { path: '/a', isFile: false },
        {
          exec: async (c, a) => {
            calls3.push([c, a]);
            return { code: 1, stderr: '' };
          },
        }
      ),
    /VS Code の起動に失敗しました \(exit 1\)/
  );
  strictEqual(calls3.length, 1);

  // All candidates missing binary produces clear Japanese message
  await rejects(
    () =>
      vscode(
        { path: '/a', isFile: false },
        {
          platform: 'macos',
          exec: async (_c, a) => {
            if (a.includes('open')) {
              return { code: 1, stderr: "Unable to find application named 'Visual Studio Code'" };
            }
            return { code: 127, stderr: 'not found' };
          },
        }
      ),
    /VS Code が見つかりません（code CLI または Visual Studio Code\.app をインストールしてください）/
  );

  // Linux skips open -a
  const linuxCalls = [];
  await rejects(
    () =>
      vscode(
        { path: '/a', isFile: false },
        {
          platform: 'linux',
          exec: async (c, a) => {
            linuxCalls.push([c, a]);
            return { code: 1, stderr: 'cannot find code' };
          },
        }
      ),
    /VS Code が見つかりません/
  );
  strictEqual(linuxCalls.length, 3);
  strictEqual(classifyExecFailure(null, { code: 1, stderr: 'workspace broken' }).retryable, false);
});

test('finder file and folder on macOS and Linux', async () => {
  const calls = [];
  const exec = async (c, a) => {
    calls.push([c, a]);
    return { code: 0 };
  };
  await finder({ path: '/a', isFile: true }, { exec, platform: 'macos' });
  await finder({ path: '/repo', isFile: false }, { exec, platform: 'macos' });
  await finder({ path: '/repo/docs/guide.md', isFile: true }, { exec, platform: 'linux' });
  await finder({ path: '/repo', isFile: false }, { exec, platform: 'linux' });
  deepStrictEqual(calls[0][1].slice(-3), ['open', '-R', '/a']);
  deepStrictEqual(calls[1][1].slice(-2), ['open', '/repo']);
  deepStrictEqual(calls[2][1].slice(-2), ['xdg-open', '/repo/docs']);
  deepStrictEqual(calls[3][1].slice(-2), ['xdg-open', '/repo']);
});

test('HerdrAnnotator clears mdMachine on locationChanged, wraps open actions in cx.spawn with platform, and styles diff buttons', async () => {
  runtimeState.checking = true;
  runtimeState.spaces = [
    { id: 's-remote', folder: '/remote/repo', machine: 'remote-box', active: true },
    { id: 's-local', folder: '/local/repo', machine: null, active: false },
  ];
  runtimeState.panes = [
    { pane: 'p1', tab: 't1', terminal: 'term1', cwd: '/remote/repo' },
  ];
  runtimeState.focused = { space: 's-remote', pane: 'p1', tab: 't1' };
  runtimeState.props = {};
  runtimeState.window = { visible: true, platform: 'linux' };
  runtimeState.notifications = [];

  const tracker = makeSpawnTracker();
  const view = new HerdrAnnotator();
  view.init({}, tracker.cx);
  runtimeState.checking = false;

  view.surface = 'markdown';
  view.context = {
    locKey: JSON.stringify(['/remote/repo', 'remote-box']),
    scopeKey: `${JSON.stringify(['/remote/repo', 'remote-box'])}|head`,
    on: 'remote-box',
    cwd: '/remote/repo',
    dirtyAt: 0,
    loadedAt: Date.now(),
  };
  view.lastKnownLocation = { cwd: '/remote/repo', on: 'remote-box', spaceId: 's-remote', tabId: 't1', sourceKind: 'pane' };
  view.mdFilePath = '/remote/repo/README.md';
  view.mdCanonicalFile = 'README.md';
  view.mdMachine = 'remote-box';
  view.mdIsSample = false;

  // Switch to local Space: locationChanged must clear mdMachine
  runtimeState.spaces = [
    { id: 's-remote', folder: '/remote/repo', machine: 'remote-box', active: false },
    { id: 's-local', folder: '/local/repo', machine: null, active: true },
  ];
  runtimeState.panes = [
    { pane: 'p2', tab: 't2', terminal: 'term2', cwd: '/local/repo' },
  ];
  runtimeState.focused = { space: 's-local', pane: 'p2', tab: 't2' };
  runtimeState.execImpl = async () => ({ code: 1, stdout: '', stderr: 'not git' });

  view.refresh(tracker.cx, true);
  strictEqual(view.mdMachine, null);
  await tracker.flush();

  // Set local markdown target and verify openCurrentInVsCode & revealCurrentInFinder use cx.spawn, platform, and notify
  view.repo = { root: '/local/repo', repoName: 'repo', branch: 'main', isGitRepo: true, files: [], totalAdd: 0, totalDel: 0 };
  view.mdFilePath = '/local/repo/docs/guide.md';
  view.mdCanonicalFile = 'docs/guide.md';
  view.mdIsSample = false;

  const execCalls = [];
  runtimeState.execImpl = async (cmd, args) => {
    execCalls.push([cmd, args]);
    if (args.includes('xdg-open')) {
      return { code: 1, stdout: '', stderr: 'xdg-open failed' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };

  view.openCurrentInVsCode(tracker.cx);
  await tracker.flush();
  strictEqual(execCalls.length, 1);
  deepStrictEqual(execCalls[0][1].slice(-2), ['code', '/local/repo/docs/guide.md']);

  view.revealCurrentInFinder(tracker.cx);
  await tracker.flush();
  strictEqual(execCalls.length, 2);
  deepStrictEqual(execCalls[1][1].slice(-2), ['xdg-open', '/local/repo/docs']);
  strictEqual(runtimeState.notifications.length, 1);
  strictEqual(runtimeState.notifications[0].level, 'error');
  strictEqual(runtimeState.notifications[0].body, 'xdg-open failed');

  // Verify checking() guards external-open actions before spawning
  runtimeState.checking = true;
  view.openCurrentInVsCode(tracker.cx);
  view.revealCurrentInFinder(tracker.cx);
  await tracker.flush();
  strictEqual(execCalls.length, 2);
  runtimeState.checking = false;

  // Verify Diff toolbar buttons have whitespace_nowrap, flex_none, hover, and mouse-down stop_propagation
  view.surface = 'diff';
  view.selectedFile = 'src/app.js';
  view.files = [{ path: 'src/app.js', status: 'M', add: 1, del: 0 }];
  const diffTree = renderDiffCenter(
    view,
    themeColors,
    'JetBrains Mono',
    13,
    computeLayoutMode(1280, 800, 'pane')
  );
  for (const id of ['btn-diff-open-vscode', 'btn-diff-open-finder']) {
    const btn = findNodeById(diffTree, id);
    strictEqual(Boolean(btn), true, `${id} should render`);
    strictEqual(hasCall(btn, 'h', 22), true, `${id} keeps h(22)`);
    strictEqual(hasCall(btn, 'whitespace_nowrap'), true, `${id} has whitespace_nowrap`);
    strictEqual(hasCall(btn, 'flex_none'), true, `${id} has flex_none`);
    strictEqual(hasCall(btn, 'hover'), true, `${id} has hover`);
    const mouseDown = getMeta(btn).onMouseDown;
    strictEqual(mouseDown?.button, 'left', `${id} handles left mouse_down`);
    let stopped = false;
    mouseDown.handler({}, { stop_propagation: () => { stopped = true; } });
    strictEqual(stopped, true, `${id} stops propagation on mouse_down`);
  }
});
