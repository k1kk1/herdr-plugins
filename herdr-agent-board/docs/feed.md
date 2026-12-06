# `herdr-agent-board feed` の出力

herdr-core の Agent ごとのボードを JSON 1 個で標準出力に出します。Herdr App の Mod（`herdr-app-agent-board/`）が 2 秒ごとに呼びます。

```bash
herdr-agent-board feed            # 1 行の JSON
herdr-agent-board feed --pretty   # 整形して出す
```

失敗したとき（`hc` が動かないなど）は終了コード 1 で、理由を標準エラーに出します。

## 入力

| 入力 | 使い方 |
|---|---|
| `hc ls --json` | 生きているターミナルの一覧 |
| `hc get <t> --json` | 各ターミナルの状態（`status.state`・`status.app`）・`status_ms`・タイトル・cwd・`foreground`・ラベル |
| `~/.claude/projects/<project>/<session>.jsonl` | Claude Code のトランスクリプト |
| `~/.codex/sessions/**/rollout-*.jsonl` と `~/.codex/session_index.jsonl` | Codex の rollout と見出し |
| `~/.local/state/herdr/plugins/agent-board/board.jsonl` | 宣言（`AGENT_BOARD_FILE` で差し替え可） |

載せるのは、状態を報告しているターミナル（`status` がある）と、Claude Code・Codex を動かしているターミナルです。シェルだけのターミナルは載せません。

ターミナルとトランスクリプトは、明示されたセッション参照がある場合に限り対応づけます。指定した参照を解決できない場合も、同じ cwd やタイトルによる代替照合はしません。現在の herdr-core の端末情報からはセッション参照を取得できないため、通常はトランスクリプト由来の詳細を表示できません。

`hc` は `$AGENT_BOARD_HC`、`PATH` の `hc`、`~/.local/bin/hc` の順に探します。

## キャッシュ

`feed` は呼ばれるたびに新しいプロセスです。読んだ位置と集計結果を次の場所に保存し、次の回はその続きから読みます。

```
~/.local/state/herdr/plugins/agent-board/feed-cache/    （$AGENT_BOARD_CACHE で差し替え可）
  state.json            トランスクリプトの見出し・Codex の cwd の控え、board.jsonl の読んだ位置と宣言
  sessions/<id>.json    セッションごとの読んだ位置・書きかけの末尾の行・ターン・計画・使用量・活動・Timeline
```

- ファイル全体を読むのは初回だけで、以後は追記分だけを読みます。初回も各ファイルの末尾 32 MB までです
- 書きかけの末尾の行は、改行が届くまで読みません
- ファイルが縮んだ（置き換えられた）ときは、そのセッションを最初から読み直します
- 14 日読まれていないセッションのキャッシュは消します。キャッシュは丸ごと消してかまいません（次の回に読み直します）
- 形式が変わったら版（`VERSION`）を上げ、古いキャッシュは使いません

## 出力

```json
{
  "schema": 1,
  "now": 1796457300,
  "groups": [ { "group": "needs_you", "label": "NEEDS YOU", "count": 1 } ],
  "agents": [ { "address": "t3", "...": "..." } ],
  "stats": { "bytes_read": 0, "sessions": 2, "declarations": 46, "rejected_declarations": 0 }
}
```

| フィールド | 内容 |
|---|---|
| `schema` | この形式の版。フィールドの意味を変えたり消したりしたら上げる |
| `now` | 計算に使った現在時刻（Unix 秒） |
| `groups` | 1 件以上あるグループだけを表示順に。`group`・`label`・`count` |
| `agents` | Agent ごとの行。グループ順、同じグループ内は場所・アドレス順 |
| `stats.bytes_read` | この回にディスクから読んだバイト数（差分読みの確認用） |

### `agents[]`

| フィールド | 型 | 内容 |
|---|---|---|
| `address` | string | herdr-core のアドレス（`t3`）。`agent.focus {terminal}` に渡す |
| `group` | string | `needs_you` `waiting_on_others` `stopped` `working` `blocked` `done` `idle` `other` |
| `group_label` | string | `NEEDS YOU` など、見出しの表記 |
| `state` | string | herdr-core の状態 `working` `blocked` `done` `idle`、報告がなければ `unknown` |
| `kind` | string \| null | `claude` `codex`、それ以外は null |
| `agent` | string \| null | プログラム名（`status.app` か `foreground.name`） |
| `title` | string | 検証済みセッションの見出し、なければ端末タイトル・フォルダー名 |
| `identity_verified` | boolean | セッション参照によってログの対象を確認できた場合のみ true |
| `declaration_pane_verified` | boolean | 宣言の pane と行の端末 ID が一致した場合に true。ログの本人確認とは独立 |
| `place` | string | `herdr.space`/`herdr.tab` ラベル（`<space>/<tab>`）、無ければターミナル名 |
| `cwd` | string \| null | 作業フォルダー |
| `elapsed` | string \| null | 経過（`12m`）。working はターン開始から、ほかは最後の出来事から。トランスクリプトが無ければ状態が変わってから |
| `tokens` / `tokens_label` | number \| null / string \| null | トークン量と `39.3k` 表記。Claude は cache read を含めない |
| `progress` | number \| null | 計画の完了項目 ÷ 全体（%、重みなし）。計画が無ければ null |
| `declaration` | object \| null | 対応する最新の宣言（下表） |
| `reason` | string | `approval · you · 内容 · 5m`、stale なら `stale: kind · 内容`、宣言のない NEEDS YOU は `—（宣言なし）`、ほかは `—` |
| `stalled_minutes` | number \| null | WORKING で最後の出来事から 10 分以上なら、その分数 |
| `unreadable` | string \| null | 詳細を出せない理由（`セッションログが見つからない` など） |
| `session` | object \| null | `id`・`path`・`truncated`（末尾 32 MB だけを読んだ）・`started`・`last_event` |
| `activity` | number[30] | 直近 30 分の 1 分ごとのツール実行・返信の数。古い順で最後が今の分 |
| `usage` | object \| null | `input`・`output`・`cache_read`・`cache_write`・`total` |
| `plan` | object[] | 計画の項目（読む記録は README の計画の表）。`text`・`status`（`pending` `in_progress` `completed` など）・`done` |
| `turns` | object | `count`（全ターン数）・`skipped`（省いた古いターン数）・`items`（最新 12 件） |
| `turns.items[]` | object | `index`（1 始まり）・`start`・`clock`（`14:05`、今日でなければ `12/04 14:05`）・`prompt`・`reply`（どちらも 1 行目、200 字まで）・`done` |
| `timeline` | object[] | 最新 80 件。`at`・`clock`・`kind`（`turn` `tool` `plan` `compact` `reply` `done`）・`text` |
| `last_reply` | string \| null | 最終返信の全文（20,000 字まで） |

Codex の `<task-notification>` と送信元のない `<hc>…</hc>` などシステムの通知はユーザー入力として扱わず、ターン・Timeline に含めません。`<hc from="t1q">…</hc>` の親からの指示はターンに残し、`t1q より: …` と表示します。通知判定を変えたときは feed-cache のバージョンを上げ、既存セッションを再読込します。

### `declaration`

| フィールド | 内容 |
|---|---|
| `kind` `waiting_for` `what` `since` | board.jsonl の値そのまま |
| `ago` | 宣言からの経過（`5m`） |
| `state` | `active`（今の停止の理由）・`stale`（herdr-core では working）・`expired`（宣言のあとに新しいターン） |

### 分類

Herdr TUI 版と同じ表です（README の「分類」）。herdr-core の `blocked` は TUI の blocked と同じに扱い、宣言がなければ NEEDS YOU に入れて `reason` を `—（宣言なし）` にします。`group` の `blocked` は今の規則では出ません（値としては残しています）。宣言より herdr-core の実状態を優先し、working のあいだの宣言は stale、宣言のあとに新しいターンが始まっていれば expired です。
