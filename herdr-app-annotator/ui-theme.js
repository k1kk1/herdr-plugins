/**
 * Shared Crit-inspired styling primitives and theme helpers for GPUI-kit views.
 */

import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { CATEGORIES, withAlpha } from "./annotations.js";

/** Resolves Git file status color from theme tokens. */
export function statusColor(t, status) {
  if (status === "A") return t.ansi2;
  if (status === "D" || status === "U") return t.ansi1;
  return t.blocked ?? t.ansi3;
}

/** Resolves agent operational status dot color. */
export function agentStatusColor(t, status) {
  if (status === "blocked") return t.blocked ?? t.ansi1;
  if (status === "working") return t.working ?? t.ansi2;
  if (status === "done") return t.done ?? t.ansi4;
  return t.idle ?? t.dim;
}

/** Resolves category accent color from theme tokens. */
export function categoryColor(t, category) {
  const meta = CATEGORIES[category] ?? CATEGORIES.comment;
  if (meta.colorKey === "blocked") return t.blocked ?? t.ansi1;
  return t[meta.colorKey] ?? t.accent;
}

/** Shortens long filesystem paths for compact headers and narrow panes. */
export function shortPath(p) {
  if (!p) return "";
  const parts = String(p).split("/").filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join("/")}` : p;
}

/** Human-readable label for Markdown anchor re-anchoring drift state. */
export function driftLabel(drift, confidence) {
  if (drift === "stale") return "位置要確認";
  if (drift === "reanchored") return confidence === "low" ? "再アンカー(低確度)" : "追従";
  return null;
}

/** Human-readable label for Markdown anchor granularity. */
export function anchorModeLabel(mode) {
  if (mode === "code_line") return "コード行";
  if (mode === "block") return "ブロック";
  return "選択範囲";
}

/** Shared compact pill toggle button for toolbars and filter strips. */
export function pillButton(id, label, active, t, onClick, { color = null, compact = false } = {}) {
  const fg = active ? (color ?? t.accent) : t.muted;
  return div()
    .id(id)
    .px(compact ? 6 : 8)
    .h(compact ? 22 : 24)
    .rounded(6)
    .border_1()
    .border_color(active ? withAlpha(fg, "88") : t.border)
    .bg(active ? withAlpha(fg, "1c") : t.surface)
    .flex()
    .items_center()
    .text_size(compact ? 11 : 11.5)
    .when(active, (el) => el.font_semibold())
    .text_color(fg)
    .whitespace_nowrap()
    .cursor_pointer()
    .hover((s) => s.bg(t.hover))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click(onClick)
    .child(label);
}

/** Compact inline badge chip (read-only). */
export function badgeChip(label, fg, bgHex = null) {
  return div()
    .px(5)
    .py(1)
    .rounded(4)
    .bg(bgHex ?? withAlpha(fg, "22"))
    .text_size(10)
    .font_semibold()
    .text_color(fg)
    .whitespace_nowrap()
    .child(label);
}

/** Renders a thin vertical divider between adjacent columns. */
export function verticalDivider(t) {
  return div().w(1).h_full().bg(t.border).flex_none();
}

/** Renders two-segment surface switcher (`差分` / `Markdown`). */
export function renderSegmentedGroup(items, t) {
  return h_flex()
    .gap(2)
    .p(2)
    .rounded(6)
    .border_1()
    .border_color(t.border)
    .bg(t.background)
    .children(
      items.map((item) =>
        div()
          .id(item.id)
          .px(item.compact ? 7 : 9)
          .h(22)
          .rounded(5)
          .flex()
          .items_center()
          .text_size(11)
          .bg(item.active ? t.selected : t.background)
          .text_color(item.active ? t.foreground : t.muted)
          .when(item.active, (e) => e.font_semibold())
          .whitespace_nowrap()
          .cursor_pointer()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click(item.onClick)
          .child(item.label)
      )
    );
}
