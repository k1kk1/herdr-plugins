//! The one piece of data the board adds: a declaration of why an agent stopped.
//!
//! Standard logs say *that* a session stopped, not whether it is waiting on
//! you, on someone else, or on a rate limit. An agent that stops appends one
//! line saying so to `board.jsonl`. The file is append-only and the board
//! never writes to it; the `declare` command and the MCP tool are the only
//! writers.

use std::io::Write;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::tail::Tail;
use crate::time;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeclKind {
    Approval,
    Question,
    Input,
    Review,
    Limit,
    Error,
}

impl DeclKind {
    pub const ALL: [&'static str; 6] = ["approval", "question", "input", "review", "limit", "error"];

    pub fn label(self) -> &'static str {
        match self {
            DeclKind::Approval => "approval",
            DeclKind::Question => "question",
            DeclKind::Input => "input",
            DeclKind::Review => "review",
            DeclKind::Limit => "limit",
            DeclKind::Error => "error",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Declaration {
    pub session: String,
    pub kind: DeclKind,
    pub waiting_for: String,
    pub what: String,
    pub since: String,
    /// The Herdr pane the declaration was made from, when known. Optional:
    /// it only helps match a declaration whose session id could not be
    /// resolved at write time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane: Option<String>,
}

impl Declaration {
    /// Parse one `board.jsonl` line, rejecting anything incomplete.
    pub fn parse(line: &str) -> Option<Self> {
        let decl: Declaration = serde_json::from_str(line).ok()?;
        decl.validate().ok()?;
        Some(decl)
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.session.trim().is_empty() {
            return Err("session is empty".into());
        }
        if self.waiting_for.trim().is_empty() {
            return Err("waiting_for is empty".into());
        }
        if self.what.trim().is_empty() {
            return Err("what is empty".into());
        }
        if self.what.contains('\n') {
            return Err("what must be one line".into());
        }
        if time::parse(&self.since).is_none() {
            return Err(format!("since `{}` is not an RFC 3339 time", self.since));
        }
        Ok(())
    }

    pub fn since_epoch(&self) -> i64 {
        time::parse(&self.since).unwrap_or(0)
    }

    pub fn waits_for_you(&self) -> bool {
        self.waiting_for.trim().eq_ignore_ascii_case("you")
    }
}

/// `board.jsonl`: one file for all workspaces, in the plugin's state dir.
///
/// `AGENT_BOARD_FILE` overrides it, for tests and for trying the board on a
/// copy.
pub fn board_path() -> Option<PathBuf> {
    if let Some(path) = std::env::var_os("AGENT_BOARD_FILE") {
        if !path.is_empty() {
            return Some(PathBuf::from(path));
        }
    }
    herdr_plugin_kit::config::state_dir(crate::PLUGIN_ID).map(|dir| dir.join("board.jsonl"))
}

/// Append one declaration as a single write, so concurrent writers interleave
/// whole lines.
pub fn append(decl: &Declaration) -> anyhow::Result<PathBuf> {
    decl.validate().map_err(anyhow::Error::msg)?;
    let path = board_path().ok_or_else(|| anyhow::anyhow!("no state directory for board.jsonl"))?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut line = serde_json::to_string(decl)?;
    line.push('\n');
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
    file.write_all(line.as_bytes())?;
    Ok(path)
}

/// Every declaration so far, read incrementally.
#[derive(Serialize, Deserialize)]
pub struct Board {
    tail: Option<Tail>,
    pub declarations: Vec<Declaration>,
    pub rejected: usize,
}

impl Board {
    pub fn open() -> Self {
        Self {
            tail: board_path().map(Tail::new),
            declarations: Vec::new(),
            rejected: 0,
        }
    }

    /// Whether this was read from the file `board.jsonl` is now at, so a
    /// cached copy for another path is not reused.
    pub fn reads(&self, path: Option<&std::path::Path>) -> bool {
        self.tail.as_ref().map(Tail::path) == path
    }

    pub fn refresh(&mut self) {
        let Some(tail) = self.tail.as_mut() else { return };
        match tail.read_new() {
            Ok(Some(lines)) => {
                for line in lines {
                    match Declaration::parse(&line) {
                        Some(decl) => self.declarations.push(decl),
                        None => self.rejected += 1,
                    }
                }
            }
            Ok(None) => {
                let path = tail.path().to_path_buf();
                *self = Board {
                    tail: Some(Tail::new(path)),
                    declarations: Vec::new(),
                    rejected: 0,
                };
                self.refresh();
            }
            // Not created yet: nobody has declared anything.
            Err(_) => {}
        }
    }

    /// The newest declaration that names this session (by id or title) or
    /// was made from this pane.
    pub fn latest_for(&self, session_id: Option<&str>, title: Option<&str>, pane_id: &str) -> Option<&Declaration> {
        self.declarations
            .iter()
            .filter(|d| {
                Some(d.session.as_str()) == session_id
                    || (title.is_some() && Some(d.session.as_str()) == title)
                    || d.pane.as_deref() == Some(pane_id)
            })
            .max_by_key(|d| d.since_epoch())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spec_example_parses() {
        let line = r#"{ "session": "m5stack-mushi", "kind": "approval", "waiting_for": "you", "what": "実機での読み取り可否を判断", "since": "2026-11-21T10:30:00+09:00" }"#;
        let decl = Declaration::parse(line).unwrap();
        assert_eq!(decl.kind, DeclKind::Approval);
        assert!(decl.waits_for_you());
    }

    #[test]
    fn malformed_lines_are_rejected() {
        assert!(Declaration::parse("{").is_none());
        assert!(Declaration::parse(r#"{"session":"s","kind":"nap","waiting_for":"you","what":"x","since":"2026-11-21T10:30:00Z"}"#).is_none());
        assert!(Declaration::parse(r#"{"session":"s","kind":"limit","waiting_for":"you","what":"x","since":"later"}"#).is_none());
        assert!(Declaration::parse(r#"{"session":"s","kind":"limit","waiting_for":"","what":"x","since":"2026-11-21T10:30:00Z"}"#).is_none());
    }

    #[test]
    fn a_bad_line_does_not_stop_the_rest() {
        let path = std::env::temp_dir().join(format!("agent-board-board-{}.jsonl", std::process::id()));
        std::fs::write(
            &path,
            "garbage\n{\"session\":\"s1\",\"kind\":\"limit\",\"waiting_for\":\"you\",\"what\":\"5h limit\",\"since\":\"2026-11-21T10:30:00Z\"}\n",
        )
        .unwrap();
        let mut board = Board {
            tail: Some(Tail::new(&path)),
            declarations: Vec::new(),
            rejected: 0,
        };
        board.refresh();
        assert_eq!(board.declarations.len(), 1);
        assert_eq!(board.rejected, 1);
        assert!(board.latest_for(Some("s1"), None, "w1:p1").is_some());
        assert!(board.latest_for(Some("s2"), None, "w1:p1").is_none());
    }
}
