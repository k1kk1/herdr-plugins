//! Projecting a Claude Code or Codex transcript onto the board.
//!
//! Everything here is a mechanical reading of the standard logs: no model is
//! asked anything, nothing is written back. Both formats are private, so each
//! line is read defensively — an unknown or malformed line is skipped, never
//! an error.

use std::collections::{BTreeMap, HashMap, HashSet};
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
    /// TaskCreate calls whose result (with the real task id) is still to come.
    #[serde(default)]
    task_creates: HashMap<String, String>,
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
            task_creates: HashMap::new(),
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
                    self.claude_task_result(content, &v["toolUseResult"]);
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
                let prompt = clean_prompt(&text);
                if is_injected(&prompt) {
                    return;
                }
                self.begin_turn(at, prompt);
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
                            let call = block.get("id").and_then(Value::as_str);
                            if self.claude_plan(name, &input, call) {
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
    fn claude_plan(&mut self, name: &str, input: &Value, call: Option<&str>) -> bool {
        // Claude Code's turn plan, an MCP tool (`mcp__ccd_turn__update_plan`):
        // `{items: [{content, status}], scope}` shows a whole plan, and
        // `{advance: true}` completes the current step and starts the next.
        if name == "update_plan" || name.ends_with("__update_plan") {
            if let Some(items) = input.get("items").or_else(|| input.get("plan")).and_then(Value::as_array) {
                self.plan = items
                    .iter()
                    .map(|t| PlanItem {
                        id: None,
                        text: ["content", "step", "subject"]
                            .iter()
                            .find_map(|k| t.get(*k).and_then(Value::as_str))
                            .unwrap_or("")
                            .to_string(),
                        status: t.get("status").and_then(Value::as_str).unwrap_or("pending").to_string(),
                    })
                    .collect();
                return true;
            }
            if input.get("advance").and_then(Value::as_bool) == Some(true) {
                return advance(&mut self.plan);
            }
            return false;
        }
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
                // Task ids are handed out in creation order starting at 1; the
                // result names the real one, which replaces this guess.
                let next = self.plan.iter().filter_map(|i| i.id.as_deref()?.parse::<u64>().ok()).max().unwrap_or(0) + 1;
                let id = next.to_string();
                if let Some(call) = call {
                    self.task_creates.insert(call.to_string(), id.clone());
                }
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

    /// A TaskCreate result carries the id Claude gave the task
    /// (`toolUseResult.task.id`); later TaskUpdate calls use that one.
    fn claude_task_result(&mut self, content: &Value, result: &Value) {
        let Some(real) = result.get("task").and_then(|t| t.get("id")).map(value_string) else { return };
        for block in content.as_array().into_iter().flatten() {
            let Some(call) = block.get("tool_use_id").and_then(Value::as_str) else { continue };
            let Some(guess) = self.task_creates.remove(call) else { continue };
            if guess != real {
                if let Some(item) = self.plan.iter_mut().find(|i| i.id.as_deref() == Some(&guess)) {
                    item.id = Some(real.clone());
                }
            }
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

/// Complete the step in progress (or the first open one) and start the next
/// open one. Returns whether anything changed.
fn advance(plan: &mut [PlanItem]) -> bool {
    let current = plan
        .iter()
        .position(|i| i.status == "in_progress")
        .or_else(|| plan.iter().position(|i| !i.done()));
    let Some(current) = current else { return false };
    plan[current].status = "completed".into();
    if let Some(next) = plan.iter_mut().skip(current + 1).find(|i| !i.done()) {
        next.status = "in_progress".into();
    }
    true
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
        || t.starts_with("<task-notification")
        || t.starts_with("<hc>")
        || t.starts_with("<hc ")
}

/// A parent message is a real instruction, even though the harness wraps it
/// in `<hc from="…">`. Keep its sender and body, but hide the transport tag.
fn parent_instruction(text: &str) -> Option<String> {
    let rest = text.trim().strip_prefix("<hc from=\"")?;
    let (sender, body) = rest.split_once("\">")?;
    if sender.is_empty() || !sender.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return None;
    }
    let body = body.strip_suffix("</hc>")?.trim();
    (!body.is_empty()).then(|| format!("{sender} より: {body}"))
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
    if let Some(prompt) = parent_instruction(&out) {
        return prompt;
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
    if let Some(summary) = code_mode_summary(name, input) {
        return summary;
    }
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

fn code_mode_summary(name: &str, input: &Value) -> Option<String> {
    let leaf = name.rsplit(|c| c == '.' || c == '/' || c == ':').next()?;
    if leaf == "apply_patch" {
        let patch = input.as_str().or_else(|| input.get("patch").and_then(Value::as_str))?;
        return patch_summary(patch);
    }
    if leaf != "exec" {
        return None;
    }

    if let Some(cmd) = input.get("cmd").and_then(Value::as_str) {
        return Some(format!("Bash: {}", first_line(cmd)));
    }
    let code = input.as_str().or_else(|| input.get("code").and_then(Value::as_str))?;
    if let Some(summary) = patch_summary(code) {
        return Some(summary);
    }
    embedded_exec_command(code).map(|cmd| format!("Bash: {}", first_line(&cmd)))
}

fn patch_summary(code: &str) -> Option<String> {
    let normalized = code.replace("\\r\\n", "\n").replace("\\n", "\n").replace("\\r", "\n");
    if !normalized.contains("*** Begin Patch") {
        return None;
    }
    for line in normalized.lines() {
        let line = line.trim();
        for (prefix, label) in [
            ("*** Update File: ", "Edit"),
            ("*** Add File: ", "Add"),
            ("*** Delete File: ", "Delete"),
        ] {
            let Some(path) = line.strip_prefix(prefix) else { continue };
            let path = path.trim().trim_matches(['\"', '\'']);
            let file = path.rsplit(|c| c == '/' || c == '\\').next().unwrap_or(path);
            return Some(format!("{label}: {}", if file.is_empty() { "patch" } else { file }));
        }
    }
    Some("Edit: patch".into())
}

fn embedded_exec_command(code: &str) -> Option<String> {
    let call = code.find("tools.exec_command")?;
    let tail = &code[call..];
    let key = tail.find("cmd")?;
    let value = tail[key + 3..].trim_start().strip_prefix(':')?.trim_start();
    read_js_string(value).map(|(cmd, _)| cmd)
}

fn read_js_string(input: &str) -> Option<(String, usize)> {
    let quote = input.chars().next()?;
    if !matches!(quote, '\"' | '\'' | '`') {
        return None;
    }
    let mut escaped = false;
    for (i, ch) in input.char_indices().skip(1) {
        if escaped {
            escaped = false;
        } else if ch == '\\' {
            escaped = true;
        } else if ch == quote {
            let end = i + ch.len_utf8();
            let literal = &input[..end];
            let raw = &input[quote.len_utf8()..i];
            let value = if quote == '\"' {
                serde_json::from_str::<String>(literal).unwrap_or_else(|_| unescape_js(raw))
            } else {
                unescape_js(raw)
            };
            return Some((value, end));
        }
    }
    None
}

fn unescape_js(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some('t') => out.push('\t'),
            Some('\n') => {}
            Some(other) => out.push(other),
            None => out.push('\\'),
        }
    }
    out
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

    fn fixture(kind: Kind, text: &str) -> Session {
        let mut s = Session::open(kind, "f", "/nonexistent");
        for line in text.lines() {
            s.feed(line);
        }
        s
    }

    fn plan_of(s: &Session) -> Vec<(&str, &str)> {
        s.plan.iter().map(|i| (i.text.as_str(), i.status.as_str())).collect()
    }

    /// Claude Code 2.1.311 with its task tools: TaskCreate, the result that
    /// names the task id, then TaskUpdate by that id.
    #[test]
    fn claude_task_tools_as_recorded() {
        let s = fixture(Kind::Claude, include_str!("../tests/fixtures/plans/claude-task-tools.jsonl"));
        assert_eq!(plan_of(&s), [("準備", "completed"), ("確認", "completed"), ("片付け", "pending")]);
        assert_eq!(s.progress(), Some(66));
        assert!(s.task_creates.is_empty());
    }

    /// Claude Code's turn plan (`mcp__ccd_turn__update_plan`): a whole list,
    /// then `advance`.
    #[test]
    fn claude_turn_plan_as_recorded() {
        let s = fixture(Kind::Claude, include_str!("../tests/fixtures/plans/claude-update-plan.jsonl"));
        assert_eq!(
            plan_of(&s),
            [("Review install.sh", "completed"), ("Run install.sh", "in_progress"), ("Verify result", "pending")]
        );
        assert_eq!(s.progress(), Some(33));
        assert_eq!(s.timeline.iter().filter(|e| e.kind == EventKind::Plan).count(), 2);
    }

    #[test]
    fn advancing_past_the_last_step_completes_the_plan() {
        let mut plan = vec![
            PlanItem { id: None, text: "a".into(), status: "completed".into() },
            PlanItem { id: None, text: "b".into(), status: "in_progress".into() },
        ];
        assert!(advance(&mut plan));
        assert_eq!(progress(&plan), Some(100));
        assert!(!advance(&mut plan));
    }

    /// A TaskCreate result whose id differs from the guess (an earlier task
    /// was deleted) re-keys the item, so the next TaskUpdate finds it.
    #[test]
    fn task_ids_follow_the_result() {
        let s = claude(&[
            r#"{"type":"assistant","message":{"id":"a","content":[{"type":"tool_use","id":"u1","name":"TaskCreate","input":{"subject":"A"}}]}}"#,
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"u1","content":"ok"}]},"toolUseResult":{"task":{"id":"7","subject":"A"}}}"#,
            r#"{"type":"assistant","message":{"id":"b","content":[{"type":"tool_use","id":"u2","name":"TaskUpdate","input":{"taskId":"7","status":"completed"}}]}}"#,
        ]);
        assert_eq!(s.plan[0].id.as_deref(), Some("7"));
        assert_eq!(s.progress(), Some(100));
    }

    /// Codex's update_plan as its binary still defines it
    /// (`UpdatePlanArgs {explanation, plan: [{step, status}]}`).
    #[test]
    fn codex_update_plan_shape() {
        let s = fixture(Kind::Codex, include_str!("../tests/fixtures/plans/codex-update-plan.jsonl"));
        assert_eq!(plan_of(&s), [("準備", "completed"), ("確認", "completed"), ("片付け", "in_progress")]);
        assert_eq!(s.progress(), Some(66));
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
    fn task_notifications_and_hc_reports_are_not_user_turns() {
        let codex = codex(&[
            r#"{"timestamp":"2026-11-21T00:00:01Z","type":"event_msg","payload":{"type":"task_started"}}"#,
            r#"{"timestamp":"2026-11-21T00:00:02Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<task-notification>worker waiting</task-notification>"}]}}"#,
            r#"{"timestamp":"2026-11-21T00:00:03Z","type":"event_msg","payload":{"type":"user_message","message":"<hc>t1s is blocked</hc>"}}"#,
            r#"{"timestamp":"2026-11-21T00:00:04Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"実際の依頼"}]}}"#,
            r#"{"timestamp":"2026-11-21T00:00:05Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"確認します"}]}}"#,
        ]);
        assert_eq!(codex.turns.len(), 1);
        assert_eq!(codex.turns[0].prompt, "実際の依頼");
        assert!(codex.timeline.iter().all(|event| !event.text.contains("task-notification") && !event.text.contains("t1s is blocked")));

        let claude = claude(&[
            r#"{"type":"user","timestamp":"2026-11-21T00:00:02Z","message":{"content":"<task-notification>worker waiting</task-notification>"}}"#,
            r#"{"type":"user","timestamp":"2026-11-21T00:00:03Z","message":{"content":"<hc>t1s is blocked</hc>"}}"#,
        ]);
        assert!(claude.turns.is_empty());
        assert!(claude.timeline.is_empty());
    }

    #[test]
    fn parent_hc_instructions_are_kept_without_transport_tags() {
        let codex = codex(&[
            r#"{"timestamp":"2026-11-21T00:00:01Z","type":"event_msg","payload":{"type":"task_started"}}"#,
            r#"{"timestamp":"2026-11-21T00:00:02Z","type":"event_msg","payload":{"type":"user_message","message":"<hc from=\"t1q\">追加の作業をお願いします</hc>"}}"#,
            r#"{"timestamp":"2026-11-21T00:00:03Z","type":"event_msg","payload":{"type":"user_message","message":"<hc>t1s ab-fix7 is blocked</hc>"}}"#,
        ]);
        assert_eq!(codex.turns.len(), 1);
        assert_eq!(codex.turns[0].prompt, "t1q より: 追加の作業をお願いします");
        assert_eq!(codex.timeline[0].text, "t1q より: 追加の作業をお願いします");
        assert!(codex.timeline.iter().all(|event| !event.text.contains("is blocked")));

        let claude = claude(&[
            r#"{"type":"user","timestamp":"2026-11-21T00:00:02Z","message":{"content":"<hc from=\"t1q\">続けて修正してください</hc>"}}"#,
        ]);
        assert_eq!(claude.turns.len(), 1);
        assert_eq!(claude.turns[0].prompt, "t1q より: 続けて修正してください");
    }

    #[test]
    fn codex_code_mode_tools_show_the_shell_command_or_patch_target() {
        let exec = r#"const r = await tools.exec_command({cmd:"cargo test",workdir:"/repo"});"#;
        assert_eq!(
            tool_summary("functions.exec", &Value::String(exec.into())),
            "Bash: cargo test",
        );

        let patch = r#"const patch = "*** Begin Patch\n*** Update File: herdr-app-agent-board/model.js\n@@\n-const x = 1;\n+const x = 2;\n*** End Patch"; await tools.apply_patch(patch);"#;
        assert_eq!(
            tool_summary("functions.exec", &Value::String(patch.into())),
            "Edit: model.js",
        );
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
