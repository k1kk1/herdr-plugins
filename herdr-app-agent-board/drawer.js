// The drawer: the board as a floating block on a window edge, for a layout's
// `floating` with `peek`. Herdr shows only the `peek` px next to the edge
// until it is hovered, then slides the rest out; the drawer draws one layout
// and never changes it on hover. So every row keeps its status on the edge
// side, in a column as wide as the peek, and the rest of the row (title,
// elapsed, reason) lies beyond it. Same rows, colors, glyphs and wording as
// the dialog (model.js).

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { LABEL, UNDECLARED, groupColor, glyph } from "./model.js";

/** The px the layout's `peek` shows: the edge column. */
export const PEEK = 52;
/** The part beyond it, shown once the drawer slides out. */
const BODY = 248;
const SPINNER = ["◐", "◓", "◑", "◒"];

/** The card's second line: the reason when declared, else the start of the last reply. */
export function secondLine(r) {
  const d = r.declaration;
  if (d && (d.state === "active" || d.state === "stale")) return r.reason;
  if (r.reason === UNDECLARED) return UNDECLARED;
  if (r.progress != null) return `計画 ${r.progress}%`;
  const said = (r.last_reply ?? "").split("\n").map((l) => l.trim()).find(Boolean);
  return said ?? r.unreadable ?? "—";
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
  const vertical = place?.vertical ?? true;
  const needsYou = list.filter((r) => r.group === "needs_you").length;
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
      .child(div().text_size(12).text_color(t.dim).child(`${list.length} agents`))
      .when(Boolean(on.configError), (el) => el.child(div().id("drawer-config").flex_1().min_w(0).truncate().text_size(11).text_color(t.ansi3)
        .tooltip(on.configError).child(on.configError))),
  );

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
        .child(div().truncate().text_color(r.declaration?.state === "active" || r.reason === UNDECLARED ? color : t.dim)
          .child(secondLine(r))),
    )
      .border_t(1)
      .border_color(t.border)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => on.focus(r));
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
  return v_flex().id("drawer").text_size(13).children([head, ...rows, ...empty, foot]);
}

/** On a top or bottom edge there is no peek: a short strip of the same marks. */
function strip(t, list, needsYou, on) {
  return h_flex().id("drawer-strip").h(32).px(10).gap(10).items_center().text_size(13)
    .child(div().font_bold().text_color(needsYou ? groupColor(t, "needs_you") : t.dim).child(`${LABEL.needs_you} ${needsYou}`))
    .children(list.map((r) => div().id(`strip-${r.address}`).font_bold().text_color(groupColor(t, r.group)).cursor_pointer()
      .tooltip(r.title)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => on.focus(r))
      .child(glyph(r.group))))
    .child(div().id("strip-board").text_color(t.accent).cursor_pointer()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(() => on.board())
      .child("◆ ボード"));
}
