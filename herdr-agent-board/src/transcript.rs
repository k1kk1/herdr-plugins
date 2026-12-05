//! Projecting a Claude Code or Codex transcript onto the board.
//!
//! Everything here is a mechanical reading of the standard logs: no model is
//! asked anything, nothing is written back. Both formats are private, so each
//! line is read defensively — an unknown or malformed line is skipped, never
//! an error.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::tail::Tail;
use crate::time;

/// Events kept for the timeline. Older ones are dropped, not the session.
const TIMELINE_CAP: usize = 600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Claude,
    Codex,
}

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Kind::Claude => "Claude",
            Kind::Codex => "Codex",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EventKind {
    TurnStart,
    Tool,
    Plan,
    Compact,
    Reply,
    TurnEnd,
}

impl EventKind {
    pub fn label(self) -> &'static str {
        match self {
            EventKind::TurnStart => "turn",
            EventKind::Tool => "tool",
            EventKind::Plan => "plan",
            EventKind::Compact => "compact",
            EventKind::Reply => "reply",
            EventKind::TurnEnd => "done",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Event {
    pub at: i64,
    pub kind: EventKind,
    pub text: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Turn {
    pub start: i64,
    pub prompt: String,
    pub reply: Option<String>,
    pub done: bool,
    /// The agent has produced output in this turn, so later user-role
    /// messages are not its prompt.
    answered: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlanItem {
    pub id: Option<String>,
    pub text: String,
    pub status: String,
}

impl PlanItem {
    pub fn done(&self) -> bool {
        matches!(self.status.as_str(), "completed" | "done")
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// What the row shows as the session's token amount.
    pub total: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum ReplySource { Claude, CodexEvent, CodexResponse }

/// Serializable as a whole, reading position included, for `feed`'s cache.
#[derive(Debug, Serialize, Deserialize)]
pub struct Session {
    pub kind: Kind,
    pub id: String,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub started: Option<i64>,
    pub last_event: Option<i64>,
    pub turns: Vec<Turn>,
    pub timeline: Vec<Event>,
    pub plan: Vec<PlanItem>,
    pub last_reply: Option<String>,
    pub usage: Usage,
    /// Counts derived while reading the transcript stream, by epoch minute.
    activity: BTreeMap<i64, u32>,
    /// Codex emits the same reply in both response_item and event_msg.
    activity_reply: Option<(String, i64, ReplySource)>,
    tail: Tail,
    /// Claude repeats a message's usage on every content block of it.
    seen_messages: HashSet<String>,
}

impl Session {
    pub fn open(kind: Kind, id: impl Into<String>, path: impl Into<PathBuf>) -> Self {
        Self {
            kind,
            id: id.into(),
            cwd: None,
            title: None,
            started: None,
            last_event: None,
            turns: Vec::new(),
            timeline: Vec::new(),
            plan: Vec::new(),
            last_reply: None,
            usage: Usage::default(),
            activity: BTreeMap::new(),
            activity_reply: None,
            tail: Tail::new(path),
            seen_messages: HashSet::new(),
        }
    }

    pub fn path(&self) -> &Path {
        self.tail.path()
    }

    pub fn truncated(&self) -> bool {
        self.tail.truncated
    }

    /// How far into the transcript this session has read.
    pub fn offset(&self) -> u64 {
        self.tail.offset()
    }

    /// Read whatever was appended since last time.
    pub fn refresh(&mut self) -> std::io::Result<()> {
        match self.tail.read_new()? {
            Some(lines) => {
                for line in lines {
                    self.feed(&line);
                }
            }
            None => {
                // Replaced underneath us: start over from the new file.
                let fresh = Session::open(self.kind, self.id.clone(), self.path().to_path_buf());
                *self = fresh;
                return self.refresh();
            }
        }
        Ok(())
    }

    /// Plan progress as a whole percentage of leaf items, or `None` without a plan.
    pub fn progress(&self) -> Option<u32> {
        progress(&self.plan)
    }

    /// Oldest to newest minute buckets, including the current minute.
    pub fn activity(&self, now: i64, minutes: usize) -> Vec<u32> {
        let end = now.div_euclid(60);
        (0..minutes).map(|i| {
            let minute = end - (minutes - 1 - i) as i64;
            self.activity.get(&minute).copied().unwrap_or(0)
        }).collect()
    }

    pub fn feed(&mut self, line: &str) {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            return;
        };
        match self.kind {
            Kind::Claude => self.feed_claude(&value),
            Kind::Codex => self.feed_codex(&value),
        }
    }

    fn event(&mut self, at: Option<i64>, kind: EventKind, text: String) {
        if kind == EventKind::Tool { self.count_activity(at); }
        let at = at.or(self.last_event).unwrap_or(0);
        self.last_event = Some(self.last_event.map_or(at, |last| last.max(at)));
        self.timeline.push(Event { at, kind, text });
        if self.timeline.len() > TIMELINE_CAP {
            let excess = self.timeline.len() - TIMELINE_CAP;
            self.timeline.drain(..excess);
        }
    }

    fn count_activity(&mut self, at: Option<i64>) {
        let Some(at) = at.filter(|&at| at > 0) else { return };
        let minute = at.div_euclid(60);
        *self.activity.entry(minute).or_default() += 1;
        // Keep a bounded window independent of the capped timeline.
        if let Some(&newest) = self.activity.keys().next_back() {
            self.activity.retain(|&m, _| m >= newest - 29);
        }
    }

    fn begin_turn(&mut self, at: Option<i64>, prompt: String) {
        self.end_turn(at);
        self.turns.push(Turn {
            start: at.or(self.last_event).unwrap_or(0),
            prompt: prompt.clone(),
            ..Turn::default()
        });
        self.event(at, EventKind::TurnStart, first_line(&prompt));
    }

    fn end_turn(&mut self, at: Option<i64>) {
        if let Some(turn) = self.turns.last_mut() {
            if !turn.done {
                turn.done = true;
                self.event(at, EventKind::TurnEnd, String::new());
            }
        }
    }

    fn reply(&mut self, at: Option<i64>, text: String, source: ReplySource) {
        if text.trim().is_empty() {
            return;
        }
        let duplicate = match (&self.activity_reply, at) {
            (Some((last, when, last_source)), Some(at)) => {
                source != ReplySource::Claude && *last_source != ReplySource::Claude
                    && source != *last_source && last == &text && at.abs_diff(*when) <= 5
            }
            _ => false,
        };
        if duplicate {
            self.activity_reply = None;
        } else {
            self.count_activity(at);
            self.activity_reply = at.map(|when| (text.clone(), when, source));
        }
        if let Some(turn) = self.turns.last_mut() {
            turn.reply = Some(text.clone());
            turn.answered = true;
        }
        self.event(at, EventKind::Reply, first_line(&text));
        self.last_reply = Some(text);
    }

    fn tool(&mut self, at: Option<i64>, name: &str, input: &Value) {
        if let Some(turn) = self.turns.last_mut() {
            turn.answered = true;
        }
        let summary = tool_summary(name, input);
        self.event(at, EventKind::Tool, summary);
    }

    // ----- Claude Code ------------------------------------------------------

    fn feed_claude(&mut self, v: &Value) {
        let at = v.get("timestamp").and_then(Value::as_str).and_then(time::parse);
        if self.cwd.is_none() {
            if let Some(cwd) = v.get("cwd").and_then(Value::as_str) {
                self.cwd = Some(cwd.to_string());
            }
        }
        if self.started.is_none() {
            self.started = at;
        }
        match v.get("type").and_then(Value::as_str) {
            Some("ai-title") => {
                if let Some(title) = v.get("aiTitle").and_then(Value::as_str) {
                    self.title = Some(title.to_string());
                }
            }
            Some("user") => {
                if v.get("isMeta").and_then(Value::as_bool) == Some(true)
                    || v.get("isSidechain").and_then(Value::as_bool) == Some(true)
                {
                    return;
                }
                let content = &v["message"]["content"];
                if is_tool_result(content) {
                    return;
                }
                let text = claude_text(content);
                if v.get("isCompactSummary").and_then(Value::as_bool) == Some(true) {
                    self.event(at, EventKind::Compact, "context compacted".into());
                    return;
                }
                if text.trim().is_empty() {
                    return;
                }
                self.begin_turn(at, clean_prompt(&text));
            }
            Some("assistant") => {
                if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
                    return;
                }
                let message = &v["message"];
                if let Some(id) = message.get("id").and_then(Value::as_str) {
                    if self.seen_messages.insert(id.to_string()) {
                        self.add_claude_usage(&message["usage"]);
                    }
                }
                let Some(blocks) = message.get("content").and_then(Value::as_array) else {
                    return;
                };
                for block in blocks {
                    match block.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            let text = block.get("text").and_then(Value::as_str).unwrap_or("");
                            self.reply(at, text.to_string(), ReplySource::Claude);
                        }
                        Some("tool_use") => {
                            let name = block.get("name").and_then(Value::as_str).unwrap_or("?");
                            let input = block.get("input").cloned().unwrap_or(Value::Null);
                            self.tool(at, name, &input);
                            if self.claude_plan(name, &input) {
                                let summary = plan_summary(&self.plan);
                                self.event(at, EventKind::Plan, summary);
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    fn add_claude_usage(&mut self, usage: &Value) {
        let get = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
        self.usage.input += get("input_tokens");
        self.usage.output += get("output_tokens");
        self.usage.cache_read += get("cache_read_input_tokens");
        self.usage.cache_write += get("cache_creation_input_tokens");
        // Cache reads re-count the same context every call, so they are left
        // out of the headline figure.
        self.usage.total = self.usage.input + self.usage.output + self.usage.cache_write;
    }

    /// Apply a planning tool call. Returns whether the plan changed.
    fn claude_plan(&mut self, name: &str, input: &Value) -> bool {
        match name {
            "TodoWrite" => {
                let Some(todos) = input.get("todos").and_then(Value::as_array) else {
                    return false;
                };
                self.plan = todos
                    .iter()
                    .map(|t| PlanItem {
                        id: None,
                        text: t
                            .get("content")
                            .or_else(|| t.get("activeForm"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        status: t
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("pending")
                            .to_string(),
                    })
                    .collect();
                true
            }
            "TaskCreate" => {
                let text = input
                    .get("subject")
                    .or_else(|| input.get("description"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                // Task ids are handed out in creation order starting at 1.
                let id = (self.plan.len() + 1).to_string();
                self.plan.push(PlanItem {
                    id: Some(id),
                    text,
                    status: "pending".into(),
                });
                true
            }
            "TaskUpdate" => {
                let Some(id) = input.get("taskId").map(value_string) else {
                    return false;
                };
                let Some(item) = self.plan.iter_mut().find(|i| i.id.as_deref() == Some(&id)) else {
                    return false;
                };
                if let Some(status) = input.get("status").and_then(Value::as_str) {
                    if status == "deleted" {
                        self.plan.retain(|i| i.id.as_deref() != Some(&id));
                        return true;
                    }
                    item.status = status.to_string();
                }
                if let Some(subject) = input.get("subject").and_then(Value::as_str) {
                    item.text = subject.to_string();
                }
                true
            }
            _ => false,
        }
    }

    // ----- Codex --------------------------------------------------------

    fn feed_codex(&mut self, v: &Value) {
        let at = v.get("timestamp").and_then(Value::as_str).and_then(time::parse);
        let payload = v.get("payload").unwrap_or(&Value::Null);
        let ptype = payload.get("type").and_then(Value::as_str);
        match v.get("type").and_then(Value::as_str) {
            Some("session_meta") => {
                if let Some(cwd) = payload.get("cwd").and_then(Value::as_str) {
                    self.cwd = Some(cwd.to_string());
                }
                self.started = payload
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .and_then(time::parse)
                    .or(at);
            }
            Some("compacted") => self.event(at, EventKind::Compact, "context compacted".into()),
            Some("event_msg") => match ptype {
                Some("task_started") => self.begin_turn(at, String::new()),
                Some("user_message") => {
                    let text = payload.get("message").and_then(Value::as_str).unwrap_or("");
                    self.codex_prompt(at, text);
                }
                Some("agent_message") => {
                    let text = payload.get("message").and_then(Value::as_str).unwrap_or("");
                    self.reply(at, text.to_string(), ReplySource::CodexEvent);
                }
                Some("task_complete") => {
                    if let Some(text) = payload.get("last_agent_message").and_then(Value::as_str) {
                        if self.last_reply.as_deref() != Some(text) {
                            self.reply(at, text.to_string(), ReplySource::CodexEvent);
                        } else if let Some(turn) = self.turns.last_mut() {
                            turn.reply = Some(text.to_string());
                        }
                    }
                    self.end_turn(at);
                }
                Some("context_compacted") => {
                    self.event(at, EventKind::Compact, "context compacted".into())
                }
                Some("token_count") => {
                    let total = &payload["info"]["total_token_usage"];
                    let get = |key: &str| total.get(key).and_then(Value::as_u64).unwrap_or(0);
                    if total.is_object() {
                        self.usage = Usage {
                            input: get("input_tokens"),
                            output: get("output_tokens"),
                            cache_read: get("cached_input_tokens"),
                            cache_write: get("cache_write_input_tokens"),
                            total: get("total_tokens"),
                        };
                    }
                }
                _ => {}
            },
            Some("response_item") => match ptype {
                Some("message") => {
                    let text = codex_text(&payload["content"]);
                    match payload.get("role").and_then(Value::as_str) {
                        Some("user") => self.codex_prompt(at, &text),
                        Some("assistant") => self.reply(at, text, ReplySource::CodexResponse),
                        _ => {}
                    }
                }
                Some("function_call") | Some("custom_tool_call") => {
                    let name = payload.get("name").and_then(Value::as_str).unwrap_or("?");
                    let args = payload
                        .get("arguments")
                        .or_else(|| payload.get("input"))
                        .map(|a| match a {
                            Value::String(s) => serde_json::from_str(s).unwrap_or(Value::String(s.clone())),
                            other => other.clone(),
                        })
                        .unwrap_or(Value::Null);
                    self.tool(at, name, &args);
                    if name == "update_plan" {
                        if let Some(steps) = args.get("plan").and_then(Value::as_array) {
                            self.plan = steps
                                .iter()
                                .map(|s| PlanItem {
                                    id: None,
                                    text: s.get("step").and_then(Value::as_str).unwrap_or("").to_string(),
                                    status: s
                                        .get("status")
                                        .and_then(Value::as_str)
                                        .unwrap_or("pending")
                                        .to_string(),
                                })
                                .collect();
                            let summary = plan_summary(&self.plan);
                            self.event(at, EventKind::Plan, summary);
                        }
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    /// A user-role message in Codex: the turn's prompt, unless the agent has
    /// already answered. Codex injects AGENTS.md and environment context as
    /// user messages ahead of the real one, so the last one before any output
    /// wins.
    fn codex_prompt(&mut self, at: Option<i64>, text: &str) {
        let text = clean_prompt(text);
        if text.trim().is_empty() || is_injected(&text) {
            return;
        }
        match self.turns.last_mut() {
            Some(turn) if !turn.done && !turn.answered => {
                let first = turn.prompt.is_empty();
                turn.prompt = text.clone();
                if first {
                    if let Some(event) = self
                        .timeline
                        .iter_mut()
                        .rev()
                        .find(|e| e.kind == EventKind::TurnStart)
                    {
                        event.text = first_line(&text);
                    }
                }
            }
            // Older rollouts have no task_started: a prompt opens the turn.
            _ => self.begin_turn(at, text),
        }
    }
}

pub fn progress(plan: &[PlanItem]) -> Option<u32> {
    if plan.is_empty() {
        return None;
    }
    let done = plan.iter().filter(|i| i.done()).count();
    Some((done * 100 / plan.len()) as u32)
}

fn plan_summary(plan: &[PlanItem]) -> String {
    let done = plan.iter().filter(|i| i.done()).count();
    let current = plan
        .iter()
        .find(|i| i.status == "in_progress")
        .map(|i| format!(" · {}", i.text))
        .unwrap_or_default();
    format!("{done}/{}{current}", plan.len())
}

fn value_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn is_tool_result(content: &Value) -> bool {
    content
        .as_array()
        .is_some_and(|blocks| blocks.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")))
}

fn claude_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(blocks) => blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|b| b.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

fn codex_text(content: &Value) -> String {
    content
        .as_array()
        .map(|blocks| {
            blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}

/// Context the harness inserts as a user message, not something typed.
fn is_injected(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with("# AGENTS.md")
        || t.starts_with("<environment_context")
        || t.starts_with("<user_instructions")
        || t.starts_with("<permissions")
        || t.starts_with("<turn_aborted")
}

/// Unwrap Claude's slash-command envelope and drop system reminders.
fn clean_prompt(text: &str) -> String {
    let mut out = text.to_string();
    for tag in ["system-reminder", "local-command-stdout", "local-command-caveat"] {
        let open = format!("<{tag}>");
        let close = format!("</{tag}>");
        while let Some(start) = out.find(&open) {
            match out[start..].find(&close) {
                Some(end) => out.replace_range(start..start + end + close.len(), ""),
                None => break,
            }
        }
    }
    if let (Some(start), Some(end)) = (out.find("<command-name>"), out.find("</command-name>")) {
        if start < end {
            let name = out[start + "<command-name>".len()..end].trim().to_string();
            let args = match (out.find("<command-args>"), out.find("</command-args>")) {
                (Some(a), Some(b)) if a < b => out[a + "<command-args>".len()..b].trim().to_string(),
                _ => String::new(),
            };
            out = format!("{name} {args}").trim().to_string();
        }
    }
    out.trim().to_string()
}

pub fn first_line(text: &str) -> String {
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string()
}

/// `Bash: ls -la`, `Edit: src/main.rs` — the tool and its most telling argument.
fn tool_summary(name: &str, input: &Value) -> String {
    const KEYS: [&str; 9] = [
        "command", "cmd", "file_path", "path", "pattern", "url", "query", "description", "subject",
    ];
    let arg = KEYS
        .iter()
        .find_map(|k| input.get(*k))
        .map(|v| match v {
            Value::String(s) => first_line(s),
            Value::Array(a) => a.iter().map(value_string).collect::<Vec<_>>().join(" "),
            other => other.to_string(),
        })
        .or_else(|| input.as_str().map(first_line))
        .unwrap_or_default();
    if arg.is_empty() {
        name.to_string()
    } else {
        format!("{name}: {arg}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claude(lines: &[&str]) -> Session {
        let mut s = Session::open(Kind::Claude, "c1", "/nonexistent");
        for line in lines {
            s.feed(line);
        }
        s
    }

    fn codex(lines: &[&str]) -> Session {
        let mut s = Session::open(Kind::Codex, "x1", "/nonexistent");
        for line in lines {
            s.feed(line);
        }
        s
    }

    #[test]
    fn claude_turns_replies_title_and_usage() {
        let s = claude(&[
            r#"{"type":"user","timestamp":"2026-11-21T01:00:00Z","cwd":"/w","message":{"role":"user","content":"直して"}}"#,
            r#"{"type":"assistant","timestamp":"2026-11-21T01:00:05Z","message":{"id":"m1","content":[{"type":"text","text":"見ます"}],"usage":{"input_tokens":10,"output_tokens":5,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000}}}"#,
            r#"{"type":"assistant","timestamp":"2026-11-21T01:00:06Z","message":{"id":"m1","content":[{"type":"tool_use","name":"Bash","input":{"command":"ls -la\nmore"}}],"usage":{"input_tokens":10,"output_tokens":5,"cache_creation_input_tokens":100,"cache_read_input_tokens":1000}}}"#,
            r#"{"type":"user","timestamp":"2026-11-21T01:00:07Z","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}"#,
            r#"{"type":"assistant","timestamp":"2026-11-21T01:00:09Z","message":{"id":"m2","content":[{"type":"text","text":"直しました\n詳細"}],"usage":{"input_tokens":1,"output_tokens":2}}}"#,
            r#"{"type":"ai-title","aiTitle":"修正の依頼"}"#,
            r#"not json"#,
            r#"{"type":"user","timestamp":"2026-11-21T02:00:00Z","message":{"role":"user","content":[{"type":"text","text":"次"}]}}"#,
        ]);
        assert_eq!(s.title.as_deref(), Some("修正の依頼"));
        assert_eq!(s.cwd.as_deref(), Some("/w"));
        assert_eq!(s.turns.len(), 2);
        assert_eq!(s.turns[0].prompt, "直して");
        assert_eq!(s.turns[0].reply.as_deref(), Some("直しました\n詳細"));
        assert!(s.turns[0].done);
        assert!(!s.turns[1].done);
        assert_eq!(s.last_reply.as_deref(), Some("直しました\n詳細"));
        // m1 counted once, cache reads excluded from the total.
        assert_eq!(s.usage.total, 10 + 5 + 100 + 1 + 2);
        assert_eq!(s.usage.cache_read, 1000);
        let kinds: Vec<_> = s.timeline.iter().map(|e| e.kind).collect();
        assert_eq!(
            kinds,
            vec![
                EventKind::TurnStart,
                EventKind::Reply,
                EventKind::Tool,
                EventKind::Reply,
                EventKind::TurnEnd,
                EventKind::TurnStart
            ]
        );
        assert_eq!(s.timeline[2].text, "Bash: ls -la");
    }

    #[test]
    fn claude_todo_and_task_plans_replay_to_simple_percent() {
        let s = claude(&[
            r#"{"type":"assistant","message":{"id":"a","content":[{"type":"tool_use","name":"TodoWrite","input":{"todos":[{"content":"A","status":"completed"},{"content":"B","status":"in_progress"},{"content":"C","status":"pending"}]}}]}}"#,
        ]);
        assert_eq!(s.progress(), Some(33));

        let s = claude(&[
            r#"{"type":"assistant","message":{"id":"a","content":[{"type":"tool_use","name":"TaskCreate","input":{"subject":"A"}},{"type":"tool_use","name":"TaskCreate","input":{"subject":"B"}}]}}"#,
            r#"{"type":"assistant","message":{"id":"b","content":[{"type":"tool_use","name":"TaskUpdate","input":{"taskId":"1","status":"completed"}}]}}"#,
        ]);
        assert_eq!(s.plan.len(), 2);
        assert_eq!(s.progress(), Some(50));
    }

    #[test]
    fn no_plan_means_no_progress() {
        assert_eq!(claude(&[]).progress(), None);
    }

    #[test]
    fn compact_summary_is_not_a_turn() {
        let s = claude(&[
            r#"{"type":"user","isCompactSummary":true,"message":{"content":"summary of before"}}"#,
        ]);
        assert!(s.turns.is_empty());
        assert_eq!(s.timeline[0].kind, EventKind::Compact);
    }

    #[test]
    fn codex_turn_skips_injected_context_and_keeps_last_message() {
        let s = codex(&[
            r#"{"timestamp":"2026-11-21T00:00:00Z","type":"session_meta","payload":{"id":"x1","cwd":"/repo","timestamp":"2026-11-21T00:00:00Z"}}"#,
            r#"{"timestamp":"2026-11-21T00:00:01Z","type":"event_msg","payload":{"type":"task_started"}}"#,
            r##"{"timestamp":"2026-11-21T00:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions"}]}}"##,
            r#"{"timestamp":"2026-11-21T00:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"再開して"}]}}"#,
            r#"{"timestamp":"2026-11-21T00:00:02Z","type":"response_item","payload":{"type":"function_call","name":"update_plan","arguments":"{\"plan\":[{\"step\":\"a\",\"status\":\"completed\"},{\"step\":\"b\",\"status\":\"in_progress\"}]}"}}"#,
            r#"{"timestamp":"2026-11-21T00:00:03Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"進めます"}]}}"#,
            r#"{"timestamp":"2026-11-21T00:00:04Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":100,"output_tokens":20,"cached_input_tokens":50,"total_tokens":120}}}}"#,
            r#"{"timestamp":"2026-11-21T00:00:05Z","type":"event_msg","payload":{"type":"task_complete","last_agent_message":"終わりました"}}"#,
            r#"{"timestamp":"2026-11-21T00:00:06Z","type":"compacted","payload":{}}"#,
        ]);
        assert_eq!(s.cwd.as_deref(), Some("/repo"));
        assert_eq!(s.turns.len(), 1);
        assert_eq!(s.turns[0].prompt, "再開して");
        assert_eq!(s.turns[0].reply.as_deref(), Some("終わりました"));
        assert!(s.turns[0].done);
        assert_eq!(s.progress(), Some(50));
        assert_eq!(s.usage.total, 120);
        assert_eq!(s.last_reply.as_deref(), Some("終わりました"));
        assert_eq!(s.timeline.first().unwrap().text, "再開して");
        assert_eq!(s.timeline.last().unwrap().kind, EventKind::Compact);
    }

    #[test]
    fn activity_is_incremental_and_ignores_incomplete_lines() {
        use std::io::Write;
        let path = std::env::temp_dir().join(format!("board-activity-{}.jsonl", std::process::id()));
        let first = r#"{"type":"assistant","timestamp":"2026-11-21T01:00:05Z","message":{"content":[{"type":"text","text":"hi"},{"type":"tool_use","name":"Bash"}]}}"#;
        let second = r#"{"type":"assistant","timestamp":"2026-11-21T01:01:05Z","message":{"content":[{"type":"text","text":"done"}]}}"#;
        std::fs::write(&path, format!("{first}\n{}", &second[..20])).unwrap();
        let mut session = Session::open(Kind::Claude, "id", &path);
        session.refresh().unwrap();
        let now = time::parse("2026-11-21T01:01:10Z").unwrap();
        assert_eq!(session.activity(now, 3), vec![0, 2, 0]);
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{}", &second[20..]).unwrap();
        session.refresh().unwrap();
        session.refresh().unwrap();
        assert_eq!(session.activity(now, 3), vec![0, 2, 1]);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn codex_reply_mirrors_are_only_counted_once() {
        let s = codex(&[
            r#"{"timestamp":"2026-11-21T01:00:01Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"hello"}]}}"#,
            r#"{"timestamp":"2026-11-21T01:00:02Z","type":"event_msg","payload":{"type":"agent_message","message":"hello"}}"#,
            r#"{"timestamp":"2026-11-21T01:00:03Z","type":"event_msg","payload":{"type":"agent_message","message":"next"}}"#,
            r#"{"timestamp":"2026-11-21T01:00:04Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"next"}]}}"#,
        ]);
        assert_eq!(s.activity(time::parse("2026-11-21T01:00:30Z").unwrap(), 1), vec![2]);
        assert_eq!(s.timeline.len(), 4); // The existing timeline is unchanged.
    }

    #[test]
    fn activity_is_not_limited_by_timeline_capacity() {
        let mut session = Session::open(Kind::Codex, "id", "/nonexistent");
        let at = time::parse("2026-11-21T01:00:00Z").unwrap();
        for _ in 0..700 { session.event(Some(at), EventKind::Tool, String::new()); }
        assert_eq!(session.timeline.len(), TIMELINE_CAP);
        assert_eq!(session.activity(at, 1), vec![700]);
        session.reply(Some(at + 31 * 60), "done".into(), ReplySource::CodexEvent);
        assert_eq!(session.activity.len(), 1);
    }

    #[test]
    fn slash_command_envelope_is_unwrapped() {
        assert_eq!(
            clean_prompt("<command-name>/review</command-name><command-args>42</command-args>"),
            "/review 42"
        );
        assert_eq!(clean_prompt("<system-reminder>x</system-reminder>hello"), "hello");
    }
}
