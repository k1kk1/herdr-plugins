// The drawer: the board as a floating block on a window edge, for a layout's
// `floating` with `peek`. Herdr shows only the `peek` px next to the edge
// until it is hovered, then slides the rest out; the drawer draws one layout
// and never changes it on hover. So every row keeps its status on the edge
// side, in a column as wide as the peek, and the rest of the row (title,
// elapsed, reason) lies beyond it. Same rows, colors, glyphs and wording as
// the dialog (model.js).

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { home } from "herdr";
import { shouldHideDrawerForPanel } from "./layout.js";
import { LABEL, groupColor, glyph } from "./model.js";
import { agentCount, childCardLabel, needsYouCount, secondLine as lineForRow, showsReason } from "./presentation.js";

/** The px the layout's `peek` shows: the edge column. */
export const PEEK = 52;
/** The part beyond it, shown once the drawer slides out. */
const BODY = 248;
const SPINNER = ["◐", "◓", "◑", "◒"];

/** The card's second line: the reason when declared, else the start of the last reply. */
export function secondLine(r) {
  const line = lineForRow(r, home());
  const text = line.kind === "plan" ? `計画 ${line.progress}%` : line.text;
  const children = childCardLabel(r.children);
  return children ? `${text} · ${children}` : text;
}

function badge(t, kind) {
  return kind === "claude" ? ["CL", t.ansi5] : kind === "codex" ? ["CX", t.ansi6] : ["--", t.dim];
}

/**
 * `place` is placement(): which edge the drawer is on. `on.focus(row)` moves
 * to an agent, `on.board()` opens the dialog.
 */
export function drawerView(t, list, now, place, on) {
  // drawer.show off: draw nothing (the layout's frame stays; see README).
  if (!on.config.drawer.show) return div().id("drawer-off");
  if (shouldHideDrawerForPanel(on.layout, place)) return div().id("drawer-panel-hidden");
  const vertical = place?.vertical ?? true;
  const needsYou = needsYouCount(list);
  if (!vertical) return strip(t, list, needsYou, on);
  // The peek shows the side next to the edge: on the right edge the edge
  // column is on the right of each row (mirrored).
  const rightEdge = (place?.edge ?? "right") === "right";
  const row = (id, edgeCell, body) => {
    const el = h_flex().id(id).w(PEEK + BODY).items_center();
    const cells = [edgeCell.w(PEEK).flex_none(), body.w(BODY).flex_none().min_w(0)];
    return el.children(rightEdge ? cells.reverse() : cells);
  };

  const head = row(
    "drawer-head",
    v_flex().items_center().py(6)
      .child(div().text_size(16).font_bold().text_color(needsYou ? groupColor(t, "needs_you") : t.dim).child(String(needsYou)))
      .child(div().text_size(8.5).text_color(t.dim).child("NEEDS")),
    h_flex().px(10).gap(8).items_center()
      .child(div().font_semibold().text_color(t.accent).child("◆ Agent Board"))
      .child(div().text_size(12).text_color(t.dim).child(agentCount(list.length)))
      .when(Boolean(on.configError), (el) => el.child(div().id("drawer-config").flex_1().min_w(0).truncate().text_size(11).text_color(t.ansi3)
        .tooltip(on.configError).child(on.configError))),
  );

  const navRows = [];
  if (on.returnOrigin) {
    navRows.push(
      row(
        "drawer-return",
        h_flex().h(36).justify_center().items_center().child(div().text_size(14).font_bold().text_color(t.accent).child("←")),
        v_flex().px(10).py(4).gap(1).text_size(12)
          .child(div().font_semibold().text_color(t.accent).child("← 元の場所へ戻る"))
          .when(Boolean(on.returnOrigin.label), (el) => el.child(div().truncate().text_size(10.5).text_color(t.dim).child(on.returnOrigin.label))),
      )
        .border_t(1)
        .border_color(t.border)
        .bg(t.surface)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(on.returnOrigin.label ? `元の場所へ戻る: ${on.returnOrigin.label}` : "元の場所へ戻る")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); on.returnToOrigin?.(cx); cx.notify(); }),
    );
    if (on.nextNeedsYou) {
      const next = on.nextNeedsYou;
      const needsColor = groupColor(t, "needs_you");
      navRows.push(
        row(
          "drawer-next-needs",
          h_flex().h(36).justify_center().items_center().child(div().text_size(13).font_bold().text_color(needsColor).child("●→")),
          v_flex().px(10).py(4).gap(1).text_size(12)
            .child(div().font_semibold().text_color(needsColor).child("次の確認待ち →"))
            .child(div().truncate().text_size(10.5).text_color(t.dim).child(next.title)),
        )
          .border_t(1)
          .border_color(t.border)
          .bg(t.surface)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .tooltip(next.place ? `次の確認待ち: ${next.title} (${next.place})` : `次の確認待ち: ${next.title}`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); on.focusNextNeedsYou?.(cx); cx.notify(); }),
      );
    }
  }

  const rows = list.map((r) => {
    const color = groupColor(t, r.group);
    const icon = div().text_size(15).font_bold().text_color(color);
    const [label, tile] = badge(t, r.kind);
    return row(
      `drawer-${r.address}`,
      h_flex().h(40).justify_center().items_center()
        .child(r.group === "working" ? icon.frames(SPINNER, 500) : icon.child(glyph(r.group))),
      v_flex().px(10).gap(1).text_size(12)
        .child(h_flex().gap(6).items_center()
          .child(div().flex_none().px(3).rounded(3).bg(tile).text_color(t.background).text_size(9).font_bold().child(label))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(r.title))
          .when(on.config.card.elapsed, (el) => el.child(div().flex_none().text_color(t.dim).child(r.elapsed ?? "—"))))
        .child(div().truncate().text_color(showsReason(r) ? color : t.dim)
          .child(secondLine(r))),
    )
      .border_t(1)
      .border_color(t.border)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); on.focus(r); cx.notify(); });
  });

  const foot = row(
    "drawer-board",
    h_flex().h(32).justify_center().items_center().child(div().text_color(t.accent).child("◆")),
    div().px(10).text_size(12).text_color(t.accent).child("ボードを開く"),
  )
    .border_t(1)
    .border_color(t.border)
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click(() => on.board());

  const empty = list.length ? [] : [row("drawer-empty", div(), div().px(10).py(8).text_size(12).text_color(t.dim).child("Agent はいません"))];
  return v_flex().id("drawer").text_size(13).children([head, ...navRows, ...rows, ...empty, foot]);
}

/** On a top or bottom edge there is no peek: a short strip of the same marks. */
function strip(t, list, needsYou, on) {
  return h_flex().id("drawer-strip").h(32).px(10).gap(10).items_center().text_size(13)
    .child(div().font_bold().text_color(needsYou ? groupColor(t, "needs_you") : t.dim).child(`${LABEL.needs_you} ${needsYou}`))
    .children(list.map((r) => div().id(`strip-${r.address}`).font_bold().text_color(groupColor(t, r.group)).cursor_pointer()
      .tooltip(r.title)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); on.focus(r); cx.notify(); })
      .child(glyph(r.group))))
    .when(Boolean(on.returnOrigin), (el) => el
      .child(div().id("strip-return").px(6).h(22).rounded(4).flex().items_center()
        .border(1).border_color(t.accent).text_size(11).font_semibold().text_color(t.accent)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .tooltip(on.returnOrigin.label ? `元の場所へ戻る: ${on.returnOrigin.label}` : "元の場所へ戻る")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { cx.stop_propagation(); on.returnToOrigin?.(cx); cx.notify(); })
        .child("← 元の場所へ戻る"))
      .when(Boolean(on.nextNeedsYou), (el) => el
        .child(div().id("strip-next-needs").px(6).h(22).rounded(4).flex().items_center()
          .bg(groupColor(t, "needs_you")).text_size(11).font_semibold().text_color(t.background)
          .cursor_pointer().hover((s) => s.opacity(0.9))
          .tooltip(on.nextNeedsYou.place ? `次の確認待ち: ${on.nextNeedsYou.title} (${on.nextNeedsYou.place})` : `次の確認待ち: ${on.nextNeedsYou.title}`)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { cx.stop_propagation(); on.focusNextNeedsYou?.(cx); cx.notify(); })
          .child("次の確認待ち →"))))
    .child(div().id("strip-board").text_color(t.accent).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => on.board())
      .child("◆ ボード"));
}
