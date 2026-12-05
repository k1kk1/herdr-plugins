# Herdr Agent Board

全ペインの Agent を1つのボードに並べ、状態・見出し・進捗・最終返信をまとめて見られるようにします。
選んだ行で `Enter` を押すと、そのペインへフォーカスが移ります。離席から戻ったときに、ペインを1つずつ開かずに「誰が自分を待っているか」が分かります。

表示はすべて標準データの機械的な投影です。

- Herdr のペイン状態（`session.snapshot`）
- Claude Code のトランスクリプト（`~/.claude/projects/<project>/<session>.jsonl`）
- Codex の rollout（`~/.codex/sessions/**/rollout-*.jsonl`）と `~/.codex/session_index.jsonl`

独自のデータは1種類だけです。止まった理由の**宣言イベント**を `board.jsonl` に追記します。
読み取り専用で、外に作用するのはペインへのフォーカス移動だけです。ネットワークにはつながず、LLM も呼びません。

## ボード

```
◆ Agent Board  7 panes  ████████████████████   NEEDS YOU 1    STOPPED 1    WORKING 2
NEEDS YOU 1 ───────────────────────────────────────────────────────
│ ● CL ADE Orca スマホ接続エラー          ▁▁▁▁▁▁▁▁▁▁    12m   39.3k
│    approval · you · 実機での読み取り可否を判断 · 5m
WORKING 2 ─────────────────────────────────────────────────────────
│ ◐ CX 再開して次のAIDDを進める           █▁█▁▁█▁▁██     3m    1.2M
│    ██████░░░░░░░░░░ 40%
│ ◐ CL Agent Board 照合                   ▁▁▁▁▁▁▁▁▁▁     8m  210.0k
│    stale: question · 方針の確認                          停滞 12m
DONE 1 ────────────────────────────────────────────────────────────
│ ✓ CL README 更新                        █▁█▁▁█▁▁██     2h   88.0k
│    README の表を更新しました。
 ↑↓ move  Tab detail  Enter focus  r refresh  q close       ● events
```

ヘッダーの帯は全ペインのグループ別の比率、件数札は NEEDS YOU・STOPPED・WORKING の件数です。グループごとの各カードは2行で、1行目に状態・種別（CL は Claude、CX は Codex）・見出し・直近10分の活動・経過時間・トークン量、2行目に宣言の理由、または計画の進捗（ゲージと %）を表示します。どちらもなければ最終返信の冒頭を暗い色で1行出し、それも無ければ `—` を表示します。古い宣言は `stale` と表示します。選択中のカードは背景色と明るい縦線で示します。

活動はトランスクリプトから読んだツール実行と返信を1分単位で数えます。作業中に最後のイベントから10分以上経過した場合は `停滞 Nm` と表示します。イベントの時刻が不明な場合は停滞と判定しません。フッターには操作キーと更新方法（`● events` または `polling`）を表示します。

画面幅が 110 桁以上なら右に詳細を、狭ければ `Tab` で詳細に切り替えます。詳細は罫線で区切り、宣言・使用量・直近 30 分の活動・計画・ターン・Timeline・最終返信を表示します。

```
● CL ADE Orca スマホ接続エラー
NEEDS YOU · idle · COS/1 · w:p0 · 12m
╭─ 理由 ──────────────────────────────────────╮
│  approval  → you  5m 前から                 │
│ 実機での読み取り可否を判断                  │
╰─────────────────────────────────────────────╯
╭─ 使用量 ────────────────────────────────────╮
│ ██████████████████████████████              │
│ 合計 39.3k                                  │
│ ■ in 28.0k  ■ out 4.9k                      │
│ ■ cache read 630.3k                         │
│ ■ cache write 34.3k                         │
╰─────────────────────────────────────────────╯
╭─ 活動 30 分 ────────────────────────────────╮
│ ▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁█▁▁▁▁▁▁▁▁▁▁               │
│ 30m前                       今              │
│ 1 分ごとのツール実行・返信の数              │
╰─────────────────────────────────────────────╯
```

有効な NEEDS YOU の宣言は理由の枠を黄色にし、stale・失効した宣言は注記とともに暗く表示します。使用量の棒は in・out・cache read・cache write を色分けして積み上げます。合計は元データの集計値で、Claude では同じ文脈を再計上する cache read を含めません。詳細の幅が 70 桁以上なら使用量と活動を横に並べ、それより狭いときは縦に並べます。

計画の枠は計画があるときだけ出し、無ければ枠ごと省いて下の枠を詰めます（`show` のテキストは今までどおり `—` を出します）。計画の進捗は完了した項目の数 ÷ 全体で、重みは付けません。計画は次の記録から読みます。

| Agent | 記録 |
|---|---|
| Claude Code | `TaskCreate {subject}` と `TaskUpdate {taskId, status}`（task の ID は TaskCreate の結果 `toolUseResult.task.id` に合わせる） |
| Claude Code | `mcp__ccd_turn__update_plan`（`{items: [{content, status}], scope}` で全体を置き換え、`{advance: true}` で今の項目を完了にして次を進行中にする） |
| Claude Code | `TodoWrite {todos: [{content, status}]}`（古い形） |
| Codex | `update_plan {explanation, plan: [{step, status}]}`（function_call） |

Codex 0.170 は手元の設定では計画ツールを持たず、計画は記録されません（その場合は `—`）。

ターンレールは各ターンのプロンプトと最終返信の冒頭を表示し、Timeline はターン開始・ツール実行・計画の変化・圧縮・返信・ターン完了を示します。最終返信は折り返して全文を表示し、詳細は `PgUp` / `PgDn` でスクロールできます。`show` はパイプやログ向けに、枠や色のないテキストを出します。

| キー | 動作 |
|---|---|
| `↑` `↓` / `j` `k` | 行を移動 |
| `Enter` | そのペインへ移動して閉じる |
| `Tab` / `→` | 詳細を開く（狭い画面） |
| `PgUp` `PgDn` / `J` `K` | 詳細をスクロール |
| `r` | 今すぐ再読込 |
| `q` / `Esc` | 閉じる |

### 分類

次の表を上から順に当てはめます。

| Herdr の状態 | 宣言の kind | waiting_for | グループ |
|---|---|---|---|
| working | 任意 | 任意 | WORKING |
| blocked / done / idle | limit・error | 任意 | STOPPED |
| blocked / done / idle | approval・question・input・review | you | NEEDS YOU |
| blocked / done / idle | 任意 | 他者 | WAITING ON OTHERS |
| blocked | なし | — | NEEDS YOU（理由は `—（宣言なし）`） |
| done / idle など | なし | — | DONE / IDLE など状態のグループ |

blocked は Agent が画面で何かを尋ねている状態なので、宣言がなくてもあなた待ちとして NEEDS YOU に入れます。理由は `—（宣言なし）` と出し、宣言つきと見分けられるようにします。失効した宣言は「なし」として扱います。

宣言より Herdr の実状態を優先します。

- Herdr が working のあいだ、宣言は stale と表示し、分類には使いません
- 宣言のあとに新しいターンが始まっていれば、その宣言は失効です

仕様で未決だった2点は次のように読んでいます。`kind = error` は STOPPED に、`kind = review` で `you` 待ちは NEEDS YOU に入れます。

## 宣言

```json
{ "session": "<セッション ID>", "kind": "approval", "waiting_for": "you", "what": "実機での読み取り可否を判断", "since": "2026-11-21T10:30:00+09:00" }
```

| フィールド | 値 |
|---|---|
| `session` | セッション ID。見出し（ai-title / thread_name）でも一致します |
| `kind` | `approval` `question` `input` `review` `limit` `error` |
| `waiting_for` | `you` か、人名・セッション名 |
| `what` | 待ちの内容（1行） |
| `since` | 待ち始めた時刻（RFC 3339） |
| `pane` | 宣言したペイン（任意。書き込み口が自動で付けます） |

置き場所はワークスペースごとではなく、全体で1本です。

```
~/.local/state/herdr/plugins/agent-board/board.jsonl
```

`AGENT_BOARD_FILE` で差し替えられます。不正な行は読み飛ばし、ほかの宣言の取り込みは続けます。

### 書き込み口

**MCP ツール `board_declare`** — Agent が自分で呼びます。MCP サーバーは Agent の子プロセスとしてペインの環境を受け継ぐので、`session` を省略すると呼び出し元のペインから自分のセッションを求めます。Herdr TUI では `HERDR_PANE_ID`、herdr-core（Herdr App）のターミナルでは `HC_TERMINAL_ID` を手がかりにし、両方あれば Herdr TUI を先に試します。

```bash
# Claude Code
claude mcp add --scope user agent-board -- ~/src/herdr-plugins/herdr-agent-board/target/release/herdr-agent-board mcp
```

```toml
# Codex: ~/.codex/config.toml
[mcp_servers.agent-board]
command = "/Users/<you>/src/herdr-plugins/herdr-agent-board/target/release/herdr-agent-board"
args = ["mcp"]
```

**CLI** — MCP が使えない場面の代わりです。

```bash
herdr-agent-board declare --kind approval --waiting-for you --what "実機での読み取り可否を判断"
```

宣言は Agent が止まるときに呼ぶ前提です。呼ばれなければ理由が `—` になるだけで、ボードは壊れません。

## 更新のしかた

- `[[events]]` の `pane.agent_status_changed` フックが `poke` を実行し、開いているボードを名前付きパイプ経由で即座に再読込させます。ボードが閉じていれば何もしません
- そのほか 2 秒ごとに、Herdr の状態とトランスクリプトの追記分を読みます（返信やツール実行は状態変化を伴わないため）

トランスクリプトは一度読んだ位置から先だけを読みます。書きかけの末尾の行は、改行が届くまで読みません。
最初に読むのは各ファイルの末尾 32 MB までです。それより古い履歴は表示せず、詳細に「末尾だけを読んでいる」と出します。
読むのはボードに載っているペインのセッションだけで、全ログを読み直すことはありません。

```bash
herdr-agent-board list --stats   # 読み取ったバイト数を出す
```

### ペインとセッションの対応

1. Herdr がペインの `agent_session`（ID かパス）を持っていれば、それを使います
2. 無ければ、ペインの cwd にあるトランスクリプトのうち、見出しがペインのタイトルと一致するものを選びます
3. それも無ければ、ほかのペインがまだ取っていない最新のものを選びます

同じ cwd に複数のセッションがあっても、セッション ID ごとに別の行になります。

## Herdr App（herdr-core）

Herdr App 向けには、同じボードを Mod（`../herdr-app-agent-board/`）として出します。Mod は `feed` を呼んで JSON を受け取ります。`feed` は `hc ls --json` と `hc get <t> --json` で herdr-core の Agent を集め、上と同じ規則でトランスクリプトと宣言を対応づけて分類します。herdr-core の状態 `blocked` は Herdr TUI の blocked と同じに扱います（宣言がなければ NEEDS YOU）。

`feed` は呼ばれるたびに新しいプロセスなので、読んだ位置と集計結果を次の場所に保存し、次の回はその続きから読みます。消しても次の回に読み直すだけです。

```
~/.local/state/herdr/plugins/agent-board/feed-cache/
```

## インストール

```bash
cd ~/src/herdr-plugins/herdr-agent-board
cargo build --release
herdr plugin link "$PWD"
```

キーに割り当てる場合は `~/.config/herdr/config.toml` に追加します。

```toml
[[keys.command]]
key = "prefix+b"
type = "popup"
command = "~/src/herdr-plugins/herdr-agent-board/target/release/herdr-agent-board ui"
width = "92%"
height = "88%"
```

## コマンド

| コマンド | 内容 |
|---|---|
| `launch` | popup でボードを開く |
| `ui` | ボード本体（popup の中で実行される） |
| `list [--stats]` | ボードをテキストで出す |
| `show <pane-id>` | 1ペインの詳細をテキストで出す |
| `log [YYYY-MM-DD]` | ボード上のセッションのその日の出来事を出す |
| `feed [--pretty]` | herdr-core の Agent のボードを JSON で出す（Herdr App の Mod 用。[docs/feed.md](docs/feed.md)） |
| `declare ...` | 宣言を追記する |
| `mcp` | `board_declare` を MCP（stdio）で提供する |
| `poke` | 開いているボードに再読込を知らせる |

## やらないこと

重み付きの進捗、定時レポート、PR・CI との連携、ボードからの承認やメッセージ送信は持ちません。status file を正本にする方式も採りません。

読み取り専用とネットワーク不使用は、`src/main.rs` のテストがソースを検査して担保します。
