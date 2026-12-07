# 個人レイアウトの同期

`./sync-layout.sh` は `HERDR_APP_HOME`（既定 `~/.config/herdr-app`）の `layouts/my-main-board.json` にコピーします。既存ファイルが異なる場合は`layout-backups/my-main-board.json.bak.<日時>` にバックアップを作成します。同じ内容なら変更しません。`--link` はコピーの代わりにシンボリックリンクを作り、`--reload` は同期後に `herdr-app do layout.switch --name main` に続けて `herdr-app do layout.switch --name my-main-board` を実行します。詳細は `--help` を参照してください。

## 関連 Mod のインストール（シンボリックリンク）

`my-main-board.json` のタブバー（`board-tabs`）右上ボタンおよびコマンドパレット連携を利用するには、`${HERDR_APP_HOME:-~/.config/herdr-app}/mods/` 配下に以下のシンボリックリンクを作成してください（`board-tabs` 未設定の場合も含む）。

```sh
MODS_DIR="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods"
REPO_ROOT="$(cd .. && pwd)" # このリポジトリのルートに合わせて調整

mkdir -p "$MODS_DIR"
ln -sfn "$REPO_ROOT/herdr-app-board-tabs" "$MODS_DIR/board-tabs"
ln -sfn "$REPO_ROOT/herdr-app-open" "$MODS_DIR/herdr-open"
ln -sfn "$REPO_ROOT/herdr-app-reopen" "$MODS_DIR/herdr-reopen"
```

- `board-tabs`（`herdr-app-board-tabs`）: 閉じたペイン・タブ・スペースの常駐追跡、コマンドパレット項目（VS Code / Finder / パス コピー / 直前に閉じたセッションを開き直す）、およびタブバー右上の 2 つのユーティリティアイコンを提供します。
- `herdr-open`（`herdr-app-open`）: タブバー右上の外部オープンボタンから開くポップアップ（VS Code で開く・Finder で表示・パスをコピー、Git ルート切替対応）。
- `herdr-reopen`（`herdr-app-reopen`）: タブバー右上の履歴ボタンから開くダイアログ（最近閉じたセッションの一覧復元および過去の Claude Code / Codex 会話再開）。

設定後は `herdr-app check` で各 Mod を検証し、必要に応じてレイアウトを切り替えて反映してください。

## 任意のキーボードショートカット（`keys.json`）

`${HERDR_APP_HOME:-~/.config/herdr-app}/keys.json` の `"global"` セクションに以下を追加すると、ショートカットキーから直接呼び出せます。

```json
{
  "global": {
    "cmd-shift-t": "board-tabs.reopen-last",
    "cmd-shift-o": "mod.open:herdr-open"
  }
}
```

- `"cmd-shift-t": "board-tabs.reopen-last"` — 直前に閉じたタブ / ペイン / スペースを即座に開き直します（Claude / Codex の会話再開にも対応）。ダイアログで選んで復元したい場合は `"mod.open:herdr-reopen"` を割り当ててください。
- `"cmd-shift-o": "mod.open:herdr-open"` — 現在の作業フォルダ用の外部オープンポップアップ（`herdr-open`）を開きます。
