# herdr Agent Board（タスク仕様）

- 改訂日: 2026-12-05
- 元の文書: 「herdrプラグイン Agent Board TUI（タスク仕様）」

元の文書からの主な変更点:

| 項目 | 元の文書 | この版 |
|---|---|---|
| 対象 | Herdr TUI のプラグイン（TUI のみ・popup） | Herdr App の Mod（herdr-core 上・GPUI のネイティブ描画）を主とし、Herdr TUI のプラグイン版も残す |
| データの取り方 | herdr CLI／イベント | Mod は `agents()`・`spaces()` と `herdr-agent-board feed`（JSON）。TUI 版は今のまま `session.snapshot` |
| 宣言の呼び出し元 | ペイン（`HERDR_PANE_ID`） | herdr-core のターミナル（`HC_TERMINAL_ID`）からも特定する |
| 分類 | 宣言なしは状態のグループ | 宣言のない blocked は NEEDS YOU（理由「—（宣言なし）」）。失効した宣言は宣言なしとして扱う |
| 未決定 4 件 | 未決定 | 決着（第12節） |
| 計画 | 計画が無ければ「—」 | 記録が無ければ進捗の欄を隠す。今の記録の形（Claude Code の update_plan・TaskCreate／TaskUpdate、Codex の update_plan）を読む |
| 追加した表示 | — | グラフィカル表示、活動スパークラインと停滞、スペース単位の表示 |
| スマホ | 対象外（Ovis 側） | 公式アプリでは Mod は使えない見込み（未確認） |

## 1. Goal
Herdr の全エージェントについて、状態・見出し・進捗・最終返信を1つのボードで確認でき、離席明けでも各セッションへ即フォーカスできる。
主な画面は Herdr App の Mod とし、Herdr TUI のプラグイン版も同じ規則で残す。
表示は標準データの機械的投影を正とし、独自データは宣言イベント1種のみとする。

## 2. Problem
並行セッションの確認はペインを1つずつ開く作業になっており、見出し・止まった位置・最終返信を拾うだけで時間がかかる。
作業ログをセッションログの再読で作るとトークンを消費する。
「誰待ちか」「なぜ止まったか」という意味は標準ログに型付きで入っておらず、止まった理由を取り違える（例：リミット停止を失敗と読む）。

## 3. Non-Goals
- 重み付き進捗（重み・作業単位を持つ独自タスクジャーナル）は作らない
- 定時レポートの生成はしない
- PR・CI との連携はしない
- ボードから承認やメッセージを送信しない（表示とフォーカスまで）
- スマホ向け表示は対象外。公式のスマホアプリは herdr-core に直接つなぐため Mod は使えない見込み（公開資料に記載がなく未確認）
- スペース単位の表示で、計画の進捗の合算・使用量の合計・依存リンクは出さない
- 不採用：status file 規約を正本にする案。再導入禁止（独自データは追記型の宣言イベントのみ）

## 4. Constraints
- Herdr App の Mod として実装する。`mod.json`（dialog の overlay・コマンドパレットの項目）と `main.js` を置き、UI は GPUI のネイティブ描画とする。詳細は Rust の CLI（`herdr-agent-board feed`）が JSON で渡し、Mod は `exec` で受け取る
- Herdr TUI のプラグイン版も残す。`herdr-plugin.toml` に panes／actions／events を宣言し、UI はターミナル内 TUI、配置は popup とする
- 読み取り専用とする。外部への作用は対象エージェント（ペイン）へのフォーカス移動と、スペースの表示切り替えのみ。ネットワークアクセスはしない（Mod の `fetch` も使わない）
- 既存データ形式は変更しない。Claude Code の jsonl、Codex の rollout jsonl と session_index.jsonl は読むだけとする。git は差分の規模を読むだけで、状態を変えるコマンドは使わない
- 投影の生成に LLM を使わない
- 個人用とする。配布・汎用化・他ユーザー対応はしない
- 強制層：読み取り専用とネットワーク不使用は、ユニットテスト（書き込み系 API・ネットワーク API を使わないこと、hc は `ls`・`get` だけを呼ぶこと）とコードレビューで担保する。ファイルを書くのは宣言の追記と feed のキャッシュだけとする

## 5. Scope
| 項目 | 区分 |
|---|---|
| ボード表示（分類・行・詳細） | 必須 |
| 標準データの収集と投影（見出し／状態／ターン／台帳／計画／最終返信／使用量） | 必須 |
| 宣言イベントの取り込み（理由欄・NEEDS YOU 分類） | 必須 |
| エージェント（ペイン）へのフォーカスジャンプ | 必須 |
| グラフィカル表示（色の帯・件数札・2行カード・枠で区切った詳細） | 必須（追加） |
| スペース単位の表示 | 必須（追加。Mod のみ） |
| 日報・作業ログのテキスト出力 | 任意（`log` で実装済み・TUI 版） |
| セッション横断検索 | 任意（未実装） |
| 鮮度表示（最終イベントからの経過で警告） | 任意（活動スパークラインと停滞で実装済み） |
| 依存表示（waiting_for が他セッションを指す場合のリンク） | 任意（見送り） |
| 差分規模表示（git diff） | 任意（スペース単位の表示で実装済み） |
| 重み付き進捗／定時レポート／PR・CI 連携／ボードからの送信操作 | Out |

## 6. Functional Requirements

### 必須
- F1: WHEN ボードを開く THE SYSTEM SHALL 全エージェントを取得し、ボードに表示する（Mod は `agents()`、TUI 版は herdr の全ペイン）
- F2: WHEN エージェントの状態が変化する THE SYSTEM SHALL 再読込し、分類と行を更新する（Mod は `agents()` の変化と2秒ごとの feed、TUI 版はイベントと2秒ごと）
- F3: THE SYSTEM SHALL 各行に、種別（Claude／Codex）、見出し、状態、経過時間、トークン量、直近10分の活動を表示する
- F4: THE SYSTEM SHALL 第7節の決定表で NEEDS YOU／WAITING ON OTHERS／STOPPED／WORKING／DONE／IDLE に分類する
- F5: WHEN 停止中セッションに宣言がある THE SYSTEM SHALL 理由・種別・waiting_for・待ち時間を表示する。宣言のない NEEDS YOU は「—（宣言なし）」と表示し、宣言つきと見分けられるようにする
- F6: WHEN セッションを選択する THE SYSTEM SHALL 詳細に、ターンレール（ターン一覧と、各ターンの最初プロンプト＋最終返信冒頭のプレビュー）、Timeline（標準イベント型のみの時刻順台帳）、計画リスト（記録があるときだけ）、最終返信の全文、使用量、直近30分の活動を表示する
- F7: THE SYSTEM SHALL 計画ツールの呼び出しを再生して計画リストを復元し、進捗は葉数の単純％で表示する（重み計算はしない）。計画の記録が無いセッションでは進捗の欄を隠し、一覧の2行目には最終返信の冒頭を出す
- F8: WHEN Enter を押すかカードをクリックする THE SYSTEM SHALL 対象エージェントへフォーカスを移動する（Mod は `agent.focus {terminal}`）
- F9: THE SYSTEM SHALL 宣言と実状態が矛盾する場合、実状態を優先し、宣言を stale と表示する
- F10: WHEN ログファイルが追記中または巨大である THE SYSTEM SHALL 差分だけを読み、末尾の不完全な行を無視する。feed は1回ごとのプロセスなので、読んだ位置と集計結果をキャッシュに保存して次の回はそこから読む
- F11: WHEN スペース表示に切り替える THE SYSTEM SHALL スペースごとに、状態色と名前・フォルダー・ブランチ・マシン、グループ別の件数と NEEDS YOU の最長待ち、最後の返信の冒頭と時刻、全エージェントを足した30分の活動と停滞の数、フォルダーの git 差分の規模（変更ファイル数・追加・削除）を表示する
- F12: WHEN スペース表示で Enter を押すかカードをクリックする THE SYSTEM SHALL そのスペースのエージェントだけに絞ったエージェント表示に移り、Esc で絞り込みを解いてスペース表示へ戻る。`s` でそのスペースを Herdr App で表示する（`space.select`）

### 任意
- O1: WHEN 日付を指定する THE SYSTEM SHALL その日のイベントから作業ログテキストを出力する
- O2: WHEN キーワードを入力する THE SYSTEM SHALL 見出し・最終プロンプト・cwd を対象に横断検索する
- O3: WHEN working 行の最終イベントから閾値（10分）を超えて経過する THE SYSTEM SHALL その行に停滞を表示する
- O4: WHEN 宣言の waiting_for が他のセッション名と一致する THE SYSTEM SHALL その行へのリンクを表示する（見送り）
- O5: THE SYSTEM SHALL スペースのフォルダーの git 差分の規模を表示する（F11 に統合）

## 7. Business Logic

分類の決定表（上から順に評価する）:

| 実状態 | 宣言 kind | waiting_for | グループ |
|---|---|---|---|
| working | 任意 | 任意 | WORKING（宣言は stale 表示） |
| blocked／done／idle | limit／error | 任意 | STOPPED |
| blocked／done／idle | approval／question／input／review | you | NEEDS YOU |
| blocked／done／idle | 任意 | 他者（人名・セッション名） | WAITING ON OTHERS |
| blocked | なし | — | NEEDS YOU（理由「—（宣言なし）」） |
| done／idle 等 | なし | — | 状態のグループ（DONE／IDLE 等） |

- 実状態は、Mod では herdr-core の status（working／blocked／done／idle）、TUI 版では herdr のペイン状態とする。分類は1か所（`board.rs`）で行い、Mod・feed・TUI に同じ規則を当てる
- 失効した宣言（宣言のあとに新しいターンが始まったもの）は宣言なしとして扱う
- 進捗％ ＝ 完了した葉タスク数 ÷ 全葉タスク数 × 100（小数切り捨て）。計画が無いセッションは進捗の欄を出さない（feed の JSON と `show` のテキストでは null／「—」）
- 待ち時間 ＝ 現在時刻 − 宣言の since。状態が working に変わった時点でその宣言は stale になる。スペース表示の最長待ちは、NEEDS YOU のエージェントの状態が変わった時刻からの経過とする
- スペースの状態色は、スペース内でいちばん急ぐエージェントのグループとする（NEEDS YOU > STOPPED > WAITING ON OTHERS > WORKING > DONE > IDLE）
- 見出しの決定順：Claude は最後の ai-title 行の aiTitle、Codex は session_index.jsonl で id が一致する thread_name、どちらも無ければ cwd の末尾名＋セッション開始日
- セッションの同一性はペイン ID でなくセッション ID をキーとする（ペイン ID は再生成で変わる）。herdr-core のターミナルはセッション ID を持たないので、cwd とタイトル（Codex は末尾の ` | <フォルダー>` を除く）でトランスクリプトに対応づける

Timeline に載せるイベント型の対応:

| 表示 | Claude Code | Codex |
|---|---|---|
| ターン開始 | user 行 | task_started |
| ツール実行 | assistant 行の tool_use | function_call／custom_tool_call |
| 計画の変化 | 計画ツールの呼び出し（下表） | update_plan の呼び出し |
| 圧縮 | isCompactSummary の行 | compacted |
| 返信 | assistant 行のテキスト | agent_message |
| ターン完了 | 次の user 行または終端 | task_complete（last_agent_message を保持） |

計画の記録の形（実機のログで確かめたもの）:

| エージェント | 記録 | 再生のしかた |
|---|---|---|
| Claude Code | `TaskCreate {subject}`、`TaskUpdate {taskId, status}` | 作成順に項目を足し、ID は結果の `toolUseResult.task.id` に合わせる。`status: deleted` で消す |
| Claude Code | `mcp__ccd_turn__update_plan`（`{items: [{content, status}], scope}`、`{advance: true}`） | items で全体を置き換え、advance で進行中の項目を完了にして次を進行中にする |
| Claude Code | `TodoWrite {todos: [{content, status}]}`（古い形） | 全体を置き換える |
| Codex | `update_plan {explanation, plan: [{step, status}]}` | 全体を置き換える。Codex 0.170 は手元の設定では計画ツールを持たず、記録が無い |

## 8. I/O・Data・API

入力（すべて既存形式の読み取り）:

| データ元 | 場所・形式 | 使う項目 |
|---|---|---|
| Herdr App（Mod） | `agents()`・`spaces()` | アドレス、状態、状態が変わった時刻、スペース・タブ、スペースの名前・フォルダー・ブランチ・マシン |
| herdr-core（feed） | `hc ls --json`、`hc get <t> --json` | アドレス、status（state・app）、status_ms、タイトル、cwd、foreground、ラベル |
| herdr ペイン状態（TUI 版） | herdr の `session.snapshot`／イベント | 状態5値、cwd、ラベル、ペインとセッションの対応 |
| Claude Code ログ | ~/.claude/projects/<project>/<session>.jsonl | ai-title、user／assistant 行、tool_use と結果、usage、タイムスタンプ |
| Codex ログ | ~/.codex/sessions/**/rollout-*.jsonl | session_meta、event_msg、計画ツール呼び出し、token_count |
| Codex 索引 | ~/.codex/session_index.jsonl | id、thread_name、updated_at |
| 宣言イベント | ~/.local/state/herdr/plugins/agent-board/board.jsonl（グローバル1本・追記型） | 下記スキーマ |
| git | スペースのフォルダーで `git --no-optional-locks diff --shortstat HEAD` | 変更ファイル数・追加・削除（スペース表示を出しているあいだ、フォルダーごとに30秒に1回まで） |

Mod と Rust の間は `herdr-agent-board feed` の JSON とする（形は `herdr-agent-board/docs/feed.md`）。feed は読んだ位置と集計結果を `~/.local/state/herdr/plugins/agent-board/feed-cache/` に保存し、次の回はそこから読む（ファイル全読みは初回のみ、各ファイル末尾32MBまで）。

宣言イベントのスキーマと実例（独自データはこれ1種のみ）:

```json
{ "session": "m5stack-mushi", "kind": "approval", "waiting_for": "you", "what": "実機での読み取り可否を判断", "since": "2026-11-21T10:30:00+09:00" }
```

| フィールド | 型 | 値 |
|---|---|---|
| session | string | セッション ID |
| kind | enum | approval／question／input／review／limit／error |
| waiting_for | string | you／人名／セッション名 |
| what | string | 待ちの内容（1行） |
| since | datetime | 待ち始めた時刻 |

書き込み口は MCP ツール board_declare（引数は上記5項目）と CLI の `declare` とし、ボード側は session と時刻で標準データへ接合する。session を省略すると、呼び出し元のペイン（`HERDR_PANE_ID`）か herdr-core のターミナル（`HC_TERMINAL_ID`）から自分のセッションを求める。

## 9. Edge Cases / Error Handling
| 条件 | 振る舞い |
|---|---|
| セッションログが読めない（権限・ACL） | その行は Herdr の情報のみで表示し、詳細は「読めない」と出す。ボード全体は落とさない |
| feed が失敗する（Mod） | `agents()` だけで一覧を出し、詳細と右下に理由を出す |
| `agents()` の状態が feed より新しい（Mod） | 次の feed までは状態のグループ（blocked は NEEDS YOU）に仮に置く |
| 宣言が残ったまま実状態が working | 実状態を優先し、宣言は stale 表示にする（F9） |
| 見出しが無いセッション | cwd 末尾名＋開始日で代替表示する |
| 計画ツールが使われていないセッション | 進捗の欄を隠す。Timeline は付ける |
| 同一 cwd に複数セッション | セッション ID で行を分ける |
| 再起動 | board.jsonl とログの再生で復元する。feed のキャッシュは消しても読み直すだけ |
| 宣言イベントの不正な行 | その行を無視し、他の宣言の取り込みは続ける |
| スペースのフォルダーが git でない・git が失敗する | 差分の規模を出さない |
| Herdr App のウィンドウが隠れている | feed の定期取得を止め、見えたら取り直す |

## 10. Assumptions
- ASSUMPTION: Herdr App の `agents()` は Herdr App のスペースにいる全エージェントを返す。スペースの外で起動した herdr-core のターミナルはボードに載らない
- ASSUMPTION: herdr の [[events]]（pane.agent_status_changed）は手で起動したペインを含む全ペインに発火する（TUI 版）。違ったら agent list の定期取得に切り替え、止まって報告する
- ASSUMPTION: ai-title と thread_name の形式は現行バージョンで維持される。変わったら見出しの代替表示で継続し、形式変更を報告する
- ASSUMPTION: エージェントは停止時に board_declare を呼ぶ。守られない場合は宣言なしとして表示が劣化するだけで、機能は壊れない（blocked は宣言なしでも NEEDS YOU に入る）
- ASSUMPTION: board_declare は MCP ツールとして Claude Code と Codex の双方へ配布できる。できなければ CLI の `declare` を代替の書き込み口にする

## 11. Supplementary Information
- Herdr App の Mod は gpui-kit（JavaScript で GPUI 要素を記述し Rust が描く）で書く。HTML・CSS・`setTimeout` は使えず、タイマーは `cx.timer`、非同期処理は `cx.spawn`。`readTextFile` は差分読みができないため、トランスクリプトは Rust の feed で読む
- herdr TUI のプラグインの UI はターミナル内 TUI のみで、サイドバー自体は書き換えられない。プラグイン用ストレージ API は無いため、宣言の置き場は自前のファイルとする。プラグインはサンドボックスなし・ユーザー権限で実行される
- herdr-core のターミナルには `HC_TERMINAL_ID` が渡る。`hc get` はセッション ID を返さない
- 全ペインの状態ボード＋クリックジャンプを行う既存プラグイン whosup、Herdr App の既存 Mod「Agent Board」（JacobAtchley/herdr-addons、画面テキストからの推測のみ）が前例として存在する
- Pi 上のセッションログ実測：総量約1.53GB・1,081件（2026-09-24〜11-18）。全件再読は前提にできないため差分読みが必須要件（F10）になっている
- 見出しの実在確認：Claude は調査した36セッションの jsonl 内に ai-title が計1,431件、Codex は session_index.jsonl の47件すべてに thread_name があった
- Codex のリミット到達はログから構造化検出できない（token_count に rate_limits が無い）ため、limit 種別は宣言依存とする
- 公式のスマホアプリは herdr-core に SSH で直接つなぎ、受信箱（Needs you・Done・Working・Idle）とターミナルを出す。Mod はデスクトップの Herdr App の中で動くため、スマホでは使えない見込み（未確認）

## 12. Open Questions
元の文書の未決定 4 件は次のとおり決着した。
- board.jsonl の置き場：グローバル1本（`~/.local/state/herdr/plugins/agent-board/board.jsonl`、`AGENT_BOARD_FILE` で差し替え可）
- 宣言の発火：モデル規約のみで担保する（MCP サーバーの instructions で依頼する）。hook による強制はしない
- ターン位置へのジャンプ：しない。フォーカスはペイン／エージェントまでとする
- kind の error：STOPPED に入れる

未決定。事実として扱うな。
- スマホの公式アプリで Mod が使えないことは実機で確かめていない

## 13. Acceptance Criteria
- [ ] Herdr App の全エージェントが、種別・見出し・状態・経過・トークン量・活動つきでボードに並ぶ（検証：herdr-core の実エージェントで目視＋feed の出力と `hc get` の突合）
- [ ] 状態変化がボードへ反映される（検証：エージェントで作業を開始・停止して表示が追随すること）
- [ ] 宣言イベントを1件追記すると、理由欄と NEEDS YOU 分類が変わる（検証：第8節の実例ペイロードで実施）
- [ ] 宣言のない blocked は理由「—（宣言なし）」で NEEDS YOU に入り、リミット宣言のあるセッションは STOPPED に入る（検証：決定表の各行を再現）
- [ ] 選択セッションの詳細に、ターンレール・Timeline・計画リスト（単純％、記録があるときだけ）・最終返信・使用量が出る（検証：Claude／Codex 各1セッション）
- [ ] Enter またはクリックで対象エージェントへフォーカスが移る（検証：ボードから2エージェントへ移動）
- [ ] スペース表示に、スペースごとの状態色・件数と最長待ち・最後の返信・活動と停滞・git 差分の規模が出る（検証：試験スペース2つで目視）
- [ ] ログが1GB超の環境でも差分読みで起動し、LLM 呼び出しがゼロである（検証：読み取りバイト数の記録とコード確認）
- [ ] `herdr-app check` に合格し、TUI 版の既存テストが通る
- [ ] Non-Goals を再確認：重み付き進捗・定時レポート・PR 連携・送信操作・スペース単位の進捗合算と使用量合計が含まれていない（検証：機能一覧の照合）
