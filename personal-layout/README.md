# 個人レイアウトの同期

`./sync-layout.sh` は `HERDR_APP_HOME`（既定 `~/.config/herdr-app`）の `layouts/my-main-board.json` にコピーします。既存ファイルが異なる場合は`layout-backups/my-main-board.json.bak.<日時>` にバックアップを作成します。同じ内容なら変更しません。`--link` はコピーの代わりにシンボリックリンクを作り、`--reload` は同期後に `herdr-app do layout.switch --name main` に続けて `herdr-app do layout.switch --name my-main-board` を実行します。詳細は `--help` を参照してください。
