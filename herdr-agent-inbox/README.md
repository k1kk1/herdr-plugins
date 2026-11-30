# Agent Inbox で配置を保ったまま Agent を確認する

初回は、全 Workspace から Herdr が作業中と判定した Agent の端末画面だけをポップアップ内に並べます。1秒間隔で更新し、表示枠に収まらない場合は上下キーで前後のページに移動できます。ポップアップは幅・高さともに90%です。画面サイズに応じて同時表示数が変わり、各枠はポップアップ内の空き幅と高さを使います。各枠には元の画面の末尾から、枠の高さに収まる行数を表示します。同じ状態では直近に状態が変わった Agent が先に並びます。

- Command Palette から **Agent Inbox** を開きます。**Agent Questions** を選ぶと、最初から質問候補を表示します。
- `f` で表示設定を開き、作業中・応答待ち・完了・待機中を `Space` または `Enter` で切り替えます。`Esc` で一覧に戻ります。選択は切り替えるたびに保存されます。
- `Tab` で分割表示と質問候補を切り替えます。質問候補は `r` で取得し直します。質問候補は表示設定に関係なく応答待ちを対象にします。
- `Enter` で元の Pane にフォーカスし、`Esc` で閉じます。

質問候補は、Herdr が応答待ちと判定した Pane の表示範囲から、疑問符で終わる直近の1行を拾います。折り返された文の前半や、疑問符を含まない確認文は取りこぼす場合があります。候補を取得できないときも、元の Pane を開けます。

## インストール後に prefix+u で開く

このディレクトリで `cargo build --release` と `herdr plugin link "$PWD"` を実行します。キーで開く場合は Herdr の設定に追加して `herdr server reload-config` を実行します。

```toml
[[keys.command]]
key = "prefix+u"
type = "popup"
command = "exec \"$HOME/src/herdr-plugins/herdr-agent-inbox/target/release/herdr-agent-inbox\" ui"
description = "Agent Inbox を開く"
width = "90%"
height = "90%"
```
