//! `board_declare` as an MCP tool, over stdio.
//!
//! Claude Code and Codex both start MCP servers as child processes of the
//! agent, so this process inherits the agent's pane (`HERDR_PANE_ID`, or
//! herdr-core's `HC_TERMINAL_ID`) and can find the agent's own session
//! without the model having to know its id.
//! Only one tool, and it only appends to `board.jsonl`.

use std::io::{BufRead, Write};

use serde_json::{json, Value};

use crate::declare::DeclKind;

const PROTOCOL: &str = "2025-06-18";

pub fn serve() -> anyhow::Result<()> {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(request) = serde_json::from_str::<Value>(&line) else {
            write(&mut stdout, &error(Value::Null, -32700, "parse error"))?;
            continue;
        };
        if let Some(response) = handle(&request) {
            write(&mut stdout, &response)?;
        }
    }
    Ok(())
}

fn write(out: &mut impl Write, value: &Value) -> std::io::Result<()> {
    let mut text = serde_json::to_string(value)?;
    text.push('\n');
    out.write_all(text.as_bytes())?;
    out.flush()
}

fn error(id: Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn ok(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

/// One JSON-RPC message in, at most one out (notifications get none).
pub fn handle(request: &Value) -> Option<Value> {
    let id = request.get("id").cloned();
    let method = request.get("method").and_then(Value::as_str).unwrap_or("");
    let id = id?;
    Some(match method {
        "initialize" => {
            let version = request["params"]["protocolVersion"].as_str().unwrap_or(PROTOCOL);
            ok(
                id,
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": { "listChanged": false } },
                    "serverInfo": { "name": "agent-board", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": "作業を止めてターンを終えるときは、止まった理由を board_declare で1回宣言する（あなたの判断待ち・他者待ち・リミット・エラーなど）。"
                }),
            )
        }
        "ping" => ok(id, json!({})),
        "tools/list" => ok(id, json!({ "tools": [tool_schema()] })),
        "tools/call" => {
            let params = &request["params"];
            if params["name"].as_str() != Some("board_declare") {
                return Some(error(id, -32602, "unknown tool"));
            }
            match call(&params["arguments"]) {
                Ok(text) => ok(id, json!({ "content": [{ "type": "text", "text": text }] })),
                Err(err) => ok(
                    id,
                    json!({ "content": [{ "type": "text", "text": format!("{err:#}") }], "isError": true }),
                ),
            }
        }
        _ => error(id, -32601, "method not found"),
    })
}

fn tool_schema() -> Value {
    json!({
        "name": "board_declare",
        "description": "Agent Board に、このセッションが止まった理由を1件記録する。ターンを終えて人や他者を待つとき、リミットやエラーで止まるときに呼ぶ。追記のみで、読み返しや取り消しはない。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "kind": { "type": "string", "enum": DeclKind::ALL, "description": "止まった種類" },
                "waiting_for": { "type": "string", "description": "誰を待つか。オーナーなら you、それ以外は人名かセッション名" },
                "what": { "type": "string", "description": "待ちの内容（1行）" },
                "session": { "type": "string", "description": "セッション ID。省略すると呼び出し元のペイン（Herdr）かターミナル（herdr-core）から求める" },
                "since": { "type": "string", "description": "待ち始めた時刻（RFC 3339）。省略すると現在時刻" }
            },
            "required": ["kind", "waiting_for", "what"]
        }
    })
}

fn call(args: &Value) -> anyhow::Result<String> {
    let text = |key: &str| args.get(key).and_then(Value::as_str).map(str::to_string);
    let decl = crate::build_declaration(
        text("kind").unwrap_or_default().as_str(),
        text("waiting_for").unwrap_or_default(),
        text("what").unwrap_or_default(),
        text("session"),
        text("since"),
    )?;
    let path = crate::declare::append(&decl)?;
    Ok(format!(
        "declared {} / {} for session {} ({})",
        decl.kind.label(),
        decl.waiting_for,
        decl.session,
        path.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notifications_get_no_reply() {
        assert!(handle(&json!({"jsonrpc":"2.0","method":"notifications/initialized"})).is_none());
    }

    #[test]
    fn lists_exactly_one_tool() {
        let reply = handle(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"})).unwrap();
        let tools = reply["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0]["name"], "board_declare");
    }

    #[test]
    fn initialize_echoes_the_client_version() {
        let reply = handle(&json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}})).unwrap();
        assert_eq!(reply["result"]["protocolVersion"], "2025-03-26");
    }

    #[test]
    fn a_bad_kind_is_a_tool_error_not_a_crash() {
        let reply = handle(&json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"board_declare","arguments":{"kind":"nap","waiting_for":"you","what":"x","session":"s"}}})).unwrap();
        assert_eq!(reply["result"]["isError"], true);
    }
}
