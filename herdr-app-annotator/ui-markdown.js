/**
 * Crit-inspired Markdown Rich View & Anchor UI components
 * (`Rich` block-by-block, `Document` continuous, `Source` read-only editor).
 */

import { div } from "gpui-kit";
import { Editor, Scrollbar, TextView, h_flex, v_flex } from "gpui-base";
import { settings } from "herdr";
import { displayColumns } from "./diff.js";
import { clipRangeToBlock, truncateText, tableRowRanges } from "./markdown-model.js";
import {
  annotationsForMarkdownBlock,
  createAnchorFromBlock,
  createAnchorFromCodeLine,
  createAnchorFromRange,
  highlightsForMarkdownBlock,
  highlightsForMarkdownDocument,
  withAlpha,
} from "./annotations.js";
import { formatLineRange } from "./formatter.js";
import { SAMPLE_FILE_PATH } from "./sample-doc.js";
import { categoryColor, pillButton, renderSegmentedGroup, shortPath } from "./ui-theme.js";

/** Renders the Markdown left panel (Outline headings + Repo/Sample MD files). */
export function renderMarkdownLeftPanel(view, t, annCounts, compact = false) {
  const headings = view.mdDoc?.headings ?? [];
  const mdFiles = view.discoveredMarkdownFiles ?? [];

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
          pillButton("md-left-outline", `目次 (${headings.length})`, view.mdLeftTab === "outline", t, (_e, cx) => {
            view.mdLeftTab = "outline";
            cx.notify();
          }, { compact: true })
        )
        .child(
          pillButton("md-left-files", `MD (${mdFiles.length})`, view.mdLeftTab === "files", t, (_e, cx) => {
            view.mdLeftTab = "files";
            cx.notify();
          }, { compact: true })
        )
    )
    .child(
      div()
        .relative()
        .flex_1()
        .min_h(0)
        .child(
          v_flex()
            .id("md-left-scroll")
            .size_full()
            .overflow_y_scroll()
            .p(8)
            .gap(2)
            .when(view.mdLeftTab === "outline", (el) =>
              el.children(
                headings.length
                  ? headings.map((h) =>
                      h_flex()
                        .id(`md-outline-${h.id}`)
                        .flex_none()
                        .pl(6 + (h.level - 1) * 9)
                        .pr(6)
                        .py(5)
                        .gap(6)
                        .items_center()
                        .rounded(6)
                        .cursor_pointer()
                        .hover((s) => s.bg(t.hover))
                        .on_click((_e, cx) => view.jumpToMarkdownBlock(h.blockIndex, cx))
                        .child(
                          div()
                            .flex_1()
                            .min_w(0)
                            .truncate()
                            .text_size(h.level === 1 ? 12 : 11.5)
                            .text_color(h.level === 1 ? t.foreground : t.muted)
                            .when(h.level === 1, (x) => x.font_semibold())
                            .child(h.title || "(無題)")
                        )
                        .child(div().text_size(10).text_color(t.dim).child(`L${h.startLine}`))
                    )
                  : [
                      div()
                        .flex_none()
                        .p(8)
                        .text_size(11.5)
                        .text_color(t.dim)
                        .child("見出しがありません"),
                    ]
              )
            )
            .when(view.mdLeftTab === "files", (el) =>
              el.children([
                ...(mdFiles.length
                  ? mdFiles.map((relPath, idx) => {
                      const count = annCounts[relPath] ?? 0;
                      const active = !view.mdIsSample && view.mdCanonicalFile === relPath;
                      return h_flex()
                        .id(`md-file-item-${idx}`)
                        .flex_none()
                        .px(8)
                        .py(5)
                        .gap(6)
                        .items_center()
                        .rounded(6)
                        .cursor_pointer()
                        .when(active, (x) => x.bg(t.selected))
                        .hover((s) => s.bg(active ? t.selected : t.hover))
                        .on_click((_e, cx) => view.openMarkdownRepoFile(relPath, cx))
                        .child(
                          div()
                            .flex_1()
                            .min_w(0)
                            .truncate()
                            .text_size(11.5)
                            .text_color(active ? t.accent : t.foreground)
                            .child(relPath)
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
                        );
                    })
                  : [
                      div()
                        .flex_none()
                        .p(8)
                        .text_size(11.5)
                        .text_color(t.dim)
                        .child("リポジトリ内に .md が見つかりません。「開く…」から任意のファイルを開けます。"),
                    ]),
                h_flex()
                  .id("md-file-sample-entry")
                  .flex_none()
                  .mt(4)
                  .px(8)
                  .py(6)
                  .rounded(6)
                  .cursor_pointer()
                  .when(view.mdIsSample, (x) => x.bg(t.selected))
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => view.loadSampleMarkdown(cx))
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_size(11.5)
                      .text_color(view.mdIsSample ? t.accent : t.muted)
                      .child("Sample Document (デモ)")
                  ),
              ])
            )
        )
        .child(Scrollbar.vertical("md-left-scroll").absolute().inset_0())
    );
}

function renderSelectionBanner(view, t, narrow) {
  const sel = view.pendingMdSelection;
  if (!sel?.anchor) return null;
  const a = sel.anchor;
  const ambiguous = Boolean(sel.ambiguous && sel.candidates?.length > 1);

  return h_flex()
    .flex_none()
    .px(narrow ? 10 : 14)
    .py(6)
    .gap(8)
    .flex_wrap()
    .items_center()
    .bg(withAlpha(t.accent, "16"))
    .border_b(1)
    .border_color(withAlpha(t.accent, "44"))
    .child(
      div()
        .px(6)
        .py(2)
        .rounded(4)
        .bg(withAlpha(t.accent, "28"))
        .text_size(10.5)
        .font_semibold()
        .text_color(t.accent)
        .whitespace_nowrap()
        .child(formatLineRange(a))
    )
    .when(ambiguous, (el) =>
      el.child(
        h_flex()
          .gap(4)
          .items_center()
          .child(
            div()
              .id("btn-cand-prev")
              .px(6)
              .py(2)
              .rounded(4)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .text_size(10.5)
              .text_color(t.foreground)
              .cursor_pointer()
              .on_mouse_down("left", (_e, cx) => {
                cx.stop_propagation();
                view.cycleMdSelectionCandidate(-1, cx);
              })
              .child("◀")
          )
          .child(
            div()
              .text_size(10.5)
              .text_color(t.accent)
              .whitespace_nowrap()
              .child(`一致 ${sel.candidateIndex + 1}/${sel.candidates.length}`)
          )
          .child(
            div()
              .id("btn-cand-next")
              .px(6)
              .py(2)
              .rounded(4)
              .border_1()
              .border_color(t.border)
              .bg(t.surface)
              .text_size(10.5)
              .text_color(t.foreground)
              .cursor_pointer()
              .on_mouse_down("left", (_e, cx) => {
                cx.stop_propagation();
                view.cycleMdSelectionCandidate(1, cx);
              })
              .child("▶")
          )
      )
    )
    .child(
      div()
        .flex_1()
        .min_w(80)
        .truncate()
        .text_size(11.5)
        .text_color(t.foreground)
        .child(`「${truncateText(a.quote, narrow ? 36 : 64)}」`)
    )
    .child(
      div()
        .id("btn-annotate-md-selection")
        .px(9)
        .py(3)
        .rounded(6)
        .bg(t.solid)
        .text_size(11)
        .font_semibold()
        .text_color(t.solid_foreground)
        .whitespace_nowrap()
        .cursor_pointer()
        .hover((s) => s.opacity(0.9))
        .on_mouse_down("left", (_e, cx) => {
          cx.stop_propagation();
          const anchor = view.activePendingMdAnchor();
          if (anchor) view.openComposerForMarkdownAnchor(anchor, cx);
        })
        .on_click((_e, cx) => {
          const anchor = view.activePendingMdAnchor();
          if (anchor) view.openComposerForMarkdownAnchor(anchor, cx);
        })
        .child("選択範囲に注釈")
    )
    .child(
      div()
        .id("btn-clear-md-selection")
        .px(7)
        .py(3)
        .rounded(6)
        .border_1()
        .border_color(t.border)
        .text_size(11)
        .text_color(t.muted)
        .cursor_pointer()
        .on_mouse_down("left", (_e, cx) => {
          cx.stop_propagation();
          view.clearMdSelection(cx);
        })
        .child("解除")
    );
}

function renderInlineCommentsForBlock(view, block, blockAnns, t, narrow) {
  if (!view.showInlineComments || !blockAnns.length) return null;

  return v_flex()
    .flex_none()
    .pl(narrow ? 12 : 52)
    .pt(6)
    .pb(2)
    .gap(6)
    .children(
      blockAnns.map((ann) => {
        const a = ann.target?.anchor ?? {};
        const active = ann.id === view.activeAnnotationId;
        const resolved = ann.status === "resolved";
        const color = categoryColor(t, ann.category);

        return v_flex()
          .id(`md-inline-ann-${block.id}-${ann.id}`)
          .flex_none()
          .px(10)
          .py(7)
          .gap(4)
          .rounded(6)
          .bg(active ? withAlpha(color, "18") : t.surface)
          .border_1()
          .border_color(active ? withAlpha(color, "88") : withAlpha(t.border, "aa"))
          .border_l_3()
          .cursor_pointer()
          .on_click((_e, cx) => {
            view.activeAnnotationId = ann.id;
            view.rightTab = "annotations";
            cx.notify();
          })
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .bg(withAlpha(color, "22"))
                  .text_size(10)
                  .font_semibold()
                  .text_color(color)
                  .child(ann.category)
              )
              .child(div().text_size(10.5).text_color(t.dim).child(formatLineRange(a)))
              .when(Boolean(a.quote), (el) =>
                el.child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(11)
                    .text_color(t.dim)
                    .child(`「${truncateText(a.quote, 42)}」`)
                )
              )
              .when(resolved, (el) =>
                el.child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(withAlpha(t.ansi2, "20"))
                    .text_size(9.5)
                    .text_color(t.ansi2)
                    .child("解決済")
                )
              )
              .child(
                div()
                  .id(`md-inline-resolve-${block.id}-${ann.id}`)
                  .px(6)
                  .py(1)
                  .rounded(4)
                  .text_size(10)
                  .text_color(resolved ? t.accent : t.muted)
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => view.toggleResolveAnnotation(ann.id, cx))
                  .child(resolved ? "再開" : "解決")
              )
              .child(
                div()
                  .id(`md-inline-edit-${block.id}-${ann.id}`)
                  .px(6)
                  .py(1)
                  .rounded(4)
                  .text_size(10)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover))
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => view.editAnnotation(ann, cx))
                  .child("編集")
              )
          )
          .child(
            div()
              .text_size(12)
              .line_height("18px")
              .text_color(resolved ? t.muted : t.foreground)
              .child(ann.body)
          );
      })
    );
}

function renderLeftGutter(view, block, blockAnns, t, narrow) {
  const openCount = blockAnns.filter((a) => a.status !== "resolved").length;
  const hasActive = blockAnns.some((a) => a.id === view.activeAnnotationId);
  const primaryColor = blockAnns.length ? categoryColor(t, blockAnns[0].category) : t.accent;

  return h_flex()
    .w(narrow ? 38 : 48)
    .flex_none()
    .pt(block.kind === "heading" ? (block.level === 1 ? 10 : 6) : 3)
    .gap(3)
    .items_center()
    .justify_end()
    .child(
      div()
        .text_size(10)
        .text_color(blockAnns.length ? primaryColor : withAlpha(t.dim, "aa"))
        .child(String(block.startLine))
    )
    .when(blockAnns.length > 0, (el) =>
      el.child(
        div()
          .id(`md-gutter-jump-${block.id}`)
          .px(4)
          .py(1)
          .rounded(4)
          .bg(withAlpha(primaryColor, hasActive ? "44" : "24"))
          .text_size(9.5)
          .font_semibold()
          .text_color(primaryColor)
          .cursor_pointer()
          .on_click((_e, cx) => {
            view.activeAnnotationId = blockAnns[0].id;
            view.rightTab = "annotations";
            if (narrow) view.narrowPanel = "annotations";
            cx.notify();
          })
          .child(String(openCount > 0 ? openCount : blockAnns.length))
      )
    )
    .child(
      div()
        .id(`md-blk-ann-${block.id}`)
        .w(16)
        .h(16)
        .rounded(4)
        .flex()
        .items_center()
        .justify_center()
        .text_size(11)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          const pending = view.activePendingMdSelection();
          if (pending?.anchor && pending.blockId === block.id) {
            view.openComposerForMarkdownAnchor(pending.anchor, cx);
            return;
          }
          const anchor = createAnchorFromBlock(view.mdDoc, block);
          if (anchor) view.openComposerForMarkdownAnchor(anchor, cx);
        })
        .child("+")
    );
}

const TABLE_ACTION_COL_W = 104;

/**
 * Estimates per-column widths (in logical px) for a GFM table block, enforcing a
 * readable minimum width so CJK text never collapses into 2-3 char columns.
 */
export function computeTableColumnWidths(block, fontSize = 14) {
  const headers = Array.isArray(block?.headers) ? block.headers : [];
  const rows = Array.isArray(block?.rows) ? block.rows : [];
  const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 14;
  const minColW = Math.max(88, Math.ceil(size * 6.5));
  const maxColW = Math.max(240, Math.ceil(size * 19));
  return headers.map((header, colIdx) => {
    let maxDisplayCols = displayColumns(header ?? "");
    for (const row of rows) {
      const cols = displayColumns(row?.[colIdx] ?? "");
      if (cols > maxDisplayCols) maxDisplayCols = cols;
    }
    const estimated = Math.ceil(maxDisplayCols * size * 0.58) + 28;
    return Math.max(minColW, Math.min(maxColW, estimated));
  });
}

function renderRichTableBlock(
  view,
  block,
  blockAnns,
  fileAnnotations,
  t,
  narrow,
  docFontSize,
  inlineCallouts
) {
  const hasActive = blockAnns.some((a) => a.id === view.activeAnnotationId);
  const colWidths = computeTableColumnWidths(block, docFontSize);
  const tableMinWidth = colWidths.reduce((sum, w) => sum + w, 0) + TABLE_ACTION_COL_W;
  const ranges = tableRowRanges(view.mdDoc, block);
  const headerRange = ranges[0] ?? null;
  const dataRows = Array.isArray(block.rows) ? block.rows : [];
  const cellFontSize = Math.max(11.5, docFontSize - 1);
  const cellLineHeight = `${Math.round(cellFontSize * 1.55)}px`;

  const renderTableRow = (cells, rowRange, { isHeader = false, rowIndex = 0, isLastRow = false } = {}) => {
    const rowAnns = rowRange
      ? fileAnnotations.filter((ann) => {
          const a = ann.target?.anchor;
          if (!a || a.drift === "stale") return false;
          return a.startLine <= rowRange.lineNumber && a.endLine >= rowRange.lineNumber;
        })
      : [];
    const rowActive = rowAnns.some((a) => a.id === view.activeAnnotationId);
    const rowColor = rowAnns.length ? categoryColor(t, rowAnns[0].category) : null;
    const baseBg = rowColor
      ? withAlpha(rowColor, rowActive ? "38" : "1e")
      : isHeader
        ? t.raised
        : rowIndex % 2 === 1
          ? withAlpha(t.raised, "55")
          : t.surface;

    return h_flex()
      .id(`md-table-row-${block.id}-${rowRange ? rowRange.lineNumber : isHeader ? "hdr" : rowIndex}`)
      .w_full()
      .flex_none()
      .items_stretch()
      .bg(baseBg)
      .hover((s) => s.bg(rowColor ? withAlpha(rowColor, "32") : t.hover))
      .when(!isLastRow, (el) => el.border_b(1).border_color(t.border))
      .children(
        colWidths.map((colW, c) => {
          const align = block.alignments?.[c] ?? "none";
          return div()
            .flex_1()
            .min_w(colW)
            .px(10)
            .py(6)
            .whitespace_normal()
            .text_size(cellFontSize)
            .line_height(cellLineHeight)
            .text_color(t.foreground)
            .when(isHeader, (el) => el.font_semibold())
            .when(align === "right", (el) => el.text_right())
            .when(align === "center", (el) => el.text_center())
            .border_r(1)
            .border_color(withAlpha(t.border, "66"))
            .child(cells?.[c] || " ");
        })
      )
      .child(
        h_flex()
          .w(TABLE_ACTION_COL_W)
          .flex_none()
          .px(6)
          .py(4)
          .gap(4)
          .items_center()
          .justify_end()
          .when(rowAnns.length > 0, (el) =>
            el.child(
              div()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(withAlpha(rowColor, "2e"))
                .text_size(10)
                .font_semibold()
                .text_color(rowColor)
                .child(String(rowAnns.length))
            )
          )
          .when(Boolean(rowRange), (el) =>
            el.child(
              div()
                .id(`table-row-${block.id}-${rowRange.lineNumber}`)
                .px(6)
                .py(2)
                .rounded(4)
                .border_1()
                .border_color(t.border)
                .bg(t.background)
                .text_size(10.5)
                .text_color(t.accent)
                .whitespace_nowrap()
                .cursor_pointer()
                .hover((s) => s.bg(withAlpha(t.accent, "24")).border_color(t.accent))
                .accessibility_label(`表の ${rowRange.lineNumber} 行にコメント`)
                .tooltip(`L${rowRange.lineNumber} にコメントを追加`)
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => {
                  const anchor = createAnchorFromRange(view.mdDoc, rowRange.startOffset, rowRange.endOffset);
                  if (anchor) view.openComposerForMarkdownAnchor(anchor, cx);
                })
                .child("💬 コメント")
            )
          )
      );
  };

  const renderedRows = [
    renderTableRow(block.headers, headerRange, {
      isHeader: true,
      rowIndex: 0,
      isLastRow: dataRows.length === 0,
    }),
    ...dataRows.map((row, idx) =>
      renderTableRow(row, ranges[1 + idx] ?? null, {
        isHeader: false,
        rowIndex: idx,
        isLastRow: idx === dataRows.length - 1,
      })
    ),
  ];

  return v_flex()
    .id(`md-doc-block-${block.id}`)
    .w_full()
    .max_w(840)
    .flex_none()
    .my(4)
    .child(
      h_flex()
        .w_full()
        .flex_none()
        .gap(narrow ? 6 : 12)
        .items_start()
        .child(renderLeftGutter(view, block, blockAnns, t, narrow))
        .child(
          div()
            .flex_1()
            .min_w(0)
            .child(
              div()
                .id(`md-table-scroll-${block.id}`)
                .w_full()
                .min_w(0)
                .overflow_x_scrollbar()
                .rounded(8)
                .border_1()
                .border_color(hasActive ? t.accent : t.border)
                .bg(t.surface)
                .child(
                  v_flex()
                    .id(`md-table-grid-${block.id}`)
                    .w_full()
                    .min_w(tableMinWidth)
                    .flex_none()
                    .children(renderedRows)
                )
            )
        )
    )
    .when(Boolean(inlineCallouts), (el) => el.child(inlineCallouts));
}

function renderRichBlock(view, block, fileAnnotations, t, narrow) {
  const blockAnns = annotationsForMarkdownBlock(fileAnnotations, block);
  const hasActive = blockAnns.some((a) => a.id === view.activeAnnotationId);
  const primaryColor = blockAnns.length ? categoryColor(t, blockAnns[0].category) : t.accent;
  const monoFont = settings()?.font_family ?? "JetBrains Mono";
  const docFontSize = view.docFontSize;
  const docLineHeight = `${Math.round(docFontSize * 1.65)}px`;
  const codeFontSize = Math.max(11, docFontSize - 1);
  const codeLineHeight = `${Math.round(codeFontSize * 1.5)}px`;
  const inlineCallouts = renderInlineCommentsForBlock(view, block, blockAnns, t, narrow);

  if (block.kind === "thematic_break") {
    return v_flex()
      .id(`md-doc-block-${block.id}`)
      .w_full()
      .max_w(840)
      .flex_none()
      .py(8)
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .gap(narrow ? 6 : 12)
          .items_center()
          .child(renderLeftGutter(view, block, blockAnns, t, narrow))
          .child(div().flex_1().h(1).bg(withAlpha(t.border, "99")))
      )
      .when(Boolean(inlineCallouts), (el) => el.child(inlineCallouts));
  }

  if (block.kind === "code_block") {
    const gutterWidth = Math.max(26, String(block.endLine).length * 8 + 6);
    const lineRange =
      block.startLine === block.endLine
        ? `L${block.startLine}`
        : `L${block.startLine}-${block.endLine}`;

    return v_flex()
      .id(`md-doc-block-${block.id}`)
      .w_full()
      .max_w(840)
      .flex_none()
      .my(4)
      .child(
        h_flex()
          .w_full()
          .flex_none()
          .gap(narrow ? 6 : 12)
          .items_start()
          .child(renderLeftGutter(view, block, blockAnns, t, narrow))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .rounded(8)
              .border_1()
              .border_color(hasActive ? t.accent : t.border)
              .bg(t.surface)
              .child(
                h_flex()
                  .h(30)
                  .flex_none()
                  .px(10)
                  .gap(8)
                  .items_center()
                  .bg(t.raised)
                  .border_b(1)
                  .border_color(t.border)
                  .child(
                    div()
                      .text_size(11)
                      .font_semibold()
                      .text_color(t.muted)
                      .child(block.language || "code")
                  )
                  .child(div().text_size(10.5).text_color(t.dim).child(lineRange))
                  .child(div().flex_1())
                  .child(
                    div()
                      .id(`md-code-copy-${block.id}`)
                      .px(6)
                      .py(2)
                      .rounded(4)
                      .text_size(10.5)
                      .text_color(t.muted)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .on_click((_e, cx) => {
                        cx.write_to_clipboard(block.code);
                        view.mdStatusMessage = "コードブロックをコピーしました";
                        cx.notify();
                      })
                      .child("コピー")
                  )
                  .child(
                    div()
                      .id(`md-code-ann-${block.id}`)
                      .px(6)
                      .py(2)
                      .rounded(4)
                      .border_1()
                      .border_color(t.border)
                      .bg(t.surface)
                      .text_size(10.5)
                      .text_color(t.muted)
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .on_click((_e, cx) => {
                        const anchor = createAnchorFromBlock(view.mdDoc, block);
                        if (anchor) view.openComposerForMarkdownAnchor(anchor, cx);
                      })
                      .child("ブロック注釈")
                  )
              )
              .child(
                v_flex()
                  .w_full()
                  .flex_none()
                  .py(6)
                  .children(
                    block.lines.length
                      ? block.lines.map((line) => {
                          const lineAnns = fileAnnotations.filter((ann) => {
                            const a = ann.target?.anchor;
                            if (!a || a.drift === "stale") return false;
                            return a.startLine <= line.lineNumber && a.endLine >= line.lineNumber;
                          });
                          const lineActive = lineAnns.some((a) => a.id === view.activeAnnotationId);
                          const lineColor = lineAnns.length ? categoryColor(t, lineAnns[0].category) : null;
                          return h_flex()
                            .id(`md-code-line-${block.id}-${line.lineNumber}`)
                            .w_full()
                            .flex_none()
                            .px(8)
                            .py(2)
                            .gap(10)
                            .items_start()
                            .when(Boolean(lineColor), (el) =>
                              el.bg(withAlpha(lineColor, lineActive ? "48" : "24"))
                            )
                            .hover((s) => s.bg(t.hover))
                            .cursor_pointer()
                            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                            .on_click((_e, cx) => {
                              const anchor = createAnchorFromCodeLine(view.mdDoc, block, line);
                              if (anchor) view.openComposerForMarkdownAnchor(anchor, cx);
                            })
                            .child(
                              div()
                                .w(gutterWidth)
                                .flex_none()
                                .text_right()
                                .font_family(monoFont)
                                .text_size(Math.max(10, codeFontSize - 1))
                                .line_height(codeLineHeight)
                                .text_color(lineColor ?? t.dim)
                                .child(String(line.lineNumber))
                            )
                            .child(
                              div()
                                .flex_1()
                                .min_w(0)
                                .font_family(monoFont)
                                .text_size(codeFontSize)
                                .line_height(codeLineHeight)
                                .text_color(t.foreground)
                                .child(line.text || " ")
                            )
                            .when(lineAnns.length > 0, (el) =>
                              el.child(
                                div()
                                  .flex_none()
                                  .px(5)
                                  .py(1)
                                  .rounded(4)
                                  .bg(withAlpha(lineColor, "2e"))
                                  .text_size(10)
                                  .font_semibold()
                                  .text_color(lineColor)
                                  .child(String(lineAnns.length))
                              )
                            );
                        })
                      : [
                          div()
                            .flex_none()
                            .px(12)
                            .py(6)
                            .text_size(11.5)
                            .text_color(t.dim)
                            .child("(empty code block)"),
                        ]
                  )
              )
          )
      )
      .when(Boolean(inlineCallouts), (el) => el.child(inlineCallouts));
  }

  if (block.kind === "table" && Array.isArray(block.headers) && block.headers.length > 0) {
    return renderRichTableBlock(view, block, blockAnns, fileAnnotations, t, narrow, docFontSize, inlineCallouts);
  }

  let tv = TextView.markdown(`tv-md-${view.mdDocRevision}-${block.id}`, block.raw || " ")
    .raw_html(false)
    .selectable(true)
    .on_selection_change((sel, cx) => view.handleMdBlockSelection(block, sel, cx));

  for (const h of highlightsForMarkdownBlock(fileAnnotations, block, view.activeAnnotationId, t)) {
    tv = tv.highlight_range(h.start, h.end, h.color);
  }

  const sel = view.pendingMdSelection;
  if (sel?.blockId === block.id && sel.anchor) {
    const previewClip = clipRangeToBlock(block, sel.anchor.startOffset, sel.anchor.endOffset);
    if (previewClip) {
      tv = tv.highlight_range(previewClip.start, previewClip.end, withAlpha(t.accent, "66"));
    }
  }

  const headingPadTop =
    block.kind === "heading" ? (block.level === 1 ? 8 : block.level === 2 ? 14 : 8) : 0;

  return v_flex()
    .id(`md-doc-block-${block.id}`)
    .w_full()
    .max_w(840)
    .flex_none()
    .pt(headingPadTop)
    .child(
      h_flex()
        .w_full()
        .flex_none()
        .gap(narrow ? 6 : 12)
        .items_start()
        .child(renderLeftGutter(view, block, blockAnns, t, narrow))
        .child(
          div()
            .flex_1()
            .min_w(0)
            .text_size(docFontSize)
            .line_height(docLineHeight)
            .when(block.kind === "heading" && block.level <= 2, (el) =>
              el.pb(5).border_b(1).border_color(withAlpha(t.border, block.level === 1 ? "77" : "44"))
            )
            .when(blockAnns.length > 0, (el) =>
              el.pl(10).border_l_2().border_color(withAlpha(primaryColor, hasActive ? "cc" : "66"))
            )
            .child(tv)
        )
    )
    .when(Boolean(inlineCallouts), (el) => el.child(inlineCallouts));
}

function renderMarkdownBody(view, t, layout) {
  if (view.mdLoading) {
    return div().flex_1().p(20).text_size(13).text_color(t.dim).child("Markdown を読み込み中…");
  }
  if (view.mdLoadError) {
    return v_flex()
      .flex_1()
      .p(20)
      .gap(10)
      .child(div().text_size(13).text_color(t.ansi1).child(view.mdLoadError))
      .child(pillButton("md-err-sample", "Sample ドキュメントを開く", false, t, (_e, cx) => view.loadSampleMarkdown(cx)));
  }

  const narrow = layout.tier === "narrow";
  const canonicalFile = view.mdIsSample ? SAMPLE_FILE_PATH : view.mdCanonicalFile;
  const fileAnnotations = view.annotations.filter(
    (a) => a.target?.kind === "markdown-range" && a.target.file === canonicalFile
  );

  if (view.mdViewMode === "source") {
    const fontFamily = settings()?.font_family ?? "JetBrains Mono";
    return v_flex()
      .flex_1()
      .min_h(0)
      .child(
        h_flex()
          .h(28)
          .flex_none()
          .px(12)
          .items_center()
          .justify_between()
          .bg(t.surface)
          .border_b(1)
          .border_color(t.border)
          .child(div().text_size(11).text_color(t.dim).child("Markdown ソース（読み取り専用・行番号付き）"))
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .child(`${view.mdDoc?.lineIndex?.lineCount ?? 0} 行 · ${view.mdDoc?.source?.length ?? 0} 文字`)
          )
      )
      .child(
        view.sourceEditor
          ? Editor.new(view.sourceEditor).font_family(fontFamily).text_size(view.docFontSize).flex_1().min_h(0)
          : div().p(14).text_color(t.dim).child("エディタを準備中…")
      );
  }

  if (view.mdViewMode === "document") {
    let fullView = TextView.markdown(
      `tv-md-full-${view.mdDocRevision}`,
      view.mdDoc?.source || "(empty document)"
    )
      .raw_html(false)
      .selectable(true)
      .on_selection_change((sel, cx) => view.handleMdDocumentSelection(sel, cx));

    for (const h of highlightsForMarkdownDocument(
      fileAnnotations,
      view.mdDoc?.source?.length ?? 0,
      view.activeAnnotationId,
      t
    )) {
      fullView = fullView.highlight_range(h.start, h.end, h.color);
    }

    const sel = view.pendingMdSelection;
    if (sel?.blockId === "__doc__" && sel.anchor) {
      fullView = fullView.highlight_range(
        sel.anchor.startOffset,
        sel.anchor.endOffset,
        withAlpha(t.accent, "66")
      );
    }

    return div()
      .relative()
      .flex_1()
      .min_h(0)
      .child(
        v_flex()
          .id("md-full-doc-scroll")
          .size_full()
          .overflow_y_scroll()
          .items_center()
          .px(narrow ? 14 : 26)
          .py(narrow ? 14 : 22)
          .child(
            div()
              .w_full()
              .max_w(820)
              .flex_none()
              .text_size(view.docFontSize)
              .line_height(`${Math.round(view.docFontSize * 1.65)}px`)
              .child(fullView)
          )
      )
      .child(Scrollbar.vertical("md-full-doc-scroll").absolute().inset_0());
  }

  const blocks = view.mdDoc?.blocks ?? [];
  return div()
    .relative()
    .flex_1()
    .min_h(0)
    .child(
      v_flex()
        .id("md-rich-doc-scroll")
        .size_full()
        .overflow_y_scroll()
        .track_scroll(view.docScroll)
        .items_center()
        .px(narrow ? 10 : 20)
        .py(narrow ? 12 : 18)
        .gap(10)
        .children(
          blocks.length
            ? blocks.map((block) => renderRichBlock(view, block, fileAnnotations, t, narrow))
            : [
                div()
                  .flex_none()
                  .p(16)
                  .text_size(12.5)
                  .text_color(t.dim)
                  .child("空の Markdown ドキュメントです。"),
              ]
        )
    )
    .child(Scrollbar.vertical("md-rich-doc-scroll").absolute().inset_0());
}

/** Renders the Markdown center pane (sub-toolbar + selection banner + body). */
export function renderMarkdownCenter(view, t, layout) {
  const compact = layout.compactHeight || layout.tier === "narrow";
  const narrow = layout.tier === "narrow";
  const fileLabel = view.mdIsSample
    ? "Sample Document (プレビュー)"
    : shortPath(view.mdCanonicalFile || view.mdFilePath || "Markdown 未選択");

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
        .items_center()
        .border_b(1)
        .border_color(t.border)
        .bg(t.surface)
        .when(layout.tier === "medium", (el) =>
          el.child(
            div()
              .id("btn-toggle-md-drawer")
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
              .child(view.leftDrawerOpen ? "目次隠す" : "目次/MD")
          )
        )
        .child(
          div()
            .id("md-toolbar-file")
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(12)
            .font_medium()
            .child(fileLabel)
        )
        .when(view.mdViewMode !== "rich", (el) =>
          el.child(
            div()
              .id("md-mode-badge")
              .px(5)
              .py(1)
              .rounded(4)
              .bg(t.raised)
              .border_1()
              .border_color(t.border)
              .text_size(10)
              .text_color(t.muted)
              .whitespace_nowrap()
              .child(view.mdViewMode === "source" ? "Source" : "Doc")
          )
        )
        .child(
          div()
            .id("btn-md-menu-toggle")
            .px(8)
            .h(22)
            .rounded(5)
            .border_1()
            .border_color(view.mdMenuOpen ? t.accent : t.border)
            .bg(view.mdMenuOpen ? t.selected : t.raised)
            .flex()
            .items_center()
            .text_size(12)
            .text_color(view.mdMenuOpen ? t.accent : t.muted)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .accessibility_label("表示メニュー")
            .tooltip("表示モード・インライン注釈・ファイルを開く")
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              view.mdMenuOpen = !view.mdMenuOpen;
              cx.notify();
            })
            .child("⋯")
        )
    )
    .when(Boolean(view.mdMenuOpen), (el) =>
      el.child(
        h_flex()
          .id("md-toolbar-menu")
          .flex_none()
          .px(compact ? 8 : 10)
          .py(5)
          .gap(6)
          .flex_wrap()
          .items_center()
          .bg(t.raised)
          .border_b(1)
          .border_color(t.border)
          .child(
            renderSegmentedGroup(
              [
                { id: "md-mode-rich", label: "Rich", active: view.mdViewMode === "rich", compact, onClick: (_e, cx) => view.setMdViewMode("rich", cx) },
                { id: "md-mode-doc", label: "Doc", active: view.mdViewMode === "document", compact, onClick: (_e, cx) => view.setMdViewMode("document", cx) },
                { id: "md-mode-src", label: "Source", active: view.mdViewMode === "source", compact, onClick: (_e, cx) => view.setMdViewMode("source", cx) },
              ],
              t
            )
          )
          .when(Boolean(view.currentExternalOpenTarget()?.ok), el => el
            .child(pillButton("btn-md-open-vscode", "VS Code で開く", false, t, (_e, cx) => { view.mdMenuOpen = false; view.openCurrentInVsCode(cx); cx.notify(); }, { compact: true }))
            .child(pillButton("btn-md-open-finder", "Finder で表示", false, t, (_e, cx) => { view.mdMenuOpen = false; view.revealCurrentInFinder(cx); cx.notify(); }, { compact: true })))
          .when(view.mdViewMode === "rich", (inlineEl) =>
            inlineEl.child(
              pillButton(
                "btn-md-inline",
                "インライン",
                view.showInlineComments,
                t,
                (_e, cx) => view.toggleInlineComments(cx),
                { compact: true }
              )
            )
          )
          .child(
            pillButton(
              "btn-md-pick",
              "開く…",
              false,
              t,
              (_e, cx) => {
                view.mdMenuOpen = false;
                view.openMarkdownPicker(cx);
              },
              { compact: true }
            )
          )
      )
    )
    .when(view.mdIsSample && Boolean(view.repo?.isGitRepo), (el) =>
      el.child(
        h_flex()
          .px(10)
          .py(4)
          .gap(8)
          .items_center()
          .bg(t.raised)
          .border_b(1)
          .border_color(t.border)
          .text_size(11)
          .text_color(t.muted)
          .child("サンプル文書を表示中（左の「MD」一覧または「⋯ → 開く…」からリポジトリ内の .md を選択できます）")
      )
    )
    .when(Boolean(view.pendingMdSelection?.anchor), (el) =>
      el.child(renderSelectionBanner(view, t, narrow))
    )
    .child(renderMarkdownBody(view, t, layout));
}
