import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  checking,
  closeOverlay,
  exec,
  focused,
  home,
  notify,
  panes,
  props,
  spaces,
  theme,
  window,
} from "herdr";
import {
  openInVsCode,
  resolveGitRoot,
  resolveOpenContext,
  revealInFinder,
  shortenPath,
  validateLocalPath,
} from "./open-logic.js";

const PREFER_GIT_ROOT_KEY = "herdr-open.preferGitRoot";

const ACTIONS = [
  {
    index: 0,
    key: "e",
    label: "VS Code で開く",
    icon: "mods/workspace-chrome/square-pen.svg",
  },
  {
    index: 1,
    key: "f",
    label: "Finder で表示",
    icon: "mods/workspace-chrome/folder.svg",
  },
  {
    index: 2,
    key: "c",
    label: "パスをコピー",
    icon: "mods/workspace-chrome/files.svg",
  },
];

function normalizeSlash(path) {
  return typeof path === "string" && path.length > 1
    ? path.replace(/\/+$/, "")
    : path;
}

export default class OpenExternal extends View {
  init(_initial, cx) {
    this.handle = cx.focus_handle();
    this.busy = false;
    this.gitRoot = null;
    this.preferGitRoot = false;
    this.homeDir = "";
    this.platform = window()?.platform ?? "macos";
    this.context = resolveOpenContext({
      spaces: spaces(),
      panes: panes(),
      focused: focused(),
      props: props(),
    });
    this.selectedIndex = this.context.isRemote ? 2 : 0;

    if (checking()) return;

    try {
      this.preferGitRoot = localStorage.getItem(PREFER_GIT_ROOT_KEY) === "true";
    } catch {}
    try {
      this.homeDir = home() ?? "";
    } catch {}

    this.handle.focus();

    if (!this.context.isRemote && !this.context.isFileTarget && this.context.cwd) {
      const cwd = this.context.cwd;
      cx.spawn(async (cx) => {
        const root = await resolveGitRoot(cwd, exec);
        if (root && normalizeSlash(root) !== normalizeSlash(cwd)) {
          this.gitRoot = root;
          cx.notify();
        }
      });
    }
  }

  hasGitRootToggle() {
    return Boolean(
      !this.context.isRemote &&
        !this.context.isFileTarget &&
        this.gitRoot &&
        normalizeSlash(this.gitRoot) !== normalizeSlash(this.context.cwd),
    );
  }

  activeTarget() {
    if (this.context.isFileTarget) {
      return {
        path: this.context.file,
        isFile: true,
        line: this.context.line,
      };
    }
    if (this.hasGitRootToggle() && this.preferGitRoot) {
      return { path: this.gitRoot, isFile: false, line: null };
    }
    return { path: this.context.cwd, isFile: false, line: null };
  }

  safeNotify(payload) {
    if (checking()) return;
    try {
      notify(payload);
    } catch {}
  }

  closeSelf() {
    if (checking()) return;
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  toggleGitRoot(cx, explicitValue = null) {
    if (!this.hasGitRootToggle()) return;
    const next =
      typeof explicitValue === "boolean" ? explicitValue : !this.preferGitRoot;
    if (next === this.preferGitRoot) return;
    this.preferGitRoot = next;
    if (!checking()) {
      try {
        localStorage.setItem(PREFER_GIT_ROOT_KEY, next ? "true" : "false");
      } catch {}
    }
    cx.notify();
  }

  isRowEnabled(index) {
    const target = this.activeTarget();
    if (this.busy || !target.path) return false;
    if (index === 2) return true;
    return !this.context.isRemote;
  }

  moveSelection(delta) {
    for (let step = 1; step <= ACTIONS.length; step++) {
      const next =
        (this.selectedIndex + delta * step + ACTIONS.length * 2) % ACTIONS.length;
      if (this.isRowEnabled(next)) {
        this.selectedIndex = next;
        return;
      }
    }
  }

  runAction(index, cx) {
    if (checking() || this.busy) return;
    const target = this.activeTarget();
    if (!target.path) {
      this.safeNotify({
        title: "パスを取得できません",
        body: "開く対象のパスが見つかりません",
        level: "error",
      });
      return;
    }

    if ((index === 0 || index === 1) && this.context.isRemote) {
      return;
    }

    if (index === 2) {
      try {
        cx.write_to_clipboard(target.path);
        this.safeNotify({
          title: "パスをコピーしました",
          body: shortenPath(target.path, this.homeDir),
          level: "success",
          timeout: 2500,
        });
        this.closeSelf();
      } catch (err) {
        this.safeNotify({
          title: "パスをコピーできませんでした",
          body: String(err?.message ?? err),
          level: "error",
        });
      }
      return;
    }

    const valid = validateLocalPath(target.path);
    if (!valid.ok) {
      this.safeNotify({
        title: "無効なパスです",
        body: valid.error,
        level: "error",
      });
      return;
    }

    this.busy = true;
    cx.notify();

    cx.spawn(async (cx) => {
      const res =
        index === 0
          ? await openInVsCode({
              targetPath: valid.path,
              line: target.line,
              isFile: target.isFile,
              execFn: exec,
              platform: this.platform,
            })
          : await revealInFinder({
              targetPath: valid.path,
              isFile: target.isFile,
              execFn: exec,
              platform: this.platform,
            });

      if (res.ok) {
        this.closeSelf();
        return;
      }

      this.busy = false;
      this.safeNotify({
        title:
          index === 0
            ? "VS Code で開けませんでした"
            : "Finder で表示できませんでした",
        body: res.error,
        level: "error",
      });
      cx.notify();
    });
  }

  render(_cx) {
    const t = theme();
    const target = this.activeTarget();
    const hasToggle = this.hasGitRootToggle();
    const headerLabel =
      this.context.spaceName ||
      (this.context.isFileTarget ? "ファイル" : "作業フォルダ");
    const headerIcon = this.context.isFileTarget
      ? "mods/workspace-chrome/file-text.svg"
      : "mods/workspace-chrome/folder.svg";
    const displayPathBase = target.path
      ? shortenPath(target.path, this.homeDir)
      : "パス未取得";
    const displayPath =
      target.path && target.isFile && target.line
        ? `${displayPathBase}:${target.line}`
        : displayPathBase;

    const stop = (_e, cx) => cx.stop_propagation();

    const togglePill = (id, label, active, onSelect) =>
      h_flex()
        .id(id)
        .h(22)
        .px(8)
        .items_center()
        .rounded(5)
        .text_size(11)
        .cursor_pointer()
        .when(active, (el) =>
          el.bg(t.selected).text_color(t.foreground).font_medium(),
        )
        .when(!active, (el) =>
          el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)),
        )
        .on_mouse_down("left", stop)
        .on_click(onSelect)
        .child(label);

    return v_flex()
      .id("herdr-open-popup")
      .track_focus(this.handle)
      .size_full()
      .min_w(0)
      .min_h(0)
      .p(10)
      .gap(6)
      .bg(t.popover)
      .overflow_hidden()
      .on_key_down((e, cx) => {
        if (e.modifiers?.platform || e.modifiers?.control || e.modifiers?.alt) {
          return;
        }
        const key = String(e.key ?? "").toLowerCase();
        if (key === "escape") {
          this.closeSelf();
        } else if (key === "down") {
          this.moveSelection(1);
          cx.notify();
        } else if (key === "up") {
          this.moveSelection(-1);
          cx.notify();
        } else if (key === "enter") {
          this.runAction(this.selectedIndex, cx);
        } else if (key === "g") {
          this.toggleGitRoot(cx);
        } else if (key === "e") {
          if (this.isRowEnabled(0)) this.selectedIndex = 0;
          this.runAction(0, cx);
        } else if (key === "f") {
          if (this.isRowEnabled(1)) this.selectedIndex = 1;
          this.runAction(1, cx);
        } else if (key === "c") {
          if (this.isRowEnabled(2)) this.selectedIndex = 2;
          this.runAction(2, cx);
        } else {
          return;
        }
        cx.stop_propagation();
      })
      .child(
        v_flex()
          .gap(3)
          .pb(6)
          .border_b_1()
          .border_color(t.border)
          .child(
            h_flex()
              .items_center()
              .justify_between()
              .gap(6)
              .child(
                h_flex()
                  .flex_1()
                  .min_w(0)
                  .items_center()
                  .gap(6)
                  .child(svg(headerIcon).size(13).flex_none().text_color(t.accent))
                  .child(
                    div()
                      .min_w(0)
                      .truncate()
                      .text_size(12.5)
                      .font_semibold()
                      .text_color(t.foreground)
                      .child(headerLabel),
                  ),
              )
              .child(
                div()
                  .id("open-esc-close")
                  .px(5)
                  .py(1)
                  .rounded(4)
                  .text_size(10.5)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_mouse_down("left", stop)
                  .on_click(() => this.closeSelf())
                  .child("Esc"),
              ),
          )
          .child(
            div()
              .w_full()
              .min_w(0)
              .truncate()
              .text_size(11.5)
              .text_color(target.path ? t.muted : t.dim)
              .when(Boolean(target.path), (el) => el.tooltip(target.path))
              .child(displayPath),
          ),
      )
      .when(hasToggle, (el) =>
        el.child(
          h_flex()
            .items_center()
            .justify_between()
            .gap(6)
            .px(4)
            .py(3)
            .rounded(6)
            .bg(t.raised)
            .child(
              h_flex()
                .items_center()
                .gap(4)
                .child(
                  svg("mods/workspace-chrome/git-branch.svg")
                    .size(12)
                    .flex_none()
                    .text_color(t.muted),
                )
                .child(
                  togglePill(
                    "toggle-cwd",
                    "現在フォルダ",
                    !this.preferGitRoot,
                    (_e, cx) => this.toggleGitRoot(cx, false),
                  ),
                )
                .child(
                  togglePill(
                    "toggle-git-root",
                    "Git ルート",
                    this.preferGitRoot,
                    (_e, cx) => this.toggleGitRoot(cx, true),
                  ),
                ),
            )
            .child(
              div()
                .px(5)
                .py(1)
                .rounded(4)
                .bg(t.popover)
                .text_size(10.5)
                .text_color(t.dim)
                .child("g"),
            ),
        ),
      )
      .when(this.context.isRemote, (el) =>
        el.child(
          h_flex()
            .items_center()
            .gap(7)
            .px(8)
            .py(5)
            .rounded(6)
            .bg(t.raised)
            .border_1()
            .border_color(t.border)
            .child(
              svg("mods/workspace-chrome/server.svg")
                .size(13)
                .flex_none()
                .text_color(t.muted),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .text_size(11)
                .text_color(t.muted)
                .child(
                  "リモート Space ではローカルの VS Code / Finder を開けません（パスコピーのみ利用可）",
                ),
            ),
        ),
      )
      .child(
        v_flex()
          .gap(2)
          .children(
            ACTIONS.map((action) => {
              const enabled = this.isRowEnabled(action.index);
              const selected = enabled && this.selectedIndex === action.index;
              return h_flex()
                .id(`open-action-${action.key}`)
                .h(31)
                .px(9)
                .gap(8)
                .rounded(7)
                .items_center()
                .justify_between()
                .when(selected, (el) => el.bg(t.selected))
                .when(enabled, (el) =>
                  el.cursor_pointer().hover((s) => s.bg(t.hover)),
                )
                .when(!enabled, (el) => el.opacity(0.45).cursor_not_allowed())
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  if (!enabled) return;
                  this.selectedIndex = action.index;
                  this.runAction(action.index, cx);
                })
                .child(
                  h_flex()
                    .flex_1()
                    .min_w(0)
                    .items_center()
                    .gap(8)
                    .child(
                      svg(action.icon)
                        .size(14)
                        .flex_none()
                        .text_color(selected ? t.foreground : t.muted),
                    )
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(12.5)
                        .font_medium()
                        .text_color(t.foreground)
                        .child(action.label),
                    ),
                )
                .child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .bg(t.raised)
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(action.key),
                );
            }),
          ),
      )
      .child(div().flex_1())
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .pt(4)
          .border_t_1()
          .border_color(t.border)
          .text_size(10.5)
          .text_color(t.dim)
          .child("↑↓ 選択 · Enter 実行")
          .child("Esc 閉じる"),
      );
  }
}
