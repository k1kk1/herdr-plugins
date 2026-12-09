import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  CLOSED_HISTORY_KEY,
  DISMISSED_TERMINALS_KEY,
  MAX_CLOSED_HISTORY,
  MAX_DISMISSED_TERMINALS,
  SCAN_TRANSCRIPTS_SCRIPT,
  closedEntryHeading,
  createSnapshot,
  diffSnapshots,
  isIgnoredPane,
  nodeScanCandidates,
  prependClosedEntries,
  reopenLastClosed,
  scanTranscripts,
} from "../session-history.js";
import {
  CLOSED_HISTORY_KEY as REOPEN_CLOSED_HISTORY_KEY,
  DISMISSED_TERMINALS_KEY as REOPEN_DISMISSED_TERMINALS_KEY,
  MAX_CLOSED_HISTORY as REOPEN_MAX_CLOSED_HISTORY,
  MAX_DISMISSED_TERMINALS as REOPEN_MAX_DISMISSED_TERMINALS,
  closedEntryHeading as reopenClosedEntryHeading,
  mergeClosedEntries,
  resolveRestorePlan as reopenResolveRestorePlan,
} from "../../herdr-app-reopen/reopen-logic.js";
import { nodeScanCandidates as reopenNodeScanCandidates } from "../../herdr-app-reopen/transcripts.js";

const execFileAsync = promisify(execFile);

test("shared data contract constants and schema match herdr-app-reopen verbatim", () => {
  assert.equal(CLOSED_HISTORY_KEY, REOPEN_CLOSED_HISTORY_KEY);
  assert.equal(DISMISSED_TERMINALS_KEY, REOPEN_DISMISSED_TERMINALS_KEY);
  assert.equal(MAX_CLOSED_HISTORY, REOPEN_MAX_CLOSED_HISTORY);
  assert.equal(MAX_DISMISSED_TERMINALS, REOPEN_MAX_DISMISSED_TERMINALS);

  const prev = createSnapshot({
    machines: [{ name: null, layout: "ready" }],
    spaces: [
      {
        id: "sp1",
        name: "work",
        named: true,
        folder: "/Users/kikki/work",
        machine: null,
        active: true,
        tabs: [{ id: "tb1", index: 2, name: "claude-tab", named: true, active: true }],
      },
    ],
    panes: [
      {
        pane: "pn1",
        terminal: "t1",
        tab: "tb1",
        title: "Fix bug",
        name: "lead",
        cwd: "/Users/kikki/work",
        app: "claude-code",
        program: { key: "claude", name: "Claude Code", agent: true },
      },
    ],
    terminals: [
      {
        address: "t1",
        argv: ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "claude", "--resume", "sess-42"],
        cwd: "/Users/kikki/work",
        title: "Fix bug",
      },
    ],
  });

  const curr = createSnapshot({
    machines: [{ name: null, layout: "ready" }],
    spaces: [
      {
        id: "sp1",
        name: "work",
        named: true,
        folder: "/Users/kikki/work",
        machine: null,
        active: true,
        tabs: [{ id: "tb2", index: 1, name: "1", named: false, active: true }],
      },
    ],
    panes: [
      {
        pane: "pn2",
        terminal: "t2",
        tab: "tb2",
        cwd: "/Users/kikki/work",
        program: { key: "shell", name: "zsh", agent: false, shell: true },
      },
    ],
    terminals: [{ address: "t2", argv: ["/bin/zsh", "-l"], cwd: "/Users/kikki/work" }],
  });

  const entries = diffSnapshots(prev, curr, { now: 1_700_000_000_000 });
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.deepEqual(Object.keys(entry).sort(), [
    "closedAt",
    "closedKind",
    "id",
    "machine",
    "panes",
    "spaceFolder",
    "spaceId",
    "spaceName",
    "spaceNamed",
    "tabId",
    "tabIndex",
    "tabName",
    "tabNamed",
  ]);
  assert.deepEqual(Object.keys(entry.panes[0]).sort(), [
    "app",
    "argv",
    "cwd",
    "isAgent",
    "mod",
    "paneId",
    "paneName",
    "programKey",
    "programName",
    "props",
    "rawArgv",
    "resumeKind",
    "resumeSessionId",
    "terminal",
    "title",
  ]);
  assert.equal(entry.closedKind, "tab");
  assert.equal(entry.tabIndex, 2);
  assert.equal(entry.panes[0].resumeKind, "claude");
  assert.equal(entry.panes[0].resumeSessionId, "sess-42");

  const merged = mergeClosedEntries({ version: 1, items: entries }, [], curr.spaces, []);
  assert.equal(merged.length, 1);
  const plan = reopenResolveRestorePlan(merged[0], curr.spaces, []);
  assert.equal(plan.mode, "same-space-tab");
  assert.equal(plan.tabIndex, 2);
  assert.deepEqual(plan.panes[0].argv, ["claude", "--resume", "sess-42"]);
});

test("diffSnapshots detects pane, tab, and space closures while steady state emits nothing", () => {
  const seqRef = { current: 0 };
  const machines = [
    { name: null, layout: "ready" },
    { name: "vps", layout: "ready" },
  ];

  const baseState = {
    machines,
    spaces: [
      {
        id: "sp1",
        name: "local-proj",
        named: false,
        folder: "/Users/kikki/proj",
        machine: null,
        active: true,
        tabs: [
          { id: "tb1", index: 1, name: "one", named: true, active: true },
          { id: "tb2", index: 2, name: "two", named: false, active: false },
        ],
      },
      {
        id: "vps/sp2",
        name: "vps-proj",
        named: true,
        folder: "/srv/proj",
        machine: "vps",
        active: false,
        tabs: [{ id: "vps/tb3", index: 1, name: "api", named: true, active: true }],
      },
    ],
    panes: [
      {
        pane: "pn1",
        terminal: "t1",
        tab: "tb1",
        cwd: "/Users/kikki/proj",
        program: { key: "shell", name: "zsh", shell: true, agent: false },
      },
      {
        pane: "pn2",
        terminal: "t2",
        tab: "tb1",
        cwd: "/Users/kikki/proj",
        app: "codex",
        program: { key: "codex", name: "Codex", agent: true },
      },
      {
        pane: "pn3",
        mod: "herdr-annotator",
        props: { surface: "diff", cwd: "/Users/kikki/proj" },
        tab: "tb2",
        title: "Annotator",
      },
      {
        pane: "vps/pn4",
        terminal: "vps/t4",
        tab: "vps/tb3",
        cwd: "/srv/proj",
        program: { key: "claude", name: "Claude Code", agent: true },
      },
    ],
    terminals: [
      { address: "t1", argv: ["/bin/zsh", "-l"], cwd: "/Users/kikki/proj" },
      {
        address: "t2",
        argv: ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "codex"],
        cwd: "/Users/kikki/proj",
      },
      {
        address: "vps/t4",
        argv: ["/bin/bash", "-lc", '"$@"; exec "$0" -li', "/bin/bash", "claude", "--resume", "--bad"],
        cwd: "/srv/proj",
      },
    ],
  };

  const snap0 = createSnapshot(baseState);
  // Steady state (same structure, different tab active / order) returns []
  const snapSteady = createSnapshot({
    ...baseState,
    spaces: [
      {
        ...baseState.spaces[0],
        tabs: [
          { ...baseState.spaces[0].tabs[1], index: 1, active: true },
          { ...baseState.spaces[0].tabs[0], index: 2, active: false },
        ],
      },
      baseState.spaces[1],
    ],
  });
  assert.deepEqual(diffSnapshots(snap0, snapSteady, { now: 1000, seqRef }), []);

  // 1) Pane close (pn2 closed inside tb1)
  const snapPaneClosed = createSnapshot({
    ...baseState,
    panes: baseState.panes.filter((p) => p.pane !== "pn2"),
  });
  const paneClosures = diffSnapshots(snap0, snapPaneClosed, { now: 2000, seqRef });
  assert.equal(paneClosures.length, 1);
  assert.equal(paneClosures[0].closedKind, "pane");
  assert.equal(paneClosures[0].panes[0].paneId, "pn2");
  assert.equal(paneClosures[0].panes[0].argv[0], "codex");
  assert.equal(paneClosures[0].panes[0].resumeKind, "codex");

  // 2) Tab close (tb2 closed inside sp1, containing mod pane pn3)
  const snapTabClosed = createSnapshot({
    ...baseState,
    spaces: [
      { ...baseState.spaces[0], tabs: [baseState.spaces[0].tabs[0]] },
      baseState.spaces[1],
    ],
    panes: baseState.panes.filter((p) => p.tab !== "tb2"),
  });
  const tabClosures = diffSnapshots(snap0, snapTabClosed, { now: 3000, seqRef });
  assert.equal(tabClosures.length, 1);
  assert.equal(tabClosures[0].closedKind, "tab");
  assert.equal(tabClosures[0].tabId, "tb2");
  assert.equal(tabClosures[0].tabIndex, 2);
  assert.equal(tabClosures[0].panes[0].mod, "herdr-annotator");

  // 3) Space close (vps/sp2 closed while ready)
  const snapSpaceClosed = createSnapshot({
    ...baseState,
    spaces: [baseState.spaces[0]],
    panes: baseState.panes.filter((p) => p.pane !== "vps/pn4"),
  });
  const spaceClosures = diffSnapshots(snap0, snapSpaceClosed, { now: 4000, seqRef });
  assert.equal(spaceClosures.length, 1);
  assert.equal(spaceClosures[0].closedKind, "space");
  assert.equal(spaceClosures[0].machine, "vps");
  assert.equal(spaceClosures[0].spaceNamed, true);
  assert.equal(spaceClosures[0].panes[0].resumeKind, "claude");
  assert.equal(spaceClosures[0].panes[0].resumeSessionId, null);
});

test("diffSnapshots skips loading/unavailable machines, empty tabs, and annotator-request-bridge panes", () => {
  const prevLoading = createSnapshot({
    machines: [{ name: null, layout: "loading" }],
    spaces: [{ id: "sp1", name: "local", folder: "/repo", machine: null, tabs: [{ id: "tb1", index: 1, name: "1" }] }],
    panes: [{ pane: "pn1", terminal: "t1", tab: "tb1", cwd: "/repo" }],
  });
  const currReadyGone = createSnapshot({
    machines: [{ name: null, layout: "ready" }],
    spaces: [],
    panes: [],
  });
  assert.deepEqual(diffSnapshots(prevLoading, currReadyGone, { now: 1000 }), []);

  // Remote disconnect (ready -> unavailable) does not fabricate closures,
  // while a local ready closure in the SAME frame IS captured.
  const prevBothReady = createSnapshot({
    machines: [
      { name: null, layout: "ready" },
      { name: "vps", layout: "ready" },
    ],
    spaces: [
      { id: "sp1", name: "local", folder: "/repo", machine: null, tabs: [{ id: "tb1", index: 1, name: "1" }] },
      { id: "vps/s9", name: "remote", folder: "/srv", machine: "vps", tabs: [{ id: "vps/t9", index: 1, name: "1" }] },
    ],
    panes: [
      { pane: "pn1", terminal: "t1", tab: "tb1", cwd: "/repo" },
      { pane: "vps/p9", terminal: "vps/t9", tab: "vps/t9", cwd: "/srv" },
    ],
  });
  const currRemoteOffline = createSnapshot({
    machines: [
      { name: null, layout: "ready" },
      { name: "vps", layout: "unavailable" },
    ],
    spaces: [{ id: "sp1", name: "local", folder: "/repo", machine: null, tabs: [] }],
    panes: [],
  });
  const mixedClosures = diffSnapshots(prevBothReady, currRemoteOffline, { now: 2000 });
  assert.equal(mixedClosures.length, 1);
  assert.equal(mixedClosures[0].spaceId, "sp1");

  // Empty tab & annotator-request-bridge panes are ignored
  assert.equal(isIgnoredPane({ pane: "b1", mod: "annotator-request-bridge" }), true);
  assert.equal(isIgnoredPane({ pane: "b2", mod: "other", props: { bridgeAckPath: "/tmp/ack.json" } }), true);
  assert.equal(isIgnoredPane({ pane: "b3", mod: "other", props: { bridge: true } }), true);

  const prevWithBridgeAndEmpty = createSnapshot({
    machines: [{ name: null, layout: "ready" }],
    spaces: [
      {
        id: "sp1",
        name: "local",
        folder: "/repo",
        machine: null,
        tabs: [
          { id: "tb-empty", index: 1, name: "empty" },
          { id: "tb-bridge", index: 2, name: "bridge" },
          { id: "tb-mixed", index: 3, name: "mixed" },
        ],
      },
    ],
    panes: [
      { pane: "pn-bridge-1", mod: "annotator-request-bridge", tab: "tb-bridge" },
      { pane: "pn-bridge-2", mod: "custom", props: { bridge: true }, tab: "tb-mixed" },
      { pane: "pn-real", terminal: "t-real", tab: "tb-mixed", cwd: "/repo" },
    ],
  });
  const currReduced = createSnapshot({
    machines: [{ name: null, layout: "ready" }],
    spaces: [{ id: "sp1", name: "local", folder: "/repo", machine: null, tabs: [] }],
    panes: [],
  });
  const filteredClosures = diffSnapshots(prevWithBridgeAndEmpty, currReduced, { now: 3000 });
  assert.equal(filteredClosures.length, 1);
  assert.equal(filteredClosures[0].tabId, "tb-mixed");
  assert.deepEqual(
    filteredClosures[0].panes.map((p) => p.paneId),
    ["pn-real"],
  );
});

test("prependClosedEntries deduplicates repeated frames and caps history at 40 newest-first", () => {
  const entry = {
    id: "closed-1000-1",
    closedAt: 1000,
    closedKind: "pane",
    spaceId: "sp1",
    spaceName: "work",
    spaceNamed: false,
    spaceFolder: "/repo",
    machine: null,
    tabId: "tb1",
    tabName: "1",
    tabNamed: false,
    tabIndex: 1,
    panes: [{ paneId: "pn1", terminal: "t1" }],
  };

  const first = prependClosedEntries(null, [entry]);
  assert.equal(first.changed, true);
  assert.equal(first.history.version, 1);
  assert.equal(first.history.items.length, 1);

  // Repeated frame with different id but identical paneId/terminal is deduplicated
  const repeat = prependClosedEntries(first.history, [{ ...entry, id: "closed-1005-2" }]);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.history.items.length, 1);

  // Capped at 40 newest first
  const existing = {
    version: 1,
    items: Array.from({ length: 40 }, (_, i) => ({
      ...entry,
      id: `old-${i}`,
      panes: [{ paneId: `pn-old-${i}`, terminal: `t-old-${i}` }],
    })),
  };
  const capped = prependClosedEntries(existing, [
    { ...entry, id: "brand-new", panes: [{ paneId: "pn-new", terminal: "t-new" }] },
  ]);
  assert.equal(capped.changed, true);
  assert.equal(capped.history.items.length, MAX_CLOSED_HISTORY);
  assert.equal(capped.history.items[0].id, "brand-new");
  assert.equal(capped.history.items[39].id, "old-38");
});

test("reopenLastClosed restores recorded entry, pops history, updates dismissed, and uses core fallback when empty", async () => {
  // 1) Recorded tab entry -> same-space-tab + clamped tab.move + Japanese toast
  const sharedMap = new Map([
    [
      CLOSED_HISTORY_KEY,
      {
        version: 1,
        items: [
          {
            id: "c-new",
            closedAt: 5000,
            closedKind: "tab",
            spaceId: "sp1",
            spaceName: "work",
            spaceNamed: false,
            spaceFolder: "/Users/kikki/work",
            machine: null,
            tabId: "tb-gone",
            tabName: "build",
            tabNamed: true,
            tabIndex: 1,
            panes: [
              {
                paneId: "pn-x",
                paneName: "runner",
                terminal: "t-x",
                cwd: "/Users/kikki/work",
                argv: ["npm", "test"],
              },
            ],
          },
          {
            id: "c-older",
            closedAt: 1000,
            closedKind: "pane",
            spaceId: "sp1",
            tabId: "tb1",
            panes: [{ paneId: "pn-y", terminal: "t-y", cwd: "/Users/kikki/work" }],
          },
        ],
      },
    ],
    [DISMISSED_TERMINALS_KEY, ["t-prev"]],
  ]);

  let liveSpaces = [
    {
      id: "sp1",
      name: "work",
      folder: "/Users/kikki/work",
      machine: null,
      active: true,
      tabs: [
        { id: "tb1", index: 1, name: "1", active: true },
        { id: "tb2", index: 2, name: "2", active: false },
      ],
    },
  ];
  let livePanes = [{ pane: "pn1", tab: "tb1", cwd: "/Users/kikki/work", focused: true }];
  const runCalls = [];
  const notices = [];

  const r1 = await reopenLastClosed({
    shared: (k) => sharedMap.get(k),
    setShared: (k, v) => sharedMap.set(k, v),
    spaces: () => liveSpaces,
    panes: () => livePanes,
    terminals: () => [],
    run: (name, args) => {
      runCalls.push({ name, args });
      if (name === "tab.new") {
        liveSpaces = [
          {
            ...liveSpaces[0],
            tabs: [...liveSpaces[0].tabs, { id: "tb-restored", index: 3, name: "build" }],
          },
        ];
        livePanes = [...livePanes, { pane: "pn-restored", tab: "tb-restored" }];
      }
    },
    sleep: async () => {},
    checkPathExists: async () => true,
    notify: (n) => notices.push(n),
  });

  assert.equal(r1.ok, true);
  assert.ok(runCalls.some((c) => c.name === "tab.new" && c.args.space === "sp1" && c.args.name === "build"));
  assert.ok(runCalls.some((c) => c.name === "tab.move" && c.args.id === "tb-restored" && c.args.index === 1));
  assert.ok(runCalls.some((c) => c.name === "pane.rename" && c.args.pane === "pn-restored" && c.args.name === "runner"));
  assert.equal(runCalls.some((c) => c.name.startsWith("terminal.send") || c.name === "hc"), false);

  const nextHistory = sharedMap.get(CLOSED_HISTORY_KEY);
  assert.deepEqual(
    nextHistory.items.map((x) => x.id),
    ["c-older"],
  );
  assert.equal(sharedMap.get(DISMISSED_TERMINALS_KEY)[0], "t-x");
  assert.equal(notices[0].level, "success");

  // 2) Core terminals() fallback when CLOSED_HISTORY_KEY is empty
  sharedMap.set(CLOSED_HISTORY_KEY, { version: 1, items: [] });
  const coreRuns = [];
  const coreNotices = [];
  const r2 = await reopenLastClosed({
    shared: (k) => sharedMap.get(k),
    setShared: (k, v) => sharedMap.set(k, v),
    spaces: () => liveSpaces,
    panes: () => livePanes,
    terminals: () => [
      { address: "t-x", state: "finished", finished_ms: 9999, cwd: "/Users/kikki/work", argv: ["zsh"] }, // already dismissed!
      { address: "t-sub", state: "finished", parent: "t1", finished_ms: 9500, argv: ["codex"] }, // un-kept sub-agent
      {
        address: "t-core",
        state: "finished",
        finished_ms: 8000,
        cwd: "/Users/kikki/work",
        argv: ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "claude", "--resume", "cl-99"],
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1", where: "work / 1" },
      },
    ],
    run: (name, args) => coreRuns.push({ name, args }),
    sleep: async () => {},
    checkPathExists: async () => true,
    notify: (n) => coreNotices.push(n),
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.entry.source, "core");
  assert.ok(
    coreRuns.some(
      (c) =>
        c.name === "terminal.open" &&
        c.args.place === "right" &&
        Array.isArray(c.args.argv) &&
        c.args.argv.join(" ") === "claude --resume cl-99",
    ),
  );
  assert.equal(sharedMap.get(DISMISSED_TERMINALS_KEY)[0], "t-core");
  assert.match(coreNotices[0].title, /会話を再開しました/);

  // 3) Empty history + no finished terminals -> info toast, zero run calls
  const emptyRuns = [];
  const emptyNotices = [];
  const r3 = await reopenLastClosed({
    shared: (k) => sharedMap.get(k),
    setShared: (k, v) => sharedMap.set(k, v),
    spaces: () => liveSpaces,
    panes: () => livePanes,
    terminals: () => [
      { address: "t-core", state: "finished", finished_ms: 8000, labels: { "herdr.space": "sp1", "herdr.tab": "tb1" } },
    ],
    run: (name, args) => emptyRuns.push({ name, args }),
    notify: (n) => emptyNotices.push(n),
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, "empty");
  assert.equal(emptyRuns.length, 0);
  assert.equal(emptyNotices[0].level, "info");
});

test("reopenLastClosed matches real Claude & Codex transcripts via bounded Node scan and restores missing cwd via recreate-space", async () => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-board-tabs-test-"));
  const projDir = path.join(tmpHome, "repo");
  await fs.mkdir(projDir, { recursive: true });

  try {
    // 1-level-deep Claude transcript + nested subagent transcript (must be ignored!)
    const claudeProjDir = path.join(tmpHome, ".claude", "projects", "-tmp-repo");
    const claudeSubDir = path.join(claudeProjDir, "parent-sess", "subagents");
    await fs.mkdir(claudeSubDir, { recursive: true });

    const claudeId = "11111111-2222-3333-4444-555555555555";
    await fs.writeFile(
      path.join(claudeProjDir, `${claudeId}.jsonl`),
      [
        JSON.stringify({ type: "user", sessionId: claudeId, cwd: projDir }),
        JSON.stringify({ type: "ai-title", aiTitle: "Fix board tabs" }),
      ].join("\n") + "\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(claudeSubDir, "nested-subagent.jsonl"),
      JSON.stringify({ type: "user", sessionId: "nested-subagent", cwd: projDir }) + "\n",
      "utf8",
    );

    // Codex rollout transcript
    const codexDir = path.join(tmpHome, ".codex", "sessions", "2026", "12", "07");
    await fs.mkdir(codexDir, { recursive: true });
    const codexId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    await fs.writeFile(
      path.join(codexDir, `rollout-2026-12-07-${codexId}.jsonl`),
      [
        JSON.stringify({ type: "session_meta", payload: { id: codexId, cwd: projDir } }),
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "Verify Codex resume" } }),
      ].join("\n") + "\n",
      "utf8",
    );

    const closedAt = Date.now();
    const sharedStore = new Map([
      [
        CLOSED_HISTORY_KEY,
        {
          version: 1,
          items: [
            {
              id: "closed-codex",
              closedAt,
              closedKind: "space",
              spaceId: "sp-gone",
              spaceName: "gone-space",
              spaceNamed: true,
              spaceFolder: path.join(projDir, "deleted-subdir"),
              machine: null,
              tabId: "tb-gone",
              tabName: "codex",
              tabNamed: true,
              tabIndex: 1,
              panes: [
                {
                  paneId: "pn-c",
                  terminal: "t-c",
                  cwd: projDir,
                  argv: ["codex"],
                  resumeKind: "codex",
                  resumeSessionId: null,
                },
              ],
            },
            {
              id: "closed-claude",
              closedAt: closedAt - 1000,
              closedKind: "pane",
              spaceId: "sp1",
              spaceName: "repo",
              spaceNamed: false,
              spaceFolder: projDir,
              machine: null,
              tabId: "tb1",
              tabName: "1",
              tabNamed: false,
              tabIndex: 1,
              panes: [
                {
                  paneId: "pn-cl",
                  terminal: "t-cl",
                  cwd: projDir,
                  argv: ["claude"],
                  resumeKind: "claude",
                  resumeSessionId: null,
                },
              ],
            },
          ],
        },
      ],
    ]);

    const realExec = async (cmd, args) => {
      assert.equal(cmd, "node");
      assert.equal(args[0], "-e");
      assert.equal(args[1], SCAN_TRANSCRIPTS_SCRIPT);
      const { stdout, stderr } = await execFileAsync(process.execPath, args.slice(0), {
        timeout: 8000,
      });
      return { code: 0, stdout, stderr };
    };

    const checkExists = async (p) => {
      try {
        await fs.access(p);
        return true;
      } catch {
        return false;
      }
    };

    const codexRuns = [];
    const codexNotices = [];
    const resCodex = await reopenLastClosed({
      shared: (k) => sharedStore.get(k),
      setShared: (k, v) => sharedStore.set(k, v),
      spaces: () => [{ id: "sp1", name: "repo", folder: projDir, machine: null, tabs: [{ id: "tb1", index: 1 }] }],
      panes: () => [{ pane: "pn1", tab: "tb1", cwd: projDir, focused: true }],
      terminals: () => [],
      run: (name, args) => codexRuns.push({ name, args }),
      exec: realExec,
      home: () => tmpHome,
      checkPathExists: checkExists,
      notify: (n) => codexNotices.push(n),
    });

    assert.equal(resCodex.ok, true);
    assert.equal(resCodex.plan.mode, "recreate-space");
    assert.deepEqual(resCodex.plan.panes[0].argv, ["codex", "resume", codexId]);
    assert.deepEqual(codexRuns[0], {
      name: "space.new",
      args: {
        name: "gone-space",
        folder: projDir,
        tab: "codex",
        argv: ["codex", "resume", codexId],
        machine: "",
      },
    });
    assert.equal(codexNotices[0].level, "success");

    // Second reopen pops "closed-claude" and resumes Claude transcript (NOT nested subagent!)
    const claudeRuns = [];
    const resClaude = await reopenLastClosed({
      shared: (k) => sharedStore.get(k),
      setShared: (k, v) => sharedStore.set(k, v),
      spaces: () => [{ id: "sp1", name: "repo", folder: projDir, machine: null, tabs: [{ id: "tb1", index: 1 }] }],
      panes: () => [{ pane: "pn1", tab: "tb1", cwd: projDir, focused: true }],
      terminals: () => [],
      run: (name, args) => claudeRuns.push({ name, args }),
      exec: realExec,
      home: () => tmpHome,
      checkPathExists: checkExists,
      notify: () => {},
    });
    assert.equal(resClaude.ok, true);
    assert.equal(resClaude.plan.mode, "same-tab-split");
    assert.deepEqual(resClaude.plan.panes[0].argv, ["claude", "--resume", claudeId]);
    assert.ok(
      claudeRuns.some(
        (c) =>
          c.name === "terminal.open" &&
          c.args.place === "right" &&
          c.args.argv.join(" ") === `claude --resume ${claudeId}`,
      ),
    );
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("diffSnapshots records multi-tab closed Space with ordered tabs and cross-mod parity, and reopenLastClosed restores all tabs", async () => {
  const prev = createSnapshot({
    machines: [{ name: null, layout: "ready" }],
    spaces: [
      {
        id: "sp-multi",
        name: "multi-space",
        named: true,
        folder: "/Users/kikki/multi",
        machine: null,
        active: true,
        tabs: [
          { id: "tb2", index: 2, name: "editor", named: true, active: true },
          { id: "tb1", index: 1, name: "shell", named: true, active: false },
          { id: "tb-empty", index: 3, name: "empty", named: false, active: false },
        ],
      },
    ],
    panes: [
      { pane: "pn1a", terminal: "t-1a", tab: "tb1", name: "left", cwd: "/Users/kikki/multi" },
      { pane: "pn1b", terminal: "t-1b", tab: "tb1", name: "right", cwd: "/Users/kikki/multi/sub" },
      { pane: "pn2a", terminal: "t-2a", tab: "tb2", name: "main", cwd: "/Users/kikki/multi/app" },
      { pane: "pn-bridge", mod: "annotator-request-bridge", tab: "tb-empty" },
    ],
    terminals: [
      { address: "t-1a", argv: ["/bin/zsh", "-l"], cwd: "/Users/kikki/multi" },
      { address: "t-1b", argv: ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "claude", "--resume", "c-1b"], cwd: "/Users/kikki/multi/sub" },
      { address: "t-2a", argv: ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "codex", "resume", "x-2a"], cwd: "/Users/kikki/multi/app" },
    ],
  });
  const curr = createSnapshot({
    machines: [{ name: null, layout: "ready" }],
    spaces: [],
    panes: [],
    terminals: [],
  });

  const entries = diffSnapshots(prev, curr, { now: 1_700_000_000_000 });
  assert.equal(entries.length, 1);
  const spaceEntry = entries[0];
  assert.equal(spaceEntry.closedKind, "space");
  assert.equal(spaceEntry.tabId, "tb2");
  assert.equal(spaceEntry.tabName, "editor");
  assert.equal(spaceEntry.panes.length, 1);
  assert.equal(spaceEntry.tabs.length, 2);
  assert.deepEqual(
    spaceEntry.tabs.map((t) => ({ name: t.tabName, index: t.tabIndex, active: t.active, panes: t.panes.length })),
    [
      { name: "shell", index: 1, active: false, panes: 2 },
      { name: "editor", index: 2, active: true, panes: 1 },
    ],
  );

  // Deduplication across non-primary tabs
  const prep1 = prependClosedEntries(null, [spaceEntry]);
  assert.equal(prep1.changed, true);
  const prepDup = prependClosedEntries(prep1.history, [
    {
      ...spaceEntry,
      id: "dup-pane-only",
      closedKind: "pane",
      tabs: undefined,
      panes: [spaceEntry.tabs[0].panes[0]],
    },
  ]);
  assert.equal(prepDup.changed, false);

  // Cross-mod parity with herdr-app-reopen
  const merged = mergeClosedEntries(prep1.history, [], [], []);
  const reopenPlan = reopenResolveRestorePlan(merged[0], [], []);
  assert.equal(reopenPlan.mode, "recreate-space");
  assert.equal(reopenPlan.tabs.length, 2);
  assert.equal(reopenPlan.destinationLabel, "Space「multi-space」(2 タブ) を再作成して復元");

  // Full restore via reopenLastClosed
  const sharedMap = new Map([
    [CLOSED_HISTORY_KEY, prep1.history],
    [DISMISSED_TERMINALS_KEY, []],
  ]);
  let liveSpaces = [];
  let livePanes = [];
  const runCalls = [];
  const res = await reopenLastClosed({
    shared: (k) => sharedMap.get(k),
    setShared: (k, v) => sharedMap.set(k, v),
    spaces: () => liveSpaces,
    panes: () => livePanes,
    terminals: () => [],
    run: (name, args) => {
      runCalls.push({ name, args });
      if (name === "space.new") {
        liveSpaces = [{ id: "sp-r", name: args.name, tabs: [{ id: "tb-r1", index: 1, name: args.tab }] }];
        livePanes = [{ pane: "pn-r1a", tab: "tb-r1", focused: true }];
      } else if (name === "terminal.open") {
        livePanes = [...livePanes, { pane: "pn-r1b", tab: "tb-r1" }];
      } else if (name === "tab.new") {
        liveSpaces = [
          {
            ...liveSpaces[0],
            tabs: [...liveSpaces[0].tabs, { id: "tb-r2", index: 2, name: args.name }],
          },
        ];
        livePanes = [...livePanes, { pane: "pn-r2a", tab: "tb-r2", focused: true }];
      }
    },
    sleep: async () => {},
    checkPathExists: async () => true,
    notify: () => {},
  });

  assert.equal(res.ok, true);
  assert.equal(sharedMap.get(CLOSED_HISTORY_KEY).items.length, 0);
  const dismissed = sharedMap.get(DISMISSED_TERMINALS_KEY);
  assert.ok(dismissed.includes("t-1a"));
  assert.ok(dismissed.includes("t-1b"));
  assert.ok(dismissed.includes("t-2a"));
  assert.ok(runCalls.some((c) => c.name === "space.new" && c.args.tab === "shell"));
  assert.ok(runCalls.some((c) => c.name === "tab.new" && c.args.name === "editor"));
  assert.equal(runCalls.filter((c) => c.name === "tab.select").slice(-1)[0].args.id, "tb-r2");
});

test("reopenLastClosed leaves closed history and dismissed list untouched on polling timeout partial restoration", async () => {
  // 1) same-space-tab (2 panes) timeout
  const tabEntry = {
    id: "closed-tab-2p",
    closedAt: 5000,
    closedKind: "tab",
    spaceId: "sp1",
    spaceName: "work",
    spaceFolder: "/Users/kikki/work",
    machine: null,
    tabId: "tb-gone",
    tabName: "two-panes",
    tabNamed: true,
    tabIndex: 1,
    panes: [
      { paneId: "p1", terminal: "t-p1", cwd: "/Users/kikki/work" },
      { paneId: "p2", terminal: "t-p2", cwd: "/Users/kikki/work" },
    ],
  };
  const store1 = new Map([[CLOSED_HISTORY_KEY, { version: 1, items: [tabEntry] }], [DISMISSED_TERMINALS_KEY, []]]);
  const notices1 = [];
  const res1 = await reopenLastClosed({
    shared: (k) => store1.get(k),
    setShared: (k, v) => store1.set(k, v),
    spaces: () => [{ id: "sp1", name: "work", folder: "/Users/kikki/work", machine: null, tabs: [{ id: "tb-live", index: 1 }] }],
    panes: () => [{ pane: "pn-live", tab: "tb-live" }],
    run: () => {},
    sleep: async () => {},
    checkPathExists: async () => true,
    notify: (n) => notices1.push(n),
  });
  assert.equal(res1.ok, false);
  assert.equal(res1.partial, true);
  assert.equal(res1.reason, "partial_restore");
  assert.equal(notices1[0].level, "warning");
  assert.equal(store1.get(CLOSED_HISTORY_KEY).items.length, 1);
  assert.equal(store1.get(DISMISSED_TERMINALS_KEY).length, 0);

  // 2) recreate-space (2 tabs) space timeout & tab 2 timeout
  const space2TabEntry = {
    id: "closed-space-2t",
    closedAt: 6000,
    closedKind: "space",
    spaceId: "sp-gone",
    spaceName: "gone",
    spaceNamed: true,
    spaceFolder: "/Users/kikki/gone",
    machine: null,
    tabId: "tb1",
    tabName: "t1",
    tabNamed: true,
    tabIndex: 1,
    panes: [{ paneId: "p1", terminal: "t-s1", cwd: "/Users/kikki/gone" }],
    tabs: [
      { tabId: "tb1", tabName: "t1", tabNamed: true, tabIndex: 1, active: true, panes: [{ paneId: "p1", terminal: "t-s1", cwd: "/Users/kikki/gone" }] },
      { tabId: "tb2", tabName: "t2", tabNamed: true, tabIndex: 2, active: false, panes: [{ paneId: "p2", terminal: "t-s2", cwd: "/Users/kikki/gone" }] },
    ],
  };
  const store2a = new Map([[CLOSED_HISTORY_KEY, { version: 1, items: [space2TabEntry] }], [DISMISSED_TERMINALS_KEY, []]]);
  const res2a = await reopenLastClosed({
    shared: (k) => store2a.get(k),
    setShared: (k, v) => store2a.set(k, v),
    spaces: () => [],
    panes: () => [],
    run: () => {},
    sleep: async () => {},
    checkPathExists: async () => true,
    notify: () => {},
  });
  assert.equal(res2a.ok, false);
  assert.equal(res2a.partial, true);
  assert.equal(store2a.get(CLOSED_HISTORY_KEY).items.length, 1);
  assert.equal(store2a.get(DISMISSED_TERMINALS_KEY).length, 0);

  const store2b = new Map([[CLOSED_HISTORY_KEY, { version: 1, items: [space2TabEntry] }], [DISMISSED_TERMINALS_KEY, []]]);
  let sp2b = [];
  const res2b = await reopenLastClosed({
    shared: (k) => store2b.get(k),
    setShared: (k, v) => store2b.set(k, v),
    spaces: () => sp2b,
    panes: () => [{ pane: "pn-new-1", tab: "tb-new-1" }],
    run: (name) => {
      if (name === "space.new") {
        sp2b = [{ id: "sp-new", tabs: [{ id: "tb-new-1", index: 1 }] }];
      }
    },
    sleep: async () => {},
    checkPathExists: async () => true,
    notify: () => {},
  });
  assert.equal(res2b.ok, false);
  assert.equal(res2b.partial, true);
  assert.equal(store2b.get(CLOSED_HISTORY_KEY).items.length, 1);
  assert.equal(store2b.get(DISMISSED_TERMINALS_KEY).length, 0);

  // 3) recreate-space (1 tab, 2 panes) timeout
  const space1Tab2PaneEntry = {
    id: "closed-space-1t2p",
    closedAt: 7000,
    closedKind: "space",
    spaceId: "sp-gone-2",
    spaceName: "gone2",
    spaceNamed: true,
    spaceFolder: "/Users/kikki/gone2",
    machine: null,
    tabId: "tb1",
    tabName: "t1",
    tabNamed: true,
    tabIndex: 1,
    panes: [
      { paneId: "p1", terminal: "t-a", cwd: "/Users/kikki/gone2" },
      { paneId: "p2", terminal: "t-b", cwd: "/Users/kikki/gone2" },
    ],
  };
  const store3 = new Map([[CLOSED_HISTORY_KEY, { version: 1, items: [space1Tab2PaneEntry] }], [DISMISSED_TERMINALS_KEY, []]]);
  const res3 = await reopenLastClosed({
    shared: (k) => store3.get(k),
    setShared: (k, v) => store3.set(k, v),
    spaces: () => [],
    panes: () => [],
    run: () => {},
    sleep: async () => {},
    checkPathExists: async () => true,
    notify: () => {},
  });
  assert.equal(res3.ok, false);
  assert.equal(res3.partial, true);
  assert.equal(store3.get(CLOSED_HISTORY_KEY).items.length, 1);
  assert.equal(store3.get(DISMISSED_TERMINALS_KEY).length, 0);
});

test("session-history scanTranscripts falls back to mise node and keeps nodeScanCandidates parity with herdr-app-reopen", async () => {
  assert.deepEqual(
    nodeScanCandidates("/Users/kikki///", 45),
    reopenNodeScanCandidates("/Users/kikki///", 45),
  );

  const calls = [];
  const okRes = await scanTranscripts({
    homeDir: "/Users/kikki/",
    limit: 20,
    exec: async (command, args) => {
      calls.push({ command, args });
      if (command === "node") {
        throw new Error("'herdr.exec': cannot run node: No such file or directory (os error 2)");
      }
      if (command === "/Users/kikki/.local/share/mise/installs/node/latest/bin/node") {
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              kind: "codex",
              id: "codex-mise-1",
              title: null,
              lastPrompt: "verify fallback",
              cwd: "/Users/kikki/proj",
              branch: "main",
              modifiedMs: 555555,
              path: "/Users/kikki/.codex/sessions/2026/12/07/rollout-codex-mise-1.jsonl",
            },
          ]),
          stderr: "",
        };
      }
      throw new Error(`unexpected candidate: ${command}`);
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.sessions.length, 1);
  assert.equal(okRes.sessions[0].id, "codex-mise-1");
  assert.deepEqual(
    calls.map((c) => c.command),
    ["node", "/Users/kikki/.local/share/mise/installs/node/latest/bin/node"],
  );

  const errCalls = [];
  const failRes = await scanTranscripts({
    homeDir: "/Users/kikki",
    exec: async (command) => {
      errCalls.push(command);
      return { code: 1, stdout: "", stderr: "unexpected runtime failure" };
    },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error, "unexpected runtime failure");
  assert.deepEqual(errCalls, ["node"]);
});

test("session-history closedEntryHeading prefers named tab, skips path titles, and matches herdr-app-reopen", () => {
  const cases = [
    [
      {
        closedKind: "tab",
        tabName: "reopen-verify",
        tabNamed: true,
        panes: [
          {
            title: "~/COS/projects/herdr-plugins/repos/herdr-plugins-mod · agent-board-mod",
            programName: "Shell",
            argv: null,
          },
        ],
      },
      null,
      "reopen-verify",
    ],
    [
      {
        closedKind: "tab",
        tabName: "1",
        tabNamed: false,
        panes: [
          {
            title: "~/COS/projects/herdr-plugins/repos/herdr-plugins-mod · agent-board-mod",
            programName: "zsh",
            argv: null,
          },
        ],
      },
      null,
      "zsh",
    ],
    [
      {
        closedKind: "pane",
        tabName: "1",
        tabNamed: false,
        panes: [{ title: "✳ ~/COS/proj", programName: "Claude Code" }],
      },
      null,
      "Claude Code",
    ],
    [
      {
        closedKind: "pane",
        tabName: "1",
        tabNamed: false,
        panes: [{ title: "/Users/kikki/proj", programName: "zsh" }],
      },
      null,
      "zsh",
    ],
    [
      {
        closedKind: "pane",
        tabName: "1",
        tabNamed: false,
        panes: [{ title: "C:\\Users\\kikki\\proj", programName: "pwsh" }],
      },
      null,
      "pwsh",
    ],
    [
      {
        closedKind: "pane",
        tabName: "1",
        tabNamed: false,
        panes: [{ title: "✳ Fix login flow", programName: "Claude Code" }],
      },
      null,
      "Fix login flow",
    ],
    [
      {
        closedKind: "tab",
        tabName: "reopen-verify",
        tabNamed: true,
        panes: [{ paneName: "lead", mod: "annotator", argv: ["npm", "test"], programName: "node" }],
      },
      { id: "s1", title: "Transcript Title" },
      "Transcript Title",
    ],
  ];

  for (const [entry, transcript, expected] of cases) {
    assert.equal(closedEntryHeading(entry, transcript), expected);
    assert.equal(closedEntryHeading(entry, transcript), reopenClosedEntryHeading(entry, transcript));
  }
});
