//! `feed`: the board as JSON, for the Herdr App Mod.
//!
//! The same model as the terminal board, gathered from herdr-core instead of
//! Herdr's snapshot, printed once. Field by field it is described in
//! `docs/feed.md`.

use serde_json::{json, Value};

use herdr_plugin_kit::Result;

use crate::board::{DeclState, Group, Model, PaneFacts, Row};
use crate::cache::{self, Cache};
use crate::detail::{self, RAIL_TURNS, TIMELINE_EVENTS};
use crate::time;
use crate::transcript::{first_line, Session};

/// Bumped when a field changes meaning or goes away.
pub const SCHEMA: u32 = 1;
/// Minutes of activity per agent, oldest first.
const ACTIVITY_MINUTES: usize = 30;
/// Longest prompt kept per turn in the rail.
const PROMPT_CHARS: usize = 200;
/// Longest last reply sent whole.
const REPLY_CHARS: usize = 20_000;

pub fn run(pretty: bool) -> Result<()> {
    let mut cache = Cache::open(cache::dir());
    let mut model = cache.model();
    let panes = crate::hc::panes()?;
    let out = refresh(&mut model, panes, &mut cache);
    if let Err(err) = cache.save(&mut model) {
        eprintln!("agent-board: feed cache not saved: {err}");
    }
    let text = if pretty { serde_json::to_string_pretty(&out)? } else { serde_json::to_string(&out)? };
    println!("{text}");
    Ok(())
}

fn refresh(model: &mut Model, panes: Vec<PaneFacts>, cache: &mut Cache) -> Value {
    model.refresh_panes(panes, &mut |found| cache.session(found));
    build(model, time::now())
}

/// The whole board as one JSON value.
pub fn build(model: &Model, now: i64) -> Value {
    let agents: Vec<Value> = model
        .rows
        .iter()
        .map(|row| agent(row, row.session.as_ref().and_then(|p| model.sessions.get(p)), now))
        .collect();
    let groups: Vec<Value> = Group::ORDER
        .iter()
        .map(|&g| (g, model.rows.iter().filter(|r| r.group == g).count()))
        .filter(|(_, n)| *n > 0)
        .map(|(g, n)| json!({ "group": g.key(), "label": g.label(), "count": n }))
        .collect();
    json!({
        "schema": SCHEMA,
        "now": now,
        "agents": agents,
        "groups": groups,
        "stats": {
            "bytes_read": crate::tail::bytes_read(),
            "sessions": model.sessions.len(),
            "declarations": model.declarations.declarations.len(),
            "rejected_declarations": model.declarations.rejected,
        },
    })
}

fn agent(row: &Row, session: Option<&Session>, now: i64) -> Value {
    let declaration = row.decl.as_ref().map(|(d, state)| {
        json!({
            "kind": d.kind.label(),
            "waiting_for": d.waiting_for,
            "what": d.what,
            "since": d.since,
            "ago": time::ago(now - d.since_epoch()),
            "state": match state {
                DeclState::Active => "active",
                DeclState::Stale => "stale",
                DeclState::Expired => "expired",
            },
        })
    });
    let mut out = json!({
        "address": row.pane_id,
        "identity_verified": row.session.is_some(),
        "declaration_pane_verified": row.decl.as_ref().is_some_and(|(d, _)| d.pane.as_deref() == Some(row.pane_id.as_str())),
        "group": row.group.key(),
        "group_label": row.group.label(),
        "state": row.state,
        "kind": row.kind,
        "agent": row.agent,
        "title": row.title,
        "place": row.place,
        "cwd": row.cwd,
        "elapsed": row.elapsed,
        "tokens": row.tokens,
        "tokens_label": row.tokens.map(detail::tokens),
        "progress": row.progress,
        "declaration": declaration,
        "reason": row.reason(now),
        "stalled_minutes": crate::ui::stalled(row, session, now),
        "unreadable": row.unreadable,
        "session": Value::Null,
        "activity": vec![0u32; ACTIVITY_MINUTES],
        "usage": Value::Null,
        "plan": [],
        "turns": { "count": 0, "skipped": 0, "items": [] },
        "timeline": [],
        "last_reply": Value::Null,
    });
    let Some(s) = session else { return out };

    let skip_turns = s.turns.len().saturating_sub(RAIL_TURNS);
    let turns: Vec<Value> = s
        .turns
        .iter()
        .enumerate()
        .skip(skip_turns)
        .map(|(i, t)| {
            json!({
                "index": i + 1,
                "start": t.start,
                "clock": time::clock(t.start, now),
                "prompt": cut(&first_line(&t.prompt), PROMPT_CHARS),
                "reply": t.reply.as_deref().map(first_line).map(|r| cut(&r, PROMPT_CHARS)),
                "done": t.done,
            })
        })
        .collect();
    let skip_events = s.timeline.len().saturating_sub(TIMELINE_EVENTS);
    let timeline: Vec<Value> = s
        .timeline
        .iter()
        .skip(skip_events)
        .map(|e| json!({ "at": e.at, "clock": time::clock(e.at, now), "kind": e.kind.label(), "text": e.text }))
        .collect();
    let u = &s.usage;
    out["session"] = json!({
        "id": s.id,
        "path": s.path(),
        "truncated": s.truncated(),
        "started": s.started,
        "last_event": s.last_event,
    });
    out["activity"] = json!(s.activity(now, ACTIVITY_MINUTES));
    out["usage"] = json!({
        "input": u.input,
        "output": u.output,
        "cache_read": u.cache_read,
        "cache_write": u.cache_write,
        "total": u.total,
    });
    out["plan"] = s
        .plan
        .iter()
        .map(|p| json!({ "text": p.text, "status": p.status, "done": p.done() }))
        .collect();
    out["turns"] = json!({ "count": s.turns.len(), "skipped": skip_turns, "items": turns });
    out["timeline"] = json!(timeline);
    out["last_reply"] = json!(s.last_reply.as_deref().map(|r| cut(r, REPLY_CHARS)));
    out
}

fn cut(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", &text[..i]),
        None => text.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::io::Write;
    use std::path::{Path, PathBuf};

    use serde_json::json;

    use super::*;
    use crate::board::parse_terminals;
    use crate::declare::{DeclKind, Declaration};
    use crate::locate::Locator;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("agent-board-feed-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    const CODEX_ID: &str = "01a24531-a25f-7a10-8dd3-9517ec74c00b";
    const CLAUDE_ID: &str = "237595a6-3a46-4d61-9722-f33e5eb23c41";

    /// What `hc ls --json` and `hc get <t> --json` print for a Claude Code
    /// agent, a Codex agent and a plain shell (trimmed to the fields read).
    fn hc_output() -> (Value, HashMap<String, Value>) {
        let ls = json!({"hidden_finished": 0, "terminals": [
            {"address": "t1", "agent": "zsh", "cwd": "/Users/me", "state": "live", "turn": 0},
            {"address": "t3", "agent": "claude", "cwd": "/w", "name": "fix", "state": "live", "turn": 2},
            {"address": "t4", "agent": "codex", "cwd": "/repo", "state": "live", "turn": 1},
            {"address": "t5", "agent": "claude", "cwd": "/w", "state": "finished", "turn": 1}
        ]});
        let details = HashMap::from([
            ("t1".to_string(), json!({"address": "t1", "cwd": "/Users/me", "foreground": {"name": "zsh", "cwd": "/Users/me"},
                "status": null, "status_ms": null, "title": " ~ ", "labels": {}})),
            ("t3".to_string(), json!({"address": "t3", "cwd": "/w", "name": "fix",
                "foreground": {"argv": ["claude"], "cwd": "/w", "name": "claude"},
                "status": {"app": "claude-code", "state": "blocked"}, "status_ms": 1_000_000,
                "title": "✳ 直す", "labels": {"herdr.space": "s1", "herdr.tab": "k2"}})),
            ("t4".to_string(), json!({"address": "t4", "cwd": "/repo",
                "foreground": {"argv": ["codex"], "cwd": "/repo", "name": "codex"},
                "status": {"app": "codex", "state": "working"}, "status_ms": 1_000_000,
                "title": "答える | repo", "labels": {}})),
        ]);
        (ls, details)
    }

    fn write_home(home: &Path) -> (PathBuf, PathBuf) {
        let claude_dir = home.join(".claude/projects/-w");
        std::fs::create_dir_all(&claude_dir).unwrap();
        let claude = claude_dir.join(format!("{CLAUDE_ID}.jsonl"));
        std::fs::write(&claude, [
            r#"{"type":"user","timestamp":"2026-11-21T01:00:00Z","cwd":"/w","message":{"role":"user","content":"直して"}}"#,
            r#"{"type":"assistant","timestamp":"2026-11-21T01:00:05Z","message":{"id":"m1","content":[{"type":"tool_use","name":"TodoWrite","input":{"todos":[{"content":"A","status":"completed"},{"content":"B","status":"in_progress"}]}}],"usage":{"input_tokens":10,"output_tokens":5,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000}}}"#,
            r#"{"type":"assistant","timestamp":"2026-11-21T01:00:09Z","message":{"id":"m2","content":[{"type":"text","text":"承認してください\n詳細"}],"usage":{"input_tokens":1,"output_tokens":2}}}"#,
            r#"{"type":"ai-title","aiTitle":"直す"}"#,
            "",
        ].join("\n")).unwrap();

        let codex_dir = home.join(".codex/sessions/2026/11/21");
        std::fs::create_dir_all(&codex_dir).unwrap();
        let codex = codex_dir.join(format!("rollout-2026-11-21T00-00-00-{CODEX_ID}.jsonl"));
        std::fs::write(&codex, [
            format!(r#"{{"timestamp":"2026-11-21T00:00:00Z","type":"session_meta","payload":{{"id":"{CODEX_ID}","cwd":"/repo","timestamp":"2026-11-21T00:00:00Z"}}}}"#),
            r#"{"timestamp":"2026-11-21T00:00:01Z","type":"event_msg","payload":{"type":"task_started"}}"#.into(),
            r#"{"timestamp":"2026-11-21T00:00:01Z","type":"event_msg","payload":{"type":"user_message","message":"1+1 は?"}}"#.into(),
            r#"{"timestamp":"2026-11-21T00:00:04Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"output_tokens":20,"cached_input_tokens":50,"total_tokens":120}}}}"#.into(),
            String::new(),
        ].join("\n")).unwrap();
        std::fs::write(
            home.join(".codex/session_index.jsonl"),
            format!("{{\"id\":\"{CODEX_ID}\",\"thread_name\":\"答える\"}}\n"),
        )
        .unwrap();
        (claude, codex)
    }

    fn model_at(home: &Path) -> Model {
        std::env::set_var("AGENT_BOARD_FILE", "/nonexistent-agent-board/board.jsonl");
        let mut model = Model::new();
        model.locator = Locator::with_home(home);
        model
    }

    fn verified_panes(home: &Path, ls: &Value, details: &std::collections::HashMap<String, Value>) -> Vec<PaneFacts> {
        let mut panes = parse_terminals(ls, details, 1_000_000);
        let claude = home.join(".claude/projects/-w").join(format!("{CLAUDE_ID}.jsonl"));
        let codex = home.join(".codex/sessions/2026/11/21").join(format!("rollout-2026-11-21T00-00-00-{CODEX_ID}.jsonl"));
        for pane in &mut panes {
            if pane.pane_id == "t3" { pane.set_test_session_path(&claude); }
            if pane.pane_id == "t4" { pane.set_test_session_path(&codex); }
        }
        panes
    }

    fn by_address<'a>(out: &'a Value, address: &str) -> &'a Value {
        out["agents"].as_array().unwrap().iter().find(|a| a["address"] == address).unwrap()
    }

    #[test]
    fn terminals_become_agent_panes() {
        let (ls, details) = hc_output();
        let panes = parse_terminals(&ls, &details, 1_000_000 + 125_000);
        // The shell and the finished terminal are not agents on the board.
        let ids: Vec<_> = panes.iter().map(|p| p.pane_id.as_str()).collect();
        assert_eq!(ids, ["t3", "t4"]);
        let hint = crate::board::hint_in(panes.clone(), "t4").unwrap();
        assert_eq!(hint.title.as_deref(), Some("答える"));
        assert_eq!(hint.cwds, ["/repo"]);
        let hint = crate::board::hint_in(panes, "t3").unwrap();
        assert_eq!(hint.title.as_deref(), Some("直す"));
    }

    #[test]
    fn statusless_child_agent_is_present_in_the_feed() {
        let (mut ls, mut details) = hc_output();
        ls["terminals"].as_array_mut().unwrap().push(json!({
            "address": "t6", "agent": "codex", "cwd": "/repo", "state": "live", "turn": 0,
            "parent": "t4"
        }));
        details.insert("t6".into(), json!({
            "address": "t6", "cwd": "/repo", "foreground": {"argv": ["codex"], "cwd": "/repo", "name": "codex"},
            "status": null, "status_ms": null, "title": "子 worker", "labels": {}
        }));

        let panes = parse_terminals(&ls, &details, 1_000_000);
        std::env::set_var("AGENT_BOARD_FILE", "/nonexistent-agent-board/board.jsonl");
        let mut model = Model::new();
        model.refresh_panes(panes, &mut |_| None);
        let out = build(&model, 1_000_000);
        let child = by_address(&out, "t6");
        assert_eq!(child["kind"], "codex");
        assert_eq!(child["state"], "unknown");
        assert_eq!(child["title"], "子 worker");
    }

    #[test]
    fn hc_output_and_transcripts_make_the_feed() {
        let home = temp("build");
        write_home(&home);
        let (ls, details) = hc_output();
        let mut model = model_at(&home);
        model.declarations.declarations.push(Declaration {
            session: CLAUDE_ID.into(),
            kind: DeclKind::Approval,
            waiting_for: "you".into(),
            what: "実機で確認".into(),
            since: "2026-11-21T01:00:10Z".into(),
            pane: None,
        });
        let now = time::parse("2026-11-21T01:05:00Z").unwrap();
        model.refresh_panes(verified_panes(&home, &ls, &details), &mut |_| None);
        let out = build(&model, now);

        assert_eq!(out["schema"], SCHEMA);
        assert_eq!(out["groups"][0], json!({"group": "needs_you", "label": "NEEDS YOU", "count": 1}));
        let claude = by_address(&out, "t3");
        // herdr-core's blocked plus a declaration waiting on you.
        assert_eq!(claude["group"], "needs_you");
        assert_eq!(claude["state"], "blocked");
        assert_eq!(claude["kind"], "claude");
        assert_eq!(claude["title"], "直す");
        assert_eq!(claude["place"], "s1/k2");
        assert_eq!(claude["session"]["id"], CLAUDE_ID);
        assert_eq!(claude["declaration"]["state"], "active");
        assert_eq!(claude["reason"], "approval · you · 実機で確認 · 4m");
        assert_eq!(claude["progress"], 50);
        assert_eq!(claude["plan"][1], json!({"text": "B", "status": "in_progress", "done": false}));
        assert_eq!(claude["usage"]["total"], 118);
        assert_eq!(claude["usage"]["cache_read"], 1000);
        assert_eq!(claude["tokens_label"], "118");
        assert_eq!(claude["turns"]["count"], 1);
        assert_eq!(claude["turns"]["items"][0]["prompt"], "直して");
        assert_eq!(claude["turns"]["items"][0]["reply"], "承認してください");
        assert_eq!(claude["last_reply"], "承認してください\n詳細");
        assert_eq!(claude["activity"].as_array().unwrap().len(), 30);
        // One tool call and one reply, in the minute five minutes ago.
        assert_eq!(claude["activity"][24], 2);
        assert_eq!(claude["timeline"][0]["kind"], "turn");
        assert_eq!(claude["stalled_minutes"], Value::Null);

        let codex = by_address(&out, "t4");
        assert_eq!(codex["group"], "working");
        assert_eq!(codex["kind"], "codex");
        assert_eq!(codex["title"], "答える");
        assert_eq!(codex["session"]["id"], CODEX_ID);
        assert_eq!(codex["tokens"], 120);
        // Working, with nothing new since 00:00:04.
        assert_eq!(codex["stalled_minutes"], 64);
        let earlier = build(&model, time::parse("2026-11-21T00:09:00Z").unwrap());
        assert_eq!(by_address(&earlier, "t4")["stalled_minutes"], Value::Null);
    }

    #[test]
    fn same_directory_does_not_claim_unrelated_transcript() {
        let home = temp("no-session-identity");
        write_home(&home);
        let (ls, details) = hc_output();
        let mut model = model_at(&home);
        model.refresh_panes(parse_terminals(&ls, &details, 1_000_000), &mut |_| None);
        let out = build(&model, 1_000_000);
        for id in ["t3", "t4"] {
            let row = by_address(&out, id);
            assert_eq!(row["identity_verified"], false);
            assert!(row["session"].is_null());
            assert!(row["last_reply"].is_null());
        }
    }

    #[test]
    fn unresolved_reference_never_uses_another_session_in_same_directory() {
        let home = temp("missing-reference");
        write_home(&home);
        let (ls, details) = hc_output();
        let mut panes = parse_terminals(&ls, &details, 1_000_000);
        for pane in &mut panes {
            pane.set_test_session_path(&home.join("does-not-exist.jsonl"));
        }
        let mut model = model_at(&home);
        model.refresh_panes(panes, &mut |_| None);
        let out = build(&model, 1_000_000);
        for id in ["t3", "t4"] {
            let row = by_address(&out, id);
            assert_eq!(row["identity_verified"], false);
            assert!(row["session"].is_null());
            assert!(row["last_reply"].is_null());
        }
    }

    #[test]
    fn pane_declaration_is_identified_without_a_session_reference() {
        let home = temp("pane-declaration");
        write_home(&home);
        let (ls, details) = hc_output();
        let mut model = model_at(&home);
        model.declarations.declarations.push(Declaration {
            session: "unresolved".into(), kind: DeclKind::Question,
            waiting_for: "worker".into(), what: "待っています".into(),
            since: "2026-11-21T01:00:10Z".into(), pane: Some("t3".into()),
        });
        model.refresh_panes(parse_terminals(&ls, &details, 1_000_000), &mut |_| None);
        let out = build(&model, time::parse("2026-11-21T01:05:00Z").unwrap());
        let row = by_address(&out, "t3");
        assert_eq!(row["identity_verified"], false);
        assert_eq!(row["declaration_pane_verified"], true);
        assert_eq!(row["group"], "waiting_on_others");
        assert_eq!(row["declaration"]["what"], "待っています");
    }

    #[test]
    fn undeclared_blocked_is_needs_you_with_its_own_reason() {
        let home = temp("undeclared");
        write_home(&home);
        let (ls, details) = hc_output();
        let mut model = model_at(&home);
        model.refresh_panes(parse_terminals(&ls, &details, 1_000_000), &mut |_| None);
        let out = build(&model, time::parse("2026-11-21T01:05:00Z").unwrap());
        let claude = by_address(&out, "t3");
        assert_eq!(claude["state"], "blocked");
        assert_eq!(claude["group"], "needs_you");
        assert_eq!(claude["declaration"], Value::Null);
        assert_eq!(claude["reason"], crate::board::UNDECLARED);
    }

    #[test]
    fn a_later_run_continues_from_the_cache() {
        let home = temp("cache");
        let (claude, _) = write_home(&home);
        let (ls, details) = hc_output();
        let dir = temp("cache-dir");
        std::env::set_var("AGENT_BOARD_FILE", "/nonexistent-agent-board/board.jsonl");

        let mut cache = Cache::open(Some(dir.clone()));
        let mut model = cache.model();
        model.locator.set_home(&home);
        model.refresh_panes(verified_panes(&home, &ls, &details), &mut |f| cache.session(f));
        cache.save(&mut model).unwrap();
        let first_len = std::fs::metadata(&claude).unwrap().len();
        assert!(dir.join(format!("sessions/{CLAUDE_ID}.json")).is_file());
        assert!(dir.join("state.json").is_file());

        // The agent writes a new turn, and its last line is still unfinished.
        let mut file = std::fs::OpenOptions::new().append(true).open(&claude).unwrap();
        let next = r#"{"type":"user","timestamp":"2026-11-21T01:10:00Z","message":{"role":"user","content":"次へ"}}"#;
        write!(file, "{next}\n{{\"type\":\"assistant\"").unwrap();

        let mut cache = Cache::open(Some(dir.clone()));
        let mut model = cache.model();
        model.locator.set_home(&home);
        model.refresh_panes(verified_panes(&home, &ls, &details), &mut |f| cache.session(f));
        let session = model.sessions.values().find(|s| s.id == CLAUDE_ID).unwrap();
        // Two turns: the first from the cache, the second read just now.
        assert_eq!(session.turns.len(), 2);
        assert_eq!(session.turns[0].prompt, "直して");
        assert_eq!(session.turns[1].prompt, "次へ");
        // It read on from where the first run stopped; the unfinished line
        // is held back, not parsed.
        let grown = std::fs::metadata(&claude).unwrap().len();
        assert_eq!(session.offset(), grown);
        assert!(session.offset() > first_len);
        assert_eq!(session.last_reply.as_deref(), Some("承認してください\n詳細"));
        cache.save(&mut model).unwrap();
    }
}
