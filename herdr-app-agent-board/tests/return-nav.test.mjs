import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  RETURN_ORIGIN_KEY,
  normalizeOrigin,
  originsEqual,
  mergeOriginFallback,
  captureReturnOrigin,
  targetMatchesOrigin,
  recordOriginBeforeJump,
  pickNextNeedsYou,
  planReturnNavigation,
} from "../return-nav.js";

const spaces = [
  {
    id: "sp1",
    name: "work",
    active: true,
    tabs: [
      { id: "tab1", name: "editor", active: true },
      { id: "tab2", name: "2", active: false },
    ],
  },
  {
    id: "sp2",
    name: "agents",
    active: false,
    tabs: [
      { id: "tab3", name: "claude", active: true },
      { id: "tab4", name: "codex", active: false },
    ],
  },
];

const panes = [
  { pane: "p1", tab: "tab1", terminal: "t1", name: "nvim", focused: true },
  { pane: "p2", tab: "tab2", terminal: "t2", name: null, focused: false },
  { pane: "p3", tab: "tab3", terminal: "t3", name: "claude-a", focused: false },
  { pane: "p4", tab: "tab4", terminal: "t4", name: "codex-b", focused: false },
];

test("normalizeOrigin, originsEqual, mergeOriginFallback, and captureReturnOrigin handle valid and missing inputs", () => {
  assert.equal(RETURN_ORIGIN_KEY, "agent-board.return-origin");
  assert.equal(normalizeOrigin(null), null);
  assert.equal(normalizeOrigin([]), null);
  assert.equal(normalizeOrigin({ space: "", tab: "  ", pane: null }), null);

  const norm = normalizeOrigin({ space: " sp1 ", tab: "tab1", pane: "p1", terminal: "t1", label: " work / editor " });
  assert.deepEqual(norm, { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1", label: "work / editor" });
  assert.equal(originsEqual(norm, { ...norm }), true);
  assert.equal(originsEqual(norm, null), false);
  assert.equal(originsEqual(null, undefined), true);

  assert.deepEqual(
    mergeOriginFallback({ space: "sp1", tab: null, pane: null, terminal: null }, { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1" }),
    { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1" },
  );
  // Different spaces must not inherit tab/pane from a different space.
  assert.deepEqual(
    mergeOriginFallback({ space: "sp2", tab: null, pane: null, terminal: null }, { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1" }),
    { space: "sp2", tab: null, pane: null, terminal: null },
  );

  assert.deepEqual(
    captureReturnOrigin({ space: "sp1", tab: "tab1", pane: "p1", terminal: "t1" }, spaces, panes),
    { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1", label: "work / editor / nvim" },
  );
  // Numeric tab name formats as `tab N` and active fallbacks fill missing focus fields.
  assert.deepEqual(
    captureReturnOrigin({ space: "sp1", tab: "tab2", pane: "p2" }, spaces, panes),
    { space: "sp1", tab: "tab2", pane: "p2", terminal: "t2", label: "work / tab 2" },
  );
});

test("recordOriginBeforeJump preserves initial origin across consecutive jumps and avoids false matches", () => {
  const targetA = { address: "t3", live: { space: "sp2", tab: "tab3", pane: "p3" }, group: "needs_you" };
  const targetB = { address: "t4", live: { space: "sp2", tab: "tab4", pane: "p4" }, group: "needs_you" };
  const originRow = { address: "t1", live: { space: "sp1", tab: "tab1", pane: "p1" }, group: "working" };

  // First jump from t1 -> t3 records t1's location.
  const first = recordOriginBeforeJump(null, { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1" }, targetA, {
    spaceList: spaces,
    paneList: panes,
  });
  assert.deepEqual(first, { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1", label: "work / editor / nvim" });

  // Consecutive jump from t3 -> t4 preserves the original first work location (t1).
  const second = recordOriginBeforeJump(first, { space: "sp2", tab: "tab3", pane: "p3", terminal: "t3" }, targetB, {
    spaceList: spaces,
    paneList: panes,
  });
  assert.deepEqual(second, first);

  // Clicking the already-focused target with no existing origin records nothing.
  const selfClick = recordOriginBeforeJump(null, { space: "sp2", tab: "tab3", pane: "p3", terminal: "t3" }, targetA, {
    spaceList: spaces,
    paneList: panes,
  });
  assert.equal(selfClick, null);

  // Clicking back onto the recorded origin row clears return-origin.
  const backClick = recordOriginBeforeJump(first, { space: "sp2", tab: "tab4", pane: "p4", terminal: "t4" }, originRow, {
    spaceList: spaces,
    paneList: panes,
  });
  assert.equal(backClick, null);

  // Jumping from a parent agent terminal to a child agent sharing the same pane still records parent origin.
  const childSamePane = { address: "child-1", live: { space: "sp1", tab: "tab1", pane: "p1", parent: "t1" }, group: "needs_you" };
  assert.equal(targetMatchesOrigin(first, childSamePane), false);
  const parentToChild = recordOriginBeforeJump(null, { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1" }, childSamePane, {
    spaceList: spaces,
    paneList: panes,
  });
  assert.deepEqual(parentToChild, first);
});

test("pickNextNeedsYou cycles across remaining NEEDS YOU rows and handles resolved current agent", () => {
  const rows = [
    { address: "t3", group: "needs_you", live: { space: "sp2", pane: "p3" } },
    { address: "t4", group: "needs_you", live: { space: "sp2", pane: "p4" } },
    { address: "t5", group: "needs_you", live: { space: "sp1", pane: "p5" } },
    { address: "t1", group: "working", live: { space: "sp1", pane: "p1" } },
  ];

  // Cycles forward and wraps around.
  assert.equal(pickNextNeedsYou(rows, { terminal: "t3", pane: "p3" })?.address, "t4");
  assert.equal(pickNextNeedsYou(rows, { terminal: "t4", pane: "p4" })?.address, "t5");
  assert.equal(pickNextNeedsYou(rows, { terminal: "t5", pane: "p5" })?.address, "t3");

  // Single NEEDS YOU that is currently focused -> null.
  assert.equal(pickNextNeedsYou([rows[0], rows[3]], { terminal: "t3", pane: "p3" }), null);
  assert.equal(pickNextNeedsYou([rows[3]], { terminal: "t1", pane: "p1" }), null);

  // Current agent was approved and switched to working: prefer same space first, else first waiting.
  assert.equal(pickNextNeedsYou(rows, { terminal: "t1", pane: "p1", space: "sp1" })?.address, "t5");
  assert.equal(pickNextNeedsYou(rows, { terminal: "t9", pane: "p9", space: "sp3" })?.address, "t3");
});

test("planReturnNavigation restores pane, falls back to tab or space when closed, and never sends terminal input", () => {
  // Active space + active tab -> pane.focus only.
  const activePlan = planReturnNavigation({ space: "sp1", tab: "tab1", pane: "p1" }, spaces, panes);
  assert.deepEqual(activePlan, {
    ok: true,
    level: "pane",
    commands: [{ name: "pane.focus", args: { pane: "p1" } }],
    message: null,
  });

  // Active space + inactive tab -> tab.select + pane.focus.
  const inactiveTabPlan = planReturnNavigation({ space: "sp1", tab: "tab2", pane: "p2" }, spaces, panes);
  assert.deepEqual(inactiveTabPlan, {
    ok: true,
    level: "pane",
    commands: [
      { name: "tab.select", args: { id: "tab2" } },
      { name: "pane.focus", args: { pane: "p2" } },
    ],
    message: null,
  });

  // Inactive space + active tab -> space.select + pane.focus.
  const inactiveSpacePlan = planReturnNavigation({ space: "sp2", tab: "tab3", pane: "p3" }, spaces, panes);
  assert.deepEqual(inactiveSpacePlan, {
    ok: true,
    level: "pane",
    commands: [
      { name: "space.select", args: { id: "sp2" } },
      { name: "pane.focus", args: { pane: "p3" } },
    ],
    message: null,
  });

  // Inactive space + inactive tab -> space.select + tab.select + pane.focus.
  const inactiveBothPlan = planReturnNavigation({ space: "sp2", tab: "tab4", pane: "p4" }, spaces, panes);
  assert.deepEqual(inactiveBothPlan, {
    ok: true,
    level: "pane",
    commands: [
      { name: "space.select", args: { id: "sp2" } },
      { name: "tab.select", args: { id: "tab4" } },
      { name: "pane.focus", args: { pane: "p4" } },
    ],
    message: null,
  });

  // Pane closed -> fall back to existing tab.
  const panesWithoutP4 = panes.filter((p) => p.pane !== "p4");
  const tabFallback = planReturnNavigation({ space: "sp2", tab: "tab4", pane: "p4" }, spaces, panesWithoutP4);
  assert.equal(tabFallback.ok, true);
  assert.equal(tabFallback.level, "tab");
  assert.deepEqual(tabFallback.commands, [
    { name: "space.select", args: { id: "sp2" } },
    { name: "tab.select", args: { id: "tab4" } },
  ]);
  assert.ok(tabFallback.message);

  // Pane and tab closed -> fall back to existing space.
  const spaceFallback = planReturnNavigation({ space: "sp2", tab: "closed-tab", pane: "closed-pane" }, spaces, panesWithoutP4);
  assert.equal(spaceFallback.ok, true);
  assert.equal(spaceFallback.level, "space");
  assert.deepEqual(spaceFallback.commands, [{ name: "space.select", args: { id: "sp2" } }]);
  assert.ok(spaceFallback.message);

  // Everything closed or missing -> clear failure notice, no commands.
  const missingPlan = planReturnNavigation({ space: "closed-sp", tab: "closed-tab", pane: "closed-pane" }, spaces, panes);
  assert.equal(missingPlan.ok, false);
  assert.equal(missingPlan.level, "none");
  assert.deepEqual(missingPlan.commands, []);
  assert.ok(missingPlan.message);

  const nullPlan = planReturnNavigation(null, spaces, panes);
  assert.equal(nullPlan.ok, false);
  assert.equal(nullPlan.level, "none");
  assert.deepEqual(nullPlan.commands, []);

  // Safety invariant: never emit terminal input commands.
  for (const plan of [activePlan, inactiveTabPlan, inactiveSpacePlan, inactiveBothPlan, tabFallback, spaceFallback]) {
    for (const cmd of plan.commands) {
      assert.notEqual(cmd.name, "terminal.send_key");
      assert.notEqual(cmd.name, "terminal.paste");
    }
  }
});


test("fallback return notifies after dismiss for overlay and drawer", () => {
  const source = readFileSync(new URL("../main.js", import.meta.url), "utf8");
  const method = source.match(/  returnToOrigin\(cx\) \{([\s\S]*?)\n  \}\n\n  render\(cx\)/)[1];
  const calls = [];
  const plan = { ok: true, commands: [], message: "fallback" };
  const invoke = new Function("cx", "checking", "normalizeOrigin", "shared", "RETURN_ORIGIN_KEY", "planReturnNavigation", "spaces", "panes", "setShared", "run", "notify", method);
  for (const host of ["overlay", "drawer"]) {
    calls.length = 0;
    const board = { host, dismiss: () => calls.push("dismiss"), setNotice: (message) => calls.push(message) };
    invoke.call(board, {}, () => false, x => x, () => ({}), "key", () => plan, () => [], () => [], () => {}, () => {}, value => calls.push(value));
    assert.deepEqual(calls.at(-1), { title: "Agent Board", body: "fallback", level: "info", timeout: 3500 });
    assert.equal(calls.includes("dismiss"), host === "overlay");
  }
});
