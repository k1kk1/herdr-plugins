// Reopen Session dialog mod for Herdr App.
// Restores recently closed panes/tabs/spaces structurally and resumes past Claude/Codex sessions.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  agents,
  checking,
  closeOverlay,
  exec,
  focused,
  home,
  notify,
  panes,
  props,
  run,
  setShared,
  shared,
  spaces,
  terminals,
  theme,
} from "herdr";
import { exists as fsExists } from "fs/promises";
import {
  firstMeaningfulLine,
  scanTranscripts,
  sessionHeading,
  truncateText,
} from "./transcripts.js";
import {
  CLOSED_HISTORY_KEY,
  DISMISSED_TERMINALS_KEY,
  addDismissedTerminal,
  closedEntryHeading,
  collectEntryPanes,
  executeRestorePlan,
  formatRelativeTime,
  matchesSearchQuery,
  mergeClosedEntries,
  popClosedEntry,
  resolveConversationRestorePlan,
  resolveRestorePlan,
  shortPath,
} from "./reopen-logic.js";

const SCAN_LIMIT = 60;
const FILTER_ORDER = ["all", "claude", "codex"];
const CLOSED_KIND_LABELS = {
  pane: "ペイン",
  tab: "タブ",
  space: "スペース",
};

export default class ReopenSession extends View {
  init(_initial, cx) {
    this.mode = "closed"; // "closed" | "conversations"
    this.convFilter = "all"; // "all" | "claude" | "codex"
    this.query = "";
    this.selectedIndex = 0;
    this.altHeld = false;
    this.shiftHeld = false;
    this.inputFocused = false;
    this.restoring = false;
    this.scanning = false;
    this.scanError = null;
    this.statusNote = null;
    this.transcripts = [];

    this.handle = cx.focus_handle();
    this.scroll = ScrollHandle.new();
    this.input = InputState.new({
      placeholder: "スペース・タブ・パス・コマンド・会話タイトルで絞り込み…",
    });

    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      this.selectedIndex = 0;
      this.scrollToSelected();
      cx.notify();
    });
    this.input.on("focus", (_e, cx) => {
      this.inputFocused = true;
      cx.notify();
    });
    this.input.on("blur", (_e, cx) => {
      this.inputFocused = false;
      cx.notify();
    });
    this.input.on("submit", (e, cx) => {
      if (checking() || this.restoring) return;
      const placement = this.altHeld
        ? "current-tab-split"
        : e?.shift || this.shiftHeld
          ? "current-space-tab"
          : "default";
      this.restoreSelected(placement, true, cx);
    });

    if (checking()) return;

    this.input.focus();
    cx.timer.after(200, () => {
      if (!checking()) this.input.focus();
    });
    this.refreshTranscripts(cx);
  }

  close() {
    const id = props()?.overlay;
    if (id && !checking()) closeOverlay(id);
  }

  scrollToSelected() {
    if (checking()) return;
    try {
      this.scroll.scroll_to_item(Math.max(0, this.selectedIndex));
    } catch {}
  }

  buildContext() {
    const homeDir = home() ?? "";
    const liveSpaces = spaces() ?? [];
    const livePanes = panes() ?? [];
    const rawAgents = agents() ?? [];
    const paneById = new Map(livePanes.map((p) => [p.pane, p]));
    const liveAgents = rawAgents.map((a) => ({
      ...a,
      cwd: paneById.get(a.pane)?.cwd ?? null,
    }));
    const allTerminals = terminals() ?? [];
    const focusedState = focused() ?? null;
    const storedHistory = shared(CLOSED_HISTORY_KEY);
    const dismissedList = shared(DISMISSED_TERMINALS_KEY) ?? [];
    return {
      homeDir,
      liveSpaces,
      livePanes,
      liveAgents,
      allTerminals,
      focusedState,
      storedHistory,
      dismissedList,
    };
  }

  buildClosedRows(ctx) {
    const entries = mergeClosedEntries(
      ctx.storedHistory,
      ctx.allTerminals,
      ctx.liveSpaces,
      ctx.dismissedList,
    );
    const rows = [];
    for (const entry of entries) {
      const plan = resolveRestorePlan(entry, ctx.liveSpaces, ctx.livePanes, {
        placement: "original",
        useResume: true,
        transcripts: this.transcripts,
        liveAgents: ctx.liveAgents,
        focused: ctx.focusedState,
      });
      const allPanes = collectEntryPanes(entry);
      const primaryPane = entry.panes?.[0] ?? allPanes[0] ?? null;
      const matched =
        plan.panes.find((p) => p.matchedTranscript)?.matchedTranscript ?? null;
      const heading = closedEntryHeading(entry, matched);
      const folder = primaryPane?.cwd ?? entry.spaceFolder ?? "";
      const shortFolder = shortPath(folder, ctx.homeDir);
      const resumable = plan.panes.some((p) => Boolean(p.resumed && p.resumeSessionId));
      const toolLabel = this.toolLabelForClosedEntry(entry, primaryPane);

      let contextLine = "";
      if (matched?.lastPrompt) {
        contextLine = truncateText(firstMeaningfulLine(matched.lastPrompt), 72);
      } else if (
        entry.closedKind === "space" &&
        Array.isArray(entry.tabs) &&
        entry.tabs.length > 1
      ) {
        contextLine = truncateText(
          entry.tabs.map((t) => t.tabName).filter(Boolean).join(" · "),
          72,
        );
      } else if (primaryPane?.argv?.length) {
        contextLine = primaryPane.argv.join(" ");
      } else if (primaryPane?.mod) {
        contextLine = `mod: ${primaryPane.mod}`;
      }

      const ok = matchesSearchQuery(this.query, [
        heading,
        entry.spaceName,
        entry.tabName,
        ...(entry.tabs ?? []).map((t) => t.tabName),
        entry.machine,
        folder,
        shortFolder,
        toolLabel,
        ...allPanes.flatMap((p) => [
          p.paneName,
          p.programName,
          p.programKey,
          p.mod,
          p.cwd,
          p.argv?.join(" "),
        ]),
        matched?.title,
        matched?.lastPrompt,
        matched?.branch,
      ]);
      if (!ok) continue;

      rows.push({
        kind: "closed",
        id: entry.id,
        entry,
        plan,
        heading,
        toolLabel,
        kindLabel: CLOSED_KIND_LABELS[entry.closedKind] ?? "ペイン",
        resumable,
        shortFolder,
        branch: matched?.branch ?? null,
        contextLine,
        timestampMs: entry.closedAt,
      });
    }
    return rows;
  }

  toolLabelForClosedEntry(entry, primaryPane) {
    const tabCount = Array.isArray(entry.tabs) ? entry.tabs.length : 0;
    const totalPanes = collectEntryPanes(entry).length;
    if (entry.closedKind === "space" && tabCount > 1) {
      return totalPanes > tabCount
        ? `${tabCount}タブ / ${totalPanes}ペイン`
        : `${tabCount}タブ`;
    }
    if (totalPanes > 1) return `${totalPanes}ペイン`;
    if (primaryPane?.resumeKind === "claude") return "Claude";
    if (primaryPane?.resumeKind === "codex") return "Codex";
    if (primaryPane?.mod) return "Mod";
    if (primaryPane?.programKey === "shell") return "Shell";
    return primaryPane?.programName || primaryPane?.programKey || "Shell";
  }

  buildConversationRows(ctx) {
    const rows = [];
    for (const session of this.transcripts) {
      if (this.convFilter !== "all" && session.kind !== this.convFilter) {
        continue;
      }
      const heading = sessionHeading(session);
      const shortFolder = shortPath(session.cwd, ctx.homeDir);
      const ok = matchesSearchQuery(this.query, [
        heading,
        session.title,
        session.lastPrompt,
        session.cwd,
        shortFolder,
        session.branch,
        session.id,
        session.kind,
      ]);
      if (!ok) continue;

      const plan = resolveConversationRestorePlan(
        session,
        ctx.liveSpaces,
        ctx.livePanes,
        {
          placement: "matched-space-tab",
          useResume: true,
          focused: ctx.focusedState,
        },
      );
      const contextLine =
        session.title && session.lastPrompt
          ? truncateText(firstMeaningfulLine(session.lastPrompt), 72)
          : "";

      rows.push({
        kind: "conversation",
        id: `${session.kind}:${session.id}`,
        session,
        plan,
        heading,
        toolLabel: session.kind === "codex" ? "Codex" : "Claude",
        kindLabel: null,
        resumable: Boolean(plan.panes?.[0]?.resumed),
        shortFolder: shortFolder || "ディレクトリ不明",
        branch: session.branch,
        contextLine,
        timestampMs: session.modifiedMs,
      });
    }
    return rows;
  }

  currentRows(ctx) {
    return this.mode === "closed"
      ? this.buildClosedRows(ctx)
      : this.buildConversationRows(ctx);
  }

  refreshTranscripts(cx) {
    if (checking() || this.scanning) return;
    this.scanning = true;
    this.scanError = null;
    cx.notify();

    const homeDir = home();
    cx.spawn(async (cx) => {
      const result = await scanTranscripts({
        exec: (cmd, args, opts) => {
          if (checking()) return Promise.resolve({ code: 1, stdout: "", stderr: "checking" });
          return exec(cmd, args, opts);
        },
        homeDir,
        limit: SCAN_LIMIT,
      });
      this.scanning = false;
      if (result.ok) {
        this.transcripts = result.sessions;
        this.scanError = null;
      } else {
        this.scanError = result.error || "会話履歴を読み取れませんでした。";
      }
      cx.notify();
    });
  }

  moveSelection(delta, cx) {
    const ctx = this.buildContext();
    const rows = this.currentRows(ctx);
    if (rows.length === 0) return;
    this.selectedIndex = (this.selectedIndex + delta + rows.length) % rows.length;
    this.scrollToSelected();
    cx.notify();
  }

  setMode(nextMode, cx) {
    if (this.mode === nextMode) return;
    this.mode = nextMode;
    this.selectedIndex = 0;
    this.statusNote = null;
    this.scrollToSelected();
    cx.notify();
  }

  toggleMode(cx) {
    this.setMode(this.mode === "closed" ? "conversations" : "closed", cx);
  }

  setFilter(nextFilter, cx) {
    if (this.convFilter === nextFilter) return;
    this.convFilter = nextFilter;
    this.selectedIndex = 0;
    this.scrollToSelected();
    cx.notify();
  }

  cycleFilter(cx) {
    const idx = FILTER_ORDER.indexOf(this.convFilter);
    const next = FILTER_ORDER[(idx + 1) % FILTER_ORDER.length];
    this.setFilter(next, cx);
  }

  dismissRow(row, cx) {
    if (checking() || this.restoring || !row || row.kind !== "closed") return;
    const nextHistory = popClosedEntry(shared(CLOSED_HISTORY_KEY), row.entry.id);
    setShared(CLOSED_HISTORY_KEY, nextHistory);
    const addrs = collectEntryPanes(row.entry).map((p) => p.terminal).filter(Boolean);
    if (addrs.length > 0) {
      setShared(
        DISMISSED_TERMINALS_KEY,
        addDismissedTerminal(shared(DISMISSED_TERMINALS_KEY), addrs),
      );
    }
    this.statusNote = null;
    cx.notify();
  }

  restoreSelected(placementKey, useResume, cx) {
    if (checking() || this.restoring) return;
    const ctx = this.buildContext();
    const rows = this.currentRows(ctx);
    const clampedIdx = Math.max(0, Math.min(this.selectedIndex, rows.length - 1));
    const row = rows[clampedIdx];
    if (!row) return;

    let plan;
    if (row.kind === "closed") {
      const placement = placementKey === "default" ? "original" : placementKey;
      plan = resolveRestorePlan(row.entry, ctx.liveSpaces, ctx.livePanes, {
        placement,
        useResume,
        transcripts: this.transcripts,
        liveAgents: ctx.liveAgents,
        focused: ctx.focusedState,
      });
    } else {
      const placement = placementKey === "default" ? "matched-space-tab" : placementKey;
      plan = resolveConversationRestorePlan(row.session, ctx.liveSpaces, ctx.livePanes, {
        placement,
        useResume,
        focused: ctx.focusedState,
      });
    }

    this.restoring = true;
    this.statusNote = null;
    cx.notify();

    cx.spawn(async (cx) => {
      let didClose = false;
      try {
        const res = await executeRestorePlan(plan, {
          run: (name, args) => {
            if (!checking()) run(name, args);
          },
          spaces,
          panes,
          sleep: (ms) => cx.sleep(ms),
          checkPathExists: (p) => fsExists(p),
          notify: (n) => {
            if (!checking()) notify(n);
          },
        });
        if (res.ok && !res.partial) {
          if (row.kind === "closed" && !checking()) {
            setShared(
              CLOSED_HISTORY_KEY,
              popClosedEntry(shared(CLOSED_HISTORY_KEY), row.entry.id),
            );
            const addrs = collectEntryPanes(row.entry).map((p) => p.terminal).filter(Boolean);
            if (addrs.length > 0) {
              setShared(
                DISMISSED_TERMINALS_KEY,
                addDismissedTerminal(shared(DISMISSED_TERMINALS_KEY), addrs),
              );
            }
          }
          didClose = true;
          this.close();
          return;
        }
        this.statusNote = res.error || res.warning || "復元に失敗しました。";
      } catch (err) {
        this.statusNote = `復元に失敗しました: ${String(err?.message ?? err)}`;
      } finally {
        this.restoring = false;
        if (!didClose) cx.notify();
      }
    });
  }

  renderBadge(text, bg, fg) {
    return div()
      .flex_none()
      .px(6)
      .py(1)
      .rounded(5)
      .bg(bg)
      .text_size(10.5)
      .font_medium()
      .text_color(fg)
      .child(text);
  }

  renderActionButton(t, id, label, onClick, opts = {}) {
    const primary = Boolean(opts.primary);
    const disabled = Boolean(opts.disabled);
    const danger = Boolean(opts.danger);
    const bg = primary ? t.solid : t.raised;
    const fg = disabled ? t.dim : primary ? t.solid_foreground : danger ? t.blocked : t.foreground;
    return div()
      .id(id)
      .flex_none()
      .px(10)
      .py(5)
      .rounded(7)
      .border_1()
      .border_color(primary ? t.solid : t.border)
      .bg(bg)
      .text_size(11.5)
      .font_medium()
      .text_color(fg)
      .when(!disabled, (el) =>
        el
          .cursor_pointer()
          .hover((s) => s.bg(primary ? t.accent : t.hover)),
      )
      .on_click((_e, cx) => {
        if (!disabled) onClick(cx);
      })
      .child(label);
  }

  renderRow(t, row, idx, isSelected) {
    const nowMs = Date.now();
    const rel = formatRelativeTime(row.timestampMs, nowMs);
    const isAgentTool = row.toolLabel === "Claude" || row.toolLabel === "Codex";
    const iconPath =
      row.kind === "closed" && row.entry.closedKind !== "pane"
        ? "mods/workspace-chrome/clock.svg"
        : "mods/workspace-chrome/terminal.svg";
    const metaParts = [`→ ${row.plan.destinationLabel}`];
    if (row.shortFolder) metaParts.push(row.shortFolder);
    if (row.branch) metaParts.push(row.branch);

    return v_flex()
      .id(`reopen-row-${idx}`)
      .flex_none()
      .px(12)
      .py(8)
      .gap(4)
      .rounded(8)
      .border_1()
      .border_color(isSelected ? t.accent : t.border)
      .bg(isSelected ? t.selected : t.surface)
      .cursor_pointer()
      .when(!isSelected, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((e, cx) => {
        this.selectedIndex = idx;
        if (e.click_count >= 2) {
          this.restoreSelected("default", true, cx);
        } else {
          cx.notify();
        }
      })
      .child(
        h_flex()
          .items_center()
          .gap(7)
          .child(
            svg(iconPath)
              .size(13)
              .flex_none()
              .text_color(isSelected ? t.accent : t.muted),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(13)
              .font_semibold()
              .text_color(t.foreground)
              .child(row.heading),
          )
          .when(Boolean(row.kindLabel), (el) =>
            el.child(this.renderBadge(row.kindLabel, t.raised, t.muted)),
          )
          .child(
            this.renderBadge(
              row.toolLabel,
              isAgentTool ? t.raised : t.background,
              isAgentTool ? t.foreground : t.muted,
            ),
          )
          .when(row.resumable, (el) =>
            el.child(this.renderBadge("会話再開可", t.raised, t.done)),
          )
          .when(Boolean(rel), (el) =>
            el.child(
              div()
                .flex_none()
                .text_size(11)
                .text_color(t.dim)
                .child(rel),
            ),
          ),
      )
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11.5)
              .text_color(isSelected ? t.foreground : t.muted)
              .child(metaParts.join("  ·  ")),
          ),
      )
      .when(Boolean(row.contextLine), (el) =>
        el.child(
          div()
            .min_w(0)
            .truncate()
            .text_size(11)
            .text_color(t.dim)
            .child(row.contextLine),
        ),
      );
  }

  render() {
    const t = theme();
    const ctx = this.buildContext();
    const closedRows = this.buildClosedRows(ctx);
    const convRows = this.buildConversationRows(ctx);
    const rows = this.mode === "closed" ? closedRows : convRows;

    if (rows.length === 0) {
      this.selectedIndex = 0;
    } else if (this.selectedIndex >= rows.length) {
      this.selectedIndex = rows.length - 1;
    } else if (this.selectedIndex < 0) {
      this.selectedIndex = 0;
    }
    const selected = rows[this.selectedIndex] ?? null;

    const modeTab = (id, active, label, count) =>
      h_flex()
        .id(id)
        .px(10)
        .py(5)
        .gap(6)
        .items_center()
        .rounded(7)
        .border_1()
        .border_color(active ? t.accent : t.border)
        .bg(active ? t.selected : t.surface)
        .cursor_pointer()
        .when(!active, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) =>
          this.setMode(id === "mode-closed" ? "closed" : "conversations", cx),
        )
        .child(
          div()
            .text_size(12)
            .font_medium()
            .text_color(active ? t.foreground : t.muted)
            .child(label),
        )
        .child(
          div()
            .px(5)
            .py(0.5)
            .rounded(4)
            .bg(t.raised)
            .text_size(10.5)
            .text_color(active ? t.accent : t.dim)
            .child(String(count)),
        );

    const filterPill = (filterKey, label) => {
      const active = this.convFilter === filterKey;
      return div()
        .id(`filter-${filterKey}`)
        .px(8)
        .py(4)
        .rounded(6)
        .border_1()
        .border_color(active ? t.accent : t.border)
        .bg(active ? t.selected : t.surface)
        .text_size(11)
        .font_medium()
        .text_color(active ? t.foreground : t.muted)
        .cursor_pointer()
        .when(!active, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => this.setFilter(filterKey, cx))
        .child(label);
    };

    const emptyMessage =
      this.mode === "closed"
        ? this.query
          ? "条件に一致する閉じたセッションはありません。"
          : "最近閉じたタブ・ペインはまだありません。"
        : this.scanning
          ? "過去の Claude / Codex 会話履歴を読み込み中…"
          : this.query
            ? "条件に一致する会話履歴はありません。"
            : "過去の Claude / Codex 会話履歴が見つかりません。";

    return v_flex()
      .id("reopen-dialog")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(12.5)
      .on_modifiers_changed((e) => {
        this.altHeld = Boolean(e?.modifiers?.alt);
        this.shiftHeld = Boolean(e?.modifiers?.shift);
      })
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") {
          this.close();
          cx.stop_propagation();
          return;
        }
        if (k === "down" || (k === "j" && e.modifiers.control)) {
          this.moveSelection(1, cx);
          cx.stop_propagation();
          return;
        }
        if (k === "up" || (k === "k" && e.modifiers.control)) {
          this.moveSelection(-1, cx);
          cx.stop_propagation();
          return;
        }
        if (
          (k === "tab" && e.modifiers.shift) ||
          k === "backtab" ||
          e.keystroke === "shift-tab"
        ) {
          this.toggleMode(cx);
          cx.stop_propagation();
          return;
        }
        if (
          k === "tab" &&
          !e.modifiers.shift &&
          !e.modifiers.control &&
          !e.modifiers.alt &&
          !e.modifiers.platform
        ) {
          if (this.mode === "conversations") {
            this.cycleFilter(cx);
          }
          cx.stop_propagation();
          return;
        }
        if (k === "enter" || k === "return") {
          if (!this.restoring) {
            const placement = e.modifiers.alt
              ? "current-tab-split"
              : e.modifiers.shift
                ? "current-space-tab"
                : "default";
            this.restoreSelected(placement, true, cx);
          }
          cx.stop_propagation();
        }
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .items_center()
              .gap(8)
              .child(svg("mods/workspace-chrome/clock.svg").size(16).text_color(t.accent))
              .child(
                div()
                  .text_size(15)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child("閉じたセッションを開き直す"),
              ),
          )
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(
                div()
                  .id("reopen-refresh")
                  .px(8)
                  .py(3)
                  .rounded(6)
                  .border_1()
                  .border_color(t.border)
                  .bg(t.surface)
                  .text_size(11)
                  .text_color(this.scanning ? t.dim : t.muted)
                  .when(!this.scanning, (el) =>
                    el
                      .cursor_pointer()
                      .hover((s) => s.bg(t.hover).text_color(t.foreground)),
                  )
                  .on_click((_e, cx) => this.refreshTranscripts(cx))
                  .child(this.scanning ? "読込中…" : "更新"),
              )
              .child(
                h_flex()
                  .id("reopen-close")
                  .px(7)
                  .py(3)
                  .gap(4)
                  .items_center()
                  .rounded(6)
                  .text_size(11)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click(() => this.close())
                  .child(svg("mods/workspace-chrome/x.svg").size(12).text_color(t.dim))
                  .child("Esc"),
              ),
          ),
      )
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .items_center()
              .gap(6)
              .child(
                modeTab(
                  "mode-closed",
                  this.mode === "closed",
                  "最近閉じたタブ / ペイン",
                  closedRows.length,
                ),
              )
              .child(
                modeTab(
                  "mode-conversations",
                  this.mode === "conversations",
                  "過去の Claude / Codex 会話",
                  convRows.length,
                ),
              )
              .child(
                div()
                  .pl(4)
                  .text_size(10.5)
                  .text_color(t.dim)
                  .child("⇧Tab 切替"),
              ),
          )
          .when(this.mode === "conversations", (el) =>
            el.child(
              h_flex()
                .items_center()
                .gap(4)
                .child(filterPill("all", "All"))
                .child(filterPill("claude", "Claude"))
                .child(filterPill("codex", "Codex"))
                .child(
                  div()
                    .pl(2)
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child("Tab"),
                ),
            ),
          ),
      )
      .child(
        h_flex()
          .h(34)
          .flex_none()
          .px(10)
          .gap(8)
          .items_center()
          .rounded(8)
          .border_1()
          .border_color(this.inputFocused ? t.accent : t.input)
          .bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(14).text_color(t.dim))
          .child(
            Input.new(this.input)
              .flex_1()
              .h_full()
              .text_size(12.5)
              .text_color(t.foreground),
          )
          .when(Boolean(this.query), (el) =>
            el.child(
              div()
                .id("reopen-clear-query")
                .px(5)
                .py(2)
                .rounded(4)
                .text_size(11)
                .text_color(t.dim)
                .cursor_pointer()
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.input.set_value("");
                  this.query = "";
                  this.selectedIndex = 0;
                  this.input.focus();
                  cx.notify();
                })
                .child("クリア"),
            ),
          ),
      )
      .when(Boolean(this.scanError || this.statusNote), (el) =>
        el.child(
          div()
            .px(10)
            .py(6)
            .rounded(6)
            .border_1()
            .border_color(t.border)
            .bg(t.surface)
            .text_size(11.5)
            .text_color(t.blocked)
            .child(this.statusNote || this.scanError),
        ),
      )
      .child(
        v_flex()
          .id("reopen-list")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.scroll)
          .gap(6)
          .pr(4)
          .when(rows.length === 0, (el) =>
            el.child(
              div()
                .py(28)
                .px(12)
                .text_size(12.5)
                .text_color(t.dim)
                .child(emptyMessage),
            ),
          )
          .children(
            rows.map((row, idx) =>
              this.renderRow(t, row, idx, idx === this.selectedIndex),
            ),
          ),
      )
      .child(
        v_flex()
          .flex_none()
          .pt(8)
          .gap(6)
          .border_t_1()
          .border_color(t.border)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap(8)
              .child(
                h_flex()
                  .items_center()
                  .gap(6)
                  .child(
                    this.renderActionButton(
                      t,
                      "act-primary",
                      this.mode === "closed"
                        ? selected?.resumable
                          ? "元の場所で再開 ↵"
                          : "元の場所で開く ↵"
                        : "一致スペースで再開 ↵",
                      (cx) => this.restoreSelected("default", true, cx),
                      { primary: true, disabled: !selected || this.restoring },
                    ),
                  )
                  .child(
                    this.renderActionButton(
                      t,
                      "act-current-tab",
                      "今のスペース ⇧↵",
                      (cx) => this.restoreSelected("current-space-tab", true, cx),
                      { disabled: !selected || this.restoring },
                    ),
                  )
                  .child(
                    this.renderActionButton(
                      t,
                      "act-current-split",
                      "今のタブ分割 ⌥↵",
                      (cx) => this.restoreSelected("current-tab-split", true, cx),
                      { disabled: !selected || this.restoring },
                    ),
                  )
                  .when(Boolean(selected?.resumable), (el) =>
                    el.child(
                      this.renderActionButton(
                        t,
                        "act-fresh",
                        "新規起動",
                        (cx) => this.restoreSelected("default", false, cx),
                        { disabled: this.restoring },
                      ),
                    ),
                  ),
              )
              .when(this.mode === "closed" && Boolean(selected), (el) =>
                el.child(
                  this.renderActionButton(
                    t,
                    "act-dismiss",
                    "履歴から除外",
                    (cx) => this.dismissRow(selected, cx),
                    { danger: true, disabled: this.restoring },
                  ),
                ),
              ),
          )
          .child(
            div()
              .text_size(10.5)
              .text_color(t.dim)
              .child(
                "↑↓ 選択  ·  ↵ 復元  ·  ⇧↵ 現在のスペース  ·  ⌥↵ 現在のタブ分割  ·  ⇧Tab モード切替  ·  Esc 閉じる",
              ),
          ),
      );
  }
}
