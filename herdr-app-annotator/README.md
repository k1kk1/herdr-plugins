# Herdr Annotator

Herdr App 上で Git の差分と Markdown を確認し、行や文章の範囲に注釈を付けて、まとめたレビューをエージェントへ渡す Mod です。Markdown は見出し・リスト・表・コードブロックなどをリッチ表示し、文字サイズを変更できます。差分は統合表示と左右比較を切り替えられます。

## 開き方

このフォルダを Herdr App の `mods/herdr-annotator` として配置してください。コマンドパレットから「Annotator (Popup)」または「Annotator: Split Right / Split Down」を選べます。コマンドから開く場合は次の通りです。

```sh
herdr-app do mod.open --name herdr-annotator
herdr-app do pane.split '{"direction":"right","mod":"herdr-annotator"}'
```

Markdown ファイルを開く場合は、絶対パスを指定します。

```sh
herdr-app do pane.split '{"direction":"right","mod":"herdr-annotator","props":{"file":"/path/to/document.md"}}'
```

上部の「コード差分」「Markdown」で表示を切り替えます。差分行や Markdown の選択箇所に注釈を付け、右側のレビュー画面で内容と送信先を確認します。レビューはコピーすることもできます。送信は明示的な確認後にのみ行い、確認待ちのエージェントに強制送信しません。送信前に記録を保存し、到達が不明な送信は再送前に確認を求めます。

注釈と表示設定は Herdr App のホーム配下 `data/herdr-annotator/` にリポジトリ単位で保存します。注釈の対象が更新された場合は、位置が変わっていないか確認してください。表示中のサンプルは操作確認用です。

## ショートカットの例

Herdr App の `keys.json` の `global` に、空いているキーを追加してください。既存の設定は自動では変更しません。

```json
{
  "global": {
    "cmd-shift-r": { "command": "mod.open", "args": { "name": "herdr-annotator" } },
    "cmd-shift-e": { "command": "pane.split", "args": { "direction": "right", "mod": "herdr-annotator" } }
  }
}
```

`keys.json` を編集すると Herdr の新しい既定キーは自動追加されなくなります。他の設定がある場合は `global` の中に追加し、キーの競合を確認してください。

## 確認

```sh
node --test tests/*.test.mjs
herdr-app check .
```

ローカル Git の差分を対象とします。実エージェントへの送信、リモートワークスペースでの全操作、狭い Pane でのすべてのキー操作は、この版ではまだ実機確認していません。


### 保存競合からの復帰

保存に失敗すると、未保存の編集を保護するため作業場所の切替を待ちます。注釈パネルの「編集内容をコピー」で現在の注釈・概要・送信台帳・表示設定を JSON としてコピーし、安全な場所に保存してください。保存済みデータと退避データの競合や破損がある場合は、両方の元データを保全してから修復します。「保存済みを再読込」は、直前にコピーした内容と現在の編集・クリップボードが一致するときに限り、保存済みの内容へ切り替えます。読み込み中に編集した場合や保存データに警告がある場合は切り替えず、再度コピー・修復を求めます。クリップボードへのコピーは永続保存ではありません。
