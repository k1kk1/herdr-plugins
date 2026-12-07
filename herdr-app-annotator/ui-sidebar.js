/**
 * Unified right panel: Composer, unified Diff + Markdown annotation list,
 * review preview (Prompt Markdown / Bundle JSON), and safe Herdr agent delivery UI.
 */

import { div } from "gpui-kit";
import { Scrollbar, TextView, Textarea, h_flex, v_flex } from "gpui-base";
import { settings } from "herdr";
import { untab } from "./diff.js";
import { truncateText } from "./markdown-model.js";
import {
  CATEGORIES,
  countAnnotationsBySurface,
  filterAnnotations,
  formatTargetLabel,
  withAlpha,
} from "./annotations.js";
import { buildIdempotencyKey } from "./dispatch.js";
import { formatLineRange } from "./formatter.js";
import {
  agentStatusColor,
  anchorModeLabel,
  categoryColor,
  driftLabel,
  pillButton,
  shortPath,
} from "./ui-theme.js";

/**
 * Renders the unified annotation composer (`diff-line` / `file-line` / `markdown-range`).
 * Call at most once per frame so `Textarea.new(view.commentInput)` has a single owner.
 */
export function renderUnifiedComposer(view, t, compact = false, candidates = []) {
  if (!view.composerOpen || !view.composerTarget) return null;

  const target = view.composerTarget;
  const targetLabel = formatTargetLabel(target);
  const isMd = target.kind === "markdown-range";
  const snippetLines = isMd ? [] : (target.snippet ?? []).slice(0, 3);
  const mdAnchor = isMd ? target.anchor : null;
  const selectedCandidate = view.selectedAgentAddress
    ? candidates.find((c) => c.address === view.selectedAgentAddress) ?? null
    : null;
  const pickTarget = (addr, cx) => {
    if (typeof view.selectAgentTarget === "function") {
      view.selectAgentTarget(addr, cx);
    } else {
      view.selectedAgentAddress = addr || null;
      view.allowRepoMismatch = false;
      view.resetDeliveryConfirmFlags?.();
      view.deliveryStatus = null;
      view.composerAgentPickerOpen = false;
      cx.notify();
    }
  };

  return v_flex()
    .flex_none()
    .p(compact ? 8 : 10)
    .gap(compact ? 6 : 7)
    .border_t(1)
    .border_b(1)
    .border_color(t.accent)
    .bg(t.raised)
    .child(
      h_flex()
        .items_center()
        .gap(6)
        .child(
          div()
            .px(6)
            .py(2)
            .rounded(4)
            .bg(withAlpha(t.accent, "22"))
            .text_size(10.5)
            .font_semibold()
            .text_color(t.accent)
            .child(view.editingId ? "注釈を編集" : isMd ? "Markdown 注釈" : "差分注釈")
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .font_medium()
            .child(targetLabel)
        )
        .when(Boolean(mdAnchor), (el) =>
          el.child(
            div()
              .text_size(10)
              .text_color(t.muted)
              .whitespace_nowrap()
              .child(`${formatLineRange(mdAnchor)} · ${anchorModeLabel(mdAnchor.mode)}`)
          )
        )
    )
    .when(snippetLines.length > 0, (el) =>
      el.child(
        v_flex()
          .px(8)
          .py(4)
          .rounded(5)
          .bg(t.background)
          .border_1()
          .border_color(t.border)
          .children(
            snippetLines.map((line) =>
              div().text_size(11).text_color(t.muted).truncate().child(untab(line))
            )
          )
      )
    )
    .when(Boolean(mdAnchor), (el) =>
      el.child(
        div()
          .px(8)
          .py(5)
          .rounded(5)
          .bg(t.background)
          .border_1()
          .border_color(t.border)
          .text_size(11)
          .text_color(t.muted)
          .child(truncateText(mdAnchor.quote || mdAnchor.rawExcerpt || "(empty)", 120))
      )
    )
    .child(
      div()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .w_full()
        .p(6)
        .rounded(7)
        .border_1()
        .border_color(view.typingField === "comment" ? t.accent : t.border)
        .bg(t.background)
        .child(
          Textarea.new(view.commentInput)
            .h(compact ? 56 : 70)
            .text_size(12.5)
            .text_color(t.foreground)
        )
    )
    .when(Boolean(view.composerError), (el) =>
      el.child(div().text_size(11).text_color(t.ansi1).child(view.composerError))
    )
    .child(
      h_flex()
        .id("composer-target-bar")
        .w_full()
        .min_w(0)
        .px(8)
        .py(4)
        .gap(6)
        .items_center()
        .rounded(5)
        .border_1()
        .border_color(view.composerAgentPickerOpen ? t.accent : t.border)
        .bg(t.surface)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          view.composerAgentPickerOpen = !view.composerAgentPickerOpen;
          cx.notify();
        })
        .child(
          div()
            .size(7)
            .rounded(4)
            .flex_none()
            .bg(selectedCandidate ? agentStatusColor(t, selectedCandidate.status) : t.dim)
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(11)
            .text_color(selectedCandidate ? t.foreground : t.muted)
            .child(
              selectedCandidate
                ? `宛先: ${selectedCandidate.programName} (${selectedCandidate.address})`
                : "宛先: 未選択（選択…）"
            )
        )
        .when(selectedCandidate?.status === "blocked", (b) =>
          b.child(
            div()
              .px(4)
              .py(1)
              .rounded(4)
              .bg(withAlpha(t.ansi1, "20"))
              .text_size(9.5)
              .text_color(t.ansi1)
              .whitespace_nowrap()
              .child("blocked")
          )
        )
        .when(selectedCandidate?.repoMatch === "mismatch", (b) =>
          b.child(
            div()
              .px(4)
              .py(1)
              .rounded(4)
              .bg(withAlpha(t.ansi3, "20"))
              .text_size(9.5)
              .text_color(t.ansi3)
              .whitespace_nowrap()
              .child("別フォルダ")
          )
        )
        .child(
          div()
            .flex_none()
            .text_size(10)
            .text_color(t.dim)
            .child(view.composerAgentPickerOpen ? "▴" : "▾")
        )
    )
    .when(Boolean(view.composerAgentPickerOpen), (el) =>
      el.child(
        v_flex()
          .id("composer-target-picker")
          .w_full()
          .min_w(0)
          .p(6)
          .gap(4)
          .rounded(6)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .when(candidates.length === 0, (emptyEl) =>
            emptyEl.child(
              div()
                .px(4)
                .py(2)
                .text_size(11)
                .text_color(t.dim)
                .child("稼働中のエージェントが見つかりません")
            )
          )
          .when(candidates.length > 0, (listEl) =>
            listEl.child(
              v_flex()
                .max_h(108)
                .overflow_y_scrollbar()
                .gap(3)
                .children(
                  candidates.map((cand) => {
                    const active = selectedCandidate?.address === cand.address;
                    const matchText =
                      cand.repoMatch === "match"
                        ? "同一リポ"
                        : cand.repoMatch === "mismatch"
                          ? "別フォルダ"
                          : "不明";
                    const matchColor =
                      cand.repoMatch === "match"
                        ? t.ansi2
                        : cand.repoMatch === "mismatch"
                          ? t.ansi3
                          : t.dim;
                    return h_flex()
                      .id(`composer-agent-${cand.address}`)
                      .px(7)
                      .py(4)
                      .gap(6)
                      .items_center()
                      .rounded(5)
                      .border_1()
                      .border_color(active ? t.accent : t.border)
                      .bg(active ? t.selected : t.surface)
                      .cursor_pointer()
                      .hover((s) => s.bg(active ? t.selected : t.hover))
                      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                      .on_click((_e, cx) => pickTarget(cand.address, cx))
                      .child(div().size(7).rounded(4).flex_none().bg(agentStatusColor(t, cand.status)))
                      .child(
                        div()
                          .flex_1()
                          .min_w(0)
                          .truncate()
                          .text_size(11)
                          .text_color(t.foreground)
                          .child(`${cand.programName} (${cand.address})`)
                      )
                      .child(
                        div()
                          .px(4)
                          .py(1)
                          .rounded(4)
                          .bg(t.raised)
                          .text_size(9.5)
                          .text_color(matchColor)
                          .whitespace_nowrap()
                          .child(matchText)
                      );
                  })
                )
            )
          )
          .child(
            h_flex()
              .pt(2)
              .gap(8)
              .items_center()
              .justify_end()
              .child(
                div()
                  .id("composer-target-open-review")
                  .text_size(10.5)
                  .text_color(t.accent)
                  .cursor_pointer()
                  .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                  .on_click((_e, cx) => {
                    view.composerAgentPickerOpen = false;
                    view.openReviewTab?.(cx);
                  })
                  .child("レビュー画面で詳細確認")
              )
              .when(Boolean(selectedCandidate), (clrEl) =>
                clrEl.child(
                  div()
                    .id("composer-target-clear")
                    .text_size(10.5)
                    .text_color(t.muted)
                    .cursor_pointer()
                    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                    .on_click((_e, cx) => pickTarget(null, cx))
                    .child("未選択に戻す")
                )
              )
          )
      )
    )
    .child(
      h_flex()
        .id("composer-actions")
        .w_full()
        .min_w(0)
        .flex_wrap()
        .gap(6)
        .items_center()
        .justify_end()
        .when(Boolean(view.editingId), (el) =>
          el.child(
            div()
              .id("composer-delete")
              .mr_auto()
              .flex_none()
              .whitespace_nowrap()
              .px(9)
              .h(26)
              .rounded(6)
              .border_1()
              .border_color(t.ansi1)
              .flex()
              .items_center()
              .text_size(11.5)
              .text_color(t.ansi1)
              .cursor_pointer()
              .on_click((_e, cx) => view.deleteAnnotation(view.editingId, cx))
              .child("削除")
          )
        )
        .child(
          div()
            .id("composer-review-send")
            .flex_none()
            .whitespace_nowrap()
            .px(8)
            .h(26)
            .rounded(6)
            .border_1()
            .border_color(t.border)
            .flex()
            .items_center()
            .text_size(11)
            .cursor_pointer()
            .tooltip("このコメントを保存して、送信先と内容を確認します")
            .on_click((_e, cx) => view.sendSavedComment(cx))
            .child("このコメントを送信")
        )
        .child(
          div()
            .id("composer-cancel")
            .flex_none()
            .whitespace_nowrap()
            .px(10)
            .h(26)
            .rounded(6)
            .border_1()
            .border_color(t.border)
            .bg(t.surface)
            .flex()
            .items_center()
            .text_size(11.5)
            .cursor_pointer()
            .on_click((_e, cx) => {
              view.closeComposer(true);
              cx.notify();
            })
            .child("キャンセル")
        )
        .child(
          div()
            .id("composer-save")
            .flex_none()
            .whitespace_nowrap()
            .px(12)
            .h(26)
            .rounded(6)
            .bg(t.solid)
            .text_color(t.solid_foreground)
            .flex()
            .items_center()
            .text_size(11.5)
            .font_semibold()
            .cursor_pointer()
            .on_click((_e, cx) => view.saveComposer(cx))
            .child(view.editingId ? "更新" : "注釈を保存")
        )
    );
}

function renderAnnotationsTab(view, t, layout, counts, renderComposerHere, candidates = []) {
  const filtered = filterAnnotations(view.annotations, {
    surface: view.annSurfaceFilter,
    status: view.annStatusFilter,
  });

  return v_flex()
    .flex_1()
    .min_h(0)
    .when(renderComposerHere && view.composerOpen && Boolean(view.composerTarget), (el) =>
      el.child(renderUnifiedComposer(view, t, layout.compactHeight, candidates))
    )
    .child(
      v_flex()
        .flex_none()
        .p(10)
        .gap(6)
        .border_b(1)
        .border_color(t.border)
        .child(div().id("toggle-summary").text_size(11).text_color(t.accent).cursor_pointer()
          .accessibility_label(view.summaryOpen ? "全体コメントを閉じる" : "全体コメントを開く")
          .on_click((_e, cx) => { view.summaryOpen = !view.summaryOpen; cx.notify(); })
          .child(view.summaryOpen || view.summary ? "▾ 全体コメント" : "+ 全体コメント"))
        .when(view.summaryOpen || Boolean(view.summary), el => el.child(
          div()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .w_full()
            .p(5)
            .rounded(6)
            .border_1()
            .border_color(view.typingField === "summary" ? t.accent : t.border)
            .bg(t.background)
            .child(
              Textarea.new(view.summaryInput)
                .h(layout.compactHeight ? 42 : 48)
                .text_size(12)
                .text_color(t.foreground)
            )
        ))
        .when(counts.total > 0, (el) =>
          el.child(
            h_flex()
              .id("ann-filter-row")
              .gap(4)
              .flex_wrap()
              .children([
                pillButton("ann-flt-all", `全て (${counts.total})`, view.annSurfaceFilter === "all", t, (_e, cx) => {
                  view.annSurfaceFilter = "all";
                  cx.notify();
                }, { compact: true }),
                pillButton("ann-flt-diff", `差分 (${counts.diff})`, view.annSurfaceFilter === "diff", t, (_e, cx) => {
                  view.annSurfaceFilter = "diff";
                  cx.notify();
                }, { compact: true }),
                pillButton("ann-flt-md", `MD (${counts.markdown})`, view.annSurfaceFilter === "markdown", t, (_e, cx) => {
                  view.annSurfaceFilter = "markdown";
                  cx.notify();
                }, { compact: true }),
                pillButton("ann-st-open", `未解決 (${counts.open})`, view.annStatusFilter === "open", t, (_e, cx) => {
                  view.annStatusFilter = view.annStatusFilter === "open" ? "all" : "open";
                  cx.notify();
                }, { compact: true }),
              ])
          )
        )
    )
    .child(
      div()
        .flex_1()
        .min_h(0)
        .relative()
        .child(
          v_flex()
            .id("unified-ann-scroll")
            .size_full()
            .overflow_y_scroll()
            .track_scroll(view.annListScroll)
            .p(10)
            .gap(8)
            .children(
              filtered.length > 0
                ? filtered.map((ann) => {
                    const cat = CATEGORIES[ann.category] ?? CATEGORIES.comment;
                    const catColor = categoryColor(t, ann.category);
                    const isEditing = view.editingId === ann.id;
                    const isActive = view.activeAnnotationId === ann.id || isEditing;
                    const isMd = ann.target?.kind === "markdown-range";
                    const resolved = ann.status === "resolved";
                    const drift = isMd ? driftLabel(ann.target.anchor?.drift, ann.target.anchor?.confidence) : null;
                    const previewLine = isMd
                      ? truncateText(ann.target.anchor?.quote || "", 70)
                      : ann.target?.snippet?.[0]
                        ? untab(ann.target.snippet[0])
                        : null;

                    return v_flex()
                      .id(`ann-card-${ann.id}`)
                      .flex_none()
                      .p(9)
                      .gap(5)
                      .rounded(7)
                      .border_1()
                      .border_color(isActive ? t.accent : t.border)
                      .bg(isActive ? t.selected : t.background)
                      .hover((s) => s.bg(isActive ? t.selected : t.hover))
                      .cursor_pointer()
                      .on_click((_e, cx) => view.jumpToAnnotation(ann, cx))
                      .child(
                        h_flex()
                          .gap(5)
                          .items_center()
                          .child(
                            div()
                              .px(5)
                              .py(1)
                              .rounded(4)
                              .bg(withAlpha(catColor, "28"))
                              .text_color(catColor)
                              .text_size(10)
                              .font_semibold()
                              .child(cat.short)
                          )
                          .child(
                            div()
                              .px(4)
                              .py(1)
                              .rounded(4)
                              .bg(t.raised)
                              .text_color(isMd ? t.accent : t.muted)
                              .text_size(9.5)
                              .font_medium()
                              .child(isMd ? "MD" : "差分")
                          )
                          .when(resolved, (e) =>
                            e.child(
                              div()
                                .px(4)
                                .py(1)
                                .rounded(4)
                                .bg(withAlpha(t.ansi2, "20"))
                                .text_color(t.ansi2)
                                .text_size(9.5)
                                .child("解決済")
                            )
                          )
                          .when(Boolean(drift), (e) =>
                            e.child(
                              div()
                                .px(4)
                                .py(1)
                                .rounded(4)
                                .bg(withAlpha(t.ansi3, "22"))
                                .text_color(t.ansi3)
                                .text_size(9.5)
                                .child(drift)
                            )
                          )
                          .child(
                            div()
                              .flex_1()
                              .min_w(0)
                              .truncate()
                              .text_size(11)
                              .font_medium()
                              .child(formatTargetLabel(ann.target))
                          )
                      )
                      .when(Boolean(previewLine), (e) =>
                        e.child(div().text_size(11).text_color(t.dim).truncate().child(previewLine))
                      )
                      .child(
                        div()
                          .text_size(12)
                          .text_color(resolved ? t.muted : t.foreground)
                          .child(ann.body)
                      )
                      .child(
                        h_flex()
                          .gap(6)
                          .justify_end()
                          .child(
                            div()
                              .id(`resolve-${ann.id}`)
                              .px(7)
                              .h(20)
                              .rounded(4)
                              .border_1()
                              .border_color(t.border)
                              .bg(t.raised)
                              .flex()
                              .items_center()
                              .text_size(10.5)
                              .text_color(resolved ? t.accent : t.muted)
                              .cursor_pointer()
                              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                              .on_click((_e, cx) => {
                                cx.stop_propagation();
                                view.toggleResolveAnnotation(ann.id, cx);
                              })
                              .child(resolved ? "再開" : "解決")
                          )
                          .child(
                            div()
                              .id(`edit-${ann.id}`)
                              .px(7)
                              .h(20)
                              .rounded(4)
                              .border_1()
                              .border_color(t.border)
                              .bg(t.raised)
                              .flex()
                              .items_center()
                              .text_size(10.5)
                              .cursor_pointer()
                              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                              .on_click((_e, cx) => {
                                cx.stop_propagation();
                                view.editAnnotation(ann, cx);
                              })
                              .child("編集")
                          )
                          .child(
                            div()
                              .id(`del-${ann.id}`)
                              .px(7)
                              .h(20)
                              .rounded(4)
                              .border_1()
                              .border_color(t.border)
                              .bg(t.raised)
                              .flex()
                              .items_center()
                              .text_size(10.5)
                              .text_color(t.ansi1)
                              .cursor_pointer()
                              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                              .on_click((_e, cx) => {
                                cx.stop_propagation();
                                view.deleteAnnotation(ann.id, cx);
                              })
                              .child("削除")
                          )
                      );
                  })
                : [
                    div()
                      .p(8)
                      .text_size(12)
                      .text_color(t.dim)
                      .child("一致する注釈がありません。差分の行または Markdown の本文・コード行から注釈を追加してください。"),
                  ]
            )
        )
        .child(Scrollbar.vertical("unified-ann-scroll").absolute().inset_0())
    )
    .child(
      h_flex()
        .flex_none()
        .p(9)
        .gap(8)
        .items_center()
        .border_t(1)
        .border_color(t.border)
        .when(view.annotations.length > 0 && !view.confirmClearAll, (el) =>
          el.child(
            div()
              .id("clear-all-ask")
              .px(8)
              .h(24)
              .rounded(5)
              .border_1()
              .border_color(t.border)
              .bg(t.raised)
              .flex()
              .items_center()
              .text_size(11)
              .text_color(t.ansi1)
              .cursor_pointer()
              .on_click((_e, cx) => {
                view.confirmClearAll = true;
                cx.notify();
              })
              .child("すべて削除")
          )
        )
        .when(view.confirmClearAll, (el) =>
          el
            .child(
              div()
                .id("clear-all-confirm")
                .px(8)
                .h(24)
                .rounded(5)
                .bg(t.ansi1)
                .text_color(t.background)
                .flex()
                .items_center()
                .text_size(11)
                .font_semibold()
                .cursor_pointer()
                .on_click((_e, cx) => view.clearAllAnnotations(cx))
                .child("確認: 全削除")
            )
            .child(
              div()
                .id("clear-all-cancel")
                .px(8)
                .h(24)
                .rounded(5)
                .border_1()
                .border_color(t.border)
                .flex()
                .items_center()
                .text_size(11)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  view.confirmClearAll = false;
                  cx.notify();
                })
                .child("戻る")
            )
        )
        .child(div().flex_1())
        .child(
          div()
            .id("goto-review")
            .px(10)
            .h(24)
            .rounded(5)
            .bg(t.solid)
            .text_color(t.solid_foreground)
            .flex()
            .items_center()
            .text_size(11.5)
            .font_semibold()
            .cursor_pointer()
            .on_click((_e, cx) => view.openReviewTab(cx))
            .child("レビュー確認へ →")
        )
    );
}

function renderReviewTab(view, t, candidates, prompt, bundle, layout) {
  const selectedCandidate = view.selectedAgentAddress
    ? candidates.find((c) => c.address === view.selectedAgentAddress) ?? null
    : null;

  const ledger = view.deliveryController.getLedger();
  let priorEntry = null;
  if (selectedCandidate && !prompt.empty) {
    const idempotencyKey = buildIdempotencyKey("herdr-agent", selectedCandidate.address, prompt.text);
    const matched = ledger.filter(
      (e) => e.token === idempotencyKey && e.targetAddress === selectedCandidate.address
    );
    priorEntry = matched.length ? matched[matched.length - 1] : null;
  }

  const needsRepoAck = Boolean(selectedCandidate?.repoMatch === "mismatch" && !view.allowRepoMismatch);
  const needsDeliveredAck = Boolean(priorEntry?.status === "delivered" && !view.allowDuplicateResend);
  const needsUncertainAck = Boolean(priorEntry?.status === "uncertain" && !view.acknowledgeUncertain);

  const canArm =
    !prompt.empty &&
    Boolean(selectedCandidate) &&
    Boolean(selectedCandidate?.deliverable) &&
    !needsRepoAck &&
    !needsDeliveredAck &&
    !needsUncertainAck &&
    !view.delivering;

  const planMatchesState =
    Boolean(view.pendingDelivery) &&
    view.pendingDelivery.promptText === prompt.text &&
    view.pendingDelivery.targetAddress === selectedCandidate?.address &&
    view.pendingDelivery.targetStatus === selectedCandidate?.status;
  const activePlan = planMatchesState ? view.pendingDelivery : null;
  const isHandoffContext = Boolean(
    view.handoffResultPath ||
      view.initialProps?.handoffRequest ||
      view.onHandoff ||
      view.handoffSharedKey
  );
  const previewText =
    view.reviewFormatMode === "json"
      ? JSON.stringify(bundle, null, 2)
      : prompt.empty
        ? "未解決の注釈または全体コメントを入力すると、エージェント向けレビュー文面が生成されます。"
        : prompt.text;
  const previewHeight = layout.compactHeight ? 112 : 168;

  const renderDeliveryStatus = () =>
    view.deliveryStatus
      ? h_flex()
          .gap(8)
          .items_center()
          .child(
            div()
              .flex_1()
              .text_size(11.5)
              .text_color(
                view.deliveryStatus.ok
                  ? t.ansi2
                  : view.deliveryStatus.uncertain
                    ? t.ansi3
                    : t.ansi1
              )
              .child(view.deliveryStatus.message)
          )
          .when(
            !view.singleSendId &&
              !view.deliveryStatus.singleSend &&
              view.deliveryStatus.ok &&
              view.annotations.length > 0 &&
              view.deliveryStatus.message.startsWith("送信完了"),
            (b) =>
              b.child(
                div()
                  .id("clear-after-send")
                  .px(8)
                  .h(22)
                  .rounded(4)
                  .border_1()
                  .border_color(t.border)
                  .flex()
                  .items_center()
                  .text_size(11)
                  .cursor_pointer()
                  .on_click((_e, cx) => view.clearAllAnnotations(cx))
                  .child("注釈をクリア")
              )
          )
      : null;

  const toggleGate = (id, checked, label, onToggle) =>
    h_flex()
      .id(id)
      .px(8)
      .py(5)
      .gap(6)
      .items_center()
      .rounded(5)
      .border_1()
      .border_color(checked ? t.accent : t.ansi3)
      .bg(checked ? t.selected : t.background)
      .cursor_pointer()
      .on_click(onToggle)
      .child(div().text_size(11).font_bold().text_color(checked ? t.accent : t.ansi3).child(checked ? "☑" : "☐"))
      .child(div().flex_1().text_size(11).text_color(t.foreground).child(label));

  return div()
    .flex_1()
    .min_h(0)
    .relative()
    .child(
      v_flex()
        .id("review-tab-scroll")
        .size_full()
        .overflow_y_scroll()
        .children(
          [
            // Header controls & copy actions
            v_flex()
              .flex_none()
              .px(10)
              .py(8)
              .gap(6)
              .border_b(1)
              .border_color(t.border)
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .flex_wrap()
                  .child(
                    div()
                      .flex_1()
                      .min_w(100)
                      .text_size(11)
                      .text_color(t.muted)
                      .child(
                        prompt.empty
                          ? "送信対象の未解決注釈はありません"
                          : `${prompt.count}件 (差分${prompt.diffCount}/MD${prompt.markdownCount}) · ${prompt.charCount}文字`
                      )
                  )
                  .child(
                    pillButton(
                      "rev-fmt-md",
                      "Markdown",
                      view.reviewFormatMode === "markdown",
                      t,
                      (_e, cx) => {
                        view.reviewFormatMode = "markdown";
                        cx.notify();
                      },
                      { compact: true }
                    )
                  )
                  .child(
                    pillButton(
                      "rev-fmt-json",
                      "JSON",
                      view.reviewFormatMode === "json",
                      t,
                      (_e, cx) => {
                        view.reviewFormatMode = "json";
                        cx.notify();
                      },
                      { compact: true }
                    )
                  )
              )
              .child(
                h_flex()
                  .gap(6)
                  .flex_wrap()
                  .items_center()
                  .child(
                    pillButton(
                      "rev-inc-res",
                      view.reviewIncludeResolved ? "☑ 解決済含む" : "☐ 解決済含む",
                      view.reviewIncludeResolved,
                      t,
                      (_e, cx) => {
                        view.reviewIncludeResolved = !view.reviewIncludeResolved;
                        view.resetDeliveryConfirmFlags();
                        cx.notify();
                      },
                      { compact: true }
                    )
                  )
                  .child(
                    div()
                      .id("copy-prompt-md")
                      .px(9)
                      .h(24)
                      .rounded(5)
                      .border_1()
                      .border_color(t.border)
                      .bg(t.raised)
                      .text_color(prompt.empty ? t.dim : t.foreground)
                      .flex()
                      .items_center()
                      .text_size(11)
                      .font_semibold()
                      .when(!prompt.empty, (e) => e.cursor_pointer())
                      .on_click((_e, cx) => {
                        if (!prompt.empty) view.copyPrompt(prompt.text, "レビュー文面をクリップボードへコピーしました", cx);
                      })
                      .child("文面をコピー")
                  )
                  .child(
                    div()
                      .id("copy-bundle-json")
                      .px(8)
                      .h(24)
                      .rounded(5)
                      .border_1()
                      .border_color(t.border)
                      .bg(t.raised)
                      .flex()
                      .items_center()
                      .text_size(11)
                      .cursor_pointer()
                      .on_click((_e, cx) =>
                        view.copyPrompt(JSON.stringify(bundle, null, 2), "統合Bundle (JSON) をコピーしました", cx)
                      )
                      .child("JSONコピー")
                  )
              ),

            // Scrollable Review Preview Box
            div()
              .flex_none()
              .h(previewHeight)
              .relative()
              .border_b(1)
              .border_color(t.border)
              .child(
                v_flex()
                  .id("annotator-review-preview")
                  .size_full()
                  .overflow_y_scroll()
                  .track_scroll(view.reviewScroll)
                  .p(10)
                  .gap(2)
                  .child(
                    view.reviewFormatMode === "markdown" && !prompt.empty
                      ? TextView.markdown(
                          `rev-tv-${view.mdDocRevision}-${prompt.count}-${prompt.charCount}`,
                          previewText
                        )
                          .raw_html(false)
                          .selectable(true)
                      : v_flex()
                          .flex_none()
                          .font_family(settings()?.font_family ?? "JetBrains Mono")
                          .text_size(11)
                          .text_color(t.muted)
                          .children(
                            previewText.split("\n").map((line) =>
                              div().flex_none().child(line || " ")
                            )
                          )
                  )
              )
              .child(Scrollbar.vertical("annotator-review-preview").absolute().inset_0()),

            // Primary CLI Handoff Section (only shown in CLI/handoff request context)
            isHandoffContext
              ? v_flex()
                  .id("handoff-primary-section")
                  .flex_none()
                  .p(10)
                  .gap(7)
                  .border_b(1)
                  .border_color(t.border)
                  .bg(withAlpha(t.accent, "10"))
                  .child(
                    div()
                      .text_size(12)
                      .font_semibold()
                      .text_color(t.foreground)
                      .child("依頼元へレビュー結果を返す")
                  )
                  .child(
                    div()
                      .text_size(11)
                      .text_color(t.muted)
                      .child("このレビュー内容と証拠を依頼元へ返却します")
                  )
                  .child(
                    h_flex()
                      .justify_end()
                      .child(
                        div()
                          .id("btn-explicit-handoff")
                          .px(12)
                          .h(28)
                          .rounded(6)
                          .bg(t.solid)
                          .text_color(t.solid_foreground)
                          .flex()
                          .items_center()
                          .text_size(12)
                          .font_semibold()
                          .when(!view.handoffWriting, (b) => b.cursor_pointer())
                          .on_click((_e, cx) => view.submitExplicitHandoff(cx))
                          .child(view.handoffWriting ? "返却中…" : "レビュー結果を返す")
                      )
                  )
                  .when(Boolean(view.deliveryStatus), (el) => el.child(renderDeliveryStatus()))
              : null,

            // Explicit Agent Delivery Box (primary in normal launch, secondary in CLI handoff context)
            v_flex()
              .id(isHandoffContext ? "agent-delivery-secondary-section" : "agent-delivery-primary-section")
              .flex_none()
              .p(10)
              .gap(7)
              .when(isHandoffContext, (el) =>
                el.child(
                  div()
                    .text_size(11.5)
                    .font_semibold()
                    .text_color(t.muted)
                    .child("エージェントへ直接送信（任意）")
                )
              )
              .when(!isHandoffContext, (el) =>
                el.child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .child(
                      div()
                        .text_size(12)
                        .font_semibold()
                        .child(view.singleSendId ? "このコメントをエージェントへ送信" : "エージェントへ送信")
                    )
                    .child(div().text_size(10.5).text_color(t.dim).child("明示選択・二段階確認"))
                )
              )
              .when(candidates.length === 0, (el) =>
                el.child(
                  div()
                    .text_size(11.5)
                    .text_color(t.dim)
                    .child("稼働中の Herdr エージェントが見つかりません。上のコピーボタンをご利用ください。")
                )
              )
              .when(candidates.length > 0, (el) =>
                el
                  .child(
                    v_flex()
                      .max_h(layout.compactHeight ? 88 : 118)
                      .overflow_y_scrollbar()
                      .gap(4)
                      .children(
                        candidates.map((cand) => {
                          const active = selectedCandidate?.address === cand.address;
                          const matchText =
                            cand.repoMatch === "match"
                              ? "同一リポ"
                              : cand.repoMatch === "mismatch"
                                ? "別フォルダ"
                                : "不明";
                          const matchColor =
                            cand.repoMatch === "match"
                              ? t.ansi2
                              : cand.repoMatch === "mismatch"
                                ? t.ansi3
                                : t.dim;
                          return v_flex()
                            .id(`agent-${cand.address}`)
                            .px(8)
                            .py(5)
                            .gap(2)
                            .rounded(6)
                            .border_1()
                            .border_color(active ? t.accent : t.border)
                            .bg(active ? t.selected : t.background)
                            .cursor_pointer()
                            .on_click((_e, cx) => {
                              if (typeof view.selectAgentTarget === "function") {
                                view.selectAgentTarget(cand.address, cx);
                              } else {
                                view.selectedAgentAddress = cand.address;
                                view.allowRepoMismatch = false;
                                view.resetDeliveryConfirmFlags();
                                view.deliveryStatus = null;
                                cx.notify();
                              }
                            })
                            .child(
                              h_flex()
                                .gap(6)
                                .items_center()
                                .child(div().size(8).rounded(4).flex_none().bg(agentStatusColor(t, cand.status)))
                                .child(div().flex_1().min_w(0).truncate().text_size(11.5).child(cand.label))
                                .child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10).text_color(matchColor).child(matchText))
                            )
                            .when(Boolean(cand.cwd), (c) =>
                              c.child(div().pl(14).text_size(10).text_color(t.dim).truncate().child(shortPath(cand.cwd)))
                            );
                        })
                      )
                  )
                  .when(!selectedCandidate, (e) =>
                    e.child(
                      div()
                        .text_size(11)
                        .text_color(t.dim)
                        .child("誤送信防止のため自動選択しません。送信先エージェントをクリックして選択してください。")
                    )
                  )
                  .when(Boolean(selectedCandidate?.warning), (e) =>
                    e.child(div().text_size(11).text_color(t.ansi3).child(selectedCandidate.warning))
                  )
                  .when(selectedCandidate?.repoMatch === "mismatch", (e) =>
                    e.child(
                      toggleGate(
                        "gate-repo-mismatch",
                        view.allowRepoMismatch,
                        "別フォルダのエージェントへ送信することを承知して許可",
                        (_e, cx) => {
                          view.allowRepoMismatch = !view.allowRepoMismatch;
                          view.pendingDelivery = null;
                          cx.notify();
                        }
                      )
                    )
                  )
                  .when(priorEntry?.status === "uncertain", (e) =>
                    e.child(
                      toggleGate(
                        "gate-uncertain-resend",
                        view.acknowledgeUncertain,
                        "前回送信は到達不明でした。対象画面で未受信を確認済みとして再送を許可",
                        (_e, cx) => {
                          view.acknowledgeUncertain = !view.acknowledgeUncertain;
                          view.pendingDelivery = null;
                          cx.notify();
                        }
                      )
                    )
                  )
                  .when(priorEntry?.status === "delivered", (e) =>
                    e.child(
                      toggleGate(
                        "gate-duplicate-resend",
                        view.allowDuplicateResend,
                        `同一内容は送信済み${priorEntry.turn != null ? ` (turn ${priorEntry.turn})` : ""}。重複を承知で再送を許可`,
                        (_e, cx) => {
                          view.allowDuplicateResend = !view.allowDuplicateResend;
                          view.pendingDelivery = null;
                          cx.notify();
                        }
                      )
                    )
                  )
                  .when(!activePlan, (e) =>
                    e.child(
                      h_flex()
                        .justify_end()
                        .child(
                          div()
                            .id("prepare-send")
                            .px(12)
                            .h(28)
                            .rounded(6)
                            .border_1()
                            .border_color(
                              isHandoffContext
                                ? (canArm ? t.accent : t.border)
                                : (canArm ? t.solid : t.border)
                            )
                            .bg(
                              isHandoffContext
                                ? t.raised
                                : (canArm ? t.solid : t.raised)
                            )
                            .text_color(
                              isHandoffContext
                                ? (canArm ? t.accent : t.dim)
                                : (canArm ? t.solid_foreground : t.dim)
                            )
                            .flex()
                            .items_center()
                            .text_size(12)
                            .font_semibold()
                            .when(canArm, (btn) => btn.cursor_pointer())
                            .on_click((_e, cx) => {
                              if (canArm) view.prepareAgentSend(candidates, prompt, cx);
                            })
                            .child(isHandoffContext ? "送信内容を確認…" : "エージェントへ送信を確認…")
                        )
                    )
                  )
                  .when(Boolean(activePlan), (e) =>
                    e.child(
                      v_flex()
                        .p(9)
                        .gap(5)
                        .rounded(6)
                        .border_1()
                        .border_color(t.accent)
                        .bg(t.background)
                        .child(div().text_size(11.5).font_semibold().text_color(t.accent).child("送信前確認"))
                        .child(div().text_size(11).child(`送信先: ${activePlan.targetLabel}`))
                        .child(
                          div()
                            .text_size(11)
                            .text_color(t.muted)
                            .child(`対象: 差分 ${prompt.diffCount}件 + Markdown ${prompt.markdownCount}件 (${prompt.charCount}文字)`)
                        )
                        .child(
                          div()
                            .text_size(11)
                            .text_color(t.dim)
                            .truncate()
                            .child(`実行: ${activePlan.previewCommand}`)
                        )
                        .when(Boolean(activePlan.warning), (w) =>
                          w.child(div().text_size(11).text_color(t.ansi3).child(activePlan.warning))
                        )
                        .child(
                          h_flex()
                            .gap(8)
                            .justify_end()
                            .child(
                              div()
                                .id("cancel-send")
                                .px(10)
                                .h(24)
                                .rounded(5)
                                .border_1()
                                .border_color(t.border)
                                .flex()
                                .items_center()
                                .text_size(11.5)
                                .cursor_pointer()
                                .on_click((_e, cx) => {
                                  view.pendingDelivery = null;
                                  cx.notify();
                                })
                                .child("キャンセル")
                            )
                            .child(
                              div()
                                .id("confirm-send")
                                .px(12)
                                .h(24)
                                .rounded(5)
                                .bg(t.solid)
                                .text_color(t.solid_foreground)
                                .flex()
                                .items_center()
                                .text_size(11.5)
                                .font_semibold()
                                .when(!view.delivering, (b) => b.cursor_pointer())
                                .on_click((_e, cx) => view.confirmAgentSend(cx))
                                .child(view.delivering ? "送信中…" : "確定して送信")
                            )
                        )
                    )
                  )
              )
              .when(!isHandoffContext && Boolean(view.deliveryStatus), (el) =>
                el.child(renderDeliveryStatus())
              ),
          ].filter(Boolean)
        )
    )
    .child(Scrollbar.vertical("review-tab-scroll").absolute().inset_0());
}

/** Renders the unified right panel (Annotations list + Review & Agent Delivery). */
export function renderRightPanel(view, t, candidates, prompt, bundle, layout, composerInCenter) {
  const counts = countAnnotationsBySurface(view.annotations);
  const effectiveTab = layout.forcedRightTab ?? view.rightTab;

  const tabBtn = (id, label) => {
    const active = effectiveTab === id;
    return div()
      .id(`right-tab-${id}`)
      .px(10)
      .h(24)
      .rounded(5)
      .flex()
      .items_center()
      .text_size(11.5)
      .bg(active ? t.selected : t.surface)
      .text_color(active ? t.foreground : t.muted)
      .when(active, (e) => e.font_semibold())
      .cursor_pointer()
      .on_click((_e, cx) => {
        if (id === "review") {
          if (typeof view.openReviewTab === "function") {
            view.openReviewTab(cx);
            return;
          }
          if (view.singleSendId) view.deliveryStatus = null;
          view.singleSendId = null;
          view.pendingDelivery = null;
        }
        view.rightTab = id;
        if (layout.tier === "narrow") view.narrowPanel = id;
        cx.notify();
      })
      .child(label);
  };

  return v_flex()
    .h_full()
    .min_h(0)
    .min_w(0)
    .bg(t.surface)
    .when(layout.tier !== "narrow", (el) =>
      el.child(
        h_flex()
          .h(layout.compactHeight ? 30 : 34)
          .flex_none()
          .px(10)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(tabBtn("annotations", `注釈一覧 (${counts.open}/${counts.total})`))
          .child(tabBtn("review", "レビュー・送信"))
      )
    )
    .when(Boolean(view.storeWarning), (el) =>
      el.child(
        v_flex().px(10).py(5).gap(4).bg(t.raised)
          .child(div().whitespace_normal().text_size(11).text_color(t.ansi3).child(view.storeWarning))
          .when(view.storeSaveFailed, (el) => el.child(h_flex().gap(8).flex_wrap()
            .child(div().id("recovery-copy").text_size(11).text_color(t.accent).cursor_pointer()
              .on_click((_e, cx) => view.copyRecoveryBackup(cx)).child("編集内容をコピー"))
            .child(div().id("recovery-reload").text_size(11).text_color(t.accent).cursor_pointer()
              .on_click((_e, cx) => view.reloadRecovery(cx)).child("保存済みを再読込"))))
      )
    )
    .when(Boolean(view.mdStatusMessage), (el) =>
      el.child(
        h_flex()
          .px(10)
          .py(4)
          .gap(6)
          .items_center()
          .bg(t.raised)
          .border_b(1)
          .border_color(t.border)
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.accent).child(view.mdStatusMessage))
          .child(
            div()
              .id("btn-clear-md-msg")
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .on_click((_e, cx) => {
                view.mdStatusMessage = null;
                cx.notify();
              })
              .child("×")
          )
      )
    )
    .when(effectiveTab === "annotations", (el) =>
      el.child(renderAnnotationsTab(view, t, layout, counts, !composerInCenter, candidates))
    )
    .when(effectiveTab === "review", (el) =>
      el.child(renderReviewTab(view, t, candidates, prompt, bundle, layout))
    );
}
