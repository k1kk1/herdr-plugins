# COS コアとの JSON 契約（herdr-cos が読むもの）

`herdr-app-cos` の CLI `herdr-cos` は、chief-of-staff の `cos` が `--json` で返す 1 つの JSON オブジェクトだけを使います。コアの内部モジュールは読みません。契約の正本は chief-of-staff 側の設計書（`tasks/herdr-commands-design-20261209/design.md` の 4 章「連携層との境界（JSON 契約）」と 5.3 節 `task.json`）で、正式化後は chief-of-staff の `docs/` の仕様文書が正本になります。ここには herdr-cos が実際に頼っている部分だけを書きます。

## 呼ぶコマンド

| herdr-cos | 呼ぶコア | 期待する schema |
| --- | --- | --- |
| `project new <slug>` | `cos project new <slug> [--name] [--root \| --clone] [--memory] --json` | `cos.project/1` |
| `project open <slug>` | `cos project show <slug> --json` | `cos.project/1` |
| `task new [<task>]` | `cos task new <task> [--project] [--title] [--repo]… [--base] [--branch] [--no-worktree] [--brief] --json` → `cos project show <slug> --json` | `cos.task/1` → `cos.project/1` |
| `task open <task>` | `cos task show <task> [--project] --json` → `cos project show <slug> --json` | `cos.task/1` → `cos.project/1` |

タブの中で起動するのは `cos start --project <slug>`（オーケストレーター）と `cos task start <task> --project <slug> --role lead`（リード）です。

## 読み方

- `schema` は `<名前>/<数字>`。名前ごとに対応する数字（いまはすべて 1）と違えば止まります（終了コード 1・`error.code: "schema"`）。
- `ok:false`・`cos.error/1`・終了コードが 0 以外のどれかなら失敗とし、Herdr App には何もしません。コアの `error.code`・`message`・`hint` と終了コード（2・3・4 など）をそのまま返します。
- プロジェクトは `reply.project`（なければ `reply` 自身）から `slug`・`workspace`（絶対パス）・`orchestrator.running`・`orchestrator.pid` を読みます。稼働中のときは `pid`（ロックを持つ `cos` のプロセス）を `hc get <端末> --json` の `pid`・`foreground.pid` と、`ps` で辿った親プロセスで突き合わせてタブを決めます。
- タスクは `reply.task`（なければ `reply` 自身）から `id`・`scope`・`project`・`status`・`title` を読みます。
- リードが稼働中かは `task.lead.running`（`orchestrator` と同じ形。コアの `cos task show` が返す）を優先し、なければ `sessions[]` の `role: "lead"` かつ `running: true` を見ます。稼働中のタブはオーケストレーターと同じく `task.lead.pid` で突き合わせます。

## herdr-cos の出力

`--json` のとき stdout に 1 つの JSON を出します。

| schema | 中身 |
| --- | --- |
| `herdr-cos.project/1` | `action` `project{slug,workspace}` `core{schema,created}` `space{id,name,folder,created}` `tab{id,name,created}` `orchestrator`（`started`・`running`・`running_elsewhere`・`running_unlocated`） `steps[]`（実行した `herdr-app do`） |
| `herdr-cos.task/1` | `action` `task{id,project,status,title}` `project` `core` `space` `tab` `lead`（`started`・`running`・`stopped`・`running_elsewhere`・`running_unlocated`） `steps[]` |
| `herdr-cos.error/1` | `error{code,message,hint}` `exit` `core`（コアのエラーをそのまま） `steps[]`（失敗までに実行したもの） |
