//! The detail of one session, as styled lines: shared by the TUI and `show`.

use crossterm::style::Color;

use crate::board::{DeclState, Row};
use crate::time;
use crate::transcript::{EventKind, Session};

/// Turns listed in the rail; older ones are summarised as a count.
const RAIL_TURNS: usize = 12;
/// Timeline events listed; the rest are behind them, not lost.
const TIMELINE_EVENTS: usize = 80;

#[derive(Debug, Clone)]
pub struct Line {
    pub text: String,
    pub color: Option<Color>,
    pub bold: bool,
}

impl Line {
    fn plain(text: impl Into<String>) -> Self {
        Self { text: text.into(), color: None, bold: false }
    }
    fn dim(text: impl Into<String>) -> Self {
        Self { text: text.into(), color: Some(Color::DarkGrey), bold: false }
    }
    fn heading(text: impl Into<String>) -> Self {
        Self { text: text.into(), color: Some(Color::Cyan), bold: true }
    }
    fn colored(text: impl Into<String>, color: Color) -> Self {
        Self { text: text.into(), color: Some(color), bold: false }
    }
}

pub fn lines(row: &Row, session: Option<&Session>, now: i64) -> Vec<Line> {
    let mut out = Vec::new();
    out.push(Line { text: row.title.clone(), color: None, bold: true });
    let kind = row
        .kind
        .map(|k| k.label().to_string())
        .or_else(|| row.agent.clone())
        .unwrap_or_else(|| "shell".into());
    out.push(Line::dim(format!("{kind} · {} · {} · {}", row.state, row.place, row.pane_id)));
    if let Some(cwd) = &row.cwd {
        out.push(Line::dim(cwd.clone()));
    }
    if let Some(session) = session {
        out.push(Line::dim(format!("session {}", session.id)));
    }

    out.push(Line::plain(""));
    out.push(Line::heading("理由"));
    match &row.decl {
        Some((d, state)) => {
            let color = match state {
                DeclState::Active => Color::Yellow,
                _ => Color::DarkGrey,
            };
            let tag = match state {
                DeclState::Active => "",
                DeclState::Stale => "（stale: Herdr では作業中）",
                DeclState::Expired => "（失効: 宣言のあとに新しいターン）",
            };
            out.push(Line::colored(
                format!(
                    "{} · {} · {} · {}{tag}",
                    d.kind.label(),
                    d.waiting_for,
                    d.what,
                    time::ago(now - d.since_epoch())
                ),
                color,
            ));
        }
        None => out.push(Line::dim("—")),
    }

    let Some(session) = session else {
        out.push(Line::plain(""));
        out.push(Line::dim(row.unreadable.clone().unwrap_or_else(|| "セッションログなし".into())));
        return out;
    };
    if session.truncated() {
        out.push(Line::dim("（ログが大きいため末尾だけを読んでいる）"));
    }

    out.push(Line::plain(""));
    out.push(Line::heading("使用量"));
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
            out.push(Line::heading(format!("計画 {p}%")));
            for item in &session.plan {
                let (mark, color) = match item.status.as_str() {
                    "completed" | "done" => ("[x]", Color::DarkGrey),
                    "in_progress" => ("[>]", Color::Green),
                    _ => ("[ ]", Color::Reset),
                };
                out.push(Line::colored(format!("{mark} {}", item.text), color));
            }
        }
        None => {
            out.push(Line::heading("計画"));
            out.push(Line::dim("—"));
        }
    }

    out.push(Line::plain(""));
    out.push(Line::heading(format!("ターン {}", session.turns.len())));
    let skip = session.turns.len().saturating_sub(RAIL_TURNS);
    if skip > 0 {
        out.push(Line::dim(format!("…前の {skip} ターン")));
    }
    for (i, turn) in session.turns.iter().enumerate().skip(skip) {
        let prompt = crate::transcript::first_line(&turn.prompt);
        let reply = turn.reply.as_deref().map(crate::transcript::first_line).unwrap_or_default();
        let mark = if turn.done { ' ' } else { '▸' };
        out.push(Line::plain(format!(
            "{mark}#{} {}  {}",
            i + 1,
            time::clock(turn.start, now),
            if prompt.is_empty() { "（プロンプトなし）".to_string() } else { prompt }
        )));
        if !reply.is_empty() {
            out.push(Line::dim(format!("      → {reply}")));
        }
    }

    out.push(Line::plain(""));
    out.push(Line::heading("Timeline"));
    let skip = session.timeline.len().saturating_sub(TIMELINE_EVENTS);
    for event in session.timeline.iter().skip(skip) {
        let color = match event.kind {
            EventKind::TurnStart => Color::Cyan,
            EventKind::Reply => Color::Reset,
            EventKind::Plan => Color::Green,
            EventKind::Compact => Color::Magenta,
            EventKind::Tool | EventKind::TurnEnd => Color::DarkGrey,
        };
        out.push(Line::colored(
            format!("{}  {:<7} {}", time::clock(event.at, now), event.kind.label(), event.text),
            color,
        ));
    }

    out.push(Line::plain(""));
    out.push(Line::heading("最終返信"));
    match &session.last_reply {
        Some(text) => out.extend(text.lines().map(Line::plain)),
        None => out.push(Line::dim("—")),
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
