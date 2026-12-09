# herdr-app-cos

COS（chief-of-staff の `cos`）のプロジェクトを Herdr App のスペース、タスクをタブとして開く連携層です。CLI `bin/herdr-cos`（Node）と、それを呼ぶ Mod でできています。プロジェクト・タスク・ロック・記録はコアの `cos` が持ち、ここではスペースとタブを探すか作り、その中で `cos` を起動するだけです。コアとの JSON 契約は [docs/cos-json-contract.md](../docs/cos-json-contract.md) にあります。

## 使い方

```sh
herdr-cos project open <slug>                 # スペース <slug> とタブ orchestrator（cos start --project <slug>）
herdr-cos project new <slug> [--root <path> | --clone <url>] [--name <名前>] [--memory]
herdr-cos task open <task> [--project <slug>] # タブ <task> で cos task start <task> --role lead
herdr-cos task new [<task>] --project <slug> [--title <題名>] [--repo <name>]... [--base <ref>] [--brief <file>]
```

`--json` を付けると結果を 1 つの JSON で出します。オーケストレーターやリードは端末からこの CLI を使い、オーナーはコマンドパレットの「COS: プロジェクト・タスクを開く／作る…」から開くダイアログで 4 つの操作を選びます。

`cos` と `herdr-app` は PATH から探し、見つからなければ `~/.local/bin` を見ます。`HERDR_COS_CORE`・`HERDR_COS_HERDR_APP`・`HERDR_COS_HC` で差し替えられます。

## スペースとタブの決め方

| 場面 | 動き |
| --- | --- |
| プロジェクトのスペース | `folder` が作業場所 `~/COS/projects/<slug>` のローカルのスペースを選ぶ。名前を付け直したスペースもそのまま使い、名前は変えない |
| スペースがない | `space.new`（名前は slug。同じ名前のスペースが別の folder にあれば `<slug>-2` から空いている番号） |
| オーケストレーター稼働中 | 作らずに、コアのロックの pid を持つ端末（`hc get` の pid とその親プロセスで照合）があるタブを選ぶ。タブ名では判断しないので、停止した `orchestrator` と稼働中の `orchestrator-2` が並んでいても後者を選ぶ。見つからなければスペースだけ選び、タブは選ばない |
| オーケストレーター停止中 | タブ `orchestrator` を開く。停止した同名タブがあれば残して `orchestrator-2` から番号を付ける |
| リード稼働中 | コアの `lead.pid` を持つ端末のタブを（名前を変えたタブでも）選ぶ。見つからなければスペースだけ選び、同名のタブは選ばず新しくも作らない |
| リード停止中でタスク名のタブがある | そのタブを選ぶだけ |

pid の照合は全端末へ同時に `hc get` を送り、全体で 5 秒を上限にします。
| タブがない | `tab.new {space, name: <task>, folder, argv: cos task start … --role lead}` |
| タスク ID がすでにある | コアが終了コード 4 を返し、何も開かない（番号は付けない） |
| コアが失敗 | Herdr App には何もしない。コアの終了コードを返す |

全体用タスク（`--global`）は Phase 1 では扱いません。

## インストール

```sh
ln -s "$PWD/herdr-app-cos" ~/.config/herdr-app/mods/herdr-cos
ln -s "$PWD/herdr-app-cos/bin/herdr-cos" ~/.local/bin/herdr-cos   # 端末から使う場合
herdr-app check ~/.config/herdr-app/mods/herdr-cos
```

Mod は `mods/herdr-cos/bin/herdr-cos` を node で実行するので、Mod の名前は `herdr-cos` にしてください。

## 開発

```sh
node --test herdr-app-cos/tests
```

テストはコアと Herdr App を置き換えて確かめます。`tests/fakes.mjs` が関数として、`tests/stubs/cos`・`tests/stubs/herdr-app` が実行ファイルとして代わりを務めます。
