//! The board's model: Herdr's panes joined with their transcripts and
//! declarations, grouped by what they need.
//!
//! Herdr's live state is the authority. A declaration only explains a stop;
//! it never overrides what Herdr sees (F9).

use std::collections::HashMap;
use std::path::PathBuf;

use serde_json::Value;

use herdr_plugin_kit::herdr::Herdr;
use herdr_plugin_kit::Result;

use crate::declare::{Board as Declarations, DeclKind, Declaration};
use crate::locate::{Found, Locator, PaneHint};
use crate::time;
use crate::transcript::{Kind, Session};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Group {
    NeedsYou,
    WaitingOnOthers,
    Stopped,
    Working,
    Blocked,
    Done,
    Idle,
    Other,
}

impl Group {
    pub const ORDER: [Group; 8] = [
        Group::NeedsYou,
        Group::WaitingOnOthers,
        Group::Stopped,
        Group::Working,
        Group::Blocked,
        Group::Done,
        Group::Idle,
        Group::Other,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Group::NeedsYou => "NEEDS YOU",
            Group::WaitingOnOthers => "WAITING ON OTHERS",
            Group::Stopped => "STOPPED",
            Group::Working => "WORKING",
            Group::Blocked => "BLOCKED",
            Group::Done => "DONE",
            Group::Idle => "IDLE",
            Group::Other => "OTHER PANES",
        }
    }

    /// A stable name for machine output.
    pub fn key(self) -> &'static str {
        match self {
            Group::NeedsYou => "needs_you",
            Group::WaitingOnOthers => "waiting_on_others",
            Group::Stopped => "stopped",
            Group::Working => "working",
            Group::Blocked => "blocked",
            Group::Done => "done",
            Group::Idle => "idle",
            Group::Other => "other",
        }
    }

    fn of_state(state: &str) -> Group {
        match state {
            "working" => Group::Working,
            "blocked" => Group::Blocked,
            "done" => Group::Done,
            "idle" => Group::Idle,
            _ => Group::Other,
        }
    }
}

/// What became of the declaration that matches a row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeclState {
    /// Explains the current stop.
    Active,
    /// Herdr says the agent is working; the declaration is out of date.
    Stale,
    /// The agent started a new turn after declaring; it no longer applies.
    Expired,
}

/// Section 7's decision table, evaluated top to bottom:
///
/// 1. working → WORKING (a declaration is only shown as stale)
/// 2. declared limit or error → STOPPED
/// 3. declared approval, question, input or review waiting on you → NEEDS YOU
/// 4. declared waiting on someone else → WAITING ON OTHERS
/// 5. nothing declared and blocked → NEEDS YOU
/// 6. nothing declared otherwise → the state's own group
///
/// An expired declaration counts as none.
///
/// `kind = error` goes to STOPPED and `kind = review` waiting on you goes to
/// NEEDS YOU; the spec leaves both open (§12), and these are the readings
/// that keep a failure from looking like a request for you.
pub fn classify(state: &str, decl: Option<(&Declaration, DeclState)>) -> Group {
    if state == "working" {
        return Group::Working;
    }
    let Some((decl, DeclState::Active)) = decl else {
        // Blocked means the agent is asking something on screen: that is a
        // request to you even when nothing was declared.
        if state == "blocked" {
            return Group::NeedsYou;
        }
        return Group::of_state(state);
    };
    if !matches!(state, "blocked" | "done" | "idle") {
        return Group::of_state(state);
    }
    match decl.kind {
        DeclKind::Limit | DeclKind::Error => Group::Stopped,
        DeclKind::Approval | DeclKind::Question | DeclKind::Input | DeclKind::Review if decl.waits_for_you() => {
            Group::NeedsYou
        }
        _ if !decl.waits_for_you() => Group::WaitingOnOthers,
        _ => Group::of_state(state),
    }
}

/// Whether a declaration still describes the session.
pub fn decl_state(state: &str, decl: &Declaration, last_turn_start: Option<i64>) -> DeclState {
    if state == "working" {
        return DeclState::Stale;
    }
    match last_turn_start {
        Some(start) if start > decl.since_epoch() => DeclState::Expired,
        _ => DeclState::Active,
    }
}

/// The reason shown for NEEDS YOU when nothing was declared.
pub const UNDECLARED: &str = "—（宣言なし）";

#[derive(Debug, Clone)]
pub struct Row {
    pub pane_id: String,
    pub place: String,
    pub agent: Option<String>,
    pub kind: Option<Kind>,
    pub title: String,
    pub state: String,
    pub group: Group,
    pub elapsed: Option<String>,
    pub tokens: Option<u64>,
    pub progress: Option<u32>,
    pub decl: Option<(Declaration, DeclState)>,
    /// Key into `Model::sessions`.
    pub session: Option<PathBuf>,
    pub cwd: Option<String>,
    /// Why the detail cannot be shown, when it cannot.
    pub unreadable: Option<String>,
}

impl Row {
    /// `approval · you · 実機での判断 · 5m`, or `—` without a live declaration.
    pub fn reason(&self, now: i64) -> String {
        match &self.decl {
            Some((d, DeclState::Active)) => format!(
                "{} · {} · {} · {}",
                d.kind.label(),
                d.waiting_for,
                d.what,
                time::ago(now - d.since_epoch())
            ),
            Some((d, DeclState::Stale)) => format!("stale: {} · {}", d.kind.label(), d.what),
            _ if self.undeclared_need() => UNDECLARED.into(),
            _ => "—".into(),
        }
    }

    /// In NEEDS YOU without a live declaration: Herdr says blocked, and
    /// nothing says why.
    pub fn undeclared_need(&self) -> bool {
        self.group == Group::NeedsYou && !matches!(self.decl, Some((_, DeclState::Active)))
    }
}

/// Everything the board holds between refreshes. No state is persisted: a
/// restart rebuilds this from Herdr, the transcripts and `board.jsonl`.
pub struct Model {
    pub locator: Locator,
    pub sessions: HashMap<PathBuf, Session>,
    pub declarations: Declarations,
    pub rows: Vec<Row>,
    pub error: Option<String>,
}

impl Model {
    pub fn new() -> Self {
        Self {
            locator: Locator::new(),
            sessions: HashMap::new(),
            declarations: Declarations::open(),
            rows: Vec::new(),
            error: None,
        }
    }

    pub fn refresh(&mut self, herdr: &Herdr) -> Result<()> {
        let snapshot = herdr.call("session.snapshot", serde_json::json!({}))?;
        let snapshot = snapshot.get("snapshot").cloned().unwrap_or(snapshot);
        self.refresh_from(&snapshot);
        Ok(())
    }

    pub fn refresh_from(&mut self, snapshot: &Value) {
        self.refresh_panes(parse_panes(snapshot), &mut |_| None);
    }

    /// Rebuild the rows from panes however they were gathered. `cached`
    /// may hand back a session read by an earlier process, to continue from
    /// where it stopped instead of reading the transcript again.
    pub fn refresh_panes(&mut self, panes: Vec<PaneFacts>, cached: &mut dyn FnMut(&Found) -> Option<Session>) {
        self.declarations.refresh();
        let now = time::now();

        let hints: Vec<PaneHint> = panes
            .iter()
            .filter_map(|p| {
                // A working directory or title is not a session identity.
                // Only an explicit Herdr session reference can authorize a transcript join.
                p.session_ref.as_ref()?;
                Some(PaneHint {
                    pane_id: p.pane_id.clone(),
                    kind: p.kind?,
                    cwds: p.cwds.clone(),
                    title: p.title.clone(),
                    session_ref: p.session_ref.clone(),
                })
            })
            .collect();
        let found = self.locator.locate(&hints);
        let codex_titles = self.locator.codex_titles().clone();

        let mut rows = Vec::new();
        for pane in panes {
            let mut row = Row {
                pane_id: pane.pane_id.clone(),
                place: pane.place.clone(),
                agent: pane.agent.clone(),
                kind: pane.kind,
                title: pane.fallback_title(),
                state: pane.state.clone(),
                group: Group::of_state(&pane.state),
                elapsed: pane.herdr_elapsed.clone(),
                tokens: None,
                progress: None,
                decl: None,
                session: None,
                cwd: pane.cwds.first().cloned(),
                unreadable: None,
            };

            let mut session_id = None;
            let mut last_turn_start = None;
            if let Some(f) = found.get(&pane.pane_id) {
                let session = self
                    .sessions
                    .entry(f.path.clone())
                    .or_insert_with(|| {
                        cached(f)
                            .filter(|s| s.kind == f.kind && s.id == f.id && s.path() == f.path)
                            .unwrap_or_else(|| Session::open(f.kind, f.id.clone(), f.path.clone()))
                    });
                match session.refresh() {
                    Ok(()) => {
                        row.title = session_title(session, &codex_titles)
                            .or_else(|| pane.title.clone())
                            .unwrap_or_else(|| fallback_heading(session.cwd.as_deref(), session.started));
                        row.tokens = Some(session.usage.total).filter(|t| *t > 0);
                        row.progress = session.progress();
                        last_turn_start = session.turns.last().map(|t| t.start);
                        let since = if pane.state == "working" {
                            last_turn_start.or(session.last_event)
                        } else {
                            session.last_event
                        };
                        if let Some(at) = since {
                            row.elapsed = Some(time::ago(now - at));
                        }
                    }
                    Err(err) => row.unreadable = Some(format!("読めない: {err}")),
                }
                session_id = Some(f.id.clone());
                row.session = Some(f.path.clone());
            } else if pane.kind.is_some() {
                row.unreadable = Some("セッションログが見つからない".into());
            }

            if let Some(decl) = self
                .declarations
                .latest_for(session_id.as_deref(), None, &pane.pane_id)
            {
                let state = decl_state(&pane.state, decl, last_turn_start);
                row.decl = Some((decl.clone(), state));
            }
            row.group = classify(&row.state, row.decl.as_ref().map(|(d, s)| (d, *s)));
            rows.push(row);
        }

        rows.sort_by(|a, b| {
            a.group
                .cmp(&b.group)
                .then_with(|| a.place.cmp(&b.place))
                .then_with(|| a.pane_id.cmp(&b.pane_id))
        });
        // Forget sessions no pane points at any more.
        let live: std::collections::HashSet<_> = rows.iter().filter_map(|r| r.session.clone()).collect();
        self.sessions.retain(|path, _| live.contains(path));
        self.rows = rows;
    }
}

/// The locate hint for one pane, for resolving "this session" from inside it.
pub fn hint_for(snapshot: &Value, pane_id: &str) -> Option<PaneHint> {
    hint_in(parse_panes(snapshot), pane_id)
}

/// The locate hint for one pane among already parsed ones.
pub fn hint_in(panes: Vec<PaneFacts>, pane_id: &str) -> Option<PaneHint> {
    let pane = panes.into_iter().find(|p| p.pane_id == pane_id)?;
    Some(PaneHint {
        pane_id: pane.pane_id,
        kind: pane.kind?,
        cwds: pane.cwds,
        title: pane.title,
        session_ref: pane.session_ref,
    })
}

fn session_title(session: &Session, codex_titles: &HashMap<String, String>) -> Option<String> {
    match session.kind {
        Kind::Claude => session.title.clone(),
        Kind::Codex => codex_titles.get(&session.id).cloned(),
    }
}

/// `ai-companion 11/21` — the directory name and the day the session began.
fn fallback_heading(cwd: Option<&str>, started: Option<i64>) -> String {
    let name = herdr_plugin_kit::label::cwd_basename(cwd).unwrap_or_else(|| "?".into());
    match started {
        Some(at) => format!("{name} {}", time::local_date(at)),
        None => name,
    }
}

/// One pane as the board needs it, from Herdr's snapshot or herdr-core.
#[derive(Debug, Clone)]
pub struct PaneFacts {
    pub pane_id: String,
    place: String,
    agent: Option<String>,
    kind: Option<Kind>,
    state: String,
    cwds: Vec<String>,
    title: Option<String>,
    label: Option<String>,
    session_ref: Option<(String, String)>,
    herdr_elapsed: Option<String>,
}

impl PaneFacts {
    #[cfg(test)]
    pub(crate) fn set_test_session_path(&mut self, path: &std::path::Path) {
        self.session_ref = Some(("path".into(), path.to_string_lossy().into_owned()));
    }

    fn fallback_title(&self) -> String {
        self.title
            .clone()
            .or_else(|| self.label.clone())
            .or_else(|| herdr_plugin_kit::label::cwd_basename(self.cwds.first().map(String::as_str)))
            .unwrap_or_else(|| self.pane_id.clone())
    }
}

fn parse_panes(snapshot: &Value) -> Vec<PaneFacts> {
    let mut workspace_names = HashMap::new();
    for w in snapshot["workspaces"].as_array().into_iter().flatten() {
        if let Some(id) = w["workspace_id"].as_str() {
            let name = w["label"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| format!("#{}", w["number"].as_u64().unwrap_or(0)));
            workspace_names.insert(id.to_string(), name);
        }
    }
    let mut tab_names = HashMap::new();
    for (i, t) in snapshot["tabs"].as_array().into_iter().flatten().enumerate() {
        if let Some(id) = t["tab_id"].as_str() {
            let name = t["label"].as_str().map(str::to_string).unwrap_or_else(|| format!("{}", i + 1));
            tab_names.insert(id.to_string(), name);
        }
    }

    let text = |v: &Value| v.as_str().filter(|s| !s.trim().is_empty()).map(str::to_string);
    snapshot["panes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            let pane_id = p["pane_id"].as_str()?.to_string();
            let agent = text(&p["agent"]);
            let kind = match agent.as_deref() {
                Some("claude") => Some(Kind::Claude),
                Some("codex") => Some(Kind::Codex),
                _ => None,
            };
            let mut cwds = Vec::new();
            for key in ["cwd", "foreground_cwd"] {
                if let Some(c) = text(&p[key]) {
                    if !cwds.contains(&c) {
                        cwds.push(c);
                    }
                }
            }
            let session_ref = p["agent_session"].as_object().and_then(|s| {
                Some((s.get("kind")?.as_str()?.to_string(), s.get("value")?.as_str()?.to_string()))
            });
            let workspace = workspace_names
                .get(p["workspace_id"].as_str().unwrap_or(""))
                .cloned()
                .unwrap_or_default();
            let tab = tab_names.get(p["tab_id"].as_str().unwrap_or("")).cloned().unwrap_or_default();
            Some(PaneFacts {
                place: format!("{workspace}/{tab}"),
                state: p["agent_status"].as_str().unwrap_or("unknown").to_string(),
                title: text(&p["terminal_title_stripped"]).or_else(|| text(&p["title"])),
                label: text(&p["label"]),
                herdr_elapsed: text(&p["tokens"]["elapsed"]),
                pane_id,
                agent,
                kind,
                cwds,
                session_ref,
            })
        })
        .collect()
}

/// herdr-core's terminals as panes: `hc ls --json` for which exist, and
/// `hc get <t> --json` of each for its status, title and folders, keyed by
/// address. Only agents are kept: a terminal whose program reports a status,
/// or one running Claude Code or Codex. Terminals without details are left out.
pub fn parse_terminals(ls: &Value, details: &HashMap<String, Value>, now_ms: i64) -> Vec<PaneFacts> {
    let text = |v: &Value| v.as_str().filter(|s| !s.trim().is_empty()).map(str::to_string);
    ls["terminals"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let address = t["address"].as_str()?.to_string();
            if t["state"].as_str().is_some_and(|s| s != "live") {
                return None;
            }
            let d = details.get(&address)?;
            let status = d["status"].as_object();
            let app = status.and_then(|s| s.get("app")).and_then(Value::as_str);
            let program = text(&t["agent"]).or_else(|| text(&d["foreground"]["name"]));
            let kind = match (app, program.as_deref()) {
                (Some("claude-code" | "claude"), _) | (None, Some("claude")) => Some(Kind::Claude),
                (Some("codex"), _) | (None, Some("codex")) => Some(Kind::Codex),
                _ => None,
            };
            if status.is_none() && kind.is_none() {
                return None;
            }
            let agent = match kind {
                Some(Kind::Claude) => Some("claude".to_string()),
                Some(Kind::Codex) => Some("codex".to_string()),
                None => app.map(str::to_string).or(program),
            };
            let mut cwds = Vec::new();
            for c in [text(&d["foreground"]["cwd"]), text(&d["cwd"]), text(&t["cwd"])].into_iter().flatten() {
                if !cwds.contains(&c) {
                    cwds.push(c);
                }
            }
            let labels = &d["labels"];
            let place = match (text(&labels["herdr.space"]), text(&labels["herdr.tab"])) {
                (Some(space), Some(tab)) => format!("{space}/{tab}"),
                _ => text(&d["name"]).unwrap_or_default(),
            };
            let herdr_elapsed = d["status_ms"].as_i64().map(|ms| time::ago((now_ms - ms) / 1000));
            Some(PaneFacts {
                state: status
                    .and_then(|s| s.get("state"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string(),
                title: text(&d["title"]).map(|t| terminal_title(kind, &t)).filter(|t| !t.is_empty()),
                label: text(&d["name"]),
                pane_id: address,
                place,
                agent,
                kind,
                cwds,
                session_ref: None,
                herdr_elapsed,
            })
        })
        .collect()
}

/// The session title inside a terminal title: Codex appends ` | <folder>`,
/// and agents may lead with a spinner glyph.
fn terminal_title(kind: Option<Kind>, title: &str) -> String {
    let mut t = title.trim();
    if kind == Some(Kind::Codex) {
        if let Some((head, _)) = t.rsplit_once(" | ") {
            t = head;
        }
    }
    let spinner = |c: char| matches!(c as u32, 0x2700..=0x27BF | 0x2800..=0x28FF) || matches!(c, '·' | '•' | '*');
    t.trim_start_matches(|c: char| spinner(c) || c.is_whitespace()).trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decl(kind: DeclKind, waiting_for: &str) -> Declaration {
        Declaration {
            session: "s".into(),
            kind,
            waiting_for: waiting_for.into(),
            what: "x".into(),
            since: "2026-11-21T10:30:00+09:00".into(),
            pane: None,
        }
    }

    fn group(state: &str, kind: Option<(DeclKind, &str)>) -> Group {
        let d = kind.map(|(k, w)| decl(k, w));
        classify(state, d.as_ref().map(|d| (d, DeclState::Active)))
    }

    #[test]
    fn decision_table_rows() {
        // working wins over anything declared
        assert_eq!(group("working", Some((DeclKind::Approval, "you"))), Group::Working);
        // limit is STOPPED even when it waits for you
        for state in ["blocked", "done", "idle"] {
            assert_eq!(group(state, Some((DeclKind::Limit, "you"))), Group::Stopped);
        }
        for kind in [DeclKind::Approval, DeclKind::Question, DeclKind::Input] {
            assert_eq!(group("idle", Some((kind, "you"))), Group::NeedsYou);
            assert_eq!(group("blocked", Some((kind, "You"))), Group::NeedsYou);
        }
        assert_eq!(group("done", Some((DeclKind::Question, "alice"))), Group::WaitingOnOthers);
        assert_eq!(group("idle", Some((DeclKind::Input, "build-session"))), Group::WaitingOnOthers);
        // no declaration: Herdr's own state
        assert_eq!(group("done", None), Group::Done);
        assert_eq!(group("idle", None), Group::Idle);
        assert_eq!(group("blocked", None), Group::NeedsYou);
    }

    #[test]
    fn blocked_follows_the_declaration_and_needs_you_without_one() {
        assert_eq!(group("blocked", None), Group::NeedsYou);
        assert_eq!(group("blocked", Some((DeclKind::Question, "alice"))), Group::WaitingOnOthers);
        assert_eq!(group("blocked", Some((DeclKind::Limit, "you"))), Group::Stopped);
        assert_eq!(group("blocked", Some((DeclKind::Error, "build-session"))), Group::Stopped);
        // An expired declaration is no declaration.
        let d = decl(DeclKind::Question, "alice");
        assert_eq!(classify("blocked", Some((&d, DeclState::Expired))), Group::NeedsYou);
        // Other states without a declaration keep their own group.
        assert_eq!(group("done", None), Group::Done);
        assert_eq!(group("unknown", None), Group::Other);
    }

    #[test]
    fn open_question_readings() {
        assert_eq!(group("idle", Some((DeclKind::Error, "you"))), Group::Stopped);
        assert_eq!(group("idle", Some((DeclKind::Review, "you"))), Group::NeedsYou);
    }

    #[test]
    fn stale_and_expired_declarations_do_not_classify() {
        let d = decl(DeclKind::Approval, "you");
        assert_eq!(decl_state("working", &d, None), DeclState::Stale);
        let later = d.since_epoch() + 60;
        assert_eq!(decl_state("idle", &d, Some(later)), DeclState::Expired);
        assert_eq!(decl_state("idle", &d, Some(d.since_epoch() - 60)), DeclState::Active);
        assert_eq!(classify("idle", Some((&d, DeclState::Expired))), Group::Idle);
    }

    #[test]
    fn panes_come_out_of_a_snapshot() {
        let snapshot = serde_json::json!({
            "workspaces": [{"workspace_id": "w1", "label": "main", "number": 1}],
            "tabs": [{"tab_id": "w1:t1", "workspace_id": "w1", "label": "dev"}],
            "panes": [
                {"pane_id": "w1:p1", "workspace_id": "w1", "tab_id": "w1:t1", "agent": "claude",
                 "agent_status": "blocked", "cwd": "/nonexistent-agent-board", "terminal_title_stripped": "直す",
                 "tokens": {"elapsed": "5m"}},
                {"pane_id": "w1:p2", "workspace_id": "w1", "tab_id": "w1:t1", "agent_status": "unknown",
                 "cwd": "/tmp/logs"}
            ]
        });
        std::env::set_var("AGENT_BOARD_FILE", "/nonexistent-agent-board/board.jsonl");
        let mut model = Model::new();
        model.refresh_from(&snapshot);
        assert_eq!(model.rows.len(), 2);
        let claude = &model.rows[0];
        assert_eq!(claude.group, Group::NeedsYou);
        assert_eq!(claude.title, "直す");
        assert_eq!(claude.place, "main/dev");
        assert_eq!(claude.elapsed.as_deref(), Some("5m"));
        assert_eq!(claude.reason(0), UNDECLARED);
        assert!(claude.unreadable.is_some());
        assert_eq!(model.rows[1].group, Group::Other);
        assert_eq!(model.rows[1].title, "logs");
    }
}
