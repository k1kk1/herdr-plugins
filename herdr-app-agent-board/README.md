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
- タブとして: `tab.new {mod: "agent-board", props: {select: "t3", view: "spaces"}}`。`select` は最初に選ぶ Agent のアドレス、`view: "spaces"` または `view: "tree"` は表示モードの指定（どちらも省略可）
- 開いているボードの表示の切り替え: `herdr-app do agent-board.spaces`・`agent-board.agents`・`agent-board.tree`・`agent-board.toggle`（keys.json の割り当てにも使える）

開いたときはエージェント表示です。

dialog の大きさはウィンドウの 84%×88% です（`mod.json` の `overlay`）。右端の引き出しの peek は 52px なので、横幅 650px 以上なら左右の余白（幅の 8%）が peek 以上になり、重なりません。650px 未満ではボードも 550px 未満になるため、一覧と詳細を切り替えて使います。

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

ヘッダーに全 Agent のグループ別の比率（色の帯。カーソルを当てると件数）と NEEDS YOU・STOPPED・WORKING の件数札、左にグループごとの 2 行カード、右に選んだ Agent の詳細を出します。カードは左の色線・状態アイコン・CL/CX 札・見出し・直近 10 分の活動・経過・トークン量、2 行目に NEEDS YOU・STOPPED・WAITING の理由、WORKING 中なら直近のツール、計画ゲージ（計画があるときだけ）、最終返信の冒頭の順に出します。Codex code mode の `exec` 内にある shell コマンドやパッチ対象は `Bash: …`・`Edit: …` と要約します。承認待ちの子は「承認待ち」と表示し、子を含めた NEEDS YOU 件数を引き出しにも出します。前ターンの宣言は WORKING・DONE・IDLE に出しません。子がいる親にはカードと詳細に子の件数・状態を出します。作業中に 10 分以上動きがなければ `停滞 Nm` です。詳細は必要な状態の理由・使用量と活動 30 分・子エージェント・計画・ターン・新しい順の Timeline・最終返信を枠で区切って並べます。親の `<hc from="t1q">…</hc>` 指示は `t1q より: …` と表示します。自動通知はターンや Timeline に入れません。最終返信は Markdown の記号を外して表示します。計画の枠は計画があるときだけ出します。幅が 900px 未満なら一覧だけを出し、`Tab` で詳細に切り替えます。

| キー | 動作 |
|---|---|
| `↑` `↓` / `j` `k` | 選択を移動 |
| `Enter`・クリック | `agent.focus {terminal}` で移動してボードを閉じる |
| `Tab` / `→` | 詳細を開く（狭い画面） |
| `v` | エージェント → スペース → ツリーの順で表示を切り替える（スペースで絞り込み中は `Esc` でスペース表示へ戻る） |
| `Esc` | 閉じる（狭い画面の詳細では一覧へ戻る） |
| `q` | 閉じる |
| `PgUp` `PgDn` / `J` `K` | 詳細を枠ごとに送る |
| `r` | 今すぐ再読込 |

一覧の並びは `setAgentOrder` で Herdr に渡すので、`agent.next`・`agent.prev` もボードの順になります。

### スペース表示

一覧の上の「エージェント／スペース」で切り替えます（`v` でも切り替わります）。スペース表示は Herdr App のスペースごとに 1 枚のカードを並べます。どれも `spaces()`・`agents()`・親子を示す `terminals()` と feed の行を数えただけの値です。

| 欄 | 内容 |
|---|---|
| 見出し | 状態色・スペース名・フォルダー・ブランチ・別マシンなら `@machine`。状態色はスペース内でいちばん急ぐ Agent のグループ（NEEDS YOU > STOPPED > WAITING ON OTHERS > WORKING > DONE > IDLE） |
| 件数と最長待ち | グループごとの件数（0 件のグループは出さない）と、NEEDS YOU の中でいちばん長い待ち時間（Herdr が状態の変化を見た時刻から） |
| 最後の動き | スペース内でいちばん新しい返信の時刻と冒頭 |
| 活動と停滞 | スペース内の全 Agent を足した直近 30 分の活動（1 分ごと）と、停滞している Agent の数 |
| git の差分 | スペースのフォルダーで `git --no-optional-locks diff --shortstat HEAD` を実行した結果（変更ファイル数・追加・削除。作業ツリーとインデックスを HEAD と比べる）。変更が 0 件、git でないフォルダー、失敗したときは出さない。スペース表示を出しているあいだだけ、フォルダーごとに 30 秒に 1 回まで実行する |

計画の進捗の合算・使用量の合計・スペース間の依存は出しません。

| キー | 動作（スペース表示） |
|---|---|
| `↑` `↓` / `j` `k` | 選択を移動 |
| `Enter`・クリック | そのスペースの Agent だけに絞ったエージェント表示へ（`Esc` で絞り込みを解いてスペース表示へ戻る） |
| `s` | そのスペースを Herdr App で表示して閉じる（`space.select {id}`） |
| `v` | ツリー表示へ |
| `Esc` / `q` | 閉じる |

### ツリー表示

「ツリー」または `agent-board.tree` で、全スペースの Agent を親・子・孫の階層で表示します。子孫の最も緊急な状態を親とスペースに表示し、途中に非 Agent のシェル端末を挟む親子関係も辿ります。汎用タイトルや同名の Agent は端末名やアドレスで見分けます。矢印キーまたは `j` / `k` は Agent 間を移動し、スペース見出しを飛ばします。`Enter` または Agent のクリックで移動し、狭い画面では `Tab` で詳細を切り替えます。`r` は再読込、`v` は次の表示に切り替えます。

## 右端の引き出し

レイアウトの floating ブロックに `props: {"view": "drawer"}` で置くと、ウィンドウの端に引き出しとして出ます。分類・色・アイコン・カードの文言はボードと同じです。

- 閉じているとき（peek の 52px）: 一番上に NEEDS YOU の件数、その下に Agent ごとの状態の色とアイコンを 1 行ずつ。並びはボードの一覧と同じグループ順
- 開いたとき（ポインターを載せると約 300px に広がる）: 1 行のカード（CL/CX 札・見出し・経過、2 行目に宣言の理由か最終返信の冒頭）。クリックでその Agent へ移動（`agent.focus`）。一番下の「ボードを開く」でボードの dialog を開く
- 描くレイアウトは 1 つだけで、hover では変えません。状態の列は端の側（右端なら各行の右）に置くので、閉じていても見えます。`placement().vertical` が false（上下の端）のときは横 1 行の帯にします
- feed は 5 秒ごとと状態が変わったときに取り直します。ボードの dialog と同時に開いていても、feed は 1 本だけ走らせて結果を共有します（`hub.js`）

### レイアウトへの組み込み

Herdr の標準レイアウト（`main`）は書き換えず、複製に足します。

```sh
herdr-app do layout.clone '{"name":"main","as":"my-main"}'
```

`~/.config/herdr-app/layouts/my-main.json` の root（一番外のノード）に、[`layouts/drawer-floating.json`](layouts/drawer-floating.json) の `floating` を足します。

```json
"floating": [
  { "id": "agent-board-drawer",
    "content": { "mod": "agent-board", "props": { "view": "drawer" } },
    "edge": "right", "align": "center", "peek": 52 }
]
```

`layout.clone` は複製したレイアウトに切り替えます。切り替わっていなければ `herdr-app do layout.switch --name my-main` で切り替えます。

**元に戻す**: `herdr-app do layout.switch --name main`（または `ctrl-shift-l` でレイアウトを巡回）。引き出しを消すだけなら my-main.json から `floating` を取り除きます。my-main ごと要らなければ、main に切り替えてから `layouts/my-main.json` を消します。

## Dock のバッジ

NEEDS YOU の件数を Dock のアイコンのバッジ（`setBadge`）に出し、0 件なら消します。件数が変わったときに 1 回だけ設定します（引き出しとボードが両方開いていても、設定は共有の 1 か所から）。バッジは開いている引き出しかボードが更新するので、どちらも開いていないあいだは最後の件数のまま残ります。引き出しをレイアウトに置いておけば常に更新されます。macOS 以外では Herdr App がバッジを無視します。

## 設定ファイル

`~/.config/herdr-app/agent-board.json`（Herdr App のホーム直下）で表示を切り替えます。ファイルが無ければすべて既定値で動きます。全項目を既定値で書いた例が [`agent-board.example.json`](agent-board.example.json) です。必要な項目だけ書けばよく、書かなかった項目は既定値になります。

```json
{
  "card": { "sparkline": false, "tokens": false },
  "detail": { "preset": "short" }
}
```

| 項目 | 型 | 既定 | 内容 |
|---|---|---|---|
| `drawer.show` | 真偽値 | `true` | `false` なら引き出しの中身を描かない（下の注を参照） |
| `badge.show` | 真偽値 | `true` | `false` なら Dock のバッジを出さず、出ているバッジも消す |
| `card.sparkline` | 真偽値 | `true` | カード 1 行目の活動のスパークライン（ボードのカード） |
| `card.elapsed` | 真偽値 | `true` | カード 1 行目の経過（ボードと引き出しのカード） |
| `card.tokens` | 真偽値 | `true` | カード 1 行目のトークン量（ボードのカード） |
| `detail.preset` | `"full"` か `"short"` | `"full"` | `"full"` は下の各項目に従う。`"short"` は理由と最終返信だけ。見出し行と理由は常に出す |
| `detail.usage` | 真偽値 | `true` | 詳細の使用量（`full` のとき） |
| `detail.activity` | 真偽値 | `true` | 詳細の活動 30 分（`full` のとき） |
| `detail.turns` | 真偽値 | `true` | 詳細のターン（`full` のとき） |
| `detail.timeline` | 真偽値 | `true` | 詳細の Timeline（`full` のとき） |
| `detail.last_reply` | 真偽値 | `true` | 詳細の最終返信（`full` のとき。`short` では常に出す） |
| `spaces.git_diff` | 真偽値 | `true` | `false` ならスペース表示で git を実行しない（表示だけでなく実行も止める） |
| `refresh.board_seconds` | 数（1〜60） | `2` | ボードが feed を取り直す間隔（秒） |
| `refresh.drawer_seconds` | 数（1〜60） | `5` | 引き出しが feed を取り直す間隔（秒） |

計画の枠は今までどおり、計画の記録があるときだけ出します（`short` では出しません）。状態が変わったときの即時の取り直しは、間隔の設定にかかわらず行います。

**反映**: 保存すると開き直さずに 1 秒以内に効きます。各コピーが 1 秒ごとにこのファイルを読み、中身が変わったときだけ解釈し直します（ウィンドウが隠れているあいだも読みます。feed の取り直しは止まります）。

**誤り**: JSON として読めない、知らない項目、型や範囲が合わない項目は無視し、その項目は既定値で動きます。正しい項目はそのまま効きます。理由はボードのフッターの右側（引き出しでは見出しの横）に黄色で短く出ます。例:

```
設定: drawer.show が真偽値でない、refresh.board_seconds は 1〜60 秒、知らない項目 colors
```

**引き出しを枠ごと消す**: `drawer.show: false` は中身を描かないだけで、レイアウトの floating ブロックは残ります。枠ごと消すには `herdr-app do layout.switch --name main` で標準のレイアウトに戻すか、my-main.json から `floating` を取り除きます（上の「元に戻す」）。

設定の読み込みと検証は `config.js` にあり、描画から分けています。`node --test herdr-app-agent-board/tests` で単体に確かめられます。

## feed の仕組み

```
agents()（ライブ）─┐
                   ├─ アドレスで突き合わせ ─→ 画面
exec("herdr-agent-board", ["feed"]) ─┘
   └ hc ls/get → トランスクリプトと board.jsonl → 分類 → JSON
```

- 状態は `agents()` で受け、子の親子関係と状態報告前の Agent は `terminals()` で補います。Agent 状態または子の構成が変わればすぐ、それ以外は 2 秒ごと（引き出しだけなら 5 秒ごと。設定の `refresh.*` で変えられる）に `herdr-agent-board feed` を呼びます。同時に開いているコピーどうしは 1 本の feed を共有します。ウィンドウが隠れているあいだは呼ばず、見えたら取り直します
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

- `agents()` に出る Agent に加え、`terminals()` から親を確認できる子 Agent も載せます。子はスペースの件数にも含みます。状態報告前の子は WAITING ON OTHERS／「状態報告待ち」として表示します。Herdr の標準データには信頼確認・ログインなど確認画面の種類がないため、確認画面で止まった子だけを NEEDS YOU に分類することはできません。別マシンの Agent は feed が読まないので、状態だけの行になります
- 詳細の使用量「合計」は棒と同じ入力・出力・cache read・cache write の合算です。ラベルに cache を含むことを示します。Claude のカードに表示するトークン量は従来どおり cache read を含みません
- Codex の `<task-notification>` と `<hc>…</hc>` など、システムからの通知は利用者の発言としてターンや Timeline に入れません
- Codex 0.170 は手元の設定では `update_plan` を持たず、計画が記録されないため「計画 —」になります。読み取る記録の形は `../herdr-agent-board/README.md` の計画の表を参照
- Herdr App はシンボリックリンク先の保存を検知しないことがあります。リンクで置いたときは、編集後にボードを開き直してください
