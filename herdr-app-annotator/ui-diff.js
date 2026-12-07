/**
 * Crit-inspired Diff workspace panels (file list + Unified / Split virtualized diff viewer).
 */

import { div } from "gpui-kit";
import { Scrollbar, h_flex, v_flex, v_virtual_list } from "gpui-base";
import { withAlpha } from "./annotations.js";
import {
  DIFF_SCOPES,
  annotationsForRow,
  displayColumns,
} from "./diff.js";
import { isMarkdownPath } from "./workspace-state.js";
import { renderSegmentedGroup, shortPath, statusColor } from "./ui-theme.js";

export const charWidth = (size) => size * 0.64;
export const rowHeight = (size) => Math.max(24, Math.ceil(size * 1.85));

/** Renders the changed files list for the Diff surface. */
export function renderDiffFilesPanel(view, t, visibleFiles, annCounts, compact = false) {
  const annotatedCount = view.files.filter((f) => (annCounts[f.path] ?? 0) > 0).length;
  const pill = (id, label, active, onClick) =>
    div()
      .id(id)
      .px(7)
      .h(20)
      .rounded(4)
      .flex()
      .items_center()
      .text_size(11)
      .bg(active ? t.selected : t.background)
      .text_color(active ? t.foreground : t.muted)
      .cursor_pointer()
      .on_click(onClick)
      .child(label);

  return v_flex()
    .h_full()
    .min_h(0)
    .bg(t.surface)
    .child(
      h_flex()
        .h(compact ? 30 : 34)
        .flex_none()
        .px(10)
        .gap(6)
        .items_center()
        .border_b(1)
        .border_color(t.border)
        .child(
          pill("diff-filter-all", `変更 (${view.files.length})`, view.fileFilter === "all", (_e, cx) => {
            view.fileFilter = "all";
            cx.notify();
          })
        )
        .child(
          pill(
            "diff-filter-ann",
            `注釈 (${annotatedCount})`,
            view.fileFilter === "annotated",
            (_e, cx) => {
              view.fileFilter = "annotated";
              cx.notify();
            }
          )
        )
        .child(pill("diff-filter-queue", "待ち", view.fileFilter === "queue", (_e, cx) => {
          view.fileFilter = "queue";
          view.loadQueueList(cx);
          cx.notify();
        }))
    )
    .when(view.fileFilter === "queue", el => el.child(div().px(10).py(4).text_size(10.5)
      .text_color(t.muted).child("待ち一覧")))
    .when(Boolean(view.repo?.limited), (el) =>
      el.child(
        div().px(10).py(4).text_size(10.5).text_color(t.ansi3).child("先頭 1,000 ファイルを表示中")
      )
    )
    .child(
      div()
        .flex_1()
        .min_h(0)
        .relative()
        .child(
          v_flex()
            .id("annotator-diff-files")
            .absolute()
            .inset_0()
            .overflow_y_scroll()
            .track_scroll(view.fileScroll)
            .p(6)
            .gap(2)
            .children(
              visibleFiles.length > 0
                ? visibleFiles.map((f) => {
                    const parts = f.path.split("/");
                    const name = parts.pop();
                    const dir = parts.length ? parts.join("/") + "/" : "";
                    const active = view.selectedFile === f.path;
                    const count = annCounts[f.path] ?? 0;
                    const isMd = isMarkdownPath(f.path);
                    return h_flex()
                      .id(`diff-file-${f.path}`)
                      .h(28)
                      .flex_none()
                      .px(8)
                      .gap(5)
                      .items_center()
                      .rounded(6)
                      .bg(active ? t.selected : t.surface)
                      .hover((s) => s.bg(active ? t.selected : t.hover))
                      .cursor_pointer()
                      .on_click((_e, cx) => { if (!f.queueUnavailable) view.selectDiffFile(f.path, cx); })
                      .child(
                        div()
                          .w(12)
                          .flex_none()
                          .text_size(11)
                          .font_semibold()
                          .text_color(statusColor(t, f.status))
                          .child(f.status)
                      )
                      .when(Boolean(f.queueUnavailable), el => el.child(div().text_size(10).text_color(t.ansi3).child("表示対象外")))
                      .child(
                        h_flex()
                          .flex_1()
                          .min_w(0)
                          .child(div().text_size(11.5).text_color(t.dim).truncate().child(dir))
                          .child(div().text_size(12).font_medium().truncate().child(name))
                      )
                      .when(view.fileFilter === "queue", el => el.child(div().id(`queue-remove-${f.path}`)
                        .px(4).text_size(10).text_color(t.ansi3).cursor_pointer()
                        .accessibility_label("待ちから削除").tooltip("待ちから削除（確認後）")
                        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                        .on_click((_e, cx) => { cx.stop_propagation(); view.removeQueueItem(f.path, cx); })
                        .child(view.queueRemoveIntent?.file === f.path ? "削除?" : "×")))
                      .when(isMd && !f.queueUnavailable, (e) =>
                        e.child(
                          div()
                            .id(`diff-open-md-${f.path}`)
                            .px(4)
                            .py(1)
                            .rounded(4)
                            .border_1()
                            .border_color(t.border)
                            .bg(t.raised)
                            .text_size(9.5)
                            .text_color(t.accent)
                            .cursor_pointer()
                            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              view.selectDiffFile(f.path, cx);
                              view.switchSurface("markdown", cx, { forceFile: f.path });
                            })
                            .child("MD")
                        )
                      )
                      .when(count > 0, (e) =>
                        e.child(
                          div()
                            .px(5)
                            .py(1)
                            .rounded(4)
                            .bg(t.accent)
                            .text_color(t.accent_foreground)
                            .text_size(10)
                            .font_bold()
                            .child(String(count))
                        )
                      )
                      .when(f.add > 0, (e) =>
                        e.child(div().text_size(10.5).text_color(t.ansi2).child(`+${f.add}`))
                      )
                      .when(f.del > 0, (e) =>
                        e.child(div().text_size(10.5).text_color(t.ansi1).child(`−${f.del}`))
                      );
                  })
                : [
                    div()
                      .p(10)
                      .text_size(12)
                      .text_color(t.dim)
                      .child(
                        view.error ||
                          (view.loading
                            ? "差分を読み込み中…"
                            : view.fileFilter === "queue"
                              ? "待ちの項目はありません"
                            : view.fileFilter === "annotated"
                              ? "注釈付きのファイルはありません"
                              : "この範囲に変更はありません")
                      ),
                  ]
            )
        )
        .child(Scrollbar.vertical("annotator-diff-files").absolute().inset_0())
    );
}

function renderDiffColumnHeader(t, numWidth, isSplit, narrow) {
  if (!isSplit) {
    return h_flex()
      .h(22)
      .flex_none()
      .items_center()
      .bg(t.chrome ?? t.surface)
      .border_b(1)
      .border_color(t.border)
      .text_size(10.5)
      .text_color(t.dim)
      .child(div().w(4).h_full().flex_none())
      .child(div().w(18).flex_none().text_center().child("注"))
      .child(div().w(numWidth).flex_none().pr(4).text_right().border_r(1).border_color(t.border).child("旧"))
      .child(div().w(numWidth).flex_none().pr(4).text_right().border_r(1).border_color(t.border).child("新"))
      .child(div().w(16).flex_none())
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .child(narrow ? "行クリックで注釈 · 右クリックで範囲" : "コード（クリックで注釈 · Shift/右クリックで範囲）")
      );
  }

  return h_flex()
    .h(22)
    .flex_none()
    .items_center()
    .bg(t.chrome ?? t.surface)
    .border_b(1)
    .border_color(t.border)
    .text_size(10.5)
    .text_color(t.dim)
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .h_full()
        .items_center()
        .border_r(1)
        .border_color(t.border)
        .child(div().w(22).flex_none().text_center().child("注"))
        .child(div().w(numWidth).flex_none().pr(4).text_right().border_r(1).border_color(t.border).child("旧"))
        .child(div().pl(8).flex_1().min_w(0).truncate().child("変更前 (Old)"))
    )
    .child(
      h_flex()
        .flex_1()
        .min_w(0)
        .h_full()
        .items_center()
        .child(div().w(22).flex_none().text_center().child("注"))
        .child(div().w(numWidth).flex_none().pr(4).text_right().border_r(1).border_color(t.border).child("新"))
        .child(div().pl(8).flex_1().min_w(0).truncate().child("変更後 (New)"))
    );
}

function renderUnifiedDiffRow(view, row, t, rHeight, numWidth, sel, fileAnnotations) {
  if (row.kind === "hunk") {
    return h_flex()
      .w_full()
      .h(rHeight)
      .flex_none()
      .px(12)
      .items_center()
      .bg(t.raised)
      .border_y(1)
      .border_color(t.border)
      .text_size(11.5)
      .text_color(t.muted)
      .child(div().flex_1().min_w(0).truncate().child(row.displayText));
  }
  if (row.kind === "meta") {
    return h_flex()
      .w_full()
      .h(rHeight)
      .flex_none()
      .px(14)
      .items_center()
      .text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().child(row.displayText));
  }

  const isSelected = Boolean(sel && row.annotatable && row.index >= sel.lo && row.index <= sel.hi);
  const rowAnns = annotationsForRow(fileAnnotations, view.selectedFile, row);
  const hasAnn = rowAnns.length > 0;
  const prefixColor = row.kind === "add" ? t.ansi2 : row.kind === "del" ? t.ansi1 : t.dim;

  return h_flex()
    .w_full()
    .h(rHeight)
    .flex_none()
    .items_center()
    .when(isSelected, (e) => e.bg(t.selected))
    .when(!isSelected && row.kind === "add", (e) => e.bg(t.ansi2 + "1c"))
    .when(!isSelected && row.kind === "del", (e) => e.bg(t.ansi1 + "1c"))
    .child(
      div()
        .w(4)
        .h_full()
        .flex_none()
        .bg(isSelected ? t.accent : hasAnn ? t.ansi3 : t.background + "00")
    )
    .child(
      div()
        .w(18)
        .flex_none()
        .text_center()
        .text_size(10.5)
        .text_color(hasAnn ? t.ansi3 : t.dim)
        .child(hasAnn ? (rowAnns.length > 1 ? String(rowAnns.length) : "●") : "")
    )
    .child(
      div()
        .w(numWidth)
        .h_full()
        .flex_none()
        .pr(4)
        .flex()
        .items_center()
        .justify_end()
        .border_r(1)
        .border_color(t.border)
        .text_color(row.kind === "del" ? t.ansi1 : t.dim)
        .child(row.oldLine == null ? "" : String(row.oldLine))
    )
    .child(
      div()
        .w(numWidth)
        .h_full()
        .flex_none()
        .pr(4)
        .flex()
        .items_center()
        .justify_end()
        .border_r(1)
        .border_color(t.border)
        .text_color(row.kind === "add" ? t.ansi2 : t.dim)
        .child(row.newLine == null ? "" : String(row.newLine))
    )
    .child(div().w(16).flex_none().text_center().font_semibold().text_color(prefixColor).child(row.prefix || " "))
    .child(div().flex_1().min_w(0).pr(10).truncate().child(row.displayText));
}

function renderSplitSideCell(view, sideRow, sideType, isSelected, t, numWidth, fileAnnotations) {
  if (!sideRow) {
    return h_flex()
      .flex_1()
      .min_w(0)
      .h_full()
      .items_center()
      .bg(t.raised + "55")
      .child(div().w(4).h_full().flex_none())
      .child(div().w(18).flex_none())
      .child(div().w(numWidth).h_full().flex_none().border_r(1).border_color(t.border))
      .child(div().flex_1().min_w(0));
  }

  const rowAnns = annotationsForRow(fileAnnotations, view.selectedFile, sideRow);
  const hasAnn = rowAnns.length > 0;
  const isAdd = sideRow.kind === "add";
  const isDel = sideRow.kind === "del";
  const lineNum = sideType === "left" ? sideRow.oldLine : sideRow.newLine;
  const prefixColor = isAdd ? t.ansi2 : isDel ? t.ansi1 : t.dim;

  return h_flex()
    .flex_1()
    .min_w(0)
    .h_full()
    .items_center()
    .when(isSelected, (e) => e.bg(t.selected))
    .when(!isSelected && isAdd, (e) => e.bg(t.ansi2 + "1c"))
    .when(!isSelected && isDel, (e) => e.bg(t.ansi1 + "1c"))
    .child(
      div()
        .w(4)
        .h_full()
        .flex_none()
        .bg(isSelected ? t.accent : hasAnn ? t.ansi3 : t.background + "00")
    )
    .child(
      div()
        .w(18)
        .flex_none()
        .text_center()
        .text_size(10.5)
        .text_color(hasAnn ? t.ansi3 : t.dim)
        .child(hasAnn ? (rowAnns.length > 1 ? String(rowAnns.length) : "●") : "")
    )
    .child(
      div()
        .w(numWidth)
        .h_full()
        .flex_none()
        .pr(4)
        .flex()
        .items_center()
        .justify_end()
        .border_r(1)
        .border_color(t.border)
        .text_color(isDel ? t.ansi1 : isAdd ? t.ansi2 : t.dim)
        .child(lineNum == null ? "" : String(lineNum))
    )
    .child(
      div()
        .w(14)
        .flex_none()
        .text_center()
        .font_semibold()
        .text_color(prefixColor)
        .child(sideRow.prefix || " ")
    )
    .child(div().flex_1().min_w(0).pr(8).truncate().child(sideRow.displayText));
}

function renderSplitDiffRow(view, sr, t, rHeight, numWidth, sel, splitSel, fileAnnotations) {
  if (sr.kind === "hunk") {
    return h_flex()
      .w_full()
      .h(rHeight)
      .flex_none()
      .px(12)
      .items_center()
      .bg(t.raised)
      .border_y(1)
      .border_color(t.border)
      .text_size(11.5)
      .text_color(t.muted)
      .child(div().flex_1().min_w(0).truncate().child(sr.displayText));
  }
  if (sr.kind === "meta") {
    return h_flex()
      .w_full()
      .h(rHeight)
      .flex_none()
      .px(14)
      .items_center()
      .text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().child(sr.displayText));
  }

  const rowSelectedBySplit = Boolean(splitSel && sr.index >= splitSel.lo && sr.index <= splitSel.hi);
  const leftSelected =
    rowSelectedBySplit ||
    Boolean(sel && sr.left && sr.left.index >= sel.lo && sr.left.index <= sel.hi);
  const rightSelected =
    rowSelectedBySplit ||
    Boolean(sel && sr.right && sr.right.index >= sel.lo && sr.right.index <= sel.hi);

  return h_flex()
    .w_full()
    .h(rHeight)
    .flex_none()
    .items_center()
    .child(
      renderSplitSideCell(view, sr.left, "left", leftSelected, t, numWidth, fileAnnotations)
        .border_r(1)
        .border_color(t.border)
    )
    .child(renderSplitSideCell(view, sr.right, "right", rightSelected, t, numWidth, fileAnnotations));
}

/** Renders the Diff viewer center pane (toolbar + Unified/Split virtualized diff list). */
export function renderDiffCenter(view, t, fontFamily, fontSize, layout) {
  const sel = view.normalizedDiffSelection();
  const splitSel = view.normalizedSplitSelection();
  const fileAnnotations = view.annotations.filter(
    (a) => a.target.kind === "diff-line" && a.target.file === view.selectedFile
  );
  const hasLineAnnotations = fileAnnotations.some((a) => a.target.side !== "file");
  const numWidth = Math.ceil(view.gutterChars * charWidth(fontSize)) + 10;
  const totalUnifiedGutter = 4 + 18 + numWidth * 2 + 24;
  const totalSplitGutter = (4 + 18 + numWidth + 20) * 2;
  const rHeight = rowHeight(fontSize);
  const isSplit = view.diffMode === "split";
  const activeCount = isSplit ? view.splitRows.length : view.rows.length;
  const compact = layout.compactHeight || layout.tier === "narrow";
  const isSelectedMd = isMarkdownPath(view.selectedFile);

  const scopeItems = ["head", "staged", "unstaged"].map((key) => ({
    id: `diff-scope-${key}`,
    label: layout.tier === "narrow"
      ? (key === "head" ? "HEAD" : key === "staged" ? "Stage" : "Unstaged")
      : DIFF_SCOPES[key],
    active: view.scope === key,
    compact,
    onClick: (_e, cx) => view.switchScope(key, cx),
  }));

  return v_flex()
    .h_full()
    .min_h(0)
    .min_w(0)
    .bg(t.background)
    .child(
      h_flex()
        .min_h(compact ? 28 : 34)
        .flex_none()
        .px(compact ? 8 : 10)
        .py(compact ? 3 : 4)
        .gap(compact ? 4 : 6)
        .flex_wrap()
        .items_center()
        .border_b(1)
        .border_color(t.border)
        .bg(t.surface)
        .when(layout.tier === "medium", (el) =>
          el.child(
            div()
              .id("btn-toggle-diff-drawer")
              .px(8)
              .h(22)
              .rounded(5)
              .border_1()
              .border_color(view.leftDrawerOpen ? t.accent : t.border)
              .bg(view.leftDrawerOpen ? t.selected : t.raised)
              .flex()
              .items_center()
              .text_size(11)
              .cursor_pointer()
              .on_click((_e, cx) => {
                view.leftDrawerOpen = !view.leftDrawerOpen;
                cx.notify();
              })
              .child(view.leftDrawerOpen ? `ファイル隠す` : `ファイル (${view.files.length})`)
          )
        )
        .child(renderSegmentedGroup(scopeItems, t))
        .when(Boolean(view.selectedFile), el => el.child(div().id("queue-stage-selection")
          .px(8).h(22).rounded(5).border_1().border_color(t.border).bg(t.raised)
          .accessibility_label("待ち登録を準備").tooltip("選択中の差分を待ちに追加")
          .text_size(11).cursor_pointer().on_click((_e, cx) => view.stageQueueSelection(cx))
          .child("＋待ち")))
        .when(Boolean(view.selectedFile) || view.files.length > 0, (el) =>
          el.child(
            div()
              .flex_1()
              .min_w(60)
              .truncate()
              .text_size(12)
              .font_medium()
              .child(view.selectedFile || "ファイルを選択してください")
          )
        )
        .when(Boolean(view.currentExternalOpenTarget()?.ok), (el) =>
          el
            .child(
              div()
                .id("btn-diff-open-vscode")
                .px(6)
                .h(22)
                .rounded(5)
                .border_1()
                .border_color(t.border)
                .bg(t.raised)
                .flex()
                .items_center()
                .flex_none()
                .whitespace_nowrap()
                .text_size(11)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => view.openCurrentInVsCode(cx))
                .child("VS Code")
            )
            .child(
              div()
                .id("btn-diff-open-finder")
                .px(6)
                .h(22)
                .rounded(5)
                .border_1()
                .border_color(t.border)
                .bg(t.raised)
                .flex()
                .items_center()
                .flex_none()
                .whitespace_nowrap()
                .text_size(11)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => view.revealCurrentInFinder(cx))
                .child("Finder")
            )
        )
        .when(isSelectedMd, (el) =>
          el.child(
            div()
              .id("btn-diff-view-markdown")
              .px(8)
              .h(22)
              .rounded(5)
              .border_1()
              .border_color(t.accent)
              .bg(t.selected)
              .flex()
              .items_center()
              .text_size(11)
              .font_semibold()
              .text_color(t.accent)
              .cursor_pointer()
              .on_click((_e, cx) => view.switchSurface("markdown", cx, { forceFile: view.selectedFile }))
              .child("Markdown表示")
          )
        )
        .when(Boolean(view.selectedFile), (el) =>
          el
            .child(
              renderSegmentedGroup(
                [
                  {
                    id: "diff-mode-unified",
                    label: "Unified",
                    active: view.diffMode === "unified",
                    compact,
                    onClick: (_e, cx) => view.switchDiffMode("unified", cx),
                  },
                  {
                    id: "diff-mode-split",
                    label: "左右比較",
                    active: view.diffMode === "split",
                    compact,
                    onClick: (_e, cx) => view.switchDiffMode("split", cx),
                  },
                ],
                t
              )
            )
            .when(hasLineAnnotations, (j) =>
              j
                .child(
                  div()
                    .id("jump-prev-ann")
                    .px(6)
                    .h(22)
                    .rounded(5)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.raised)
                    .flex()
                    .items_center()
                    .text_size(10.5)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => view.jumpDiffAnnotation(-1, cx))
                    .child("▲")
                )
                .child(
                  div()
                    .id("jump-next-ann")
                    .px(6)
                    .h(22)
                    .rounded(5)
                    .border_1()
                    .border_color(t.border)
                    .bg(t.raised)
                    .flex()
                    .items_center()
                    .text_size(10.5)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => view.jumpDiffAnnotation(1, cx))
                    .child("▼")
                )
            )
            .child(
              div()
                .id("toggle-range-mode")
                .accessibility_label("範囲選択")
                .px(7)
                .h(22)
                .rounded(5)
                .border_1()
                .border_color(view.rangeMode ? t.accent : t.border)
                .bg(view.rangeMode ? t.selected : t.raised)
                .flex()
                .items_center()
                .text_size(11)
                .text_color(view.rangeMode ? t.foreground : t.muted)
                .cursor_pointer()
                .tooltip(
                  "有効時は始点行→終点行の順にクリックして複数行を選択（通常時は Shift+クリック / 右クリックでも範囲指定可）"
                )
                .on_click((_e, cx) => {
                  view.rangeMode = !view.rangeMode;
                  cx.notify();
                })
                .child(view.rangeMode ? "☑" : "☐")
            )
            .child(
              div()
                .id("annotate-whole-file")
                .accessibility_label("ファイルに注釈").tooltip("ファイル全体に注釈")
                .px(7)
                .h(22)
                .rounded(5)
                .border_1()
                .border_color(t.border)
                .bg(t.raised)
                .flex()
                .items_center()
                .text_size(11)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => view.openComposerForWholeFile(cx))
                .child("✎")
            )
        )
    )
    .when(view.hasCurrentQueueIntent(), el => el.child(div().id("queue-add-confirm").px(10).py(4)
      .text_size(11).text_color(t.accent).cursor_pointer().on_click((_e, cx) => view.addStagedQueueSelection(cx))
      .child(view.queueBusy ? "登録中…" : "この差分を待ちに追加")))
    .when(view.fileFilter === "queue" && view.queueItems.some(item => item.path === view.selectedFile), el =>
      el.child(div().id("queue-reviewed").px(10).py(4).text_size(11).text_color(t.accent).cursor_pointer()
        .on_click((_e, cx) => view.markQueueReviewed(cx)).child(view.queueBusy ? "検証中…" : "この差分を確認済み")))
    .when(Boolean(view.queueError), el => el.child(div().px(10).py(4).text_size(11).text_color(t.ansi3).child(view.queueError)))
    .when(isSplit && layout.tier === "narrow", (el) =>
      el.child(
        h_flex()
          .px(10)
          .py(3)
          .gap(8)
          .items_center()
          .bg(t.raised)
          .border_b(1)
          .border_color(t.border)
          .text_size(10.5)
          .text_color(t.muted)
          .child("狭幅では横スクロールで左右比較できます")
          .child(
            div()
              .id("hint-switch-unified")
              .px(6)
              .py(1)
              .rounded(4)
              .border_1()
              .border_color(t.border)
              .text_color(t.accent)
              .cursor_pointer()
              .on_click((_e, cx) => view.switchDiffMode("unified", cx))
              .child("Unifiedに切替")
          )
      )
    )
    .when(Boolean(view.selectedFile) && activeCount > 0, (el) =>
      el.child(renderDiffColumnHeader(t, numWidth, isSplit, layout.tier === "narrow"))
    )
    .when(Boolean(view.diffError), (el) =>
      el.child(
        div().px(12).py(6).bg(t.raised).text_size(11.5).text_color(t.ansi1).child(view.diffError)
      )
    )
    .child(
      div()
        .flex_1()
        .min_h(0)
        .relative()
        .font_family(fontFamily)
        .text_size(fontSize)
        .when(!isSplit, (el) =>
          el
            .child(
              div()
                .id("annotator-diff-x-unified")
                .size_full()
                .overflow_x_scrollbar()
                .child(
                  div()
                    .w_full()
                    .min_w(
                      Math.max(
                        layout.tier === "narrow" ? 320 : 380,
                        view.longest * charWidth(fontSize) + totalUnifiedGutter + 24
                      )
                    )
                    .h_full()
                    .child(
                      v_virtual_list(
                        "annotator-diff-unified",
                        view.rows.length,
                        rHeight,
                        (index) => view.rows[index].key,
                        (range) =>
                          view.rows
                            .slice(range.start, range.end)
                            .map((row) =>
                              renderUnifiedDiffRow(view, row, t, rHeight, numWidth, sel, fileAnnotations)
                            )
                      )
                        .track_scroll(view.diffScroll)
                        .on_item_click((rowKey, cx) => view.handleUnifiedRowClick(rowKey, false, cx))
                        .on_item_secondary_click((rowKey, _ev, cx) =>
                          view.handleUnifiedRowClick(rowKey, true, cx)
                        )
                        .size_full()
                    )
                )
            )
            .child(Scrollbar.vertical("annotator-diff-unified").viewport_from_layout().absolute().inset_0())
        )
        .when(isSplit, (el) =>
          el
            .child(
              div()
                .id("annotator-diff-x-split")
                .size_full()
                .overflow_x_scrollbar()
                .child(
                  div()
                    .w_full()
                    .min_w(
                      Math.max(
                        layout.tier === "narrow" ? 560 : 680,
                        Math.min(1800, view.splitLongest * charWidth(fontSize) * 2 + totalSplitGutter + 32)
                      )
                    )
                    .h_full()
                    .child(
                      v_virtual_list(
                        "annotator-diff-split",
                        view.splitRows.length,
                        rHeight,
                        (index) => view.splitRows[index].key,
                        (range) =>
                          view.splitRows
                            .slice(range.start, range.end)
                            .map((sr) =>
                              renderSplitDiffRow(
                                view,
                                sr,
                                t,
                                rHeight,
                                numWidth,
                                sel,
                                splitSel,
                                fileAnnotations
                              )
                            )
                      )
                        .track_scroll(view.diffScroll)
                        .on_item_click((rowKey, cx) => view.handleSplitRowClick(rowKey, false, cx))
                        .on_item_secondary_click((rowKey, _ev, cx) =>
                          view.handleSplitRowClick(rowKey, true, cx)
                        )
                        .size_full()
                    )
                )
            )
            .child(Scrollbar.vertical("annotator-diff-split").viewport_from_layout().absolute().inset_0())
        )
        .when(activeCount === 0 && !view.diffError, (el) => {
          const firstMd = view.discoveredMarkdownFiles?.[0] ?? null;
          const showOpenMarkdownBtn =
            !view.diffLoading &&
            !view.selectedFile &&
            view.files.length === 0 &&
            view.initialProps?.handoffRequest?.surface !== "diff";
          return el.child(
            v_flex()
              .id("diff-empty-state")
              .absolute()
              .top(14)
              .left(14)
              .right(14)
              .gap(10)
              .items_start()
              .child(
                div()
                  .text_size(12.5)
                  .text_color(t.dim)
                  .child(
                    view.diffLoading
                      ? "差分を読み込み中…"
                      : view.selectedFile
                        ? "表示できる差分がありません"
                        : view.files.length > 0
                          ? "左の一覧からファイルを選択し、行をクリックして注釈を追加できます"
                          : view.error || "変更ファイルがありません"
                  )
              )
              .when(showOpenMarkdownBtn, (btnEl) =>
                btnEl.child(
                  div()
                    .id("btn-empty-open-markdown")
                    .px(10)
                    .h(26)
                    .rounded(6)
                    .border_1()
                    .border_color(t.accent)
                    .bg(withAlpha(t.accent, "1c"))
                    .flex()
                    .items_center()
                    .text_size(11.5)
                    .font_semibold()
                    .text_color(t.accent)
                    .cursor_pointer()
                    .hover((s) => s.bg(withAlpha(t.accent, "2c")))
                    .on_click((_e, cx) =>
                      view.switchSurface("markdown", cx, firstMd ? { forceFile: firstMd } : {})
                    )
                    .child(firstMd ? `Markdown を見る (${shortPath(firstMd)})` : "Markdown を見る")
                )
              )
          );
        })
    );
}
