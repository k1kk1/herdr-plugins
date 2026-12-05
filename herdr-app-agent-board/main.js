// Agent Board: every agent on one board, grouped by what it needs, with the
// detail of the selected one beside it. A mechanical projection of standard
// data: Herdr's live agents(), and `herdr-agent-board feed` for the
// transcripts and declarations. Read-only apart from moving focus.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { agents, exec, home, appHome, theme, settings, props, run, closeOverlay, checking, setAgentOrder, window } from "herdr";
import { ORDER, LABEL, UNDECLARED, groupColor, glyph, tokens, rows, counts, ribbon } from "./model.js";

const POLL_MS = 2000;
const SPLIT_WIDTH = 900;
const SPINNER = ["◐", "◓", "◑", "◒"];

// Where `herdr-agent-board` may be: built beside this mod (the repo), or installed.
function binaries() {
  return [
    `${appHome()}/mods/agent-board/../herdr-agent-board/target/release/herdr-agent-board`,
    `${home()}/.local/bin/herdr-agent-board`,
    "herdr-agent-board",
  ];
}

export default class AgentBoard extends View {
  init(initial, cx) {
    this.feed = null;
    this.error = null;
    this.loading = false;
    this.again = false;
    this.bin = null;
    this.signature = "";
    this.loadedAt = 0;
    // `props.select`: the agent to select first, e.g. tab.new {mod, props: {select: "t3"}}.
    this.selected = initial?.select ?? null;
    this.detailOpen = false;
    this.section = 0;
    this.width = 0;
    this.list = ScrollHandle.new();
    this.detail = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (checking()) return;
    cx.timer.after(300, () => this.handle.focus());
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
  }

  refresh(cx) {
    if (this.loading) {
      this.again = true;
      return;
    }
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const { feed, error } = await this.load();
        this.loadedAt = Date.now();
        if (feed) {
          this.feed = feed;
          this.error = null;
        } else {
          this.error = error;
        }
      } finally {
        this.loading = false;
      }
      cx.notify();
      if (this.again) {
        this.again = false;
        this.refresh(cx);
      }
    });
  }

  async load() {
    const tried = [];
    for (const bin of this.bin ? [this.bin] : binaries()) {
      let r;
      try {
        r = await exec(bin, ["feed"], { timeout: 20000 });
      } catch (err) {
        tried.push(`${bin}: ${err}`);
        continue;
      }
      if (r.code !== 0) return { error: (r.stderr || r.stdout || `exit ${r.code}`).trim() };
      this.bin = bin;
      try {
        return { feed: JSON.parse(r.stdout) };
      } catch (err) {
        return { error: `feed の出力が JSON でない: ${err}` };
      }
    }
    this.bin = null;
    return { error: `herdr-agent-board が見つからない（${tried.join(" / ")}）` };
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
    // A status change is worth a fresh feed now, not in up to two seconds.
    const signature = live.map((a) => `${a.address}:${a.status}`).join(",");
    // So is coming back after the window was covered and polling paused.
    const behind = now - this.loadedAt > POLL_MS * 2;
    if (signature !== this.signature || behind) {
      this.signature = signature;
      if (!checking() && this.loadedAt) this.refresh(cx);
    }
    const list = rows(live, this.feed, this.error, now);
    setAgentOrder(list.map((r) => r.address));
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
      this.list.scroll_to_item(this.childIndex(list, next));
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
        if (k === "escape" || k === "q") {
          if (showDetail && k === "escape") this.detailOpen = false;
          else this.close();
        } else if (k === "down" || k === "j") move(1, cx);
        else if (k === "up" || k === "k") move(-1, cx);
        else if (k === "enter") this.focus(row);
        else if (k === "r") this.refresh(cx);
        else if ((k === "tab" || k === "right") && !split) this.detailOpen = true;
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
      .child(h_flex().flex_1().min_h(0).w_full().overflow_hidden()
        .when(split, (el) => el
          .child(this.listView(t, list, index, now).w(Math.max(380, Math.floor(this.width * 0.45))).flex_none())
          .child(div().w(1).h_full().bg(t.border).flex_none())
          .child(this.detailView(t, row, now).flex_1().min_w(0)))
        .when(!split && !showDetail, (el) => el.child(this.listView(t, list, index, now).flex_1().min_w(0)))
        .when(showDetail, (el) => el.child(this.detailView(t, row, now).flex_1().min_w(0))))
      .child(this.footer(t, split, showDetail));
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
    return h_flex().h(44).flex_none().px(16).gap(12).items_center().border_b(1).border_color(t.border).bg(t.chrome ?? t.surface)
      .child(div().text_size(14).font_semibold().text_color(t.accent).child("◆ Agent Board"))
      .child(div().text_size(12).text_color(t.dim).child(`${list.length} agents`))
      .child(h_flex().h(8).rounded(4).overflow_hidden().flex_none()
        .children(ORDER.map((g, i) => cells[i] ? div().w(cells[i] * 4).h_full().bg(groupColor(t, g)) : null).filter(Boolean)))
      .child(div().flex_1())
      .children(["needs_you", "stopped", "working"].filter((g) => n[g] > 0).map((g) =>
        div().px(8).h(20).rounded(5).flex().items_center().bg(groupColor(t, g)).text_color(t.background).text_size(11).font_bold()
          .child(`${LABEL[g]} ${n[g]}`)));
  }

  footer(t, split, showDetail) {
    const keys = showDetail
      ? "Esc 一覧へ  PgUp/PgDn 詳細を送る  Enter 移動  q 閉じる"
      : split
        ? "↑↓ / j k 選択  Enter・クリック 移動  PgUp/PgDn 詳細を送る  r 再読込  Esc 閉じる"
        : "↑↓ / j k 選択  Tab 詳細  Enter・クリック 移動  r 再読込  Esc 閉じる";
    const state = this.error ? `feed: ${this.error}` : this.feed ? "● live" : "読み込み中…";
    return h_flex().h(28).flex_none().px(16).gap(12).items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
      .child(div().flex_1().truncate().child(keys))
      .child(div().max_w(360).truncate().text_color(this.error ? t.ansi1 : t.dim).child(state));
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
        .child(this.bars(spark, 3, 14, sparkColor, t))
        .child(div().w(52).flex_none().text_right().text_size(12).text_color(t.dim).child(r.elapsed ?? "—"))
        .child(div().w(52).flex_none().text_right().text_size(12).text_color(t.dim).child(r.tokens_label ?? "—")))
      .child(h_flex().pl(22).gap(8).items_center().text_size(12)
        .child(this.second(t, r).flex_1().min_w(0))
        .when(r.stalled_minutes != null, (el) => el.child(div().flex_none().text_color(t.ansi3).child(`停滞 ${r.stalled_minutes}m`))));
  }

  // The card's second line: the reason when declared, else the plan gauge.
  second(t, r) {
    const d = r.declaration;
    if (d && d.state === "active") return div().truncate().text_color(groupColor(t, r.group)).child(r.reason);
    if (d && d.state === "stale") return div().truncate().text_color(t.dim).italic().child(r.reason);
    if (r.reason === UNDECLARED) return div().truncate().text_color(groupColor(t, r.group)).child(UNDECLARED);
    if (r.progress != null) return h_flex().gap(8).items_center().child(this.gauge(t, r.progress, 160)).child(div().text_color(t.muted).child(`${r.progress}%`));
    // No reason and no plan: the start of the last reply.
    const said = (r.last_reply ?? "").split("\n").map((l) => l.trim()).find(Boolean);
    return div().truncate().text_color(t.dim).child(said ?? r.unreadable ?? "—");
  }

  gauge(t, pct, width) {
    return div().w(width).h(6).flex_none().rounded(3).bg(t.raised ?? t.border).overflow_hidden()
      .child(div().h_full().w(Math.round((width * pct) / 100)).bg(t.working ?? t.ansi2));
  }

  bars(counts, w, h, color, t) {
    const max = Math.max(0, ...counts);
    return h_flex().h(h).gap(1).items_end().flex_none()
      .children(counts.map((n) => div().w(w).h(max ? Math.max(1, Math.round((n / max) * h)) : 1).bg(n ? color : t.border)));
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
    const sections = [
      v_flex().gap(4)
        .child(h_flex().gap(8).items_center()
          .child(div().text_color(color).font_bold().child(glyph(r.group)))
          .child(div().flex_none().px(4).rounded(3).bg(badge[1]).text_color(t.background).text_size(10).font_bold().child(badge[0]))
          .child(div().flex_1().min_w(0).text_size(16).font_semibold().child(r.title)))
        .child(div().text_size(12).text_color(t.dim).child([LABEL[r.group], r.state, r.place, r.address, r.elapsed ?? "—"].filter(Boolean).join(" · ")))
        .when(Boolean(r.unreadable), (el) => el.child(div().text_size(12).text_color(this.error ? t.ansi1 : t.dim).child(r.unreadable)))
        .when(Boolean(r.session?.truncated), (el) => el.child(div().text_size(12).text_color(t.dim).child("（ログが大きいため末尾だけを読んでいる）"))),
      this.reasonBox(t, r, now),
      (wide ? h_flex().gap(10).items_start() : v_flex().gap(10))
        .child(this.usageBox(t, r).flex_1().min_w(0))
        .child(this.activityBox(t, r).flex_1().min_w(0)),
      // Without a plan there is nothing to show progress against: no box.
      r.plan.length ? this.planBox(t, r) : null,
      this.turnsBox(t, r),
      this.timelineBox(t, r),
      this.box(t, "最終返信", [div().whitespace_normal().text_size(12.5).child(r.last_reply ?? "—")]),
    ];
    return v_flex().id("detail").min_h(0).h_full().overflow_y_scrollbar().track_scroll(this.detail).p(14).gap(10).children(sections.filter(Boolean));
  }

  reasonBox(t, r) {
    const d = r.declaration;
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
    const parts = [["in", u.input, t.ansi4], ["out", u.output, t.ansi2], ["cache read", u.cache_read, t.ansi6], ["cache write", u.cache_write, t.ansi5]];
    const sum = parts.reduce((a, p) => a + p[1], 0);
    return this.box(t, "使用量", [
      h_flex().h(10).w_full().rounded(3).overflow_hidden().bg(t.border)
        .children(parts.filter((p) => p[1] > 0).map((p) => div().h_full().w(`${(p[1] / sum) * 100}%`).flex_none().bg(p[2]))),
      div().font_semibold().child(`合計 ${tokens(u.total)}`),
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
        .child(h_flex().pl(20).text_color(t.dim).child(div().flex_1().min_w(0).truncate().child(`→ ${turn.reply ?? "—"}`)));
    });
    if (r.turns.skipped) rail.unshift(div().text_size(12).text_color(t.dim).child(`…前の ${r.turns.skipped} ターン`));
    return this.box(t, `ターン ${r.turns.count}`, rail);
  }

  timelineBox(t, r) {
    if (!r.timeline.length) return this.box(t, "Timeline", [div().text_color(t.dim).child("—")]);
    const look = {
      turn: ["▸", t.ansi6], tool: ["·", t.dim], plan: ["◆", t.ansi2], reply: ["✉", t.ansi6], done: ["✓", t.ansi2], compact: ["↻", t.ansi5],
    };
    return this.box(t, "Timeline", r.timeline.map((e) => {
      const [mark, c] = look[e.kind] ?? ["·", t.dim];
      return h_flex().gap(6).text_size(12)
        .child(div().w(84).flex_none().text_color(t.dim).child(e.clock))
        .child(div().w(12).flex_none().text_color(c).child(mark))
        .child(div().w(56).flex_none().text_color(c).child(e.kind))
        .child(div().flex_1().min_w(0).truncate().child(e.text));
    }));
  }
}
