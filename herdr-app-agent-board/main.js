// Agent Board: every agent on one board, grouped by what it needs, with the
// detail of the selected one beside it. A mechanical projection of standard
// data: Herdr's live agents(), and `herdr-agent-board feed` for the
// transcripts and declarations. Read-only apart from moving focus.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, terminals, spaces, panes, focused, nextCommand, exec, home, theme, settings, props, run, closeOverlay, checking, setAgentOrder, window, placement, layout, shared, setShared, notify } from "herdr";
import { ORDER, LABEL, UNDECLARED, groupColor, glyph, tokens, rows, counts, ribbon } from "./model.js";
import { SHOWN, summaries, initialSpaceIndex, parseShortstat, shortFolder } from "./spaces.js";
import { agentCount, childCardLabel, childStatusSummary, detailMeta, needsYouCount, plainMarkdown, secondLine as rowSecondLine, shortTool, timelineNewestFirst, turnReply, showsReason } from "./presentation.js";
import { feedState, refreshFeed, reloadConfig, showBadge } from "./hub.js";
import { detailParts, errorText } from "./config.js";
import { buildTree } from "./tree.js";
import { drawerView } from "./drawer.js";
import { resolveInitialScope, scopedRows, waitingQueue } from "./scope.js";
import { hostKind, findSelfPane, findSiblingPane, captureOriginContext, shouldAutoFocusOnInit, layoutMetrics, resolveKeyAction, footerHint } from "./layout.js";
import { RETURN_ORIGIN_KEY, normalizeOrigin, originsEqual, mergeOriginFallback, recordOriginBeforeJump, pickNextNeedsYou, planReturnNavigation } from "./return-nav.js";

// The dialog reads the feed every refresh.board_seconds (2 s), the drawer every
// refresh.drawer_seconds (5 s); both share one run (hub.js). The tick is
// finer so a changed setting or interval applies within a second.
const TICK_MS = 1000;
const SPINNER = ["◐", "◓", "◑", "◒"];
// git diff per space folder: at most this often, and only while the space view shows.
const GIT_MS = 30000;

export default class AgentBoard extends View {
  init(initial, cx) {
    // `props.view: "drawer"`: the floating drawer on a window edge (drawer.js).
    const given = { ...(props() ?? {}), ...(initial ?? {}) };
    this.host = hostKind(given);
    this.drawer = this.host === "drawer";
    this.personalPanel = given.view === "panel";
    this.scopeContext = checking() ? null : focused();
    let savedScope = null;
    try { if (this.personalPanel) savedScope = localStorage.getItem("agent-board.scope"); } catch {}
    this.scope = resolveInitialScope(this.scopeContext, { panel: this.personalPanel, savedScope });
    this.signature = "";
    this.notice = null;
    this.noticeToken = 0;
    // `props.select`: the agent to select first, e.g. tab.new {mod, props: {select: "t3"}}.
    this.selected = given.select ?? null;
    this.detailOpen = false;
    this.section = 0;
    // "agents" (the default on open), "spaces", or "tree"; `spaceFilter` narrows the agents to one space.
    this.mode = ["spaces", "tree"].includes(given.view) ? given.view : "agents";
    this.spaceFilter = null;
    this.selectedSpace = null;
    this.paneId = null;
    this.lastOtherPane = null;
    this.origin = null;
    // `${machine}|${folder}` → { at, stat: {files, added, removed} | null, running }.
    this.git = {};
    this.width = 0;
    this.list = ScrollHandle.new();
    this.detail = ScrollHandle.new();
    this.handle = cx.focus_handle();
    if (this.host === "pane") {
      this.syncPaneIdentity(false);
      this.origin = captureOriginContext("pane", given, focused(), panes(), spaces(), this.paneId);
      this.lastOtherPane = this.origin.pane;
      if (shouldAutoFocusOnInit("pane", panes(), focused(), given, this.paneId)) {
        this.handle.focus();
      }
    } else if (this.host === "overlay") {
      this.origin = captureOriginContext("overlay", given, focused(), panes(), spaces(), null);
      this.handle.focus();
    }
    if (checking()) return;
    if (this.host === "overlay") {
      cx.timer.after(300, () => this.handle.focus());
    } else if (this.host === "pane") {
      cx.timer.after(150, () => {
        if (this.shouldFocusPane()) this.handle.focus();
      });
    }
    // `agent-board.spaces` / `agent-board.agents` / `agent-board.tree` (keys.json, palette, herdr-app do) switch the view.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") {
          if (this.host !== "drawer") {
            this.syncPaneIdentity(true);
            this.handle.focus();
          }
        } else if (c === "spaces" || c === "agents" || c === "tree") this.setMode(c);
        else if (c === "toggle") this.setMode(this.nextMode());
        else continue;
        cx.notify();
      }
    });
    reloadConfig(cx);
    refreshFeed(cx, this.poll / 2);
    cx.timer.every(TICK_MS, (cx) => {
      // The settings file is small and local: read it even while the window
      // is hidden, so a saved change is there when it shows. The feed waits.
      reloadConfig(cx);
      if (window()?.visible === false) return;
      refreshFeed(cx, this.poll - TICK_MS / 4);
    });
  }

  /** agent-board.json, as last read (config.js). */
  get config() {
    return feedState().config;
  }

  /** ms between feeds for this copy. */
  get poll() {
    const r = this.config.refresh;
    return 1000 * (this.drawer ? r.drawer_seconds : r.board_seconds);
  }

  get feed() {
    return feedState().feed;
  }

  get error() {
    return feedState().error;
  }

  refresh(cx) {
    refreshFeed(cx);
  }

  // The host does not provide a verified per-instance pane ID. Do not infer it
  // from focus, user-supplied props, or the number of visible Board panes.
  selfPane() { return findSelfPane(); }

  syncPaneIdentity() { return this.selfPane(); }

  shouldFocusPane() { return shouldAutoFocusOnInit("pane"); }

  dismiss() {
    if (this.host === "overlay") {
      const overlay = props()?.overlay;
      if (overlay) closeOverlay(overlay);
    }
  }

  leavePane() {
    // Use Herdr's pane navigation when there is no verified pane identity.
  }

  openAsPane() {
    if (this.host !== "overlay") return;
    const viewProps = this.mode !== "agents" ? { view: this.mode } : undefined;
    this.dismiss();
    run("pane.split", { direction: "right", mod: "agent-board-personal", ...(viewProps ? { props: viewProps } : {}) });
  }

  openDetail(row) {
    if (!row) return;
    this.selected = row.address;
    this.section = 0;
    this.detailOpen = true;
    this.detail.scroll_to_item(0);
  }

  setNotice(message, cx) {
    this.notice = message || null;
    const token = ++this.noticeToken;
    if (this.notice && !checking() && cx?.timer) {
      cx.timer.after(4000, (cx) => {
        if (this.noticeToken !== token) return;
        this.notice = null;
        cx.notify();
      });
    }
  }

  focus(row) {
    if (!row) return;
    if (!checking()) {
      const existing = normalizeOrigin(shared(RETURN_ORIGIN_KEY));
      const effectiveFocus = mergeOriginFallback(focused(), this.host === "overlay" ? this.origin : null);
      const nextOrigin = recordOriginBeforeJump(existing, effectiveFocus, row, {
        spaceList: spaces(),
        paneList: panes(),
      });
      if (!originsEqual(existing, nextOrigin)) setShared(RETURN_ORIGIN_KEY, nextOrigin);
    }
    this.selected = row.address;
    if (this.host === "overlay") this.dismiss();
    run("agent.focus", { terminal: row.address });
  }

  returnToOrigin(cx) {
    if (checking()) return;
    const origin = normalizeOrigin(shared(RETURN_ORIGIN_KEY));
    const plan = planReturnNavigation(origin, spaces(), panes());
    setShared(RETURN_ORIGIN_KEY, null);
    if (plan.ok) {
      if (this.host === "overlay") this.dismiss();
      for (const cmd of plan.commands) run(cmd.name, cmd.args);
      if (plan.message) {
        this.setNotice(plan.message, cx);
        notify({ title: "Agent Board", body: plan.message, level: "info", timeout: 3500 });
      }
    } else {
      this.setNotice(plan.message, cx);
      notify({ title: "Agent Board", body: plan.message, level: "warning", timeout: 3500 });
    }
  }

  render(cx) {
    const t = theme();
    const now = Date.now();
    const live = agents();
    const terminalList = terminals();
    // A status change is worth a fresh feed now, not in up to two seconds.
    const signature = [
      ...live.map((a) => `${a.address}:${a.status}`),
      ...terminalList.filter((a) => a.parent).map((a) => `${a.address}:${a.parent}:${a.state ?? ""}:${a.status ?? ""}:${typeof a.report === "object" ? JSON.stringify(a.report) : a.report ?? ""}`),
    ].join(",");
    // So is coming back after the window was covered and polling paused.
    const loadedAt = feedState().loadedAt;
    const behind = now - loadedAt > this.poll * 2;
    if (signature !== this.signature || behind) {
      this.signature = signature;
      if (!checking() && loadedAt) refreshFeed(cx);
    }
    const all = rows(live, this.feed, this.error, now, terminalList);
    showBadge(needsYouCount(all));
    const currentFocus = checking() ? null : focused();
    const returnOrigin = checking() ? null : normalizeOrigin(shared(RETURN_ORIGIN_KEY));
    const nextNeedsYou = returnOrigin ? pickNextNeedsYou(all, currentFocus) : null;
    if (this.drawer) {
      setAgentOrder(all.map((r) => r.address));
      return drawerView(t, all, now, placement(), {
        config: this.config,
        configError: errorText(feedState().configErrors),
        error: this.error,
        layout: checking() ? null : layout(),
        returnOrigin,
        nextNeedsYou,
        returnToOrigin: (cx) => this.returnToOrigin(cx),
        focusNextNeedsYou: (cx) => {
          if (nextNeedsYou) {
            this.focus(nextNeedsYou);
            cx?.notify?.();
          }
        },
        focus: (r) => this.focus(r),
        board: () => run("mod.open", { name: "agent-board-personal" }),
      });
    }
    const spaceList = spaces();
    if (currentFocus?.terminal) this.scopeContext = currentFocus;
    else if (currentFocus?.space && currentFocus.space !== this.scopeContext?.space) this.scopeContext = currentFocus;
    const scopeRows = scopedRows(all, this.scope, this.scopeContext, terminalList);
    const relevant = this.mode === "queue" ? waitingQueue(scopeRows) : scopeRows;
    if (this.spaceFilter && !spaceList.some((s) => s.id === this.spaceFilter)) this.spaceFilter = null;
    const visibleSpaces = this.scope === "all" ? spaceList : spaceList.filter((s) => s.id === this.scopeContext?.space);
    const tree = buildTree(visibleSpaces, relevant, terminalList);
    const list = this.mode === "tree" ? tree.flat.filter((item) => item.type === "agent").map((item) => item.row) : this.spaceFilter ? relevant.filter((r) => r.live?.space === this.spaceFilter) : relevant;
    setAgentOrder(list.map((r) => r.address));
    const spaceRows = summaries(visibleSpaces, scopeRows, now);
    let spaceIndex = spaceRows.findIndex((s) => s.id === this.selectedSpace);
    if (spaceIndex < 0) spaceIndex = initialSpaceIndex(spaceRows);
    const space = spaceRows[spaceIndex];
    this.selectedSpace = space?.id ?? null;
    const bySpace = this.mode === "spaces";
    // spaces.git_diff off: git is not run at all, not only hidden.
    if (bySpace && !checking() && this.config.spaces.git_diff) this.refreshGit(cx, spaceRows, now);
    let index = list.findIndex((r) => r.address === this.selected);
    if (index < 0) index = 0;
    const row = list[index];
    this.selected = row?.address ?? null;
    const paneList = this.host === "pane" ? panes() : [];
    const focusedInfo = this.host === "pane" ? focused() : null;
    const self = this.host === "pane" ? this.syncPaneIdentity(false, paneList, focusedInfo) : null;
    if (self && focusedInfo?.pane && focusedInfo.pane !== self.pane && paneList.some((p) => p.pane === focusedInfo.pane && p.tab === self.tab)) {
      this.lastOtherPane = focusedInfo.pane;
    }
    const sibling = self ? findSiblingPane(paneList, self, this.lastOtherPane) : null;
    const closable = this.host === "overlay" || Boolean(self);
    const m = layoutMetrics(this.width, this.host, this.config);
    const split = m.split;
    const showDetail = !split && this.detailOpen && Boolean(row);

    const move = (by) => {
      if (!list.length) return;
      const next = Math.min(list.length - 1, Math.max(0, index + by));
      this.selected = list[next].address;
      this.section = 0;
      this.list.scroll_to_item(this.mode === "tree" ? tree.flat.findIndex((item) => item.row?.address === this.selected) : this.childIndex(list, next));
      this.detail.scroll_to_item(0);
    };

    const runKeyAction = (action, cx) => {
      switch (action) {
        case "close": this.dismiss(); return;
        case "leave_pane": this.leavePane(); return;
        case "close_detail": this.detailOpen = false; return;
        case "clear_space_filter": this.spaceFilter = null; this.mode = "spaces"; return;
        case "open_space": this.openSpace(space); return;
        case "show_space": this.showSpace(space); return;
        case "next_mode": this.setMode(this.nextMode()); return;
        case "refresh": this.refresh(cx); return;
        case "focus_row": this.focus(row); return;
        case "toggle_detail":
          if (this.detailOpen) this.detailOpen = false;
          else this.openDetail(row);
          return;
        case "open_detail": this.openDetail(row); return;
        case "detail_next":
          this.section = Math.min(this.section + 1, 7);
          this.detail.scroll_to_item(this.section);
          return;
        case "detail_prev":
          this.section = Math.max(this.section - 1, 0);
          this.detail.scroll_to_item(this.section);
          return;
        case "move_down":
        case "move_up": {
          const by = action === "move_down" ? 1 : -1;
          if (bySpace) {
            const next = spaceRows[Math.min(spaceRows.length - 1, Math.max(0, spaceIndex + by))];
            if (next) this.selectedSpace = next.id;
            this.list.scroll_to_item(Math.max(0, spaceRows.indexOf(next)));
          } else {
            move(by);
          }
          return;
        }
      }
    };

    return v_flex()
      .id("root")
      .on_size_change((size, cx) => {
        const next = size.width / (settings()?.zoom || 1);
        if (Math.abs(next - this.width) >= 1) {
          this.width = next;
          cx.notify();
        }
      })
      .track_focus(this.handle)
      .on_mouse_down("left", () => {
        this.syncPaneIdentity(true);
        this.handle.focus();
      })
      .on_key_down((e, cx) => {
        const action = resolveKeyAction(e, {
          host: this.host,
          bySpace,
          split,
          showDetail,
          spaceFilter: this.spaceFilter,
          hasRow: Boolean(row),
          hasSpace: Boolean(space),
        });
        if (!action) return;
        runKeyAction(action, cx);
        cx.stop_propagation();
        cx.notify();
      })
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_size(13)
      .text_color(t.foreground)
      .child(this.header(t, list, m, closable))
      .when(Boolean(returnOrigin), (el) => el.child(this.returnBar(t, returnOrigin, nextNeedsYou, m)))
      .child(this.scopeBar(t))
      .child(this.modeBar(t, spaceList, m, bySpace, showDetail, row))
      .when(bySpace, (el) => el.child(this.spacesView(t, spaceRows, spaceIndex, now, m).flex_1().min_h(0)))
      .when(!bySpace, (el) => el.child(h_flex().flex_1().min_h(0).w_full().overflow_hidden()
        .when(split, (el) => el
          .child((this.mode === "tree" ? this.treeView(t, tree.flat, row, m) : this.listView(t, list, index, now, m)).w(m.listWidth).flex_none())
          .child(div().w(1).h_full().bg(t.border).flex_none())
          .child(this.detailView(t, row, now, m, false).flex_1().min_w(0)))
        .when(!split && !showDetail, (el) => el.child((this.mode === "tree" ? this.treeView(t, tree.flat, row, m) : this.listView(t, list, index, now, m)).flex_1().min_w(0)))
        .when(showDetail, (el) => el.child(this.detailView(t, row, now, m, true).flex_1().min_w(0)))))
      .child(this.footer(t, m, showDetail, bySpace, Boolean(sibling), closable));
  }

  // The list's direct children are group headings and cards, in order.
  childIndex(list, at) {
    let child = 0;
    let group = null;
    for (let i = 0; i <= at; i++) {
      if (list[i].group !== group) {
        group = list[i].group;
        child += 1;
      }
      if (i < at) child += 1;
    }
    return child;
  }

  header(t, list, m, closable) {
    const n = counts(list);
    const breakdown = ORDER.filter((g) => n[g] > 0).map((g) => `${LABEL[g]} ${n[g]}`).join(" · ") || "エージェントなし";
    const closeBtn = closable
      ? div().id("header-close").w(22).h(22).rounded(5).flex_none().flex().items_center().justify_center()
          .text_size(13).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip(this.host === "overlay" ? "閉じる (Esc)" : "Pane を閉じる (q)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.dismiss(); })
          .child("×")
      : null;
    if (m.headerMode === "full") {
      const cells = ribbon(n, 40);
      const paneBtn = this.host === "overlay"
        ? div().id("header-open-pane").px(8).h(22).rounded(5).flex_none().flex().items_center()
            .border(1).border_color(t.border).bg(t.background).text_size(11).text_color(t.muted)
            .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip("右に分割 Pane で開く")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); this.openAsPane(); cx.notify(); })
            .child("Pane")
        : null;
      return h_flex().h(44).flex_none().px(16).gap(12).items_center().border_b(1).border_color(t.border).bg(t.chrome ?? t.surface)
        .child(div().flex_none().text_size(14).font_semibold().text_color(t.accent).child("◆ Agent Board"))
        .child(div().flex_none().text_size(12).text_color(t.dim).child(agentCount(list.length)))
        .child(div().flex_none().text_size(10).text_color(t.dim).child("状態別"))
        .child(h_flex().h(8).rounded(4).overflow_hidden().flex_none().tooltip(breakdown)
          .children(ORDER.map((g, i) => cells[i] ? div().w(cells[i] * 4).h_full().bg(groupColor(t, g)) : null).filter(Boolean)))
        .child(div().flex_1())
        .children(["needs_you", "stopped", "working"].filter((g) => n[g] > 0).map((g) =>
          div().flex_none().px(8).h(20).rounded(5).flex().items_center().bg(groupColor(t, g)).text_color(t.background).text_size(11).font_bold()
            .child(`${LABEL[g]} ${n[g]}`)))
        .when(Boolean(paneBtn), (el) => el.child(paneBtn))
        .when(Boolean(closeBtn), (el) => el.child(closeBtn));
    }
    const compactBadges = ["needs_you", "stopped", "working"].filter((g) => n[g] > 0).map((g) =>
      div().flex_none().px(6).h(18).rounded(4).flex().items_center().bg(groupColor(t, g)).text_color(t.background).text_size(10.5).font_bold()
        .tooltip(`${LABEL[g]} ${n[g]}`)
        .child(`${glyph(g)} ${n[g]}`));
    if (m.headerMode === "compact") {
      const cells = ribbon(n, 20);
      return h_flex().h(38).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border).bg(t.chrome ?? t.surface)
        .child(div().flex_none().text_size(13).font_semibold().text_color(t.accent).child("◆ Agent Board"))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(`${list.length}件`))
        .child(h_flex().h(7).rounded(4).overflow_hidden().flex_none().tooltip(breakdown)
          .children(ORDER.map((g, i) => cells[i] ? div().w(cells[i] * 3).h_full().bg(groupColor(t, g)) : null).filter(Boolean)))
        .child(div().flex_1())
        .children(compactBadges)
        .when(Boolean(closeBtn), (el) => el.child(closeBtn));
    }
    return h_flex().h(36).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border).bg(t.chrome ?? t.surface)
      .child(div().min_w(0).truncate().text_size(13).font_semibold().text_color(t.accent).child("◆ Board"))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(String(list.length)))
      .child(div().flex_1())
      .children(compactBadges)
      .when(Boolean(closeBtn), (el) => el.child(closeBtn));
  }

  returnBar(t, origin, nextNeedsYou, m) {
    const padX = m.modeBarTight ? 8 : 12;
    const textSize = m.modeBarTight ? 11 : 11.5;
    return h_flex().id("return-nav-bar").flex_none().px(padX).py(6).gap(6).flex_wrap().items_center()
      .border_b(1).border_color(t.border).bg(t.surface)
      .child(div().id("return-origin-btn").px(8).h(22).rounded(5).flex_none().flex().items_center()
        .border(1).border_color(t.accent).bg(t.background).text_size(textSize).font_semibold().text_color(t.accent)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .tooltip(origin.label ? `元の場所へ戻る: ${origin.label}` : "元の場所へ戻る")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.returnToOrigin(cx); cx.notify(); })
        .child("← 元の場所へ戻る"))
      .when(Boolean(nextNeedsYou), (el) => el.child(div().id("next-needs-you-btn").px(8).h(22).rounded(5).flex_none().flex().items_center()
        .bg(groupColor(t, "needs_you")).text_size(textSize).font_semibold().text_color(t.background)
        .cursor_pointer().hover((s) => s.opacity(0.9))
        .tooltip(nextNeedsYou.place ? `次の確認待ち: ${nextNeedsYou.title} (${nextNeedsYou.place})` : `次の確認待ち: ${nextNeedsYou.title}`)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); this.focus(nextNeedsYou); cx.notify(); })
        .child("次の確認待ち →")))
      .when(m.headerMode === "full" && Boolean(origin.label), (el) => el
        .child(div().max_w(260).truncate().text_size(11).text_color(t.dim).child(`元: ${origin.label}`)));
  }

  footer(t, m, showDetail, bySpace, hasSibling, closable) {
    const keys = footerHint({
      host: this.host,
      split: m.split,
      showDetail,
      bySpace,
      spaceFilter: this.spaceFilter,
      compact: m.footerCompact,
      hasSibling,
      closable,
    });
    const state = this.error ? `feed: ${this.error}` : this.feed ? "● live" : "読み込み中…";
    // A setting that was ignored, and why; the board runs on its default.
    const setting = errorText(feedState().configErrors);
    return h_flex().h(28).flex_none().px(m.footerCompact ? 10 : 16).gap(m.footerCompact ? 8 : 12)
      .items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().child(keys))
      .when(Boolean(this.notice), (el) => el.child(div().id("return-notice").max_w(m.footerCompact ? 160 : 320).truncate().text_color(t.ansi3).tooltip(this.notice).child(this.notice)))
      .when(Boolean(setting), (el) => el.child(div().id("config-error").max_w(m.footerCompact ? 140 : 420).truncate().text_color(t.ansi3).tooltip(setting).child(setting)))
      .child(div().flex_none().max_w(m.footerCompact ? 120 : 360).truncate().text_color(this.error ? t.ansi1 : t.dim).child(state));
  }

  nextMode() {
    return ({ agents: "spaces", spaces: "tree", tree: "queue", queue: "agents" })[this.mode];
  }

  setMode(mode) {
    this.mode = mode;
    this.detailOpen = false;
    if (mode === "agents" || mode === "tree" || mode === "queue") this.spaceFilter = null;
    this.list.scroll_to_item(0);
  }

  /** Enter on a space: its agents only, in the agent view. */
  openSpace(s) {
    if (!s) return;
    this.spaceFilter = s.id;
    this.mode = "agents";
    this.detailOpen = false;
    this.selected = null;
    this.list.scroll_to_item(0);
  }

  /** `s` on a space: show that space in Herdr (space.select), closing only in overlay mode. */
  showSpace(s) {
    if (!s) return;
    if (this.host === "overlay") this.dismiss();
    run("space.select", { id: s.id });
  }

  // `git diff --shortstat HEAD` (working tree and index against HEAD) per
  // space folder, read-only and without optional locks, at most every GIT_MS.
  refreshGit(cx, spaceRows, now) {
    for (const s of spaceRows) {
      if (!s.folder) continue;
      const key = `${s.machine ?? ""}|${s.folder}`;
      const entry = this.git[key];
      if (entry && (entry.running || now - entry.at < GIT_MS)) continue;
      this.git[key] = { at: now, stat: entry?.stat ?? null, running: true };
      cx.spawn(async (cx) => {
        let stat = null;
        try {
          const r = await exec("git", ["--no-optional-locks", "-C", s.folder, "diff", "--shortstat", "HEAD"], { on: s.machine, timeout: 10000 });
          if (r.code === 0) stat = parseShortstat(r.stdout);
        } catch {}
        this.git[key] = { at: Date.now(), stat, running: false };
        cx.notify();
      });
    }
  }

  scopeBar(t) {
    const labels = [["all", "全体"], ["space", "ワークスペース"], ["pane", "Pane"]];
    return h_flex().h(32).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border)
      .children(labels.map(([id, label]) => div().id(`scope-${id}`).px(7).h(22).rounded(5).flex().items_center()
        .bg(this.scope === id ? t.selected : t.background).text_color(this.scope === id ? t.foreground : t.muted).text_size(11)
        .cursor_pointer().on_click((_e, cx) => {
          const current = focused();
          if (current?.terminal) this.scopeContext = current;
          else if (current?.space && current.space !== this.scopeContext?.space) this.scopeContext = current;
          this.scope = id; this.selected = null; this.list.scroll_to_item(0);
          if (this.personalPanel && !checking()) { try { localStorage.setItem("agent-board.scope", id); } catch {} }
          cx.notify();
        }).child(label)));
  }

  modeBar(t, spaceList, m, bySpace, showDetail, row) {
    const px = m.modeBarTight ? 7 : 10;
    const textSize = m.modeBarTight ? 11.5 : 12;
    const pill = (id, label, on, click) => div().id(id).px(px).h(22).rounded(5).flex_none().flex().items_center().text_size(textSize)
      .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted).when(on, (el) => el.font_semibold())
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { click(); cx.notify(); }).child(label);
    const filtered = this.spaceFilter ? spaceList.find((s) => s.id === this.spaceFilter) : null;
    return h_flex().h(34).flex_none().px(m.modeBarTight ? 8 : 12).gap(m.modeBarTight ? 4 : 6).items_center().border_b(1).border_color(t.border)
      .child(pill("mode-agents", "エージェント", this.mode === "agents" && !filtered, () => this.setMode("agents")))
      .child(pill("mode-spaces", "スペース", this.mode === "spaces", () => this.setMode("spaces")))
      .child(pill("mode-tree", "ツリー", this.mode === "tree", () => this.setMode("tree")))
      .child(pill("mode-queue", "確認待ち", this.mode === "queue", () => this.setMode("queue")))
      .when(Boolean(filtered), (el) => el
        .child(div().w(m.modeBarTight ? 4 : 8).flex_none())
        .child(div().id("filter-chip").px(8).h(22).min_w(0).max_w(m.modeBarTight ? 120 : 240).rounded(5).flex().items_center().gap(6).bg(t.selected).text_size(textSize)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.spaceFilter = null; this.mode = "spaces"; cx.notify(); })
          .child(div().flex_1().min_w(0).truncate().font_semibold().child(`スペース: ${filtered?.name ?? ""}`))
          .child(div().flex_none().text_color(t.dim).child("×"))))
      .child(div().flex_1())
      .when(!m.split && !bySpace && !showDetail && Boolean(row), (el) => el
        .child(div().id("mode-detail").px(m.modeBarTight ? 7 : 9).h(22).rounded(5).flex_none().flex().items_center()
          .border(1).border_color(t.border).bg(t.surface).text_size(textSize).text_color(t.muted)
          .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("選択中の Agent の詳細 (Tab)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.openDetail(row); this.handle.focus(); cx.notify(); })
          .child("詳細")));
  }

  spacesView(t, spaceRows, index, now, m) {
    const children = spaceRows.map((s, i) => this.spaceCard(t, s, i === index, now, m));
    if (!spaceRows.length) children.push(div().p(16).text_color(t.dim).child("スペースはありません。"));
    return v_flex().id("spaces").min_h(0).h_full().overflow_y_scrollbar().track_scroll(this.list).py(8).gap(6).children(children);
  }

  spaceCard(t, s, selected, now, m) {
    const color = s.group ? groupColor(t, s.group) : t.dim;
    const folder = shortFolder(s.folder, home());
    const git = s.agents && this.config.spaces.git_diff ? this.git[`${s.machine ?? ""}|${s.folder}`]?.stat : null;
    const counts = SHOWN.filter((g) => s.counts[g] > 0);
    const sparkColor = s.stalled ? t.ansi3 : s.counts.working ? t.working ?? t.ansi2 : t.dim;
    const sparkSeries = m.spaceSparkline > 0 ? (m.spaceSparkline < 30 ? s.activity.slice(-m.spaceSparkline) : s.activity) : [];
    return v_flex()
      .id(`space-${s.id}`)
      .mx(8)
      .px(12)
      .py(8)
      .gap(5)
      .rounded(6)
      .overflow_hidden()
      .border_l(3)
      .border_color(selected ? color : color + "66")
      .bg(selected ? t.selected : t.background)
      .hover((el) => el.bg(selected ? t.selected : t.hover))
      .cursor_pointer()
      .on_click((_e, cx) => { this.openSpace(s); cx.notify(); })
      // 2. The heading: the space's color, name, folder, branch and machine.
      .when(m.spaceCompact, (el) => el
        .child(h_flex().gap(8).items_center()
          .child(div().size(9).rounded(5).flex_none().bg(color))
          .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(14).child(s.name))
          .when(Boolean(s.machine), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.ansi4).child(`@${s.machine}`)))
          .when(s.stalled > 0, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.ansi3).child(`停滞 ${s.stalled}`)))
          .when(!s.agents, (el) => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child("なし"))))
        .when(Boolean(folder || s.branch || git), (el) => el.child(h_flex().pl(17).gap(8).items_center().text_size(11.5)
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim)
            .child([folder, s.branch ? `⎇ ${s.branch}` : null].filter(Boolean).join("  ")))
          .when(Boolean(git), (el) => el.child(h_flex().flex_none().gap(5)
            .child(div().text_color(t.muted).child(`${git.files}f`))
            .child(div().text_color(t.ansi2).child(`+${git.added}`))
            .child(div().text_color(t.ansi1).child(`−${git.removed}`)))))))
      .when(!m.spaceCompact, (el) => el
        .child(h_flex().gap(8).items_center()
          .child(div().size(9).rounded(5).flex_none().bg(color))
          .child(div().flex_none().font_semibold().text_size(14).child(s.name))
          .when(Boolean(s.machine), (el) => el.child(div().flex_none().text_color(t.ansi4).child(`@${s.machine}`)))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim)
            .child([folder, s.branch ? `⎇ ${s.branch}` : null].filter(Boolean).join("  ")))
          // 5. The size of the uncommitted change, when the folder is a git repo.
          .when(Boolean(git), (el) => el.child(h_flex().flex_none().gap(6).text_size(12)
            .child(div().text_color(t.muted).child(`${git.files} files`))
            .child(div().text_color(t.ansi2).child(`+${git.added}`))
            .child(div().text_color(t.ansi1).child(`−${git.removed}`))))
          // 4. Activity of every agent in it, summed, and how many have stalled.
          .when(s.agents > 0 && m.spaceSparkline > 0, (el) => el.child(this.bars(sparkSeries, 3, 14, sparkColor, t)))
          .when(s.stalled > 0, (el) => el.child(div().flex_none().text_size(12).text_color(t.ansi3).child(`停滞 ${s.stalled}`)))
          .when(!s.agents, (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).child("エージェントなし")))))
      // 1. The counts by group, and the longest wait among those needing you.
      .when(s.agents > 0, (el) => el.child(h_flex().pl(17).gap(10).flex_wrap().items_center().text_size(12)
        .children(counts.map((g) => h_flex().gap(4).items_center()
          .child(div().text_color(groupColor(t, g)).font_bold().child(String(s.counts[g])))
          .child(div().text_color(t.muted).child(LABEL[g]))))
        .when(Boolean(s.longestWait), (el) => el.child(div().text_color(groupColor(t, "needs_you")).child(`最長 ${s.longestWait} 待ち`)))))
      // 3. The last move: the newest reply in the space and when.
      .when(s.agents > 0, (el) => el.child(h_flex().pl(17).gap(8).text_size(12).text_color(t.dim)
        .child(div().flex_none().child(s.last ? s.last.clock : "—"))
        .child(div().flex_1().min_w(0).truncate().child(s.last ? s.last.text : ""))));
  }

  treeView(t, flat, selected, m) {
    const children = flat.map((item, index) => {
      const rollup = item.rollup ? LABEL[item.rollup] ?? item.rollup : "";
      if (item.type === "space") return h_flex().id(`tree-space-${index}`).px(12).pt(10).pb(4).gap(8).items_center()
        .child(div().min_w(0).truncate().font_bold().child(item.space.name ?? "不明なスペース"))
        .child(div().flex_none().text_color(item.rollup ? groupColor(t, item.rollup) : t.dim).child(rollup));
      const r = item.row;
      const showAddress = r.title !== r.address && !r.title.endsWith(`(${r.address})`);
      return h_flex().id(`tree-${r.address}`).px(12).py(6).gap(5).items_center()
        .bg(selected?.address === r.address ? t.selected : t.background)
        .hover((el) => el.bg(t.hover)).cursor_pointer().on_click((_e, cx) => { this.focus(r); cx.notify(); })
        .child(div().flex_none().text_color(t.dim).child(item.connector))
        .child(div().flex_none().text_color(groupColor(t, r.group)).child(glyph(r.group)))
        .child(div().flex_1().min_w(0).truncate().child(r.title))
        .when(m.tree.showAddress && showAddress, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(r.address)))
        .when(item.rollup !== r.group, (el) => el.child(div().flex_none().text_size(11.5).text_color(groupColor(t, item.rollup))
          .tooltip(`配下: ${rollup}`).child(m.tree.compactRollup ? `配下 ${glyph(item.rollup)}` : `配下: ${rollup}`)))
        .when(!m.split, (el) => el.child(div().id(`tree-detail-${r.address}`).flex_none().px(6).h(18).rounded(4).flex().items_center()
          .bg(t.surface).border(1).border_color(t.border).text_size(10.5).text_color(t.muted)
          .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("詳細を開く (Tab)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.openDetail(r); this.handle.focus(); cx.notify(); })
          .child("詳細")));
    });
    return v_flex().id("tree-list").min_h(0).h_full().overflow_y_scrollbar().track_scroll(this.list).pb(8).children(children);
  }

  listView(t, list, index, now, m) {
    const children = [];
    let group = null;
    list.forEach((r, i) => {
      if (r.group !== group) {
        group = r.group;
        const n = list.filter((x) => x.group === group).length;
        children.push(h_flex().id(`g-${group}`).px(12).pt(10).pb(4).gap(8).items_center()
          .child(div().text_size(11).font_bold().text_color(groupColor(t, group)).child(`${LABEL[group]} ${n}`))
          .child(div().flex_1().h(1).bg(t.border)));
      }
      children.push(this.card(t, r, i === index, now, m));
    });
    if (!list.length) {
      const emptyText = this.mode === "queue"
        ? "確認待ちの Agent はいません。"
        : "Agent はいません。状態を報告する Agent がここに並びます。";
      children.push(div().p(16).text_color(t.dim).child(emptyText));
    }
    return v_flex().id("list").min_h(0).h_full().overflow_y_scrollbar().track_scroll(this.list).pb(8).children(children);
  }

  card(t, r, selected, now, m) {
    const color = groupColor(t, r.group);
    const badge = r.kind === "claude" ? ["CL", t.ansi5] : r.kind === "codex" ? ["CX", t.ansi6] : ["--", t.dim];
    const icon = div().w(14).flex_none().text_color(color).font_bold();
    const spark = r.activity.slice(-10);
    const sparkColor = r.stalled_minutes != null ? t.ansi3 : r.group === "working" ? t.working ?? t.ansi2 : t.dim;
    return v_flex()
      .id(`card-${r.address}`)
      .mx(m.card.tight ? 6 : 8)
      .px(m.card.tight ? 8 : 10)
      .py(6)
      .gap(3)
      .rounded(6)
      .overflow_hidden()
      .border_l(3)
      .border_color(selected ? color : color + "66")
      .bg(selected ? t.selected : t.background)
      .hover((s) => s.bg(selected ? t.selected : t.hover))
      .cursor_pointer()
      .on_click((_e, cx) => { this.focus(r); cx.notify(); })
      .child(h_flex().gap(m.card.tight ? 6 : 8).items_center()
        .child(r.group === "working" ? icon.frames(SPINNER, 500) : icon.child(glyph(r.group)))
        .child(div().flex_none().px(4).rounded(3).bg(badge[1]).text_color(t.background).text_size(10).font_bold().child(badge[0]))
        .child(div().flex_1().min_w(0).truncate().when(selected, (el) => el.font_semibold()).child(r.title))
        .when(m.card.sparkline, (el) => el.child(this.bars(spark, 3, 14, sparkColor, t)))
        .when(m.card.elapsed, (el) => el.child(div().w(m.card.tight ? 40 : 48).flex_none().text_right().text_size(11.5).text_color(t.dim).child(r.elapsed ?? "—")))
        .when(m.card.tokens, (el) => el.child(div().w(48).flex_none().text_right().text_size(11.5).text_color(t.dim).child(r.tokens_label ?? "—"))))
      .when(this.mode === "queue", el => el.child(div().pl(22).whitespace_normal().text_size(11).text_color(t.muted).child(r.reason || "待ち理由は取得できません")))
      .child(h_flex().pl(22).gap(8).items_center().text_size(12)
        .child(this.second(t, r, m.card.gaugeWidth).flex_1().min_w(0))
        .when(Boolean(r.children?.length), (el) => el.child(div().flex_none().text_color(t.dim)
          .tooltip(childStatusSummary(r.children)).child(m.card.shortChildren ? `子 ${r.children.length}` : childCardLabel(r.children))))
        .when(r.stalled_minutes != null, (el) => el.child(div().flex_none().text_color(t.ansi3).child(`停滞 ${r.stalled_minutes}m`)))
        .when(!m.split, (el) => el.child(div().id(`card-detail-${r.address}`).flex_none().px(6).h(18).rounded(4).flex().items_center()
          .bg(t.surface).border(1).border_color(t.border).text_size(10.5).text_color(t.muted)
          .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("詳細を開く (Tab)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); this.openDetail(r); this.handle.focus(); cx.notify(); })
          .child("詳細"))));
  }

  // The card's second line: the reason when declared, else the plan gauge.
  second(t, r, gaugeWidth = 160) {
    const line = rowSecondLine(r, home());
    if (line.kind === "reason") return div().truncate().text_color(groupColor(t, r.group)).child(line.text);
    if (line.kind === "tool") return div().truncate().text_color(t.working ?? t.ansi2).child(line.text);
    if (line.kind === "plan") return h_flex().gap(8).items_center().child(this.gauge(t, line.progress, gaugeWidth)).child(div().flex_none().text_color(t.muted).child(`${line.progress}%`));
    return div().truncate().text_color(t.dim).child(line.text);
  }

  gauge(t, pct, width) {
    return div().w(width).h(6).flex_none().rounded(3).bg(t.raised ?? t.border).overflow_hidden()
      .child(div().h_full().w(Math.round((width * pct) / 100)).bg(t.working ?? t.ansi2));
  }

  bars(counts, w, h, color, t, minActiveW = 6) {
    const max = Math.max(0, ...counts);
    return h_flex().h(h).gap(1).items_end().flex_none()
      .children(counts.map((n) => div().w(n ? Math.max(w, minActiveW) : w).h(max ? Math.max(2, Math.round((n / max) * h)) : 1).bg(n ? color : t.border)));
  }

  box(t, title, children, border) {
    return v_flex().p(10).gap(6).rounded(8).border(1).border_color(border ?? t.border).bg(t.surface)
      .child(div().text_size(11).font_bold().text_color(border && border !== t.border ? border : t.muted).child(title))
      .children(children);
  }

  detailView(t, r, now, m, showDetail) {
    if (!r) return v_flex().id("detail").p(16).child(div().text_color(t.dim).child("—"));
    const color = groupColor(t, r.group);
    const badge = r.kind === "claude" ? ["CL", t.ansi5] : r.kind === "codex" ? ["CX", t.ansi6] : ["--", t.dim];
    // detail.preset "short" keeps the heading, the reason and the last reply.
    const show = detailParts(this.config);
    const meters = [show.usage ? this.usageBox(t, r) : null, show.activity ? this.activityBox(t, r, m) : null].filter(Boolean);
    const sections = [
      showDetail
        ? h_flex().gap(8).items_center().pb(4).border_b(1).border_color(t.border)
            .child(div().id("detail-back").px(8).h(24).rounded(5).flex().items_center()
              .border(1).border_color(t.border).bg(t.surface).text_size(11.5).text_color(t.foreground)
              .cursor_pointer().hover((s) => s.bg(t.hover))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.detailOpen = false; this.handle.focus(); cx.notify(); })
              .child("← 一覧"))
            .child(div().flex_1())
            .child(div().id("detail-focus").px(8).h(24).rounded(5).flex().items_center()
              .bg(t.accent).text_size(11.5).font_semibold().text_color(t.background)
              .cursor_pointer().hover((s) => s.opacity(0.9))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.focus(r); cx.notify(); })
              .child("フォーカス"))
        : null,
      v_flex().gap(4)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_none().text_color(color).font_bold().child(glyph(r.group)))
          .child(div().flex_none().px(4).rounded(3).bg(badge[1]).text_color(t.background).text_size(10).font_bold().child(badge[0]))
          .child(div().flex_1().min_w(0).whitespace_normal().text_size(16).font_semibold().child(r.title)))
        .child(div().whitespace_normal().text_size(12).text_color(t.dim).child(detailMeta(r, LABEL[r.group])))
        .when(Boolean(r.unreadable), (el) => el.child(div().whitespace_normal().text_size(12).text_color(this.error ? t.ansi1 : t.dim).child(r.unreadable)))
        .when(Boolean(r.session?.truncated), (el) => el.child(div().text_size(12).text_color(t.dim).child("（ログが大きいため末尾だけを読んでいる）"))),
      this.reasonBox(t, r, now),
      this.childrenBox(t, r),
      meters.length
        ? (m.detail.wideMeters
            ? h_flex().gap(10).items_start().children(meters.map((box) => box.flex_1().min_w(0)))
            : v_flex().gap(10).children(meters.map((box) => box.w_full())))
        : null,
      // Without a plan there is nothing to show progress against: no box.
      show.plan && r.plan.length ? this.planBox(t, r, m) : null,
      show.turns ? this.turnsBox(t, r) : null,
      show.timeline ? this.timelineBox(t, r, m) : null,
      show.last_reply ? this.box(t, "最終返信", [div().whitespace_normal().text_size(12.5).child(plainMarkdown(r.last_reply ?? "—"))]) : null,
    ];
    return v_flex().id("detail").min_h(0).h_full().overflow_y_scrollbar().track_scroll(this.detail).p(14).gap(10).children(sections.filter(Boolean));
  }

  reasonBox(t, r) {
    if (!showsReason(r)) return null;
    const d = r.declaration;
    if (!d && r.reason === "承認待ち") return this.box(t, "理由", [div().text_color(groupColor(t, r.group)).child(r.reason)]);
    if (!d && r.reason === UNDECLARED) return this.box(t, "理由", [div().text_color(groupColor(t, r.group)).child(`${UNDECLARED}  herdr-core では blocked`)]);
    if (!d) return this.box(t, "理由", [div().text_color(t.dim).child("—")]);
    if (d.state === "active") {
      const hot = r.group === "needs_you";
      return this.box(t, "理由", [
        h_flex().gap(8).items_center().flex_wrap()
          .child(div().px(6).rounded(4).bg(groupColor(t, r.group)).text_color(t.background).font_bold().text_size(12).child(d.kind))
          .child(div().child(`→ ${d.waiting_for}  ${d.ago} 前から`)),
        div().whitespace_normal().child(d.what),
      ], hot ? t.blocked ?? t.ansi3 : undefined);
    }
    const note = d.state === "stale" ? "（stale: herdr-core では作業中）" : "（失効: 宣言のあとに新しいターン）";
    return this.box(t, "理由", [div().text_color(t.dim).whitespace_normal().child(`${d.kind} · ${d.waiting_for} · ${d.what} · ${d.ago}${note}`)]);
  }

  usageBox(t, r) {
    const u = r.usage;
    if (!u) return this.box(t, "使用量", [div().text_color(t.dim).child("—")]);
    const parts = [["入力", u.input, t.ansi4], ["出力", u.output, t.ansi2], ["cache read", u.cache_read, t.ansi6], ["cache write", u.cache_write, t.ansi5]];
    const sum = parts.reduce((a, p) => a + p[1], 0);
    return this.box(t, "使用量", [
      h_flex().h(10).w_full().rounded(3).overflow_hidden().bg(t.border)
        .children(parts.filter((p) => p[1] > 0).map((p) => div().h_full().w(`${(p[1] / sum) * 100}%`).flex_none().bg(p[2]))),
      div().font_semibold().child(`合計 ${tokens(sum)}（cache 含む）`),
      h_flex().gap(12).flex_wrap().text_size(12).children(parts.map((p) =>
        h_flex().gap(4).items_center().child(div().size(8).rounded(2).bg(p[2])).child(div().text_color(t.muted).child(`${p[0]} ${tokens(p[1])}`)))),
    ]);
  }

  activityBox(t, r, m) {
    const color = r.stalled_minutes != null ? t.ansi3 : r.group === "working" ? t.working ?? t.ansi2 : t.muted;
    return this.box(t, "活動 30 分", [
      this.bars(r.activity, m.detail.activityBarWidth, 36, color, t, m.detail.activityBarMinActive),
      h_flex().text_size(11).text_color(t.dim).child(div().flex_1().child("30m前")).child(div().child("今")),
      div().text_size(11).text_color(t.dim).child("1 分ごとのツール実行・返信の数"),
    ]);
  }

  planBox(t, r, m) {
    const done = r.plan.filter((p) => p.done).length;
    return this.box(t, "計画", [
      h_flex().gap(8).items_center().child(this.gauge(t, r.progress ?? 0, m.detail.planGaugeWidth)).child(div().flex_none().text_color(t.muted).child(`${r.progress ?? 0}%  ${done}/${r.plan.length}`)),
      ...r.plan.map((p) => {
        const [mark, c] = p.done ? ["✔", t.dim] : p.status === "in_progress" ? ["▶", t.working ?? t.ansi2] : ["○", t.muted];
        return h_flex().gap(8).text_size(12.5).child(div().w(14).flex_none().text_color(c).child(mark)).child(div().flex_1().min_w(0).text_color(p.done ? t.dim : t.foreground).child(p.text));
      }),
    ]);
  }

  turnsBox(t, r) {
    const items = r.turns.items;
    if (!items.length) return this.box(t, "ターン 0", [div().text_color(t.dim).child("—")]);
    const rail = items.map((turn, i) => {
      const last = i === items.length - 1;
      return v_flex().gap(1).text_size(12.5)
        .child(h_flex().gap(6)
          .child(div().w(14).flex_none().text_color(last ? t.accent : t.dim).child(last ? "◉" : "●"))
          .child(div().flex_none().text_color(t.muted).child(`#${turn.index} ${turn.clock}`))
          .child(div().flex_1().min_w(0).truncate().child(turn.prompt || "（プロンプトなし）")))
        .child(h_flex().pl(20).text_color(t.dim).child(div().flex_1().min_w(0).truncate().child(`→ ${turnReply(turn)}`)));
    });
    if (r.turns.skipped) rail.unshift(div().text_size(12).text_color(t.dim).child(`…前の ${r.turns.skipped} ターン`));
    return this.box(t, `ターン ${r.turns.count}`, rail);
  }

  timelineBox(t, r, m) {
    if (!r.timeline.length) return this.box(t, "Timeline", [div().text_color(t.dim).child("—")]);
    const look = {
      turn: ["▸", t.ansi6], tool: ["·", t.dim], plan: ["◆", t.ansi2], reply: ["✉", t.ansi6], done: ["✓", t.ansi2], compact: ["↻", t.ansi5],
    };
    return this.box(t, "Timeline", timelineNewestFirst(r.timeline).map((e) => {
      const [mark, c] = look[e.kind] ?? ["·", t.dim];
      const text = e.kind === "tool" ? shortTool(e.text, home()) : e.text;
      return h_flex().gap(6).text_size(12).tooltip(`${e.kind}: ${text}`)
        .child(div().w(m.detail.compactTimeline ? 60 : 84).flex_none().text_color(t.dim).child(e.clock))
        .child(div().w(12).flex_none().text_color(c).child(mark))
        .when(!m.detail.compactTimeline, (el) => el.child(div().w(56).flex_none().text_color(c).child(e.kind)))
        .child(div().flex_1().min_w(0).truncate().child(text));
    }));
  }

  childrenBox(t, r) {
    if (!r.children?.length) return null;
    return this.box(t, `子エージェント ${r.children.length}`, r.children.map((child) => {
      const showAddress = child.title !== child.address && !child.title.endsWith(`(${child.address})`);
      return h_flex().gap(8).text_size(12.5).items_center()
        .child(div().flex_1().min_w(0).truncate().child(child.title))
        .when(showAddress, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(child.address)))
        .child(div().flex_none().text_color(groupColor(t, child.group)).child(child.state === "unknown" ? "状態報告待ち" : LABEL[child.group] ?? child.state));
    }));
  }
}
