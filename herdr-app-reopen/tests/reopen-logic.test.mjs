import test from "node:test";
import assert from "node:assert/strict";

import {
  CLOSED_HISTORY_KEY,
  DISMISSED_TERMINALS_KEY,
  MAX_CLOSED_HISTORY,
  MAX_DISMISSED_TERMINALS,
  addDismissedTerminal,
  closedEntryHeading,
  executeRestorePlan,
  findBestSpaceForCwd,
  formatRelativeTime,
  matchTranscriptForPane,
  matchesSearchQuery,
  mergeClosedEntries,
  normalizeFinishedTerminal,
  popClosedEntry,
  resolveConversationRestorePlan,
  resolveRestorePlan,
  shortPath,
  unwrapTerminalArgv,
} from "../reopen-logic.js";

test("unwrapTerminalArgv unwraps Herdr login-shell wrapper, plain shells, and agent commands safely", () => {
  assert.deepEqual(
    unwrapTerminalArgv(["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "claude"]),
    {
      argv: ["claude"],
      resumeKind: "claude",
      resumeSessionId: null,
      isPlainShell: false,
    },
  );

  assert.deepEqual(
    unwrapTerminalArgv([
      "/bin/zsh",
      "-lic",
      '"$@"; exec "$0" -li',
      "/bin/zsh",
      "codex",
      "--no-daemon",
      "resume",
      "019f-abc",
    ]),
    {
      argv: ["codex", "--no-daemon", "resume", "019f-abc"],
      resumeKind: "codex",
      resumeSessionId: "019f-abc",
      isPlainShell: false,
    },
  );

  // Rejects flag-like malicious session IDs
  assert.deepEqual(
    unwrapTerminalArgv([
      "/bin/zsh",
      "-lic",
      '"$@"; exec "$0" -li',
      "/bin/zsh",
      "claude",
      "--resume",
      "--evil-flag",
    ]),
    {
      argv: ["claude"],
      resumeKind: "claude",
      resumeSessionId: null,
      isPlainShell: false,
    },
  );

  // Plain shell with no agent metadata
  assert.deepEqual(unwrapTerminalArgv(["/bin/zsh", "-l"]), {
    argv: null,
    resumeKind: null,
    resumeSessionId: null,
    isPlainShell: true,
  });

  // Plain shell running Claude Code detected via program/app/foreground
  assert.deepEqual(
    unwrapTerminalArgv(
      ["/bin/zsh", "-l"],
      { name: "claude", argv: ["claude"] },
      { key: "claude", name: "Claude Code", agent: true },
      "claude-code",
    ),
    {
      argv: ["claude"],
      resumeKind: "claude",
      resumeSessionId: null,
      isPlainShell: false,
    },
  );

  // Explicit user shell script is NOT unwrapped as plain shell
  assert.deepEqual(unwrapTerminalArgv(["/bin/zsh", "-c", "git status"]), {
    argv: ["/bin/zsh", "-c", "git status"],
    resumeKind: null,
    resumeSessionId: null,
    isPlainShell: false,
  });
});

test("normalizeFinishedTerminal and mergeClosedEntries deduplicate, filter dismissed, and sort newest-first", () => {
  const liveSpaces = [
    {
      id: "sp1",
      name: "herdr-plugins",
      named: false,
      folder: "/Users/kikki/proj",
      machine: null,
      tabs: [{ id: "tb1", index: 2, name: "main", named: true }],
    },
  ];

  const finishedLocal = normalizeFinishedTerminal(
    {
      address: "t1q",
      state: "finished",
      cwd: "/Users/kikki/proj",
      argv: ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "claude"],
      finished_ms: 2000,
      title: "Fix bugs",
      labels: {
        "herdr.space": "sp1",
        "herdr.tab": "tb1",
        where: "herdr-plugins / main",
      },
      program: { key: "claude", name: "Claude Code", agent: true },
    },
    liveSpaces,
  );
  assert.equal(finishedLocal.source, "core");
  assert.equal(finishedLocal.spaceId, "sp1");
  assert.equal(finishedLocal.tabIndex, 2);
  assert.equal(finishedLocal.tabNamed, true);
  assert.equal(finishedLocal.panes[0].resumeKind, "claude");

  const finishedRemote = normalizeFinishedTerminal({
    address: "vps/t9",
    state: "finished",
    cwd: "/srv/app",
    argv: ["/bin/bash", "-l"],
    finished_ms: 3000,
    labels: {
      "herdr.space": "sp9",
      "herdr.tab": "tb9",
      where: "remote-app / 1",
    },
  });
  assert.equal(finishedRemote.machine, "vps");
  assert.equal(finishedRemote.spaceId, "vps/sp9");
  assert.equal(finishedRemote.tabId, "vps/tb9");

  // Sub-agent without herdr.space/tab labels is excluded
  assert.equal(
    normalizeFinishedTerminal({
      address: "t-sub",
      state: "finished",
      parent: "t1q",
      argv: ["codex"],
    }),
    null,
  );

  const storedHistory = {
    version: 1,
    items: [
      {
        id: "closed-5000-1",
        closedAt: 5000,
        closedKind: "tab",
        spaceId: "sp1",
        spaceName: "herdr-plugins",
        spaceNamed: false,
        spaceFolder: "/Users/kikki/proj",
        machine: null,
        tabId: "tb-old",
        tabName: "work",
        tabNamed: true,
        tabIndex: 1,
        panes: [
          {
            paneId: "pn1",
            terminal: "t1q",
            cwd: "/Users/kikki/proj",
            argv: ["claude"],
            rawArgv: [],
            resumeKind: "claude",
            resumeSessionId: null,
          },
          {
            paneId: "pn2",
            terminal: "t2b",
            cwd: "/Users/kikki/proj",
            argv: null,
            rawArgv: ["/bin/zsh", "-l"],
            resumeKind: null,
            resumeSessionId: null,
          },
        ],
      },
    ],
  };

  const merged = mergeClosedEntries(
    storedHistory,
    [
      {
        address: "t1q", // duplicate of recorded pane
        state: "finished",
        cwd: "/Users/kikki/proj",
        argv: ["claude"],
        finished_ms: 2000,
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
      },
      {
        address: "t-dismissed",
        state: "finished",
        cwd: "/Users/kikki/proj",
        argv: ["codex"],
        finished_ms: 9000,
        labels: { "herdr.space": "sp1", "herdr.tab": "tb1" },
      },
      {
        address: "t-fresh",
        state: "finished",
        cwd: "/Users/kikki/other",
        argv: ["codex"],
        finished_ms: 4000,
        labels: { "herdr.space": "sp2", "herdr.tab": "tb2", where: "other / 1" },
      },
    ],
    liveSpaces,
    ["t-dismissed"],
  );

  assert.deepEqual(
    merged.map((m) => m.id),
    ["closed-5000-1", "core-t-fresh"],
  );
  assert.equal(merged[0].source, "recorded");
  assert.equal(merged[1].source, "core");
});

test("matchTranscriptForPane matches within ±30m, prefers closed sessions over liveAgents, and falls back to 24h", () => {
  const closedAt = 1_700_000_000_000;
  const transcripts = [
    {
      kind: "claude",
      id: "already-open",
      title: "Active Work",
      cwd: "/Users/kikki/proj",
      modifiedMs: closedAt - 60_000,
    },
    {
      kind: "claude",
      id: "closed-one",
      title: "Closed Work",
      cwd: "/Users/kikki/proj/",
      modifiedMs: closedAt - 120_000,
    },
    {
      kind: "claude",
      id: "day-old",
      title: "Yesterday",
      cwd: "/Users/kikki/other",
      modifiedMs: closedAt - 5 * 3600_000,
    },
    {
      kind: "claude",
      id: "too-old",
      title: "Week Old",
      cwd: "/Users/kikki/stale",
      modifiedMs: closedAt - 48 * 3600_000,
    },
  ];
  const liveAgents = [
    {
      app: "claude-code",
      program: { key: "claude" },
      cwd: "/Users/kikki/proj",
      title: "✳ Active Work",
    },
  ];

  // Prefers "closed-one" even though "already-open" is closer in time
  const m1 = matchTranscriptForPane(
    { resumeKind: "claude", resumeSessionId: null, cwd: "/Users/kikki/proj" },
    closedAt,
    transcripts,
    liveAgents,
  );
  assert.equal(m1?.id, "closed-one");

  // 24h fallback
  const m2 = matchTranscriptForPane(
    { resumeKind: "claude", resumeSessionId: null, cwd: "/Users/kikki/other" },
    closedAt,
    transcripts,
    [],
  );
  assert.equal(m2?.id, "day-old");

  // Beyond 24h returns null
  const m3 = matchTranscriptForPane(
    { resumeKind: "claude", resumeSessionId: null, cwd: "/Users/kikki/stale" },
    closedAt,
    transcripts,
    [],
  );
  assert.equal(m3, null);
});

test("findBestSpaceForCwd picks exact > longest prefix among local spaces only", () => {
  const spaces = [
    { id: "sp-remote", machine: "vps", folder: "/Users/kikki/proj/sub", index: 1, active: false, tabs: [] },
    { id: "sp-root", machine: null, folder: "/Users/kikki", index: 2, active: true, tabs: [] },
    { id: "sp-proj", machine: null, folder: "/Users/kikki/proj", index: 3, active: false, tabs: [{ id: "tb-p" }] },
  ];
  const panes = [{ pane: "pn1", tab: "tb-p", cwd: "/Users/kikki/proj/sub" }];

  assert.equal(findBestSpaceForCwd("/Users/kikki/proj/sub", spaces, panes)?.id, "sp-proj");
  assert.equal(findBestSpaceForCwd("/Users/kikki/proj/sub/deep", spaces, panes)?.id, "sp-proj");
  assert.equal(findBestSpaceForCwd("/Users/kikki/elsewhere", spaces, panes)?.id, "sp-root");
});

test("resolveRestorePlan and resolveConversationRestorePlan resolve original, current, split, and fresh launch modes", () => {
  const liveSpaces = [
    {
      id: "sp1",
      name: "proj",
      folder: "/Users/kikki/proj",
      machine: null,
      active: true,
      tabs: [{ id: "tb1", index: 1, name: "main", active: true }],
    },
  ];
  const livePanes = [
    { pane: "pn-live", tab: "tb1", cwd: "/Users/kikki/proj", focused: true },
  ];

  // 1) Same-tab split when spaceId and tabId are both live
  const closedInLiveTab = {
    id: "c1",
    closedAt: 1_700_000_000_000,
    closedKind: "pane",
    spaceId: "sp1",
    spaceName: "proj",
    spaceFolder: "/Users/kikki/proj",
    machine: null,
    tabId: "tb1",
    tabName: "main",
    tabNamed: true,
    tabIndex: 1,
    panes: [
      {
        cwd: "/Users/kikki/proj",
        argv: ["claude"],
        resumeKind: "claude",
        resumeSessionId: null,
      },
    ],
  };
  const transcripts = [
    {
      kind: "claude",
      id: "sess-123",
      title: "Fix API",
      cwd: "/Users/kikki/proj",
      modifiedMs: 1_700_000_000_000 - 10_000,
    },
  ];
  const planSplit = resolveRestorePlan(closedInLiveTab, liveSpaces, livePanes, {
    placement: "original",
    transcripts,
  });
  assert.equal(planSplit.mode, "same-tab-split");
  assert.equal(planSplit.survivingPaneId, "pn-live");
  assert.deepEqual(planSplit.panes[0].argv, ["claude", "--resume", "sess-123"]);
  assert.equal(planSplit.panes[0].resumed, true);

  // Fresh launch ignores matched transcript
  const planFresh = resolveRestorePlan(closedInLiveTab, liveSpaces, livePanes, {
    placement: "original",
    useResume: false,
    transcripts,
  });
  assert.deepEqual(planFresh.panes[0].argv, ["claude"]);
  assert.equal(planFresh.panes[0].resumed, false);

  // 2) Same-space-tab when tab is gone but space is live
  const closedTab = { ...closedInLiveTab, tabId: "tb-gone", tabIndex: 2 };
  const planTab = resolveRestorePlan(closedTab, liveSpaces, livePanes);
  assert.equal(planTab.mode, "same-space-tab");
  assert.equal(planTab.targetSpaceId, "sp1");
  assert.equal(planTab.tabIndex, 2);

  // 3) Recreate space when space is gone
  const closedSpace = {
    ...closedInLiveTab,
    spaceId: "sp-gone",
    spaceNamed: true,
    spaceName: "old-space",
  };
  const planSpace = resolveRestorePlan(closedSpace, liveSpaces, livePanes);
  assert.equal(planSpace.mode, "recreate-space");
  assert.equal(planSpace.spaceName, "old-space");

  // Conversation plan matches local space by cwd
  const convPlan = resolveConversationRestorePlan(
    { kind: "codex", id: "019f-conv", cwd: "/Users/kikki/proj/nested" },
    liveSpaces,
    livePanes,
    { placement: "matched-space-tab" },
  );
  assert.equal(convPlan.mode, "same-space-tab");
  assert.equal(convPlan.targetSpaceId, "sp1");
  assert.deepEqual(convPlan.panes[0].argv, ["codex", "resume", "019f-conv"]);
});

test("executeRestorePlan handles same-tab-split, clamped tab.move, multi-pane restore, missing cwd fallback, and remote skip", async () => {
  // 1) same-space-tab with clamped tab.move and multi-pane (terminal + mod)
  const calls1 = [];
  let spacesState = [{ id: "sp1", machine: null, tabs: [{ id: "tb1", index: 1 }] }];
  let panesState = [{ pane: "pn1", tab: "tb1", focused: true }];
  const plan1 = {
    mode: "same-space-tab",
    targetSpaceId: "sp1",
    tabIndex: 99,
    tabName: "restored",
    spaceFolder: "/Users/kikki/proj",
    machine: null,
    panes: [
      { cwd: "/Users/kikki/proj", argv: ["claude", "--resume", "s1"], paneName: "lead" },
      { mod: "annotator", props: { file: "README.md" }, paneName: "notes" },
    ],
  };

  const res1 = await executeRestorePlan(plan1, {
    run: (name, args) => {
      calls1.push({ name, args });
      if (name === "tab.new") {
        spacesState = [
          {
            id: "sp1",
            machine: null,
            tabs: [
              { id: "tb1", index: 1 },
              { id: "tb2", index: 2 },
            ],
          },
        ];
        panesState = [...panesState, { pane: "pn2", tab: "tb2" }];
      } else if (name === "pane.split") {
        panesState = [...panesState, { pane: "pn3", tab: "tb2" }];
      }
    },
    spaces: () => spacesState,
    panes: () => panesState,
    sleep: async () => {},
    checkPathExists: async () => true,
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.tabId, "tb2");
  // Clamped tab.move index=2 (<= tabCount=2) is skipped since already at index 2, or check clamp when tabIndex=1
  assert.deepEqual(calls1[0], {
    name: "tab.new",
    args: {
      space: "sp1",
      name: "restored",
      folder: "/Users/kikki/proj",
      argv: ["claude", "--resume", "s1"],
    },
  });
  assert.ok(calls1.some((c) => c.name === "pane.rename" && c.args.pane === "pn2" && c.args.name === "lead"));
  assert.ok(
    calls1.some(
      (c) =>
        c.name === "pane.split" &&
        c.args.direction === "right" &&
        c.args.mod === "annotator" &&
        c.args.props.file === "README.md",
    ),
  );
  assert.ok(calls1.some((c) => c.name === "pane.rename" && c.args.pane === "pn3" && c.args.name === "notes"));

  // Ensure tab.move clamps to 1..tabCount when moving left
  const callsMove = [];
  let spMove = [
    {
      id: "sp1",
      tabs: [
        { id: "t1", index: 1 },
        { id: "t2", index: 2 },
      ],
    },
  ];
  await executeRestorePlan(
    {
      mode: "same-space-tab",
      targetSpaceId: "sp1",
      tabIndex: 1,
      panes: [{ cwd: "/tmp", argv: null }],
      machine: null,
    },
    {
      run: (name, args) => {
        callsMove.push({ name, args });
        if (name === "tab.new") {
          spMove = [
            {
              id: "sp1",
              tabs: [
                { id: "t1", index: 1 },
                { id: "t2", index: 2 },
                { id: "t3", index: 3 },
              ],
            },
          ];
        }
      },
      spaces: () => spMove,
      panes: () => [],
      sleep: async () => {},
      checkPathExists: async () => true,
    },
  );
  assert.ok(callsMove.some((c) => c.name === "tab.move" && c.args.id === "t3" && c.args.index === 1));

  // 2) Missing local cwd falls back to existing parent directory and emits warning
  const callsFallback = [];
  const notices = [];
  const resFallback = await executeRestorePlan(
    {
      mode: "recreate-space",
      spaceName: "missing-test",
      spaceFolder: "/Users/kikki/gone/sub",
      tabName: "work",
      machine: null,
      panes: [{ cwd: "/Users/kikki/gone/sub", argv: ["codex", "resume", "x"] }],
    },
    {
      run: (name, args) => callsFallback.push({ name, args }),
      spaces: () => [],
      panes: () => [],
      sleep: async () => {},
      checkPathExists: async (p) => p === "/Users/kikki/gone",
      notify: (n) => notices.push(n),
    },
  );
  assert.equal(resFallback.ok, true);
  assert.match(resFallback.warning, /親フォルダ/);
  assert.equal(notices.length, 1);
  assert.deepEqual(callsFallback[0], {
    name: "space.new",
    args: {
      name: "missing-test",
      folder: "/Users/kikki/gone",
      tab: "work",
      argv: ["codex", "resume", "x"],
      machine: "",
    },
  });

  // 3) Remote machine skips checkPathExists completely
  let checkedLocal = false;
  const remoteCalls = [];
  await executeRestorePlan(
    {
      mode: "same-tab-split",
      targetSpaceId: "vps/sp1",
      targetTabId: "vps/tb1",
      survivingPaneId: "vps/pn1",
      machine: "vps",
      panes: [{ cwd: "/srv/remote-only", argv: ["claude"] }],
    },
    {
      run: (name, args) => remoteCalls.push({ name, args }),
      spaces: () => [],
      panes: () => [],
      checkPathExists: async () => {
        checkedLocal = true;
        return false;
      },
    },
  );
  assert.equal(checkedLocal, false);
  assert.ok(
    remoteCalls.some(
      (c) =>
        c.name === "terminal.open" &&
        c.args.place === "right" &&
        c.args.folder === "/srv/remote-only",
    ),
  );
  // Ensure no terminal input commands are ever issued
  assert.equal(
    remoteCalls.some((c) => c.name.startsWith("terminal.send") || c.name === "hc"),
    false,
  );
});

test("popClosedEntry, addDismissedTerminal, and display helpers enforce caps and formatting", () => {
  assert.equal(CLOSED_HISTORY_KEY, "herdr-reopen.closed-history");
  assert.equal(DISMISSED_TERMINALS_KEY, "herdr-reopen.dismissed-terminals");
  assert.equal(MAX_CLOSED_HISTORY, 40);
  assert.equal(MAX_DISMISSED_TERMINALS, 100);

  const items = Array.from({ length: 45 }, (_, i) => ({ id: `id-${i}` }));
  const popped = popClosedEntry({ version: 1, items }, "id-1");
  assert.equal(popped.version, 1);
  assert.equal(popped.items.length, 40);
  assert.equal(popped.items.some((x) => x.id === "id-1"), false);

  const many = Array.from({ length: 105 }, (_, i) => `t-${i}`);
  const dismissed = addDismissedTerminal(many, ["t-new", "t-0"]);
  assert.equal(dismissed.length, MAX_DISMISSED_TERMINALS);
  assert.equal(dismissed[0], "t-new");
  assert.equal(dismissed.filter((x) => x === "t-0").length, 1);

  assert.equal(shortPath("/Users/kikki/proj/a", "/Users/kikki"), "~/proj/a");
  assert.equal(formatRelativeTime(100_000, 110_000), "たった今");
  assert.equal(formatRelativeTime(0, 300_000), "");
  assert.equal(formatRelativeTime(100_000, 400_000), "5分前");
  assert.equal(
    closedEntryHeading({ closedKind: "pane", panes: [{ argv: ["claude"] }] }, { title: "Title" }),
    "Title",
  );
  assert.equal(matchesSearchQuery("claude proj", ["Claude Code", "~/proj/x"]), true);
  assert.equal(matchesSearchQuery("claude missing", ["Claude Code", "~/proj/x"]), false);
});

test("multi-tab closed Space preserves tab boundaries, names, and active tab across merge, plan, and execute", async () => {
  const closedSpaceEntry = {
    id: "closed-multi-space",
    closedAt: 1_700_000_000_000,
    closedKind: "space",
    spaceId: "sp-gone",
    spaceName: "multi-work",
    spaceNamed: true,
    spaceFolder: "/Users/kikki/work",
    machine: null,
    tabId: "tb-2",
    tabName: "backend",
    tabNamed: true,
    tabIndex: 2,
    panes: [
      {
        paneId: "pn-2a",
        paneName: "api",
        terminal: "t-2a",
        cwd: "/Users/kikki/work/api",
        argv: ["codex"],
        resumeKind: "codex",
        resumeSessionId: "codex-2a",
      },
    ],
    // Intentionally out-of-order tabs to verify ascending tabIndex normalization
    tabs: [
      {
        tabId: "tb-2",
        tabName: "backend",
        tabNamed: true,
        tabIndex: 2,
        active: true,
        panes: [
          {
            paneId: "pn-2a",
            paneName: "api",
            terminal: "t-2a",
            cwd: "/Users/kikki/work/api",
            argv: ["codex"],
            resumeKind: "codex",
            resumeSessionId: "codex-2a",
          },
          {
            paneId: "pn-2b",
            paneName: "diff",
            mod: "herdr-annotator",
            props: { surface: "diff" },
          },
        ],
      },
      {
        tabId: "tb-1",
        tabName: "frontend",
        tabNamed: true,
        tabIndex: 1,
        active: false,
        panes: [
          {
            paneId: "pn-1a",
            paneName: "ui",
            terminal: "t-1a",
            cwd: "/Users/kikki/work/web",
            argv: ["claude"],
            resumeKind: "claude",
            resumeSessionId: "claude-1a",
          },
          {
            paneId: "pn-1b",
            paneName: "tests",
            terminal: "t-1b",
            cwd: "/Users/kikki/work/web",
            argv: ["npm", "test"],
          },
        ],
      },
    ],
  };

  const legacySingleTabSpace = {
    id: "closed-legacy-space",
    closedAt: 1_699_000_000_000,
    closedKind: "space",
    spaceId: "sp-legacy",
    spaceName: "legacy",
    spaceNamed: true,
    spaceFolder: "/Users/kikki/legacy",
    tabId: "tb-leg",
    tabName: "1",
    tabNamed: false,
    tabIndex: 1,
    panes: [{ paneId: "pn-leg", terminal: "t-leg", cwd: "/Users/kikki/legacy" }],
  };

  const merged = mergeClosedEntries(
    { version: 1, items: [closedSpaceEntry, legacySingleTabSpace] },
    [
      // Non-primary tab terminal from closedSpaceEntry must be deduplicated
      { address: "t-1b", state: "finished", finished_ms: 9999, labels: { "herdr.space": "sp-gone" } },
    ],
    [],
    [],
  );

  assert.equal(merged.length, 2);
  assert.deepEqual(
    merged[0].tabs.map((t) => t.tabName),
    ["frontend", "backend"],
  );
  assert.equal(merged[1].tabs.length, 1);
  assert.equal(merged[1].tabs[0].panes[0].paneId, "pn-leg");

  const plan = resolveRestorePlan(merged[0], [], []);
  assert.equal(plan.mode, "recreate-space");
  assert.equal(plan.destinationLabel, "Space「multi-work」(2 タブ) を再作成して復元");
  assert.equal(plan.tabs.length, 2);
  assert.equal(plan.tabs[0].tabName, "frontend");
  assert.deepEqual(plan.tabs[0].panes[0].argv, ["claude", "--resume", "claude-1a"]);
  assert.equal(plan.tabs[1].tabName, "backend");
  assert.equal(plan.tabs[1].active, true);
  assert.deepEqual(plan.tabs[1].panes[0].argv, ["codex", "resume", "codex-2a"]);

  const calls = [];
  let spacesState = [];
  let panesState = [];
  const res = await executeRestorePlan(plan, {
    run: (name, args) => {
      calls.push({ name, args });
      if (name === "space.new") {
        spacesState = [
          {
            id: "sp-new",
            name: args.name,
            tabs: [{ id: "tb-new-1", index: 1, name: args.tab ?? "1" }],
          },
        ];
        panesState = [{ pane: "pn-new-1a", tab: "tb-new-1", focused: true }];
      } else if (name === "terminal.open") {
        const activeTabId =
          calls.filter((c) => c.name === "tab.select").slice(-1)[0]?.args?.id ?? "tb-new-1";
        panesState = [...panesState, { pane: "pn-new-1b", tab: activeTabId }];
      } else if (name === "tab.new") {
        spacesState = [
          {
            ...spacesState[0],
            tabs: [
              ...spacesState[0].tabs,
              { id: "tb-new-2", index: 2, name: args.name ?? "2" },
            ],
          },
        ];
        panesState = [...panesState, { pane: "pn-new-2a", tab: "tb-new-2", focused: true }];
      } else if (name === "pane.split") {
        panesState = [...panesState, { pane: "pn-new-2b", tab: "tb-new-2" }];
      }
    },
    spaces: () => spacesState,
    panes: () => panesState,
    sleep: async () => {},
    checkPathExists: async () => true,
  });

  assert.equal(res.ok, true);
  assert.equal(res.partial, false);
  assert.equal(res.spaceId, "sp-new");
  assert.equal(res.tabId, "tb-new-2");
  assert.deepEqual(calls[0], {
    name: "space.new",
    args: {
      name: "multi-work",
      folder: "/Users/kikki/work/web",
      tab: "frontend",
      argv: ["claude", "--resume", "claude-1a"],
      machine: "",
    },
  });
  assert.ok(calls.some((c) => c.name === "pane.rename" && c.args.pane === "pn-new-1a" && c.args.name === "ui"));
  assert.ok(calls.some((c) => c.name === "pane.rename" && c.args.pane === "pn-new-1b" && c.args.name === "tests"));
  assert.ok(
    calls.some(
      (c) =>
        c.name === "tab.new" &&
        c.args.space === "sp-new" &&
        c.args.name === "backend" &&
        c.args.argv?.join(" ") === "codex resume codex-2a",
    ),
  );
  assert.ok(calls.some((c) => c.name === "pane.rename" && c.args.pane === "pn-new-2a" && c.args.name === "api"));
  assert.ok(calls.some((c) => c.name === "pane.split" && c.args.mod === "herdr-annotator"));
  assert.ok(calls.some((c) => c.name === "pane.rename" && c.args.pane === "pn-new-2b" && c.args.name === "diff"));
  const lastSelect = calls.filter((c) => c.name === "tab.select").slice(-1)[0];
  assert.equal(lastSelect.args.id, "tb-new-2");
});

test("executeRestorePlan flags polling timeouts as partial: true for critical work and keeps warnings for non-critical metadata", async () => {
  // 1) same-space-tab (2 panes) tab creation timeout -> partial: true
  const n1 = [];
  const r1 = await executeRestorePlan(
    {
      mode: "same-space-tab",
      targetSpaceId: "sp1",
      panes: [{ cwd: "/repo" }, { cwd: "/repo" }],
    },
    {
      run: () => {},
      spaces: () => [{ id: "sp1", tabs: [{ id: "tb1", index: 1 }] }],
      panes: () => [{ pane: "pn1", tab: "tb1" }],
      sleep: async () => {},
      checkPathExists: async () => true,
      notify: (n) => n1.push(n),
    },
  );
  assert.equal(r1.ok, false);
  assert.equal(r1.partial, true);
  assert.equal(n1[0].level, "warning");

  // 2) same-space-tab (2 panes) extra pane timeout -> partial: true
  let sp2 = [{ id: "sp1", tabs: [{ id: "tb1", index: 1 }] }];
  let pn2 = [{ pane: "pn1", tab: "tb1" }];
  const r2 = await executeRestorePlan(
    {
      mode: "same-space-tab",
      targetSpaceId: "sp1",
      panes: [{ cwd: "/repo" }, { cwd: "/repo" }],
    },
    {
      run: (name) => {
        if (name === "tab.new") {
          sp2 = [{ id: "sp1", tabs: [{ id: "tb1", index: 1 }, { id: "tb2", index: 2 }] }];
          pn2 = [...pn2, { pane: "pn2", tab: "tb2" }];
        }
      },
      spaces: () => sp2,
      panes: () => pn2,
      sleep: async () => {},
      checkPathExists: async () => true,
    },
  );
  assert.equal(r2.ok, false);
  assert.equal(r2.partial, true);

  // 3) same-space-tab (1 pane, tabIndex: 1) tab creation timeout -> ok: true, non-critical warning
  const n3 = [];
  const r3 = await executeRestorePlan(
    {
      mode: "same-space-tab",
      targetSpaceId: "sp1",
      tabIndex: 1,
      panes: [{ cwd: "/repo" }],
    },
    {
      run: () => {},
      spaces: () => [{ id: "sp1", tabs: [{ id: "tb1", index: 1 }] }],
      panes: () => [{ pane: "pn1", tab: "tb1" }],
      sleep: async () => {},
      checkPathExists: async () => true,
      notify: (n) => n3.push(n),
    },
  );
  assert.equal(r3.ok, true);
  assert.equal(r3.partial, false);
  assert.ok(r3.warning);
  assert.equal(n3[0].level, "warning");

  // 4) recreate-space (2 tabs) space creation timeout -> partial: true
  const r4 = await executeRestorePlan(
    {
      mode: "recreate-space",
      spaceName: "sp",
      tabs: [
        { tabName: "t1", active: true, panes: [{ cwd: "/repo" }] },
        { tabName: "t2", active: false, panes: [{ cwd: "/repo" }] },
      ],
      panes: [{ cwd: "/repo" }, { cwd: "/repo" }],
    },
    {
      run: () => {},
      spaces: () => [],
      panes: () => [],
      sleep: async () => {},
      checkPathExists: async () => true,
    },
  );
  assert.equal(r4.ok, false);
  assert.equal(r4.partial, true);

  // 5) recreate-space (2 tabs) second tab timeout -> partial: true
  let sp5 = [];
  const r5 = await executeRestorePlan(
    {
      mode: "recreate-space",
      spaceName: "sp",
      tabs: [
        { tabName: "t1", active: true, panes: [{ cwd: "/repo" }] },
        { tabName: "t2", active: false, panes: [{ cwd: "/repo" }] },
      ],
      panes: [{ cwd: "/repo" }, { cwd: "/repo" }],
    },
    {
      run: (name) => {
        if (name === "space.new") {
          sp5 = [{ id: "sp-new", tabs: [{ id: "tb-1", index: 1 }] }];
        }
      },
      spaces: () => sp5,
      panes: () => [{ pane: "pn-1", tab: "tb-1" }],
      sleep: async () => {},
      checkPathExists: async () => true,
    },
  );
  assert.equal(r5.ok, false);
  assert.equal(r5.partial, true);

  // 6) recreate-space (1 tab, 2 panes) space creation timeout -> partial: true
  const r6 = await executeRestorePlan(
    {
      mode: "recreate-space",
      spaceName: "sp",
      panes: [{ cwd: "/repo" }, { cwd: "/repo" }],
    },
    {
      run: () => {},
      spaces: () => [],
      panes: () => [],
      sleep: async () => {},
      checkPathExists: async () => true,
    },
  );
  assert.equal(r6.ok, false);
  assert.equal(r6.partial, true);

  // 7) recreate-space (firstPane.mod) mod tab replacement timeout -> partial: true
  let sp7 = [];
  const r7 = await executeRestorePlan(
    {
      mode: "recreate-space",
      spaceName: "sp-mod",
      panes: [{ mod: "herdr-annotator", props: {} }],
    },
    {
      run: (name) => {
        if (name === "space.new") {
          sp7 = [{ id: "sp-m", tabs: [{ id: "tb-placeholder", index: 1 }] }];
        }
      },
      spaces: () => sp7,
      panes: () => [],
      sleep: async () => {},
      checkPathExists: async () => true,
    },
  );
  assert.equal(r7.ok, false);
  assert.equal(r7.partial, true);

  // 8) same-tab-split (2 panes) split pane timeout -> partial: true
  const r8 = await executeRestorePlan(
    {
      mode: "same-tab-split",
      targetSpaceId: "sp1",
      targetTabId: "tb1",
      survivingPaneId: "pn1",
      panes: [{ cwd: "/repo" }, { cwd: "/repo" }],
    },
    {
      run: () => {},
      spaces: () => [{ id: "sp1", tabs: [{ id: "tb1", index: 1 }] }],
      panes: () => [{ pane: "pn1", tab: "tb1", focused: true }],
      sleep: async () => {},
      checkPathExists: async () => true,
    },
  );
  assert.equal(r8.ok, false);
  assert.equal(r8.partial, true);
});

test("closedEntryHeading prefers named tabs, skips path-like pane titles before cleaning, and preserves priority order", () => {
  // Reproduces live screenshot bug: named tab + "~/COS/..." title must show tabName, not "COS/..."
  assert.equal(
    closedEntryHeading({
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
    }),
    "reopen-verify",
  );

  // Named tab still wins over non-path shell title
  assert.equal(
    closedEntryHeading({
      closedKind: "tab",
      tabName: "reopen-verify",
      tabNamed: true,
      panes: [{ title: "shell work", programName: "Shell" }],
    }),
    "reopen-verify",
  );

  // Unnamed tab skips "~/..." title (including status-prefixed "~/...") and "/Users/..." and "C:\..."
  assert.equal(
    closedEntryHeading({
      closedKind: "tab",
      tabName: "1",
      tabNamed: false,
      panes: [
        {
          title: "~/COS/projects/herdr-plugins/repos/herdr-plugins-mod · agent-board-mod",
          programName: "zsh",
        },
      ],
    }),
    "zsh",
  );
  assert.equal(
    closedEntryHeading({
      closedKind: "pane",
      tabName: "1",
      tabNamed: false,
      panes: [{ title: "✳ ~/COS/proj", programName: "Claude Code" }],
    }),
    "Claude Code",
  );
  assert.equal(
    closedEntryHeading({
      closedKind: "pane",
      tabName: "1",
      tabNamed: false,
      panes: [{ title: "/Users/kikki/proj", programName: "zsh" }],
    }),
    "zsh",
  );
  assert.equal(
    closedEntryHeading({
      closedKind: "pane",
      tabName: "1",
      tabNamed: false,
      panes: [{ title: "C:\\Users\\kikki\\proj", programName: "pwsh" }],
    }),
    "pwsh",
  );

  // Non-path cleaned title still works when tab is unnamed
  assert.equal(
    closedEntryHeading({
      closedKind: "pane",
      tabName: "1",
      tabNamed: false,
      panes: [{ title: "✳ Fix login flow", programName: "Claude Code" }],
    }),
    "Fix login flow",
  );

  // Full priority order: matchedTranscript > paneName > mod > named tabName > cleanedTitle > argv > programName > unnamed tabName > "シェル"
  assert.equal(
    closedEntryHeading(
      {
        closedKind: "tab",
        tabName: "reopen-verify",
        tabNamed: true,
        panes: [
          {
            paneName: "lead-pane",
            mod: "annotator",
            title: "ignored",
            argv: ["npm", "test"],
            programName: "node",
          },
        ],
      },
      { id: "s1", title: "Transcript Title" },
    ),
    "Transcript Title",
  );
  assert.equal(
    closedEntryHeading({
      closedKind: "tab",
      tabName: "reopen-verify",
      tabNamed: true,
      panes: [
        {
          paneName: "lead-pane",
          mod: "annotator",
          title: "ignored",
          argv: ["npm", "test"],
          programName: "node",
        },
      ],
    }),
    "lead-pane",
  );
  assert.equal(
    closedEntryHeading({
      closedKind: "tab",
      tabName: "reopen-verify",
      tabNamed: true,
      panes: [
        {
          mod: "annotator",
          title: "ignored",
          argv: ["npm", "test"],
          programName: "node",
        },
      ],
    }),
    "annotator",
  );
  assert.equal(
    closedEntryHeading({
      closedKind: "pane",
      tabName: "1",
      tabNamed: false,
      panes: [{ title: "/tmp/ignored", argv: ["npm", "test"], programName: "node" }],
    }),
    "npm test",
  );
  assert.equal(
    closedEntryHeading({
      closedKind: "pane",
      tabName: "fallback-tab",
      tabNamed: false,
      panes: [{ title: "~/ignored", argv: null, programName: null }],
    }),
    "fallback-tab",
  );
  assert.equal(
    closedEntryHeading({
      closedKind: "pane",
      tabName: "",
      tabNamed: false,
      panes: [{ title: "~/ignored", argv: null, programName: null }],
    }),
    "シェル",
  );
});
