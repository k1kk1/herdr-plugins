import { View, div } from 'gpui-kit';
import { props, openOverlay, run, writeTextFile, readTextFile, appHome, exec, checking, focused, spaces, panes, theme } from 'herdr';
import { validateRequest, requireLocalSpace, annotatorProps } from './protocol.js';
import { enqueue } from './queue.js';

const BRIDGE_MOD = 'annotator-request-bridge';

export function findOwnBridgePaneId(panesList) {
  const list = Array.isArray(panesList) ? panesList : [];
  const matches = list.filter(p => p && p.mod === BRIDGE_MOD && !p.terminal);
  return matches.length === 1 ? matches[0].pane : null;
}

export default class AnnotatorRequestBridge extends View {
  init(initial, cx) {
    this.error = null;
    this.done = false;
    this.writing = false;
    this.closed = false;
    this.ownPaneId = null;
    try { this.request = validateRequest({ ...(props() ?? {}), ...(initial ?? {}) }); }
    catch (error) { this.error = String(error?.message ?? error); return; }
    if (checking()) return;

    const closeSelf = () => {
      if (this.closed) return;
      const pane = this.ownPaneId;
      if (!pane) return;
      this.closed = true;
      try { run('pane.close', { pane }); } catch {}
    };

    const writeAck = async (mode) => {
      const ackTarget = this.request.bridgeAckPath ?? this.request.ackPath;
      if (!ackTarget) return;
      await writeTextFile(ackTarget, JSON.stringify({ version: 1, requestId: this.request.id, outcome: 'launched', mode }), null);
    };

    const reject = (error, cx) => {
      if (this.done || this.writing) return;
      this.error = String(error?.message ?? error);
      this.writing = true;
      cx.spawn(async (cx) => {
        try {
          await writeTextFile(this.request.resultPath, JSON.stringify({ version: 1, requestId: this.request.id, outcome: 'rejected', error: this.error }), null);
        } catch (e) { this.error += ` (結果保存失敗: ${String(e?.message ?? e)})`; }
        this.writing = false;
        this.done = true;
        cx.notify();
        closeSelf();
      });
    };

    cx.timer.after(50, () => {
      try {
        this.ownPaneId = findOwnBridgePaneId(panes());
        this.spaceId = requireLocalSpace(focused(), spaces());
        const r = this.request;
        if (r.action === 'enqueue') {
          this.writing = true;
          cx.spawn(async (cx) => {
            try {
              const valid = () => { try { return requireLocalSpace(focused(), spaces()) === this.spaceId; } catch { return false; } };
              const result = await enqueue({ root: r.repoRoot, file: r.queueFile, exec, read: readTextFile, write: writeTextFile, home: appHome(), valid });
              await writeTextFile(r.resultPath, JSON.stringify({ version: 1, requestId: r.id, outcome: 'queued', ...result }), null);
              this.done = true;
              this.writing = false;
              cx.notify();
              closeSelf();
            } catch (e) {
              this.writing = false;
              reject(e, cx);
            }
          });
          return;
        }
        if (r.presentation === 'panel') {
          reject(Error('右パネル起動はこのレイアウトでは利用できません'), cx);
          return;
        }
        const reviewProps = annotatorProps(r, { handoffSpaceId: this.spaceId });
        if (r.presentation === 'popup') {
          openOverlay({ mod: 'herdr-annotator', kind: 'dialog', width: 0.92, height: 0.9, props: reviewProps });
        } else {
          run('pane.split', { direction: r.presentation, mod: 'herdr-annotator', props: reviewProps });
        }
        this.writing = true;
        cx.spawn(async (cx) => {
          try {
            await writeAck(r.presentation);
          } catch (e) {
            this.error = `起動通知の保存に失敗しました: ${String(e?.message ?? e)}`;
          }
          this.writing = false;
          this.done = true;
          cx.notify();
          closeSelf();
        });
      } catch (e) { reject(e, cx); }
    });
  }

  render() {
    const t = theme();
    return div()
      .size_full()
      .p(12)
      .bg(t.background)
      .text_color(this.error ? (t.ansi1 ?? t.foreground) : (t.muted ?? t.foreground))
      .text_size(12)
      .child(this.error ? `レビュー依頼エラー: ${this.error}` : this.done ? '依頼を起動しました。' : 'Annotator を起動しています…');
  }
}
