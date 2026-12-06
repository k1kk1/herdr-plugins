// Agent Board: every agent on one board, grouped by what it needs, with the
// detail of the selected one beside it. A mechanical projection of standard
// data: Herdr's live agents(), and `herdr-agent-board feed` for the
// transcripts and declarations. Read-only apart from moving focus.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, terminals, spaces, nextCommand, exec, home, theme, settings, props, run, closeOverlay, checking, setAgentOrder, window, placement } from "herdr";
import { ORDER, LABEL, UNDECLARED, groupColor, glyph, tokens, rows, counts, ribbon } from "./model.js";
import { SHOWN, summaries, initialSpaceIndex, parseShortstat, shortFolder } from "./spaces.js";
import { agentCount, childCardLabel, childStatusSummary, detailMeta, needsYouCount, plainMarkdown, secondLine as rowSecondLine, shortTool, timelineNewestFirst, turnReply, showsReason } from "./presentation.js";
import { feedState, refreshFeed, reloadConfig, showBadge } from "./hub.js";
import { detailParts, errorText } from "./config.js";
import { buildTree } from "./tree.js";
import { drawerView } from "./drawer.js";

// The dialog reads the feed every refresh.board_seconds (2 s), the drawer every
// refresh.drawer_seconds (5 s); both share one run (hub.js). The tick is
// finer so a changed setting or interval applies within a second.
const TICK_MS = 1000;
const SPLIT_WIDTH = 900;
const SPINNER = ["◐", "◓", "◑", "◒"];
// git diff per space folder: at most this often, and only while the space view shows.
const GIT_MS = 30000;

export default class AgentBoard extends View {
  init(initial, cx) {
    // `props.view: "drawer"`: the floating drawer on a window edge (drawer.js).
    const given = { ...(props() ?? {}), ...(initial ?? {}) };
    this.drawer = given.view === "drawer";
    this.signature = "";
    // `props.select`: the agent to select first, e.g. tab.new {mod, props: {select: "t3"}}.
    this.selected = given.select ?? null;
    this.detailOpen = false;
    this.section = 0;
    // "agents" (the default on open) or "spaces"; `spaceFilter` narrows the agents to one space.
    this.mode = ["spaces", "tree"].includes(given.view) ? given.view : "agents";
    this.spaceFilter = null;
    this.selectedSpace = null;
    // `${machine}|${folder}` → { at, stat: {files, added, removed} | null, running }.
    this.git = {};
    this.width = 0;
    this.list = ScrollHandle.new();
    this.detail = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (checking()) return;
    cx.timer.after(300, () => this.handle.focus());
    // `agent-board.spaces` / `agent-board.agents` (keys.json, palette, herdr-app do) switch the view.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
        else if (c === "spaces" || c === "agents" || c === "tree") this.setMode(c);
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

  close() {
    const overlay = props()?.overlay;
    if (overlay) closeOverlay(overlay);
  }

  focus(row) {
    if (!row) return;
    this.close();
    run("agent.focus", { terminal: row.address });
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
    if (this.drawer) {
      setAgentOrder(all.map((r) => r.address));
      return drawerView(t, all, now, placement(), {
        config: this.config,
        configError: errorText(feedState().configErrors),
        error: this.error,
        focus: (r) => this.focus(r),
        board: () => run("mod.open", { name: "agent-board" }),
      });
    }
    const spaceList = spaces();
    if (this.spaceFilter && !spaceList.some((s) => s.id === this.spaceFilter)) this.spaceFilter = null;
    const tree = buildTree(spaceList, all, terminalList);
    const list = this.mode === "tree" ? tree.flat.filter((item) => item.type === "agent").map((item) => item.row) : this.spaceFilter ? all.filter((r) => r.live?.space === this.spaceFilter) : all;
    setAgentOrder(list.map((r) => r.address));
    const spaceRows = summaries(spaceList, all, now);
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
    const split = this.width === 0 || this.width >= SPLIT_WIDTH;
    const showDetail = !split && this.detailOpen;
    const zoom = settings().zoom ?? 1;

    const move = (by, cx) => {
      if (!list.length) return;
      const next = Math.min(list.length - 1, Math.max(0, index + by));
      this.selected = list[next].address;
      this.section = 0;
      this.list.scroll_to_item(this.mode === "tree" ? tree.flat.findIndex((item) => item.row?.address === this.selected) : this.childIndex(list, next));
      this.detail.scroll_to_item(0);
      cx.notify();
    };

    return v_flex()
      .id("root")
      .on_size_change((size, cx) => {
        this.width = size.width / zoom;
        cx.notify();
      })
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (bySpace) {
          if (k === "escape" || k === "q") this.close();
          else if (k === "down" || k === "j" || k === "up" || k === "k") {
            const by = k === "down" || k === "j" ? 1 : -1;
            const next = spaceRows[Math.min(spaceRows.length - 1, Math.max(0, spaceIndex + by))];
            if (next) this.selectedSpace = next.id;
            this.list.scroll_to_item(Math.max(0, spaceRows.indexOf(next)));
          } else if (k === "enter") this.openSpace(space);
          else if (k === "s") this.showSpace(space);
          else if (k === "v") this.setMode(this.nextMode());
          else if (k === "r") this.refresh(cx);
          else return;
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (k === "escape" && this.spaceFilter && !showDetail) {
          // Back from one space's agents to the spaces.
          this.spaceFilter = null;
          this.mode = "spaces";
        } else if (k === "v") this.setMode(this.nextMode());
        else if (k === "escape" || k === "q") {
          if (showDetail && k === "escape") this.detailOpen = false;
          else this.close();
        } else if (k === "down" || k === "j") move(1, cx);
        else if (k === "up" || k === "k") move(-1, cx);
        else if (k === "enter") this.focus(row);
        else if (k === "r") this.refresh(cx);
        else if (k === "tab" && !split) this.detailOpen = !this.detailOpen;
        else if (k === "right" && !split) this.detailOpen = true;
        else if (k === "left" && showDetail) this.detailOpen = false;
        else if (k === "pagedown" || k === "J") {
          this.section = Math.min(this.section + 1, 7);
          this.detail.scroll_to_item(this.section);
        } else if (k === "pageup" || k === "K") {
          this.section = Math.max(this.section - 1, 0);
          this.detail.scroll_to_item(this.section);
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_size(13)
      .text_color(t.foreground)
      .child(this.header(t, list))
      .child(this.modeBar(t, spaceList))
      .when(bySpace, (el) => el.child(this.spacesView(t, spaceRows, spaceIndex, now).flex_1().min_h(0)))
      .when(!bySpace, (el) => el.child(h_flex().flex_1().min_h(0).w_full().overflow_hidden()
        .when(split, (el) => el
          .child((this.mode === "tree" ? this.treeView(t, tree.flat, row) : this.listView(t, list, index, now)).w(Math.max(380, Math.floor(this.width * 0.45))).flex_none())
          .child(div().w(1).h_full().bg(t.border).flex_none())
          .child(this.detailView(t, row, now).flex_1().min_w(0)))
        .when(!split && !showDetail, (el) => el.child((this.mode === "tree" ? this.treeView(t, tree.flat, row) : this.listView(t, list, index, now)).flex_1().min_w(0)))
        .when(showDetail, (el) => el.child(this.detailView(t, row, now).flex_1().min_w(0)))))
      .child(this.footer(t, split, showDetail, bySpace));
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

  header(t, list) {
    const n = counts(list);
    const cells = ribbon(n, 40);
    const breakdown = ORDER.filter((g) => n[g] > 0).map((g) => `${LABEL[g]} ${n[g]}`).join(" · ") || "エージェントなし";
    return h_flex().h(44).flex_none().px(16).gap(12).items_center().border_b(1).border_color(t.border).bg(t.chrome ?? t.surface)
      .child(div().text_size(14).font_semibold().text_color(t.accent).child("◆ Agent Board"))
      .child(div().text_size(12).text_color(t.dim).child(agentCount(list.length)))
      .child(div().text_size(10).text_color(t.dim).child("状態別"))
      .child(h_flex().h(8).rounded(4).overflow_hidden().flex_none().tooltip(breakdown)
        .children(ORDER.map((g, i) => cells[i] ? div().w(cells[i] * 4).h_full().bg(groupColor(t, g)) : null).filter(Boolean)))
      .child(div().flex_1())
      .children(["needs_you", "stopped", "working"].filter((g) => n[g] > 0).map((g) =>
        div().px(8).h(20).rounded(5).flex().items_center().bg(groupColor(t, g)).text_color(t.background).text_size(11).font_bold()
          .child(`${LABEL[g]} ${n[g]}`)));
  }

  footer(t, split, showDetail, bySpace) {
    const back = this.spaceFilter ? "Esc スペースへ  " : "";
    const keys = bySpace
      ? "↑↓ / j k 選択  Enter・クリック そのスペースのエージェント  s スペースへ切り替え  v 表示切替  r 再読込  Esc 閉じる"
      : showDetail
      ? "Esc 一覧へ  PgUp/PgDn 詳細を送る  Enter 移動  q 閉じる"
      : split
        ? `↑↓ / j k 選択  Enter・クリック 移動  PgUp/PgDn 詳細を送る  v 表示切替  r 再読込  ${back || "Esc 閉じる"}`
        : `↑↓ / j k 選択  Tab 詳細  Enter・クリック 移動  v 表示切替  r 再読込  ${back || "Esc 閉じる"}`;
    const state = this.error ? `feed: ${this.error}` : this.feed ? "● live" : "読み込み中…";
    // A setting that was ignored, and why; the board runs on its default.
    const setting = errorText(feedState().configErrors);
    return h_flex().h(28).flex_none().px(16).gap(12).items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().child(keys))
      .when(Boolean(setting), (el) => el.child(div().id("config-error").max_w(420).truncate().text_color(t.ansi3).tooltip(setting).child(setting)))
      .child(div().max_w(360).truncate().text_color(this.error ? t.ansi1 : t.dim).child(state));
  }

  nextMode() {
    return ({ agents: "spaces", spaces: "tree", tree: "agents" })[this.mode];
  }

  setMode(mode) {
    this.mode = mode;
    if (mode === "agents" || mode === "tree") this.spaceFilter = null;
    this.list.scroll_to_item(0);
  }

  /** Enter on a space: its agents only, in the agent view. */
  openSpace(s) {
    if (!s) return;
    this.spaceFilter = s.id;
    this.mode = "agents";
    this.selected = null;
    this.list.scroll_to_item(0);
  }

  /** `s` on a space: show that space in Herdr (space.select) and close. */
  showSpace(s) {
    if (!s) return;
    this.close();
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

  modeBar(t, spaceList) {
    const pill = (id, label, on, click) => div().id(id).px(10).h(22).rounded(5).flex().items_center().text_size(12)
      .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted).when(on, (el) => el.font_semibold())
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { click(); cx.notify(); }).child(label);
    const filtered = this.spaceFilter ? spaceList.find((s) => s.id === this.spaceFilter) : null;
    return h_flex().h(34).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border)
      .child(pill("mode-agents", "エージェント", this.mode === "agents" && !filtered, () => this.setMode("agents")))
      .child(pill("mode-spaces", "スペース", this.mode === "spaces", () => this.setMode("spaces")))
      .child(pill("mode-tree", "ツリー", this.mode === "tree", () => this.setMode("tree")))
      .when(Boolean(filtered), (el) => el
        .child(div().w(8))
        .child(div().id("filter-chip").px(8).h(22).rounded(5).flex().items_center().gap(6).bg(t.selected).text_size(12)
          .cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { this.spaceFilter = null; this.mode = "spaces"; cx.notify(); })
          .child(div().font_semibold().child(`スペース: ${filtered?.name ?? ""}`))
          .child(div().text_color(t.dim).child("×"))));
  }

  spacesView(t, spaceRows, index, now) {
    const children = spaceRows.map((s, i) => this.spaceCard(t, s, i === index, now));
    if (!spaceRows.length) children.push(div().p(16).text_color(t.dim).child("スペースはありません。"));
    return v_flex().id("spaces").min_h(0).h_full().overflow_y_scrollbar().track_scroll(this.list).py(8).gap(6).children(children);
  }

  spaceCard(t, s, selected, now) {
    const color = s.group ? groupColor(t, s.group) : t.dim;
    const folder = shortFolder(s.folder, home());
    const git = s.agents && this.config.spaces.git_diff ? this.git[`${s.machine ?? ""}|${s.folder}`]?.stat : null;
    const counts = SHOWN.filter((g) => s.counts[g] > 0);
    const sparkColor = s.stalled ? t.ansi3 : s.counts.working ? t.working ?? t.ansi2 : t.dim;
    return v_flex()
      .id(`space-${s.id}`)
      .mx(8)
      .px(12)
      .py(8)
      .gap(5)
      .rounded(6)
      .border_l(3)
      .border_color(selected ? color : color + "66")
      .bg(selected ? t.selected : t.background)
      .hover((el) => el.bg(selected ? t.selected : t.hover))
      .cursor_pointer()
      .on_click((_e, cx) => { this.openSpace(s); cx.notify(); })
      // 2. The heading: the space's color, name, folder, branch and machine.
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
        .when(s.agents > 0, (el) => el.child(this.bars(s.activity, 3, 14, sparkColor, t)))
        .when(s.stalled > 0, (el) => el.child(div().flex_none().text_size(12).text_color(t.ansi3).child(`停滞 ${s.stalled}`)))
        .when(!s.agents, (el) => el.child(div().flex_none().text_size(12).text_color(t.dim).child("エージェントなし"))))
      // 1. The counts by group, and the longest wait among those needing you.
      .when(s.agents > 0, (el) => el.child(h_flex().pl(17).gap(10).items_center().text_size(12)
        .children(counts.map((g) => h_flex().gap(4).items_center()
          .child(div().text_color(groupColor(t, g)).font_bold().child(String(s.counts[g])))
          .child(div().text_color(t.muted).child(LABEL[g]))))
        .when(Boolean(s.longestWait), (el) => el.child(div().text_color(groupColor(t, "needs_you")).child(`最長 ${s.longestWait} 待ち`)))))
      // 3. The last move: the newest reply in the space and when.
      .when(s.agents > 0, (el) => el.child(h_flex().pl(17).gap(8).text_size(12).text_color(t.dim)
        .child(div().flex_none().child(s.last ? s.last.clock : "—"))
        .child(div().flex_1().min_w(0).truncate().child(s.last ? s.last.text : ""))));
  }

  treeView(t, flat, selected) {
    const children = flat.map((item, index) => {
      const rollup = item.rollup ? LABEL[item.rollup] ?? item.rollup : "";
      if (item.type === "space") return h_flex().id(`tree-space-${index}`).px(12).pt(10).pb(4).gap(8)
        .child(div().font_bold().child(item.space.name ?? "不明なスペース"))
        .child(div().text_color(item.rollup ? groupColor(t, item.rollup) : t.dim).child(rollup));
      const r = item.row;
      const showAddress = r.title !== r.address && !r.title.endsWith(`(${r.address})`);
      return h_flex().id(`tree-${r.address}`).px(12).py(6).gap(5).items_center()
        .bg(selected?.address === r.address ? t.selected : t.background)
        .hover((el) => el.bg(t.hover)).cursor_pointer().on_click(() => this.focus(r))
        .child(div().text_color(t.dim).child(item.connector))
        .child(div().text_color(groupColor(t, r.group)).child(glyph(r.group)))
        .child(div().flex_1().min_w(0).truncate().child(r.title))
        .when(showAddress, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(r.address)))
        .when(item.rollup !== r.group, (el) => el.child(div().text_color(groupColor(t, item.rollup)).child(`配下: ${rollup}`)));
    });
    return v_flex().id("tree-list").min_h(0).h_full().overflow_y_scrollbar().track_scroll(this.list).pb(8).children(children);
  }

  listView(t, list, index, now) {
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
      children.push(this.card(t, r, i === index, now));
    });
    if (!list.length) {
      children.push(div().p(16).text_color(t.dim).child("Agent はいません。状態を報告する Agent がここに並びます。"));
    }
    return v_flex().id("list").min_h(0).h_full().overflow_y_scrollbar().track_scroll(this.list).pb(8).children(children);
  }

  card(t, r, selected, now) {
    const color = groupColor(t, r.group);
    const badge = r.kind === "claude" ? ["CL", t.ansi5] : r.kind === "codex" ? ["CX", t.ansi6] : ["--", t.dim];
    const icon = div().w(14).flex_none().text_color(color).font_bold();
    const spark = r.activity.slice(-10);
    const sparkColor = r.stalled_minutes != null ? t.ansi3 : r.group === "working" ? t.working ?? t.ansi2 : t.dim;
    return v_flex()
      .id(`card-${r.address}`)
      .mx(8)
      .px(10)
      .py(6)
      .gap(3)
      .rounded(6)
      .border_l(3)
      .border_color(selected ? color : color + "66")
      .bg(selected ? t.selected : t.background)
      .hover((s) => s.bg(selected ? t.selected : t.hover))
      .cursor_pointer()
      .on_click(() => this.focus(r))
      .child(h_flex().gap(8).items_center()
        .child(r.group === "working" ? icon.frames(SPINNER, 500) : icon.child(glyph(r.group)))
        .child(div().flex_none().px(4).rounded(3).bg(badge[1]).text_color(t.background).text_size(10).font_bold().child(badge[0]))
        .child(div().flex_1().min_w(0).truncate().when(selected, (el) => el.font_semibold()).child(r.title))
        .when(this.config.card.sparkline, (el) => el.child(this.bars(spark, 3, 14, sparkColor, t)))
        .when(this.config.card.elapsed, (el) => el.child(div().w(52).flex_none().text_right().text_size(12).text_color(t.dim).child(r.elapsed ?? "—")))
        .when(this.config.card.tokens, (el) => el.child(div().w(52).flex_none().text_right().text_size(12).text_color(t.dim).child(r.tokens_label ?? "—"))))
      .child(h_flex().pl(22).gap(8).items_center().text_size(12)
        .child(this.second(t, r).flex_1().min_w(0))
        .when(Boolean(r.children?.length), (el) => el.child(div().flex_none().text_color(t.dim)
          .tooltip(childStatusSummary(r.children)).child(childCardLabel(r.children))))
        .when(r.stalled_minutes != null, (el) => el.child(div().flex_none().text_color(t.ansi3).child(`停滞 ${r.stalled_minutes}m`))));
  }

  // The card's second line: the reason when declared, else the plan gauge.
  second(t, r) {
    const line = rowSecondLine(r, home());
    if (line.kind === "reason") return div().truncate().text_color(groupColor(t, r.group)).child(line.text);
    if (line.kind === "tool") return div().truncate().text_color(t.working ?? t.ansi2).child(line.text);
    if (line.kind === "plan") return h_flex().gap(8).items_center().child(this.gauge(t, line.progress, 160)).child(div().text_color(t.muted).child(`${line.progress}%`));
    return div().truncate().text_color(t.dim).child(line.text);
  }

  gauge(t, pct, width) {
    return div().w(width).h(6).flex_none().rounded(3).bg(t.raised ?? t.border).overflow_hidden()
      .child(div().h_full().w(Math.round((width * pct) / 100)).bg(t.working ?? t.ansi2));
  }

  bars(counts, w, h, color, t) {
    const max = Math.max(0, ...counts);
    return h_flex().h(h).gap(1).items_end().flex_none()
      .children(counts.map((n) => div().w(n ? Math.max(w, 6) : w).h(max ? Math.max(2, Math.round((n / max) * h)) : 1).bg(n ? color : t.border)));
  }

  box(t, title, children, border) {
    return v_flex().p(10).gap(6).rounded(8).border(1).border_color(border ?? t.border).bg(t.surface)
      .child(div().text_size(11).font_bold().text_color(border && border !== t.border ? border : t.muted).child(title))
      .children(children);
  }

  detailView(t, r, now) {
    if (!r) return v_flex().id("detail").p(16).child(div().text_color(t.dim).child("—"));
    const color = groupColor(t, r.group);
    const badge = r.kind === "claude" ? ["CL", t.ansi5] : r.kind === "codex" ? ["CX", t.ansi6] : ["--", t.dim];
    const wide = this.width === 0 || (this.width >= SPLIT_WIDTH ? this.width * 0.55 : this.width) >= 560;
    // detail.preset "short" keeps the heading, the reason and the last reply.
    const show = detailParts(this.config);
    const meters = [show.usage ? this.usageBox(t, r) : null, show.activity ? this.activityBox(t, r) : null].filter(Boolean);
    const sections = [
      v_flex().gap(4)
        .child(h_flex().gap(8).items_center()
          .child(div().text_color(color).font_bold().child(glyph(r.group)))
          .child(div().flex_none().px(4).rounded(3).bg(badge[1]).text_color(t.background).text_size(10).font_bold().child(badge[0]))
          .child(div().flex_1().min_w(0).text_size(16).font_semibold().child(r.title)))
        .child(div().text_size(12).text_color(t.dim).child(detailMeta(r, LABEL[r.group])))
        .when(Boolean(r.unreadable), (el) => el.child(div().text_size(12).text_color(this.error ? t.ansi1 : t.dim).child(r.unreadable)))
        .when(Boolean(r.session?.truncated), (el) => el.child(div().text_size(12).text_color(t.dim).child("（ログが大きいため末尾だけを読んでいる）"))),
      this.reasonBox(t, r, now),
      this.childrenBox(t, r),
      meters.length ? (wide ? h_flex().gap(10).items_start() : v_flex().gap(10)).children(meters.map((m) => m.flex_1().min_w(0))) : null,
      // Without a plan there is nothing to show progress against: no box.
      show.plan && r.plan.length ? this.planBox(t, r) : null,
      show.turns ? this.turnsBox(t, r) : null,
      show.timeline ? this.timelineBox(t, r) : null,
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
        h_flex().gap(8).items_center()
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

  activityBox(t, r) {
    const color = r.stalled_minutes != null ? t.ansi3 : r.group === "working" ? t.working ?? t.ansi2 : t.muted;
    return this.box(t, "活動 30 分", [
      this.bars(r.activity, 6, 36, color, t),
      h_flex().text_size(11).text_color(t.dim).child(div().flex_1().child("30m前")).child(div().child("今")),
      div().text_size(11).text_color(t.dim).child("1 分ごとのツール実行・返信の数"),
    ]);
  }

  planBox(t, r) {
    const done = r.plan.filter((p) => p.done).length;
    return this.box(t, "計画", [
      h_flex().gap(8).items_center().child(this.gauge(t, r.progress ?? 0, 220)).child(div().text_color(t.muted).child(`${r.progress ?? 0}%  ${done}/${r.plan.length}`)),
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

  timelineBox(t, r) {
    if (!r.timeline.length) return this.box(t, "Timeline", [div().text_color(t.dim).child("—")]);
    const look = {
      turn: ["▸", t.ansi6], tool: ["·", t.dim], plan: ["◆", t.ansi2], reply: ["✉", t.ansi6], done: ["✓", t.ansi2], compact: ["↻", t.ansi5],
    };
    return this.box(t, "Timeline", timelineNewestFirst(r.timeline).map((e) => {
      const [mark, c] = look[e.kind] ?? ["·", t.dim];
      const text = e.kind === "tool" ? shortTool(e.text, home()) : e.text;
      return h_flex().gap(6).text_size(12)
        .child(div().w(84).flex_none().text_color(t.dim).child(e.clock))
        .child(div().w(12).flex_none().text_color(c).child(mark))
        .child(div().w(56).flex_none().text_color(c).child(e.kind))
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
