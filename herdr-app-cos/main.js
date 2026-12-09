// COS dialog for Herdr App: open or make a COS project (space + orchestrator
// tab) or task (tab + lead). Every operation runs bin/herdr-cos; this view only
// collects the names and shows the outcome.

import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { appHome, checking, closeOverlay, exec, focused, home, notify, props, spaces, theme } from "herdr";
import {
  MOD_NAME,
  OPERATIONS,
  buildCliArgs,
  fieldsFor,
  guessProjectSlug,
  runCli,
  successNotice,
} from "./mod-logic.js";

const LAST_OP_KEY = "herdr-cos.lastOp";
const FIELD_ORDER = ["name", "project", "title"];

export default class CosDialog extends View {
  init(_initial, cx) {
    this.handle = cx.focus_handle();
    this.busy = false;
    this.error = null;
    this.opIndex = 0;
    this.inputs = {
      name: InputState.new({ placeholder: "" }),
      project: InputState.new({ placeholder: "" }),
      title: InputState.new({ placeholder: "" }),
    };
    for (const key of FIELD_ORDER) {
      this.inputs[key].on("submit", (_e, cx) => this.submit(cx));
      this.inputs[key].on("change", (_e, cx) => {
        if (this.error) {
          this.error = null;
          cx.notify();
        }
      });
    }

    // The shown space's project, if it is a COS project folder.
    const f = focused();
    const space = (spaces() ?? []).find((s) => s.id === f?.space) ?? null;
    const slug = guessProjectSlug(space?.folder) ?? guessProjectSlug(f?.cwd);
    if (slug) this.inputs.project.set_value(slug);

    if (checking()) return;
    try {
      const last = localStorage.getItem(LAST_OP_KEY);
      const i = OPERATIONS.findIndex((o) => o.id === last);
      if (i >= 0) this.opIndex = i;
    } catch {}
    this.focusField("name");
    cx.timer.after(200, () => {
      if (!checking()) this.focusField("name");
    });
  }

  op() {
    return OPERATIONS[this.opIndex];
  }

  visibleFields() {
    const labels = fieldsFor(this.op().id);
    return FIELD_ORDER.filter((k) => labels[k]);
  }

  focusField(key) {
    this.focusedField = key;
    this.inputs[key]?.focus();
  }

  selectOp(index, cx) {
    this.opIndex = (index + OPERATIONS.length) % OPERATIONS.length;
    this.error = null;
    if (!this.visibleFields().includes(this.focusedField)) this.focusField("name");
    cx.notify();
  }

  close() {
    const id = props()?.overlay;
    if (id && !checking()) closeOverlay(id);
  }

  submit(cx) {
    if (checking() || this.busy) return;
    const op = this.op();
    const built = buildCliArgs(op.id, {
      name: this.inputs.name.value(),
      project: this.inputs.project.value(),
      title: this.inputs.title.value(),
    });
    if (!built.ok) {
      this.error = built.error;
      cx.notify();
      return;
    }
    try {
      localStorage.setItem(LAST_OP_KEY, op.id);
    } catch {}
    this.busy = true;
    this.error = null;
    cx.notify();

    const binPath = `${appHome().replace(/\/+$/, "")}/mods/${MOD_NAME}/bin/herdr-cos`;
    cx.spawn(async (cx) => {
      const res = await runCli({ exec, homeDir: home(), binPath, args: built.args });
      this.busy = false;
      if (res.ok) {
        const n = successNotice(res.result);
        try {
          notify({ title: n.title, body: n.body, level: "success", timeout: 4000 });
        } catch {}
        this.close();
        return;
      }
      this.error = res.error;
      cx.notify();
    });
  }

  render(_cx) {
    const t = theme();
    const op = this.op();
    const labels = fieldsFor(op.id);
    const stop = (_e, cx) => cx.stop_propagation();

    const field = (key) =>
      v_flex()
        .gap(3)
        .child(div().text_size(11).text_color(t.muted).child(labels[key]))
        .child(
          h_flex()
            .h(30)
            .px(8)
            .items_center()
            .rounded(6)
            .border_1()
            .border_color(this.focusedField === key ? t.accent : t.input)
            .bg(t.background)
            .on_mouse_down("left", (_e, cx) => {
              this.focusField(key);
              cx.notify();
            })
            .child(Input.new(this.inputs[key]).flex_1().h_full().text_size(12.5).text_color(t.foreground)),
        );

    return v_flex()
      .id("herdr-cos-dialog")
      .track_focus(this.handle)
      .size_full()
      .min_w(0)
      .min_h(0)
      .p(12)
      .gap(10)
      .bg(t.popover)
      .overflow_hidden()
      .on_key_down((e, cx) => {
        const k = String(e.key ?? "").toLowerCase();
        if (k === "escape") {
          this.close();
        } else if (k === "up") {
          this.selectOp(this.opIndex - 1, cx);
        } else if (k === "down") {
          this.selectOp(this.opIndex + 1, cx);
        } else if (k === "tab") {
          const fields = this.visibleFields();
          const i = fields.indexOf(this.focusedField);
          const step = e.modifiers?.shift ? -1 : 1;
          this.focusField(fields[(i + step + fields.length) % fields.length]);
          cx.notify();
        } else {
          return;
        }
        cx.stop_propagation();
      })
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .pb(6)
          .border_b_1()
          .border_color(t.border)
          .child(div().text_size(13).font_semibold().text_color(t.foreground).child("COS"))
          .child(
            div()
              .id("herdr-cos-close")
              .px(5)
              .py(1)
              .rounded(4)
              .text_size(10.5)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click(() => this.close())
              .child("Esc"),
          ),
      )
      .child(
        v_flex()
          .gap(2)
          .children(
            OPERATIONS.map((o, i) => {
              const selected = i === this.opIndex;
              return h_flex()
                .id(`herdr-cos-op-${o.id}`)
                .h(28)
                .px(9)
                .gap(8)
                .rounded(6)
                .items_center()
                .justify_between()
                .cursor_pointer()
                .when(selected, (el) => el.bg(t.selected))
                .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => this.selectOp(i, cx))
                .child(div().text_size(12.5).font_medium().text_color(t.foreground).child(o.label))
                .child(
                  div()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .child(`herdr-cos ${o.group} ${o.verb}`),
                );
            }),
          ),
      )
      .children(this.visibleFields().map((k) => field(k)))
      .when(Boolean(this.error), (el) =>
        el.child(
          div()
            .px(8)
            .py(6)
            .rounded(6)
            .bg(t.raised)
            .border_1()
            .border_color(t.border)
            .text_size(11.5)
            .text_color(t.foreground)
            .child(this.error ?? ""),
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
          .child(this.busy ? "実行中…" : "↑↓ 操作 · Tab 欄の移動 · Enter 実行")
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .child(svg("mods/workspace-chrome/folder.svg").size(11).text_color(t.dim))
              .child("Esc 閉じる"),
          ),
      );
  }
}
