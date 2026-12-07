# Annotator の呼び出し CLI（試作）

ローカル Git 差分または Markdown のレビューを依頼し、利用者が「統合渡す」を押すと、Annotator が証拠付きのレビュー結果 JSON を `result.json` へ直接書き出し、CLI が標準出力へ返します。Annotator はクリック時に依頼 ID、起動時のローカル Space、リポジトリ、選択画面、読込状態、対象ファイルを検証し、不一致・読込中・読込失敗・リモート Space は受け付けません。結果は利用者がレビューを明示的に返したことを示し、承認を意味しません。

## 起動経路と表示形式 (`--presentation`)

- `right` / `down`: 中継 Mod（`annotator-request-bridge`）を挟まず `herdr-app do pane.split` で `herdr-annotator` を直接開きます（中継ペインなし・全レイアウト対応）。
- `popup` / `panel`（既定） / `--enqueue`:
  1. `${HERDR_APP_HOME:-~/.config/herdr-app}/data/annotator-request-inbox/<id>.json`（ディレクトリ `0700`・ファイル `0600`）へ依頼を書き出し、常駐 Mod `board-tabs`（`herdr-app-board-tabs`）へ `board-tabs.annotator-req:<id>` を送ります。中継ペインは開きません。
  2. `board-tabs` がローカル Space を確認し、`popup` はオーバーレイ、`panel` は右パネル（`panel-body` の `annotator-panel` + `herdr-annotator.apply-request`）、`--enqueue` は画面を開かずに待ちキュー更新をバックグラウンド実行します。
  3. 常駐 `board-tabs` が未応答（別レイアウト等）の場合、明示指定の `panel` は未対応エラーを返して中継ペインを作らず終了します。既定の `panel` は `popup` に切り替え、`popup` と `--enqueue` は `annotator-request-bridge` にフォールバックし、起動通知（`ack.json`）または結果（`result.json`）を受け取った直後とエラー・タイムアウト時に CLI / `bridge` 双方が中継ペインを自動で `pane.close` します。inbox ファイルは起動確認後または終了時に必ず削除されます。

## 開発用の実行

ローカル Space を選択した状態で `node /path/to/annotator-request/request.mjs --cwd /path/to/repo --enqueue --file src/file.js` とすると、その追跡済みテキスト差分を待ちキューに追加します。追加の結果はレビュー完了や承認を意味しません。未追跡・バイナリ・大きな差分や Space 切替時は拒否します。

試験には Herdr App、Node.js、ローカル Git リポジトリが必要です。`herdr-app-annotator` を `mods/herdr-annotator`、`herdr-app-board-tabs` を `mods/board-tabs`、フォールバック用に `bridge` を `mods/annotator-request-bridge` に配置し、ローカル Space を選択します。このプログラムはインストールや設定変更をしません。

```sh
node /path/to/annotator-request/request.mjs --cwd /path/to/repo
node /path/to/annotator-request/request.mjs --cwd /path/to/repo --file docs/plan.md --presentation popup
node /path/to/annotator-request/request.mjs --cwd /path/to/repo --file docs/plan.md --presentation panel
node /path/to/annotator-request/request.mjs --cwd /path/to/repo --presentation right --timeout 1800
```

`--file` はリポジトリ内の Markdown、未指定なら差分を開きます。表示は `popup`、`panel`、`right`、`down`、タイムアウトは秒単位で 1〜86400 です。明示操作が成功すると CLI は bundle を含む `reviewed` JSON を標準出力に返します。中継処理が対象を検証できない場合は `rejected` を返し、CLI は標準エラーへ理由を出して非ゼロで終了します。Annotator 側で検証できず「統合渡す」を拒否した場合は画面に理由が表示され、対象を修正するか CLI のタイムアウトを待ちます。結果を返さず閉じた場合もタイムアウトし、承認扱いにはなりません。

一時ディレクトリは OS の一時領域に残るため利用後に不要な `annotator-review-*` を削除してください。`--enqueue` のキューは `herdr-annotator` と同一の `queuePath`・CAS・差分スナップショット契約を使用します。

Node テストと `herdr-app check` で直接起動・常駐 `board-tabs` 経由・フォールバック自動クローズ・直接結果書き出し・拒否処理を検証しています。実 Herdr App UI での描画と実エージェント送信は未検証です。
