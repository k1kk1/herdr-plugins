//! The shared detail data and plain-text presentation used by `show`.

use crate::board::{DeclState, Row};
use crate::declare::Declaration;
use crate::time;
use crate::transcript::Session;

/// Turns listed in the rail; older ones are summarised as a count.
pub const RAIL_TURNS: usize = 12;
/// Timeline events listed; the rest are behind them, not lost.
pub const TIMELINE_EVENTS: usize = 80;

/// Shared, read-only data for the plain-text and terminal presentations.
pub struct View<'a> {
    pub row: &'a Row,
    pub session: Option<&'a Session>,
    pub now: i64,
}

impl<'a> View<'a> {
    pub fn new(row: &'a Row, session: Option<&'a Session>, now: i64) -> Self {
        Self { row, session, now }
    }

    pub fn reason(&self) -> Option<(&'a Declaration, DeclState)> {
        self.row.decl.as_ref().map(|(decl, state)| (decl, *state))
    }
}

#[derive(Debug, Clone)]
pub struct Line {
    pub text: String,
}

impl Line {
    fn plain(text: impl Into<String>) -> Self {
        Self { text: text.into() }
    }
}

pub fn lines(row: &Row, session: Option<&Session>, now: i64) -> Vec<Line> {
    let view = View::new(row, session, now);
    let mut out = Vec::new();
    out.push(Line {
        text: row.title.clone(),
    });
    let kind = row
        .kind
        .map(|k| k.label().to_string())
        .or_else(|| row.agent.clone())
        .unwrap_or_else(|| "shell".into());
    out.push(Line::plain(format!(
        "{kind} · {} · {} · {}",
        row.state, row.place, row.pane_id
    )));
    if let Some(cwd) = &row.cwd {
        out.push(Line::plain(cwd.clone()));
    }
    if let Some(session) = session {
        out.push(Line::plain(format!("session {}", session.id)));
    }

    out.push(Line::plain(""));
    out.push(Line::plain("理由"));
    match view.reason() {
        Some((d, state)) => {
            let tag = match state {
                DeclState::Active => "",
                DeclState::Stale => "（stale: Herdr では作業中）",
                DeclState::Expired => "（失効: 宣言のあとに新しいターン）",
            };
            out.push(Line::plain(format!(
                "{} · {} · {} · {}{tag}",
                d.kind.label(),
                d.waiting_for,
                d.what,
                time::ago(now - d.since_epoch())
            )));
        }
        None if row.undeclared_need() => out.push(Line::plain(crate::board::UNDECLARED)),
        None => out.push(Line::plain("—")),
    }

    let Some(session) = view.session else {
        out.push(Line::plain(""));
        out.push(Line::plain(
            row.unreadable
                .clone()
                .unwrap_or_else(|| "セッションログなし".into()),
        ));
        return out;
    };
    if session.truncated() {
        out.push(Line::plain("（ログが大きいため末尾だけを読んでいる）"));
    }

    out.push(Line::plain(""));
    out.push(Line::plain("使用量"));
    let u = &session.usage;
    out.push(Line::plain(format!(
        "合計 {}  in {}  out {}  cache read {}  cache write {}",
        tokens(u.total),
        tokens(u.input),
        tokens(u.output),
        tokens(u.cache_read),
        tokens(u.cache_write)
    )));

    out.push(Line::plain(""));
    match session.progress() {
        Some(p) => {
            out.push(Line::plain(format!("計画 {p}%")));
            for item in &session.plan {
                let mark = match item.status.as_str() {
                    "completed" | "done" => "[x]",
                    "in_progress" => "[>]",
                    _ => "[ ]",
                };
                out.push(Line::plain(format!("{mark} {}", item.text)));
            }
        }
        None => {
            out.push(Line::plain("計画"));
            out.push(Line::plain("—"));
        }
    }

    out.push(Line::plain(""));
    out.push(Line::plain(format!("ターン {}", session.turns.len())));
    let skip = session.turns.len().saturating_sub(RAIL_TURNS);
    if skip > 0 {
        out.push(Line::plain(format!("…前の {skip} ターン")));
    }
    for (i, turn) in session.turns.iter().enumerate().skip(skip) {
        let prompt = crate::transcript::first_line(&turn.prompt);
        let reply = turn
            .reply
            .as_deref()
            .map(crate::transcript::first_line)
            .unwrap_or_default();
        let mark = if turn.done { ' ' } else { '▸' };
        out.push(Line::plain(format!(
            "{mark}#{} {}  {}",
            i + 1,
            time::clock(turn.start, now),
            if prompt.is_empty() {
                "（プロンプトなし）".to_string()
            } else {
                prompt
            }
        )));
        if !reply.is_empty() {
            out.push(Line::plain(format!("      → {reply}")));
        }
    }

    out.push(Line::plain(""));
    out.push(Line::plain("Timeline"));
    let skip = session.timeline.len().saturating_sub(TIMELINE_EVENTS);
    for event in session.timeline.iter().skip(skip) {
        out.push(Line::plain(format!(
            "{}  {:<7} {}",
            time::clock(event.at, now),
            event.kind.label(),
            event.text
        )));
    }

    out.push(Line::plain(""));
    out.push(Line::plain("最終返信"));
    match &session.last_reply {
        Some(text) => out.extend(text.lines().map(Line::plain)),
        None => out.push(Line::plain("—")),
    }
    out
}

/// `950`, `12.3k`, `4.1M`.
pub fn tokens(n: u64) -> String {
    match n {
        0..=999 => n.to_string(),
        1_000..=999_999 => format!("{:.1}k", n as f64 / 1_000.0),
        _ => format!("{:.1}M", n as f64 / 1_000_000.0),
    }
}
