# Annotator の呼び出し CLI（試作）

ローカル Git 差分または Markdown のレビューを依頼し、利用者が「統合渡す」を押すと、CLI はレビュー結果を JSON で返します。Annotator がクリック時に依頼 ID、現在のローカル Space、リポジトリ、選択画面、読込状態と対象ファイルを確認し、結果へ証拠を付けます。中継 Mod と CLI は証拠と依頼の一致を検査し、不一致や旧形式は拒否します。

Herdr の `on: null` は現在の Space のマシンにフォールバックするため、中継 Mod は起動時と待機中にもローカル Space を確認します。Annotator 側は実際の読込に使ったコンテキストとクリック時の Space を照合します。読込中・読込失敗・他ファイルの選択・リモート Space は受け付けません。結果は利用者がレビューを明示的に返したことを示し、承認を意味しません。

## 開発用の実行

ローカル Space を選択した状態で `node /path/to/annotator-request/request.mjs --cwd /path/to/repo --enqueue --file src/file.js` とすると、その追跡済みテキスト差分を待ちキューに追加します。追加の結果はレビュー完了や承認を意味しません。未追跡・バイナリ・大きな差分や Space 切替時は拒否します。

試験には Herdr App、Node.js、ローカル Git リポジトリが必要です。`herdr-app-annotator` を `mods/herdr-annotator`、`bridge` を `mods/annotator-request-bridge` に配置し、ローカル Space を選択します。このプログラムはインストールや設定変更をしません。

```sh
node /path/to/annotator-request/request.mjs --cwd /path/to/repo
node /path/to/annotator-request/request.mjs --cwd /path/to/repo --file docs/plan.md --presentation popup
node /path/to/annotator-request/request.mjs --cwd /path/to/repo --presentation right --timeout 1800
```

`--file` はリポジトリ内の Markdown、未指定なら差分を開きます。表示は `popup`、`right`、`down`、タイムアウトは秒単位で 1〜86400 です。中継 Pane は自動的に閉じません。明示操作が成功すると CLI は bundle を含む `reviewed` JSON を標準出力に返します。中継 Mod が対象を検証できない場合は `rejected` を返し、CLI は標準エラーへ理由を出して非ゼロで終了します。Annotator 側で検証できずボタン操作を拒否した場合は画面に理由が表示され、対象を修正するか CLI のタイムアウトを待ちます。書込に失敗すると CLI はタイムアウトします。結果を返さず閉じた場合もタイムアウトし、承認扱いにはなりません。

一時ディレクトリは OS の一時領域に残るため利用後に不要な `annotator-review-*` を削除してください。Mod 間共有値は全 Mod が読め、ランダムなキーは認証境界ではありません。Herdr の `setShared(key, null)` はキーを削除せず、共有状態に null が残ります。

Crit は[公式 Codex 連携手順](https://github.com/tomasz-tomczyk/crit/blob/main/integrations/codex/skills/crit/SKILL.md)では CLI がレビュー完了まで待ち、終了後に出力を読みます。この試作は Herdr の `pane.split`、`openOverlay`、共有値、ファイル保存を使い、Herdr 独自のレビュー完了イベントは仮定しません。

Node テストと `herdr-app check` で正常返却と拒否処理を検証しています。以前の試作では Herdr 0.1.20 で合成データを共有値から CLI に渡せましたが、この契約追加後の実 UI と実エージェント送信は未検証です。MCP から Herdr Mod を直接起動する API は確認できていません。
