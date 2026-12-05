# Agent Board（Herdr App Mod）

Herdr App の全 Agent を 1 つのボードに並べ、状態・見出し・進捗・最終返信をまとめて見るための Mod です。選んだ Agent で `Enter` を押すかカードをクリックすると、その Agent へフォーカスが移ってボードが閉じます。

Herdr TUI 版（`../herdr-agent-board`）と同じ見た目・同じ分類で、データは標準データの機械的な投影です。読み取り専用で、外に作用するのはフォーカス移動だけです。ネットワーク（`fetch` を含む）も LLM も使いません。

## 導入

1. `herdr-agent-board` をビルドします。Mod はこれを `exec` で呼びます。

   ```bash
   cd herdr-agent-board
   cargo build --release
   ```

2. この folder を Herdr App の mods に `agent-board` という名前で置きます（リンクで可）。

   ```bash
   ln -s "$PWD/herdr-app-agent-board" ~/.config/herdr-app/mods/agent-board
   herdr-app check ~/.config/herdr-app/mods/agent-board
   ```

Mod は `herdr-agent-board` を次の順に探し、最初に動いたものを使います。

1. `~/.config/herdr-app/mods/agent-board/../herdr-agent-board/target/release/herdr-agent-board`（このリポジトリのビルド。上のようにリンクしたとき）
2. `~/.local/bin/herdr-agent-board`
3. `PATH` の `herdr-agent-board`

`board_declare`（止まった理由の宣言）は TUI 版と同じ MCP サーバーを使います。herdr-core のターミナルでは `HC_TERMINAL_ID` から呼び出し元のセッションを求めます。

## 開き方

- コマンドパレットの **Agent Board**（`mod.json` の `palette`）
- `herdr-app do mod.open --name agent-board`（もう一度で閉じる）
- タブとして: `tab.new {mod: "agent-board", props: {select: "t3"}}`。`select` は最初に選ぶ Agent のアドレス（省略可）

dialog の大きさはウィンドウの 92%×88% です（`mod.json` の `overlay`）。

### キー割り当ての例

`~/.config/herdr-app/keys.json` の `global` に足します。

```json
{
  "global": {
    "cmd-shift-b": "mod.open:agent-board"
  }
}
```

keys.json は一度でも編集すると以後の既定の追加が自動では入らなくなります（Herdr App の仕様）。使っていないキーを選んでください。

## 画面と操作

ヘッダーに全 Agent のグループ別の比率（色の帯）と NEEDS YOU・STOPPED・WORKING の件数札、左にグループごとの 2 行カード、右に選んだ Agent の詳細を出します。カードは左の色線・状態アイコン・CL/CX 札・見出し・直近 10 分の活動・経過・トークン量、2 行目に宣言の理由か計画ゲージ（計画があるときだけ）、どちらも無ければ最終返信の冒頭を暗い色で 1 行（無ければ `—`）、作業中に 10 分以上動きがなければ `停滞 Nm` です。詳細は理由・使用量と活動 30 分・計画・ターン・Timeline・最終返信を枠で区切って並べます。計画の枠は計画があるときだけ出します。幅が 900px 未満なら一覧だけを出し、`Tab` で詳細に切り替えます。

| キー | 動作 |
|---|---|
| `↑` `↓` / `j` `k` | 選択を移動 |
| `Enter`・クリック | `agent.focus {terminal}` で移動してボードを閉じる |
| `Tab` / `→` | 詳細を開く（狭い画面） |
| `Esc` | 閉じる（狭い画面の詳細では一覧へ戻る） |
| `q` | 閉じる |
| `PgUp` `PgDn` / `J` `K` | 詳細を枠ごとに送る |
| `r` | 今すぐ再読込 |

一覧の並びは `setAgentOrder` で Herdr に渡すので、`agent.next`・`agent.prev` もボードの順になります。

## feed の仕組み

```
agents()（ライブ）─┐
                   ├─ アドレスで突き合わせ ─→ 画面
exec("herdr-agent-board", ["feed"]) ─┘
   └ hc ls/get → トランスクリプトと board.jsonl → 分類 → JSON
```

- 状態は `agents()` で受け、変化があればすぐ、それ以外は 2 秒ごとに `herdr-agent-board feed` を呼びます。ウィンドウが隠れているあいだは呼ばず、見えたら取り直します
- 分類は Rust 側（TUI 版と同じ規則）だけが行います。`agents()` の状態が feed より新しいあいだは、その Agent を状態のグループ（blocked なら NEEDS YOU）に仮に置き、次の feed で正します

### 分類

上から順に当てはめます（`herdr-agent-board/src/board.rs` の `classify`）。

| herdr-core の状態 | 宣言の kind | waiting_for | グループ |
|---|---|---|---|
| working | 任意 | 任意 | WORKING（宣言は stale と表示） |
| blocked / done / idle | limit・error | 任意 | STOPPED |
| blocked / done / idle | approval・question・input・review | you | NEEDS YOU |
| blocked / done / idle | 任意 | 他者 | WAITING ON OTHERS |
| blocked | なし | — | NEEDS YOU（理由は `—（宣言なし）`） |
| done / idle など | なし | — | DONE / IDLE など状態のグループ |

宣言のあとに新しいターンが始まった宣言は失効で、「なし」として扱います。
- `feed` は 1 回ごとのプロセスなので、読んだ位置と集計結果を `~/.local/state/herdr/plugins/agent-board/feed-cache/` に保存し、次の回は追記分だけを読みます。出力の形は [`../herdr-agent-board/docs/feed.md`](../herdr-agent-board/docs/feed.md)
- feed が失敗したら `agents()` だけで一覧を出し、詳細と右下に理由を出します

## 制限

- `agents()` に出る Agent（Herdr App のスペースにいるもの）だけを載せます。別マシンの Agent は feed が読まないので、状態だけの行になります
- Codex 0.170 は手元の設定では `update_plan` を持たず、計画が記録されないため「計画 —」になります。読み取る記録の形は `../herdr-agent-board/README.md` の計画の表を参照
- Herdr App はシンボリックリンク先の保存を検知しないことがあります。リンクで置いたときは、編集後にボードを開き直してください
