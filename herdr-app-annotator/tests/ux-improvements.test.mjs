import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createAnnotation } from "../annotations.js";

const runtimeState = {
  checking: true,
  agents: [],
  panes: [],
  spaces: [],
  focused: null,
  props: {},
  settings: { font_size: 13, font_family: "JetBrains Mono", zoom: 1 },
  window: { visible: true },
  sharedMap: new Map(),
  writes: [],
  writeImpl: async (filePath, text, expected) => {
    runtimeState.writes.push({ filePath, text, expected });
  },
  readImpl: async () => null,
  execImpl: async () => ({ code: 1, stdout: "", stderr: "stub exec" }),
  hcCalls: [],
  hcImpl: async (args) => {
    runtimeState.hcCalls.push(args);
    throw new Error("real hc must never be called in tests");
  },
  pendingCommands: [],
  commandWaiters: [],
  notifications: 0,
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
  runtimeState.execImpl = async () => ({ code: 1, stdout: "", stderr: "stub exec" });
  runtimeState.hcCalls = [];
  runtimeState.pendingCommands = [];
  runtimeState.commandWaiters = [];
  runtimeState.notifications = 0;
}

const NODE_META = Symbol("nodeMeta");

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
        if (prop === "then") return undefined;
        return (...args) => {
          meta.calls.push([String(prop), ...args]);
          if (prop === "id") {
            meta.id = args[0];
          } else if (prop === "on_click") {
            meta.onClick = args[0];
          } else if (prop === "when") {
            const [cond, fn] = args;
            if (cond && typeof fn === "function") fn(proxy);
          } else if (prop === "child") {
            const [child] = args;
            if (child !== null && child !== undefined && child !== false) {
              meta.children.push(child);
            }
          } else if (prop === "children") {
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

function collectNodes(root, predicate, out = []) {
  const meta = getMeta(root);
  if (!meta) return out;
  if (predicate(root, meta)) out.push(root);
  for (const child of meta.children) {
    collectNodes(child, predicate, out);
  }
  return out;
}

function collectTexts(root, out = []) {
  if (typeof root === "string") {
    out.push(root);
    return out;
  }
  const meta = getMeta(root);
  if (!meta) return out;
  for (const child of meta.children) {
    collectTexts(child, out);
  }
  return out;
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
  let val = String(opts.value ?? "");
  return {
    value: () => val,
    set_value: (next) => {
      val = String(next ?? "");
    },
    set_text: (next) => {
      val = String(next ?? "");
    },
    focus: () => {},
    blur: () => {},
    release: () => {},
    on: () => {},
  };
}

class StubView {}

const themeColors = {
  background: "#111111",
  surface: "#181818",
  raised: "#222222",
  chrome: "#151515",
  border: "#333333",
  foreground: "#eeeeee",
  muted: "#aaaaaa",
  dim: "#777777",
  accent: "#4ea1ff",
  accent_foreground: "#ffffff",
  selected: "#263445",
  hover: "#2a2a2a",
  solid: "#4ea1ff",
  solid_foreground: "#ffffff",
  ansi1: "#ff5555",
  ansi2: "#50fa7b",
  ansi3: "#f1fa8c",
  ansi4: "#8be9fd",
  ansi5: "#bd93f9",
  ansi6: "#8be9fd",
};

globalThis.__ANNOTATOR_UX_TEST_STUBS__ = {
  gpuiKit: {
    View: StubView,
    div: () => makeNode("div"),
  },
  gpuiBase: {
    Editor: { new: (state) => makeNode("Editor", { state }) },
    EditorState: { new: (opts) => makeTextInputState(opts) },
    ScrollHandle: { new: () => ({ scroll_to_item: () => {}, release: () => {} }) },
    Scrollbar: { vertical: (id) => makeNode("Scrollbar", { id }) },
    TextView: { markdown: (id, text) => makeNode("TextView", { id, text }) },
    Textarea: { new: (state) => makeNode("Textarea", { state }) },
    TextareaState: { new: (opts) => makeTextInputState(opts) },
    VirtualListScrollHandle: { new: () => ({ scroll_to_item: () => {}, release: () => {} }) },
    h_flex: () => makeNode("h_flex"),
    v_flex: () => makeNode("v_flex"),
    v_virtual_list: (id, count) => makeNode("v_virtual_list", { id, count }),
  },
  herdr: {
    agents: () => runtimeState.agents,
    appHome: () => "/tmp/herdr-annotator-ux-test-home",
    checking: () => runtimeState.checking,
    closeOverlay: () => {},
    exec: (cmd, args, opts) => runtimeState.execImpl(cmd, args, opts),
    focused: () => runtimeState.focused,
    hc: (args) => runtimeState.hcImpl(args),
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
    setShared: (k, v) => {
      runtimeState.sharedMap.set(k, v);
    },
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
  "gpui-kit": ["View", "div"],
  "gpui-base": [
    "Editor",
    "EditorState",
    "ScrollHandle",
    "Scrollbar",
    "TextView",
    "Textarea",
    "TextareaState",
    "VirtualListScrollHandle",
    "h_flex",
    "v_flex",
    "v_virtual_list",
  ],
  herdr: Object.keys(globalThis.__ANNOTATOR_UX_TEST_STUBS__.herdr),
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUB_EXPORTS) {
      return { shortCircuit: true, url: `stub-ux:///${specifier}` };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("stub-ux:///")) {
      const name = url.slice("stub-ux:///".length);
      const key = name === "gpui-kit" ? "gpuiKit" : name === "gpui-base" ? "gpuiBase" : "herdr";
      const source = STUB_EXPORTS[name]
        .map((sym) => `export const ${sym} = globalThis.__ANNOTATOR_UX_TEST_STUBS__.${key}.${sym};`)
        .join("\n");
      return { shortCircuit: true, format: "module", source };
    }
    return nextLoad(url, context);
  },
});

const { default: HerdrAnnotator } = await import("../main.js");
const { renderDiffCenter } = await import("../ui-diff.js");
const { computeTableColumnWidths, renderMarkdownCenter } = await import("../ui-markdown.js");
const { renderRightPanel, renderUnifiedComposer } = await import("../ui-sidebar.js");
const { computeLayoutMode, shouldAutoSwitchEmptyDiffToMarkdown } = await import("../workspace-state.js");
const { listCandidateAgents } = await import("../dispatch.js");
const { parseMarkdownDocument } = await import("../markdown-model.js");

function makeSpawnTracker() {
  const active = new Set();
  const cx = {
    focus_handle: () => ({ focus: () => {} }),
    notify: () => {
      runtimeState.notifications += 1;
    },
    spawn: (fn) => {
      const p = Promise.resolve()
        .then(() => fn(cx))
        .finally(() => active.delete(p));
      active.add(p);
    },
    timer: { after: () => {}, every: () => {} },
    write_to_clipboard: () => {},
    read_from_clipboard: () => "",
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
    if (cmd !== "git") return { code: 1, stdout: "", stderr: "not git" };
    const repo = repos[opts.cwd];
    if (!repo) return { code: 128, stdout: "", stderr: "not a git repo" };
    if (args.includes("rev-parse") && args.includes("--show-toplevel")) {
      return { code: 0, stdout: `${repo.root}\n`, stderr: "" };
    }
    if (args.includes("--abbrev-ref")) return { code: 0, stdout: "main\n", stderr: "" };
    if (args.includes("--verify") && args.includes("HEAD")) return { code: 0, stdout: "deadbeef\n", stderr: "" };
    if (args.includes("status")) return { code: 0, stdout: repo.statusPorcelain ?? "", stderr: "" };
    if (args.includes("ls-files")) return { code: 0, stdout: repo.mdFiles.join("\0"), stderr: "" };
    if (args.includes("diff")) {
      if (args.includes("--numstat")) return { code: 0, stdout: repo.numstat ?? "", stderr: "" };
      if (args.includes("--name-status")) return { code: 0, stdout: repo.nameStatus ?? "", stderr: "" };
      return { code: 0, stdout: repo.diff ?? "", stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

function makeReadyView(opts = {}) {
  resetRuntime();
  runtimeState.spaces = opts.spaces ?? [{ id: "s1", folder: "/repo-a", active: true, machine: null }];
  runtimeState.panes = opts.panes ?? [{ pane: "p1", tab: "t1", terminal: "t1", cwd: "/repo-a" }];
  runtimeState.agents = opts.agents ?? [];
  runtimeState.focused = opts.focused ?? { space: "s1", tab: "t1", pane: "p1" };

  const tracker = makeSpawnTracker();
  const view = new HerdrAnnotator();
  view.init({}, tracker.cx);
  runtimeState.checking = false;
  view.repo = {
    root: "/repo-a",
    repoName: "repo-a",
    branch: "main",
    isGitRepo: true,
    scope: "head",
    error: null,
    files: opts.files ?? [],
    totalAdd: 0,
    totalDel: 0,
  };
  view.files = opts.files ?? [];
  if (!opts.files?.length) {
    view.selectedFile = null;
    view.setDiffRows([]);
  }
  view.context = {
    locKey: JSON.stringify(["/repo-a", null]),
    scopeKey: `${JSON.stringify(["/repo-a", null])}|head`,
    on: null,
    cwd: "/repo-a",
    dirtyAt: 0,
    loadedAt: Date.now(),
  };
  view.lastKnownLocation = { cwd: "/repo-a", on: null, spaceId: "s1", tabId: "t1", sourceKind: "pane" };
  view.storeReady = true;
  view.store = { save: async () => ({ ok: true, persistedTo: "file" }) };
  return { view, cx: tracker.cx, drain: tracker.drain, active: tracker.active };
}

test("UX-1: top header avoids filename duplication, compresses narrow layout, and Diff empty state provides 1-click Markdown entry", () => {
  const { view, cx } = makeReadyView();
  const counts = { diff: 0, markdown: 0, total: 0, open: 0 };
  const layoutWide = computeLayoutMode({ width: 1200, height: 800, presentationMode: "pane" });
  const layoutNarrow = computeLayoutMode({ width: 380, height: 800, presentationMode: "pane", narrowPanel: "main" });

  // Markdown mode header should not repeat README.md (row 2 shows it)
  view.surface = "markdown";
  view.mdFilePath = "/repo-a/README.md";
  const hdrMd = view.renderTopHeader(themeColors, layoutWide, { mode: "pane", overlayId: null }, counts, "pane-1");
  const hdrMdLabel = collectTexts(findNodeById(hdrMd, "header-repo-label")).join("");
  assert.equal(hdrMdLabel, "repo-a (main)");
  assert.doesNotMatch(hdrMdLabel, /README\.md/);

  // Diff mode header should not repeat src/a.js
  view.surface = "diff";
  view.selectedFile = "src/a.js";
  const hdrDiff = view.renderTopHeader(themeColors, layoutWide, { mode: "pane", overlayId: null }, counts, "pane-1");
  const hdrDiffLabel = collectTexts(findNodeById(hdrDiff, "header-repo-label")).join("");
  assert.equal(hdrDiffLabel, "repo-a (main)");
  assert.doesNotMatch(hdrDiffLabel, /src\/a\.js/);

  // Narrow header omits brand & target chip and uses compact surface labels
  const hdrNarrow = view.renderTopHeader(themeColors, layoutNarrow, { mode: "pane", overlayId: null }, counts, "pane-1");
  assert.equal(collectTexts(hdrNarrow).includes("◆ Annotator"), false);
  assert.equal(findNodeById(hdrNarrow, "header-target-chip"), null);
  assert.deepEqual(collectTexts(findNodeById(hdrNarrow, "surface-diff")), ["差分"]);
  assert.deepEqual(collectTexts(findNodeById(hdrNarrow, "surface-markdown")), ["MD"]);

  // Empty Diff center omits "ファイルを選択してください" and renders 1-click Markdown button
  view.selectedFile = null;
  view.files = [];
  view.discoveredMarkdownFiles = ["docs/guide.md"];
  const diffEmptyTree = renderDiffCenter(view, themeColors, "JetBrains Mono", 13, layoutNarrow);
  assert.equal(collectTexts(diffEmptyTree).includes("ファイルを選択してください"), false);
  const openMdBtn = findNodeById(diffEmptyTree, "btn-empty-open-markdown");
  assert.ok(openMdBtn, "btn-empty-open-markdown should appear when diff has 0 files");
  assert.match(collectTexts(openMdBtn).join(""), /Markdown を見る/);
  getMeta(openMdBtn).onClick({}, cx);
  assert.equal(view.surface, "markdown");
  assert.equal(view.userSelectedSurface, true);

  // Explicit handoffRequest.surface === "diff" suppresses the empty-diff Markdown button
  view.surface = "diff";
  view.initialProps = { handoffRequest: { id: "a".repeat(48), surface: "diff", repoRoot: "/repo-a" } };
  const diffHandoffTree = renderDiffCenter(view, themeColors, "JetBrains Mono", 13, layoutNarrow);
  assert.equal(findNodeById(diffHandoffTree, "btn-empty-open-markdown"), null);
});

test("UX-1: shouldAutoSwitchEmptyDiffToMarkdown & 0-change launch auto-switches cleanly without breaking explicit contracts", async () => {
  // Pure contract tests
  assert.equal(
    shouldAutoSwitchEmptyDiffToMarkdown({
      initialProps: {},
      surface: "diff",
      scope: "head",
      diffFilesCount: 0,
      discoveredMarkdownCount: 2,
    }),
    true
  );
  assert.equal(
    shouldAutoSwitchEmptyDiffToMarkdown({
      initialProps: { surface: "diff" },
      surface: "diff",
      scope: "head",
      diffFilesCount: 0,
      discoveredMarkdownCount: 2,
    }),
    false
  );
  assert.equal(
    shouldAutoSwitchEmptyDiffToMarkdown({
      initialProps: { handoffRequest: { id: "a".repeat(48), surface: "diff", repoRoot: "/repo-a" } },
      hasHandoff: true,
      surface: "diff",
      scope: "head",
      diffFilesCount: 0,
      discoveredMarkdownCount: 2,
    }),
    false
  );
  assert.equal(
    shouldAutoSwitchEmptyDiffToMarkdown({
      initialProps: {},
      surface: "diff",
      scope: "head",
      userSelectedSurface: true,
      diffFilesCount: 0,
      discoveredMarkdownCount: 2,
    }),
    false
  );

  // Integration with HerdrAnnotator.init() in a 0-change Git repo containing README.md
  resetRuntime();
  runtimeState.checking = false;
  runtimeState.spaces = [{ id: "s1", folder: "/repo-a", active: true, machine: null }];
  runtimeState.panes = [{ pane: "p1", tab: "t1", terminal: "t1", cwd: "/repo-a" }];
  runtimeState.focused = { space: "s1", tab: "t1", pane: "p1" };
  runtimeState.readImpl = async (filePath) =>
    filePath === "/repo-a/README.md" ? "# Repo Guide\n\nAuto opened." : null;
  runtimeState.execImpl = makeFakeGitExec({
    "/repo-a": { root: "/repo-a", mdFiles: ["README.md"], statusPorcelain: "" },
    "/repo-b": { root: "/repo-b", mdFiles: ["README.md"], statusPorcelain: "" },
  });

  const tracker = makeSpawnTracker();
  const view = new HerdrAnnotator();
  view.init({ cwd: "/repo-a" }, tracker.cx);
  const cmdLoop = [...tracker.active][0];
  await tracker.drain(new Set([cmdLoop]));

  assert.equal(view.surface, "markdown");
  assert.equal(view.mdIsSample, false);
  assert.equal(view.mdFilePath, "/repo-a/README.md");
  assert.match(view.mdDoc?.source ?? "", /Auto opened/);

  // Explicit user switch back to Diff must persist across subsequent refresh()
  view.switchSurface("diff", tracker.cx);
  assert.equal(view.surface, "diff");
  assert.equal(view.userSelectedSurface, true);
  view.refresh(tracker.cx, true);
  await tracker.drain(new Set([cmdLoop]));
  assert.equal(view.surface, "diff");
  view.initialProps.cwd = "/repo-b";
  runtimeState.spaces[0].folder = "/repo-b";
  runtimeState.panes[0].cwd = "/repo-b";
  runtimeState.readImpl = async (path) => path === "/repo-b/README.md" ? "# Repo B" : null;
  view.refresh(tracker.cx, true);
  await tracker.drain(new Set([cmdLoop]));
  assert.equal(view.userSelectedSurface, false);
  assert.equal(view.surface, "markdown");
  assert.equal(view.mdFilePath, "/repo-b/README.md");
});

test("UX-4: composer target bar & header target chip display and switch recipients without weakening safety guards", () => {
  const { view, cx } = makeReadyView({
    spaces: [
      { id: "s1", folder: "/repo-a", active: true, machine: null },
    ],
    panes: [
      { pane: "p1", tab: "t1", terminal: "t1", cwd: "/repo-a" },
      { pane: "p2", tab: "t1", terminal: "t-mis", cwd: "/repo-other" },
      { pane: "p3", tab: "t1", terminal: "t-blk", cwd: "/repo-a" },
    ],
    agents: [
      { address: "t1", status: "idle", space: "s1", pane: "p1", program: { name: "Codex", key: "codex" } },
      { address: "t-mis", status: "idle", space: "s1", pane: "p2", program: { name: "Claude", key: "claude" } },
      { address: "t-blk", status: "blocked", space: "s1", pane: "p3", program: { name: "Codex", key: "codex" } },
    ],
  });
  const candidates = listCandidateAgents(runtimeState.agents, {
    activeSpaceId: "s1",
    panes: runtimeState.panes,
    spaces: runtimeState.spaces,
    repoRoot: "/repo-a",
  });

  view.annotations = [
    createAnnotation({
      id: "a1",
      body: "initial comment",
      repoRoot: "/repo-a",
      target: { kind: "file-line", file: "a.js", startLine: 1, endLine: 1 },
    }),
  ];
  view.composerOpen = true;
  view.editingId = "a1";
  view.composerTarget = view.annotations[0].target;
  view.commentInput.set_value("updated comment");

  // Unselected target bar
  const treeUnselected = renderUnifiedComposer(view, themeColors, false, candidates);
  const targetBar = findNodeById(treeUnselected, "composer-target-bar");
  assert.ok(targetBar, "composer-target-bar must exist");
  assert.match(collectTexts(targetBar).join(""), /宛先: 未選択（選択…）/);
  assert.equal(findNodeById(treeUnselected, "composer-target-picker"), null);

  // Open inline picker and pick t1
  getMeta(targetBar).onClick({}, cx);
  assert.equal(view.composerAgentPickerOpen, true);
  const treeOpen = renderUnifiedComposer(view, themeColors, false, candidates);
  const picker = findNodeById(treeOpen, "composer-target-picker");
  assert.ok(picker, "composer-target-picker must open");
  const pickT1 = findNodeById(picker, "composer-agent-t1");
  assert.ok(pickT1);
  getMeta(pickT1).onClick({}, cx);

  assert.equal(view.selectedAgentAddress, "t1");
  assert.equal(view.composerAgentPickerOpen, false);
  const treeSelected = renderUnifiedComposer(view, themeColors, false, candidates);
  assert.match(collectTexts(findNodeById(treeSelected, "composer-target-bar")).join(""), /宛先: Codex \(t1\)/);

  // Header chip reflects selected recipient and opens review tab on click
  const layoutWide = computeLayoutMode({ width: 1200, height: 800, presentationMode: "pane" });
  const header = view.renderTopHeader(
    themeColors,
    layoutWide,
    { mode: "pane", overlayId: null },
    { diff: 1, markdown: 0, total: 1, open: 1 },
    "p1",
    candidates.find((c) => c.address === "t1")
  );
  const chip = findNodeById(header, "header-target-chip");
  assert.ok(chip);
  assert.equal(collectTexts(chip).join(""), "宛先: Codex (t1)");
  getMeta(chip).onClick({}, cx);
  assert.equal(view.rightTab, "review");

  // Switching to mismatch resets allowRepoMismatch and sendSavedComment must NOT auto-prepare or call hc
  view.rightTab = "annotations";
  view.allowRepoMismatch = true;
  view.composerAgentPickerOpen = true;
  const treeSwitch = renderUnifiedComposer(view, themeColors, false, candidates);
  getMeta(findNodeById(treeSwitch, "composer-agent-t-mis")).onClick({}, cx);
  assert.equal(view.selectedAgentAddress, "t-mis");
  assert.equal(view.allowRepoMismatch, false);

  view.sendSavedComment(cx);
  assert.equal(view.pendingDelivery, null);
  assert.equal(runtimeState.hcCalls.length, 0);

  // Blocked target also must never auto-prepare
  view.composerOpen = true;
  view.editingId = "a1";
  view.composerTarget = view.annotations[0].target;
  view.commentInput.set_value("blocked test");
  view.selectAgentTarget("t-blk", cx);
  view.sendSavedComment(cx);
  assert.equal(view.pendingDelivery, null);
  assert.equal(runtimeState.hcCalls.length, 0);

  // Clear action inside picker clears selectedAgentAddress
  view.composerOpen = true;
  view.composerTarget = view.annotations[0].target;
  view.composerAgentPickerOpen = true;
  const treeClear = renderUnifiedComposer(view, themeColors, false, candidates);
  getMeta(findNodeById(treeClear, "composer-target-clear")).onClick({}, cx);
  assert.equal(view.selectedAgentAddress, null);

  // Open-review action closes picker and opens review tab
  view.rightTab = "annotations";
  view.composerAgentPickerOpen = true;
  const treeOpenReview = renderUnifiedComposer(view, themeColors, false, candidates);
  getMeta(findNodeById(treeOpenReview, "composer-target-open-review")).onClick({}, cx);
  assert.equal(view.composerAgentPickerOpen, false);
  assert.equal(view.rightTab, "review");
});

test("UX-5: Markdown auxiliary controls collapse behind '⋯' menu and annotation filters hide when total === 0", () => {
  const { view, cx } = makeReadyView();
  const layoutMedium = computeLayoutMode({ width: 960, height: 700, presentationMode: "pane" });

  // Markdown menu closed by default
  view.surface = "markdown";
  view.mdDoc = parseMarkdownDocument("# Title\n\nBody.", { filePath: "doc.md" });
  view.mdFilePath = "/repo-a/doc.md";
  view.mdCanonicalFile = "doc.md";
  view.mdIsSample = false;

  const mdClosed = renderMarkdownCenter(view, themeColors, layoutMedium);
  assert.ok(findNodeById(mdClosed, "btn-md-menu-toggle"));
  assert.equal(findNodeById(mdClosed, "md-toolbar-menu"), null);
  assert.equal(findNodeById(mdClosed, "md-mode-rich"), null);
  assert.equal(findNodeById(mdClosed, "md-mode-doc"), null);
  assert.equal(findNodeById(mdClosed, "md-mode-src"), null);
  assert.equal(findNodeById(mdClosed, "btn-md-inline"), null);
  assert.equal(findNodeById(mdClosed, "btn-md-pick"), null);

  // Open menu and switch modes / inline toggle
  getMeta(findNodeById(mdClosed, "btn-md-menu-toggle")).onClick({}, cx);
  assert.equal(view.mdMenuOpen, true);
  const mdOpen = renderMarkdownCenter(view, themeColors, layoutMedium);
  assert.ok(findNodeById(mdOpen, "md-toolbar-menu"));
  assert.ok(findNodeById(mdOpen, "md-mode-rich"));
  assert.ok(findNodeById(mdOpen, "md-mode-doc"));
  assert.ok(findNodeById(mdOpen, "md-mode-src"));
  assert.ok(findNodeById(mdOpen, "btn-md-inline"));
  assert.ok(findNodeById(mdOpen, "btn-md-pick"));

  const beforeInline = view.showInlineComments;
  getMeta(findNodeById(mdOpen, "btn-md-inline")).onClick({}, cx);
  assert.equal(view.showInlineComments, !beforeInline);

  getMeta(findNodeById(mdOpen, "md-mode-doc")).onClick({}, cx);
  assert.equal(view.mdViewMode, "document");
  view.mdMenuOpen = false;
  const mdDocClosed = renderMarkdownCenter(view, themeColors, layoutMedium);
  assert.deepEqual(collectTexts(findNodeById(mdDocClosed, "md-mode-badge")), ["Doc"]);

  // 0 annotations -> filter row hidden; >0 annotations -> filter row visible
  view.annotations = [];
  view.rightTab = "annotations";
  const rightZero = renderRightPanel(
    view,
    themeColors,
    [],
    { empty: true, count: 0, diffCount: 0, markdownCount: 0, charCount: 0, text: "" },
    {},
    layoutMedium,
    false
  );
  assert.ok(findNodeById(rightZero, "toggle-summary"), "summary toggle remains visible at 0 annotations");
  assert.equal(findNodeById(rightZero, "ann-filter-row"), null);
  assert.equal(findNodeById(rightZero, "ann-flt-all"), null);
  assert.equal(findNodeById(rightZero, "ann-st-open"), null);

  view.annotations = [
    createAnnotation({
      id: "a1",
      body: "visible filter",
      repoRoot: "/repo-a",
      target: { kind: "file-line", file: "a.js", startLine: 1, endLine: 1 },
    }),
  ];
  const rightOne = renderRightPanel(
    view,
    themeColors,
    [],
    { empty: false, count: 1, diffCount: 1, markdownCount: 0, charCount: 14, text: "x" },
    {},
    layoutMedium,
    false
  );
  assert.ok(findNodeById(rightOne, "ann-filter-row"));
  assert.ok(findNodeById(rightOne, "ann-flt-all"));
  assert.ok(findNodeById(rightOne, "ann-flt-diff"));
  assert.ok(findNodeById(rightOne, "ann-flt-md"));
  assert.ok(findNodeById(rightOne, "ann-st-open"));
});

test("UX-6: Markdown GFM table renders with horizontal scroll, column min widths, hover rows, and exact tableRowRanges comments", () => {
  const src = [
    "# Table Test",
    "",
    "| プラグイン | 責務 | 値 |",
    "| :--- | :--- | ---: |",
    "| 🚀 | 長めの日本語の説明文が入るセル | 1 |",
    "| 猫 | 短い | 2 |",
    "",
  ].join("\r\n");

  const { view, cx } = makeReadyView();
  view.surface = "markdown";
  view.mdViewMode = "rich";
  view.mdDoc = parseMarkdownDocument(src, { filePath: "table.md" });
  view.mdFilePath = "/repo-a/table.md";
  view.mdCanonicalFile = "table.md";
  view.mdIsSample = false;

  const tableBlock = view.mdDoc.blocks.find((b) => b.kind === "table");
  assert.ok(tableBlock);

  const colWidths = computeTableColumnWidths(tableBlock, view.docFontSize);
  assert.equal(colWidths.length, 3);
  for (const w of colWidths) {
    assert.ok(w >= 88, `column width ${w} must be >= 88`);
  }
  assert.ok(colWidths[1] > colWidths[2], "wider Japanese description column gets more min width");

  const layoutNarrow = computeLayoutMode({ width: 380, height: 800, presentationMode: "pane", narrowPanel: "main" });
  const mdTree = renderMarkdownCenter(view, themeColors, layoutNarrow);

  const scrollBox = findNodeById(mdTree, `md-table-scroll-${tableBlock.id}`);
  assert.ok(scrollBox, "horizontal scroll container must exist");
  assert.ok(hasCall(scrollBox, "overflow_x_scrollbar"), "table container must use overflow_x_scrollbar");

  const grid = findNodeById(mdTree, `md-table-grid-${tableBlock.id}`);
  assert.ok(grid, "table grid container must exist");
  const expectedMinW = colWidths.reduce((s, w) => s + w, 0) + 104;
  assert.ok(hasCall(grid, "min_w", expectedMinW), `table grid must have min_w(${expectedMinW})`);

  // Ensure table block was rendered natively rather than via TextView.markdown
  const tvTableNodes = collectNodes(mdTree, (_node, meta) => meta.tag === "TextView" && meta.props.id?.endsWith(tableBlock.id));
  assert.equal(tvTableNodes.length, 0);

  // Header line 3, data lines 5 and 6
  const dataRowNode = findNodeById(mdTree, `md-table-row-${tableBlock.id}-5`);
  assert.ok(dataRowNode, "table row 5 must exist");
  assert.ok(hasCall(dataRowNode, "hover"), "table row must support hover highlight");

  const commentBtn = findNodeById(mdTree, `table-row-${tableBlock.id}-5`);
  assert.ok(commentBtn, "table row comment button must exist");
  assert.ok(hasCall(commentBtn, "hover"), "table row comment button must support hover highlight");
  assert.equal(collectTexts(commentBtn).join(""), "💬 コメント");

  getMeta(commentBtn).onClick({}, cx);
  assert.equal(view.composerOpen, true);
  assert.equal(view.composerTarget?.kind, "markdown-range");
  assert.equal(view.composerTarget?.anchor?.startLine, 5);
  assert.equal(view.composerTarget?.anchor?.endLine, 5);
  assert.equal(view.composerTarget?.anchor?.rawExcerpt, "| 🚀 | 長めの日本語の説明文が入るセル | 1 |");
});

test("UX-7: Review tab emphasizes 'レビュー結果を返す' in CLI handoff context and 'エージェントへ送信' in normal launch", () => {
  const { view } = makeReadyView({
    panes: [{ pane: "p1", tab: "t1", terminal: "t1", cwd: "/repo-a" }],
    agents: [{ address: "t1", status: "idle", space: "s1", pane: "p1", program: { name: "Codex", key: "codex" } }],
  });
  const candidates = listCandidateAgents(runtimeState.agents, {
    activeSpaceId: "s1",
    panes: runtimeState.panes,
    spaces: runtimeState.spaces,
    repoRoot: "/repo-a",
  });
  view.rightTab = "review";
  view.annotations = [
    createAnnotation({
      id: "a1",
      body: "check this",
      repoRoot: "/repo-a",
      target: { kind: "file-line", file: "a.js", startLine: 1, endLine: 1 },
    }),
  ];
  const prompt = { empty: false, count: 1, diffCount: 1, markdownCount: 0, charCount: 10, text: "check this" };
  const layout = computeLayoutMode({ width: 960, height: 700, presentationMode: "pane" });

  // 1. Normal launch -> agent send is primary, no handoff button
  const normalTree = renderRightPanel(view, themeColors, candidates, prompt, {}, layout, false);
  assert.equal(findNodeById(normalTree, "handoff-primary-section"), null);
  assert.equal(findNodeById(normalTree, "btn-explicit-handoff"), null);
  assert.ok(findNodeById(normalTree, "agent-delivery-primary-section"));
  assert.equal(collectTexts(findNodeById(normalTree, "prepare-send")).join(""), "エージェントへ送信を確認…");

  // 2. CLI handoff context -> 'レビュー結果を返す' is primary, agent send is secondary
  view.handoffResultPath = "/tmp/handoff-ux7/result.json";
  view.initialProps = {
    handoffResultPath: "/tmp/handoff-ux7/result.json",
    handoffRequest: { id: "a".repeat(48), surface: "diff", repoRoot: "/repo-a" },
  };
  const handoffTree = renderRightPanel(view, themeColors, candidates, prompt, {}, layout, false);
  assert.ok(findNodeById(handoffTree, "handoff-primary-section"));
  const handoffBtn = findNodeById(handoffTree, "btn-explicit-handoff");
  assert.ok(handoffBtn);
  assert.equal(collectTexts(handoffBtn).join(""), "レビュー結果を返す");
  assert.ok(findNodeById(handoffTree, "agent-delivery-secondary-section"));
  assert.equal(collectTexts(findNodeById(handoffTree, "prepare-send")).join(""), "送信内容を確認…");
});
