import { View, div } from 'gpui-kit';
import { props, shared, setShared, openOverlay, run, writeTextFile, readTextFile, appHome, exec, checking, focused, spaces } from 'herdr';
import { validateRequest, requireLocalSpace, sharedKey, resultEnvelope, annotatorProps } from './protocol.js';
import { enqueue } from './queue.js';

export default class AnnotatorRequestBridge extends View {
  init(initial, cx) {
    this.error = null; this.done = false; this.writing = false;
    try { this.request = validateRequest({ ...(props() ?? {}), ...(initial ?? {}) }); }
    catch (error) { this.error = String(error?.message ?? error); return; }
    if (checking()) return;
    const reject = (error, cx) => {
      if (this.done || this.writing) return;
      this.error = String(error?.message ?? error);
      this.writing = true;
      cx.spawn(async (cx) => {
        try {
          await writeTextFile(this.request.resultPath, JSON.stringify({ version: 1, requestId: this.request.id, outcome: 'rejected', error: this.error }), null);
        } catch (e) { this.error += ` (結果保存失敗: ${String(e?.message ?? e)})`; }
        this.writing = false; this.done = true; cx.notify();
      });
    };
    cx.timer.after(100, () => {
      try {
        this.spaceId = requireLocalSpace(focused(), spaces());
        const r = this.request;
        if (r.action === 'enqueue') {
          this.writing = true;
          cx.spawn(async cx => {
            try {
              const valid = () => { try { return requireLocalSpace(focused(), spaces()) === this.spaceId; } catch { return false; } };
              const result = await enqueue({root:r.repoRoot,file:r.queueFile,exec,read:readTextFile,write:writeTextFile,home:appHome(),valid});
              await writeTextFile(r.resultPath, JSON.stringify({version:1,requestId:r.id,outcome:'queued',...result}), null);
              this.done = true;
            } catch (e) { this.writing = false; reject(e, cx); return; }
            this.writing = false; cx.notify();
          });
          return;
        }
        const reviewProps = annotatorProps(r);
        if (r.presentation === 'popup') openOverlay({ mod: 'herdr-annotator', kind: 'dialog', width: 0.92, height: 0.9, props: reviewProps });
        else run('pane.split', { direction: r.presentation, mod: 'herdr-annotator', props: reviewProps });
      } catch (e) { reject(e, cx); }
    });
    cx.timer.every(500, (cx) => {
      if (this.done || this.writing || this.error) return;
      try {
        if (requireLocalSpace(focused(), spaces()) !== this.spaceId) throw Error('Space が変更されたため依頼を中止しました');
      } catch (e) { reject(e, cx); return; }
      const payload = shared(sharedKey(this.request.id));
      if (payload == null) return;
      let envelope;
      try {
        envelope = resultEnvelope(this.request, payload);
        if (payload.reviewEvidence.spaceId !== this.spaceId) throw Error('レビュー時の Space が一致しません');
      } catch (e) { setShared(sharedKey(this.request.id), null); reject(e, cx); return; }
      this.writing = true;
      cx.spawn(async (cx) => {
        try {
          await writeTextFile(this.request.resultPath, JSON.stringify(envelope), null);
          setShared(sharedKey(this.request.id), null);
          this.done = true;
        } catch (e) { this.error = `結果の保存に失敗しました: ${String(e?.message ?? e)}`; }
        this.writing = false; cx.notify();
      });
    });
  }
  render() {
    return div().p(12).child(this.error ? `レビュー依頼エラー: ${this.error}` : this.done ? '依頼を終了しました。' : 'Annotator でレビューし、「統合渡す」を押してください。');
  }
}
