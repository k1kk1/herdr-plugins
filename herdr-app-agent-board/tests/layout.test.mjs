import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DEFAULTS } from "../config.js";
import {
  SPLIT_WIDTH,
  hostKind,
  isModPane,
  isAgentBoardModPane,
  findSelfPane,
  findSiblingPane,
  captureOriginContext,
  shouldAutoFocusOnInit,
  layoutMetrics,
  resolveKeyAction,
  footerHint,
  findLayoutNode,
  isRightPanelOpen,
  shouldHideDrawerForPanel,
} from "../layout.js";

test("hostKind distinguishes drawer, overlay, and split pane", () => {
  assert.equal(hostKind({ view: "drawer", overlay: "ov1" }), "drawer");
  assert.equal(hostKind({ view: "drawer" }), "drawer");
  assert.equal(hostKind({ overlay: "ov1" }), "overlay");
  assert.equal(hostKind({}), "pane");
  assert.equal(hostKind({ view: "tree" }), "pane");
  assert.equal(hostKind(null), "pane");
});

test("layoutMetrics adapts split, header, cards, spaces, tree, and detail across widths", () => {
  const m0Overlay = layoutMetrics(0, "overlay", DEFAULTS);
  assert.equal(m0Overlay.measured, false);
  assert.equal(m0Overlay.split, true);
  assert.equal(m0Overlay.headerMode, "full");
  assert.equal(m0Overlay.spaceCompact, false);

  const m0Pane = layoutMetrics(0, "pane", DEFAULTS);
  assert.equal(m0Pane.measured, false);
  assert.equal(m0Pane.split, false);
  assert.equal(m0Pane.headerMode, "compact");
  assert.equal(m0Pane.footerCompact, true);
  assert.equal(m0Pane.spaceCompact, true);
  assert.equal(m0Pane.spaceSparkline, 0);

  const m300 = layoutMetrics(300, "pane", DEFAULTS);
  assert.equal(m300.split, false);
  assert.equal(m300.headerMode, "tight");
  assert.equal(m300.modeBarTight, true);
  assert.equal(m300.footerCompact, true);
  assert.equal(m300.spaceCompact, true);
  assert.equal(m300.card.tight, true);
  assert.equal(m300.card.sparkline, false);
  assert.equal(m300.card.elapsed, true);
  assert.equal(m300.card.tokens, false);
  assert.equal(m300.card.gaugeWidth, 72);
  assert.equal(m300.card.shortChildren, true);
  assert.equal(m300.tree.showAddress, false);
  assert.equal(m300.tree.compactRollup, true);
  assert.equal(m300.detail.wideMeters, false);
  assert.equal(m300.detail.planGaugeWidth, 110);
  assert.equal(m300.detail.activityBarWidth, 4);
  assert.equal(m300.detail.compactTimeline, true);

  const m380 = layoutMetrics(380, "pane", DEFAULTS);
  assert.equal(m380.headerMode, "tight");
  assert.equal(m380.card.tight, false);
  assert.equal(m380.card.tokens, true);
  assert.equal(m380.card.gaugeWidth, 104);
  assert.equal(m380.tree.showAddress, true);
  assert.equal(m380.detail.planGaugeWidth, 150);
  assert.equal(m380.detail.activityBarWidth, 6);
  assert.equal(m380.detail.compactTimeline, true);

  const m460 = layoutMetrics(460, "pane", DEFAULTS);
  assert.equal(m460.headerMode, "compact");
  assert.equal(m460.modeBarTight, false);
  assert.equal(m460.spaceCompact, true);
  assert.equal(m460.spaceSparkline, 12);
  assert.equal(m460.card.sparkline, true);
  assert.equal(m460.card.shortChildren, false);
  assert.equal(m460.tree.compactRollup, false);
  assert.equal(m460.detail.compactTimeline, false);
  assert.equal(m460.detail.planGaugeWidth, 220);

  const m600 = layoutMetrics(600, "pane", DEFAULTS);
  assert.equal(m600.footerCompact, false);
  assert.equal(m600.spaceCompact, false);
  assert.equal(m600.spaceSparkline, 30);
  assert.equal(m600.detail.wideMeters, true);

  const m899 = layoutMetrics(SPLIT_WIDTH - 1, "pane", DEFAULTS);
  assert.equal(m899.split, false);
  assert.equal(m899.headerMode, "full");

  const m900 = layoutMetrics(SPLIT_WIDTH, "pane", DEFAULTS);
  assert.equal(m900.split, true);
  assert.equal(m900.listWidth, 405);
  assert.equal(m900.detailWidth, 494);
  assert.equal(m900.detail.wideMeters, false);

  const m1200 = layoutMetrics(1200, "overlay", DEFAULTS);
  assert.equal(m1200.split, true);
  assert.equal(m1200.listWidth, 540);
  assert.equal(m1200.detailWidth, 659);
  assert.equal(m1200.detail.wideMeters, true);
});

test("unidentified Board panes never claim another Board through focus or candidate count", () => {
  const a = { pane: "a", terminal: null, mod: "agent-board", tab: "tab1", title: "Agent Board" };
  const b = { pane: "b", terminal: null, mod: "agent-board", tab: "tab1", title: "Agent Board" };
  const terminal = { pane: "t", terminal: "t1", tab: "tab1" };
  // B initializes while A is focused; then focus changes and A initializes.
  for (const [list, focus, props, remembered, claimed] of [
    [[terminal, a, b], { pane: "a", tab: "tab1", terminal: null }, {}, null, new Set()],
    [[terminal, a, b], { pane: "b", tab: "tab1", terminal: null }, {}, null, new Set()],
    [[terminal, a], { pane: "t", tab: "tab1", terminal: "t1" }, {}, null, new Set()],
    [[terminal, a, b], { pane: "a", tab: "tab1", terminal: null }, { pane: "a" }, null, new Set()],
    [[terminal, a, b], { pane: "a", tab: "tab1", terminal: null }, {}, "a", new Set()],
  ]) {
    assert.equal(findSelfPane(list, focus, props, remembered, claimed), null);
    assert.equal(shouldAutoFocusOnInit("pane", list, focus, props, remembered), false);
  }
});

test("findSiblingPane prefers lastOtherPaneId, then terminal sibling, else null", () => {
  const self = { pane: "p3", terminal: null, mod: "agent-board", tab: "tab1" };
  const panes = [
    { pane: "p0", terminal: "t0", tab: "other-tab" },
    { pane: "p1", terminal: "t1", tab: "tab1" },
    { pane: "p2", terminal: null, mod: "files", tab: "tab1" },
    self,
    { pane: "p4", terminal: "t4", tab: "tab1" },
  ];
  assert.equal(findSiblingPane(panes, self, "p2").pane, "p2");
  assert.equal(findSiblingPane(panes, self, "missing").pane, "p1");
  assert.equal(findSiblingPane([self, { pane: "p2", terminal: null, mod: "files", tab: "tab1" }], self, null).pane, "p2");
  assert.equal(findSiblingPane([self], self, "p1"), null);
  assert.equal(findSiblingPane(panes, null, "p1"), null);
});

test("captureOriginContext records caller context for overlay and split pane", () => {
  const panes = [
    { pane: "p1", terminal: "t1", tab: "tab1" },
    { pane: "p2", terminal: null, mod: "agent-board", tab: "tab1", title: "Agent Board" },
  ];
  const spaceList = [{ id: "sp1", active: true }];

  assert.deepEqual(
    captureOriginContext("overlay", { overlay: "ov1" }, { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1" }, panes, spaceList),
    { host: "overlay", space: "sp1", tab: "tab1", pane: "p1", terminal: "t1", selfPane: null },
  );

  // A pane with no verified identity does not infer its caller.
  assert.deepEqual(
    captureOriginContext("pane", {}, { space: "sp1", tab: "tab1", pane: "p2", terminal: null }, panes, spaceList, "p2"),
    { host: "pane", space: "sp1", tab: "tab1", pane: null, terminal: null, selfPane: null },
  );

  assert.deepEqual(
    captureOriginContext("drawer", { view: "drawer" }, { space: "sp1", tab: "tab1", pane: "p1", terminal: "t1" }, panes, spaceList),
    { host: "drawer", space: "sp1", tab: "tab1", pane: null, terminal: null, selfPane: null },
  );
});

test("shouldAutoFocusOnInit respects host mode and never steals focus from a terminal", () => {
  const panes = [
    { pane: "p1", terminal: "t1", tab: "tab1" },
    { pane: "p2", terminal: null, mod: "agent-board", tab: "tab1", title: "Agent Board" },
  ];
  assert.equal(shouldAutoFocusOnInit("drawer", panes, { pane: "p1", terminal: "t1" }), false);
  assert.equal(shouldAutoFocusOnInit("overlay", panes, { pane: "p1", terminal: "t1" }), true);
  assert.equal(shouldAutoFocusOnInit("pane", panes, { pane: "p1", terminal: "t1" }), false);
  assert.equal(shouldAutoFocusOnInit("pane", panes, { pane: "p2", terminal: null }, {}, "p2"), false);
  assert.equal(shouldAutoFocusOnInit("pane", panes, { pane: null, terminal: null }, {}), false);
});

test("resolveKeyAction routes overlay and pane keys accurately and lets Herdr modifier shortcuts pass", () => {
  const base = {
    host: "overlay",
    bySpace: false,
    split: false,
    showDetail: false,
    spaceFilter: null,
    hasRow: true,
    hasSpace: true,
  };

  // Overlay mode
  assert.equal(resolveKeyAction({ key: "escape" }, base), "close");
  assert.equal(resolveKeyAction({ key: "escape" }, { ...base, showDetail: true }), "close_detail");
  assert.equal(resolveKeyAction({ key: "escape" }, { ...base, spaceFilter: "sp1" }), "clear_space_filter");
  assert.equal(resolveKeyAction({ key: "q" }, base), "close");

  // Split pane mode
  const paneState = { ...base, host: "pane" };
  assert.equal(resolveKeyAction({ key: "escape" }, paneState), null);
  assert.equal(resolveKeyAction({ key: "escape" }, { ...paneState, showDetail: true }), "close_detail");
  assert.equal(resolveKeyAction({ key: "escape" }, { ...paneState, spaceFilter: "sp1" }), "clear_space_filter");
  assert.equal(resolveKeyAction({ key: "escape" }, { ...paneState, bySpace: true }), null);
  assert.equal(resolveKeyAction({ key: "q" }, paneState), null);
  assert.equal(resolveKeyAction({ key: "q" }, { ...paneState, bySpace: true }), null);

  // Navigation, detail, mode switching
  assert.equal(resolveKeyAction({ key: "enter" }, paneState), "focus_row");
  assert.equal(resolveKeyAction({ key: "enter" }, { ...paneState, hasRow: false }), null);
  assert.equal(resolveKeyAction({ key: "tab" }, paneState), "toggle_detail");
  assert.equal(resolveKeyAction({ key: "tab" }, { ...paneState, split: true }), null);
  assert.equal(resolveKeyAction({ key: "right" }, paneState), "open_detail");
  assert.equal(resolveKeyAction({ key: "left" }, { ...paneState, showDetail: true }), "close_detail");
  assert.equal(resolveKeyAction({ key: "j" }, paneState), "move_down");
  assert.equal(resolveKeyAction({ key: "k" }, paneState), "move_up");
  assert.equal(resolveKeyAction({ key: "j", modifiers: { shift: true } }, paneState), "detail_next");
  assert.equal(resolveKeyAction({ key: "k", modifiers: { shift: true } }, paneState), "detail_prev");
  assert.equal(resolveKeyAction({ key: "pagedown", modifiers: { function: true } }, paneState), "detail_next");
  assert.equal(resolveKeyAction({ key: "pageup", modifiers: { function: true } }, paneState), "detail_prev");
  assert.equal(resolveKeyAction({ key: "s" }, { ...paneState, bySpace: true }), "show_space");
  assert.equal(resolveKeyAction({ key: "enter" }, { ...paneState, bySpace: true }), "open_space");
  assert.equal(resolveKeyAction({ key: "v" }, paneState), "next_mode");
  assert.equal(resolveKeyAction({ key: "r" }, paneState), "refresh");

  // Herdr global / pane modifier shortcuts must pass through untouched (null).
  for (const ev of [
    { key: "left", modifiers: { platform: true, alt: true } },
    { key: "right", modifiers: { platform: true, alt: true } },
    { key: "up", modifiers: { platform: true, alt: true } },
    { key: "down", modifiers: { platform: true, alt: true } },
    { key: "w", modifiers: { platform: true, shift: true } },
    { key: "q", modifiers: { platform: true } },
    { key: "tab", modifiers: { control: true } },
    { key: "r", modifiers: { platform: true } },
  ]) {
    assert.equal(resolveKeyAction(ev, paneState), null);
  }
});

test("footerHint tailors key hints for overlay vs pane and wide vs compact", () => {
  const wideOverlay = footerHint({ host: "overlay", split: true, showDetail: false, bySpace: false, spaceFilter: null, compact: false, hasSibling: false, closable: true });
  assert.match(wideOverlay, /Esc 閉じる/);

  const widePane = footerHint({ host: "pane", split: true, showDetail: false, bySpace: false, spaceFilter: null, compact: false, hasSibling: true, closable: true });
  assert.match(widePane, /Esc 端末へ/);
  assert.match(widePane, /q 閉じる/);

  const compactPane = footerHint({ host: "pane", split: false, showDetail: false, bySpace: false, spaceFilter: null, compact: true, hasSibling: true, closable: true });
  assert.match(compactPane, /Tab 詳細/);
  assert.match(compactPane, /q 閉じる/);

  const compactDetail = footerHint({ host: "pane", split: false, showDetail: true, bySpace: false, spaceFilter: null, compact: true, hasSibling: true, closable: true });
  assert.match(compactDetail, /Esc 一覧/);
  assert.match(compactDetail, /q 閉じる/);

  const wideSpaces = footerHint({ host: "pane", split: false, showDetail: false, bySpace: true, spaceFilter: null, compact: false, hasSibling: true, closable: true });
  assert.match(wideSpaces, /s スペース切替/);
  assert.match(wideSpaces, /Esc 端末へ/);
});

test("mod.json declares focusable and unique popup + split-pane palette entries", () => {
  const mod = JSON.parse(readFileSync(new URL("../mod.json", import.meta.url), "utf8"));
  assert.equal(mod.focusable, true);
  assert.equal(mod.overlay?.kind, "dialog");
  assert.ok(Array.isArray(mod.palette) && mod.palette.length >= 3);

  const pairs = new Set();
  for (const entry of mod.palette) {
    assert.equal(typeof entry.title, "string");
    assert.ok(entry.title.length > 0);
    assert.equal(typeof entry.command, "string");
    const pair = JSON.stringify([entry.command, entry.args ?? {}]);
    assert.equal(pairs.has(pair), false, `duplicate palette pair: ${pair}`);
    pairs.add(pair);
  }

  assert.ok(mod.palette.some((e) => e.command === "mod.open" && e.args?.name === "agent-board-personal"));
  assert.ok(mod.palette.some((e) => e.command === "pane.split" && e.args?.direction === "right" && e.args?.mod === "agent-board-personal"));
  assert.ok(mod.palette.some((e) => e.command === "pane.split" && e.args?.direction === "down" && e.args?.mod === "agent-board-personal"));
});

test("findLayoutNode finds nested panel nodes and handles cycles safely", () => {
  const panel = { id: "panel", type: "column", hidden: false, children: [] };
  const root = {
    id: "root",
    type: "row",
    children: [
      { id: "sidebar", type: "column", children: [] },
      {
        id: "work",
        type: "column",
        children: [
          {
            id: "work-body",
            type: "row",
            children: [
              { id: "sheet", type: "row", children: [{ id: "main", type: "block" }, panel] },
            ],
          },
        ],
      },
    ],
  };
  assert.equal(findLayoutNode(root, "panel"), panel);
  assert.equal(findLayoutNode(root, "missing"), null);
  assert.equal(findLayoutNode(null, "panel"), null);

  const cyclicA = { id: "a", children: [] };
  const cyclicB = { id: "b", children: [cyclicA] };
  cyclicA.children.push(cyclicB);
  assert.equal(findLayoutNode(cyclicA, "panel"), null);
  assert.equal(findLayoutNode(cyclicA, "b"), cyclicB);
});

test("isRightPanelOpen and shouldHideDrawerForPanel hide only right-edge vertical drawers when panel is open", () => {
  const openLayout = {
    id: "root",
    children: [{ id: "work", children: [{ id: "sheet", children: [{ id: "panel", hidden: false }] }] }],
  };
  const omittedHiddenLayout = {
    id: "root",
    children: [{ id: "panel" }],
  };
  const hiddenLayout = {
    id: "root",
    children: [{ id: "panel", hidden: true }],
  };
  const noPanelLayout = { id: "root", children: [{ id: "main" }] };

  assert.equal(isRightPanelOpen(openLayout), true);
  assert.equal(isRightPanelOpen(omittedHiddenLayout), true);
  assert.equal(isRightPanelOpen(hiddenLayout), false);
  assert.equal(isRightPanelOpen(noPanelLayout), false);
  assert.equal(isRightPanelOpen(null), false);

  assert.equal(shouldHideDrawerForPanel(openLayout, { edge: "right", vertical: true }), true);
  assert.equal(shouldHideDrawerForPanel(openLayout, { edge: "right" }), true);
  assert.equal(shouldHideDrawerForPanel(openLayout, null), true);
  assert.equal(shouldHideDrawerForPanel(openLayout, undefined), true);

  assert.equal(shouldHideDrawerForPanel(hiddenLayout, { edge: "right", vertical: true }), false);
  assert.equal(shouldHideDrawerForPanel(noPanelLayout, { edge: "right", vertical: true }), false);
  assert.equal(shouldHideDrawerForPanel(openLayout, { edge: "left", vertical: true }), false);
  assert.equal(shouldHideDrawerForPanel(openLayout, { edge: "top", vertical: false }), false);
  assert.equal(shouldHideDrawerForPanel(openLayout, { edge: "bottom", vertical: false }), false);
});
