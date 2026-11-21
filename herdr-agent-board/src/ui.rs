//! The board itself: a popup TUI that refreshes on Herdr events and on a timer.
//!
//! Read-only by construction. The only thing it changes outside itself is
//! Herdr's focus, when Enter is pressed.

use std::io::{Stdout, Write};
use std::time::{Duration, Instant};

use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::style::{Attribute, Color, Print, ResetColor, SetAttribute, SetForegroundColor};
use crossterm::terminal::{self, Clear, ClearType, EnterAlternateScreen, LeaveAlternateScreen};
use crossterm::{cursor, queue};

use herdr_plugin_kit::herdr::Herdr;
use herdr_plugin_kit::layout::char_width;
use herdr_plugin_kit::Result;

use crate::board::{Group, Model, Row};
use crate::detail::{self, Line};
use crate::{poke, time};

/// How often transcripts are re-read without an event. Herdr only signals
/// state changes; replies and tool calls in between arrive on this tick.
const TICK: Duration = Duration::from_secs(2);
/// Width from which the detail sits beside the list instead of replacing it.
const SPLIT_WIDTH: usize = 110;

pub fn run(herdr: &Herdr) -> Result<()> {
    let mut model = Model::new();
    if let Err(err) = model.refresh(herdr) {
        model.error = Some(format!("{err:#}"));
    }
    let listener = poke::Listener::open();

    let mut screen = Screen::open()?;
    let mut ui = Ui::default();
    let mut last_refresh = Instant::now();
    // Clearing and redrawing on every poll makes the popup flicker; draw only
    // after something changed.
    let mut dirty = true;
    loop {
        if dirty {
            ui.clamp(&model);
            screen.draw(&ui, &model, listener.is_some())?;
            dirty = false;
        }

        let poked = listener.as_ref().is_some_and(|l| l.drain());
        if poked || last_refresh.elapsed() >= TICK {
            if let Err(err) = model.refresh(herdr) {
                model.error = Some(format!("{err:#}"));
            } else {
                model.error = None;
            }
            last_refresh = Instant::now();
            dirty = true;
            continue;
        }
        if !event::poll(Duration::from_millis(200))? {
            continue;
        }
        let key = match event::read()? {
            Event::Key(key) if key.kind != KeyEventKind::Release => key,
            Event::Resize(..) => {
                dirty = true;
                continue;
            }
            _ => continue,
        };
        dirty = true;
        match ui.handle(key, &model) {
            Action::None => {}
            Action::Quit => break,
            Action::Refresh => {
                let _ = model.refresh(herdr);
                last_refresh = Instant::now();
            }
            Action::Focus(pane_id) => {
                screen.close();
                return herdr.focus_pane(&pane_id);
            }
        }
    }
    screen.close();
    Ok(())
}

enum Action {
    None,
    Quit,
    Refresh,
    Focus(String),
}

#[derive(Default)]
struct Ui {
    /// The selected pane, by id, so a refresh that reorders rows keeps it.
    selected: Option<String>,
    /// Narrow terminals show the detail instead of the list.
    detail_open: bool,
    detail_scroll: usize,
}

impl Ui {
    fn index(&self, model: &Model) -> usize {
        self.selected
            .as_ref()
            .and_then(|id| model.rows.iter().position(|r| &r.pane_id == id))
            .unwrap_or(0)
    }

    fn clamp(&mut self, model: &Model) {
        if model.rows.is_empty() {
            self.selected = None;
            return;
        }
        let i = self.index(model).min(model.rows.len() - 1);
        self.select(model, i);
    }

    fn select(&mut self, model: &Model, i: usize) {
        let id = model.rows.get(i).map(|r| r.pane_id.clone());
        if id != self.selected {
            self.detail_scroll = 0;
        }
        self.selected = id;
    }

    fn handle(&mut self, key: KeyEvent, model: &Model) -> Action {
        let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
        let i = self.index(model);
        let last = model.rows.len().saturating_sub(1);
        match key.code {
            KeyCode::Char('c') | KeyCode::Char('d') if ctrl => return Action::Quit,
            KeyCode::Esc | KeyCode::Left | KeyCode::Char('h') if self.detail_open => {
                self.detail_open = false;
            }
            KeyCode::Esc | KeyCode::Char('q') => return Action::Quit,
            KeyCode::Down | KeyCode::Char('j') => self.select(model, (i + 1).min(last)),
            KeyCode::Up | KeyCode::Char('k') => self.select(model, i.saturating_sub(1)),
            KeyCode::Home | KeyCode::Char('g') => self.select(model, 0),
            KeyCode::End | KeyCode::Char('G') => self.select(model, last),
            KeyCode::Tab | KeyCode::Right | KeyCode::Char('l') => self.detail_open = !self.detail_open,
            KeyCode::PageDown | KeyCode::Char(' ') => self.detail_scroll += 10,
            KeyCode::PageUp | KeyCode::Char('b') => self.detail_scroll = self.detail_scroll.saturating_sub(10),
            KeyCode::Char('J') => self.detail_scroll += 1,
            KeyCode::Char('K') => self.detail_scroll = self.detail_scroll.saturating_sub(1),
            KeyCode::Char('r') => return Action::Refresh,
            KeyCode::Enter => {
                if let Some(row) = model.rows.get(i) {
                    return Action::Focus(row.pane_id.clone());
                }
            }
            _ => {}
        }
        Action::None
    }
}

struct Screen {
    out: Stdout,
    active: bool,
}

impl Screen {
    fn open() -> Result<Self> {
        terminal::enable_raw_mode()?;
        let mut out = std::io::stdout();
        queue!(out, EnterAlternateScreen, cursor::Hide)?;
        out.flush()?;
        Ok(Self { out, active: true })
    }

    fn close(&mut self) {
        if self.active {
            let _ = queue!(self.out, ResetColor, cursor::Show, LeaveAlternateScreen);
            let _ = self.out.flush();
            let _ = terminal::disable_raw_mode();
            self.active = false;
        }
    }

    fn draw(&mut self, ui: &Ui, model: &Model, evented: bool) -> Result<()> {
        let (w, h) = terminal::size().unwrap_or((100, 30));
        let (width, height) = (w as usize, h as usize);
        let now = time::now();
        let split = width >= SPLIT_WIDTH;

        let selected = ui.index(model);
        let list = list_lines(model, selected, now);
        let detail = model
            .rows
            .get(selected)
            .map(|row| {
                let session = row.session.as_ref().and_then(|p| model.sessions.get(p));
                detail::lines(row, session, now)
            })
            .unwrap_or_default();

        queue!(self.out, Clear(ClearType::All))?;
        let body = height.saturating_sub(2);
        let counts = summary(model);
        let header = format!(" Agent Board  {counts}");
        self.put(0, 0, &header, width, Some(Color::White), true)?;

        if split {
            let left = (width * 45 / 100).max(40);
            let right = width - left - 1;
            self.list(&list, 1, 0, left, body)?;
            for y in 0..body {
                self.put(1 + y, left, "│", 1, Some(Color::DarkGrey), false)?;
            }
            self.detail(&detail, ui.detail_scroll, 1, left + 1, right, body)?;
        } else if ui.detail_open {
            self.detail(&detail, ui.detail_scroll, 1, 0, width, body)?;
        } else {
            self.list(&list, 1, 0, width, body)?;
        }

        let mode = if evented { "events" } else { "polling" };
        let footer = match &model.error {
            Some(err) => format!(" ! {err}"),
            None if split => format!(" ↑↓ move · Enter go to pane · PgUp/PgDn scroll detail · r refresh · q close   [{mode}]"),
            None if ui.detail_open => " Esc back · PgUp/PgDn scroll · Enter go to pane · q close".to_string(),
            None => format!(" ↑↓ move · Tab detail · Enter go to pane · r refresh · q close   [{mode}]"),
        };
        let color = if model.error.is_some() { Color::Red } else { Color::DarkGrey };
        self.put(height.saturating_sub(1), 0, &footer, width, Some(color), false)?;
        self.out.flush()?;
        Ok(())
    }

    fn list(&mut self, lines: &[(Line, bool)], top: usize, left: usize, width: usize, height: usize) -> Result<()> {
        let cursor = lines.iter().position(|(_, sel)| *sel).unwrap_or(0);
        let scroll = cursor.saturating_sub(height.saturating_sub(1));
        for (y, (line, sel)) in lines.iter().skip(scroll).take(height).enumerate() {
            if *sel {
                queue!(self.out, SetAttribute(Attribute::Reverse))?;
            }
            self.put(top + y, left, &line.text, width, line.color, line.bold)?;
            if *sel {
                queue!(self.out, SetAttribute(Attribute::NoReverse))?;
            }
        }
        Ok(())
    }

    fn detail(&mut self, lines: &[Line], scroll: usize, top: usize, left: usize, width: usize, height: usize) -> Result<()> {
        let mut wrapped = Vec::new();
        for line in lines {
            for piece in wrap(&line.text, width.saturating_sub(2)) {
                wrapped.push(Line { text: piece, ..line.clone() });
            }
        }
        let scroll = scroll.min(wrapped.len().saturating_sub(1));
        for (y, line) in wrapped.iter().skip(scroll).take(height).enumerate() {
            self.put(top + y, left + 1, &line.text, width.saturating_sub(1), line.color, line.bold)?;
        }
        Ok(())
    }

    fn put(&mut self, y: usize, x: usize, text: &str, width: usize, color: Option<Color>, bold: bool) -> Result<()> {
        queue!(self.out, cursor::MoveTo(x as u16, y as u16))?;
        if let Some(color) = color {
            queue!(self.out, SetForegroundColor(color))?;
        }
        if bold {
            queue!(self.out, SetAttribute(Attribute::Bold))?;
        }
        queue!(self.out, Print(fit(text, width)), ResetColor, SetAttribute(Attribute::NormalIntensity))?;
        Ok(())
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        self.close();
    }
}

fn summary(model: &Model) -> String {
    let mut parts = Vec::new();
    for group in [Group::NeedsYou, Group::Stopped, Group::Working] {
        let n = model.rows.iter().filter(|r| r.group == group).count();
        if n > 0 {
            parts.push(format!("{} {n}", group.label()));
        }
    }
    format!("{} panes  {}", model.rows.len(), parts.join("  "))
}

fn group_color(group: Group) -> Color {
    match group {
        Group::NeedsYou => Color::Yellow,
        Group::WaitingOnOthers => Color::Blue,
        Group::Stopped => Color::Red,
        Group::Working => Color::Green,
        Group::Blocked => Color::Yellow,
        Group::Done => Color::Cyan,
        Group::Idle | Group::Other => Color::DarkGrey,
    }
}

/// Group headers and rows; the bool marks the selected row.
fn list_lines(model: &Model, selected: usize, now: i64) -> Vec<(Line, bool)> {
    let mut out = Vec::new();
    for group in Group::ORDER {
        let rows: Vec<(usize, &Row)> = model.rows.iter().enumerate().filter(|(_, r)| r.group == group).collect();
        if rows.is_empty() {
            continue;
        }
        out.push((
            Line {
                text: format!("{} ({})", group.label(), rows.len()),
                color: Some(group_color(group)),
                bold: true,
            },
            false,
        ));
        for (i, row) in rows {
            out.push((
                Line { text: row_text(row, now), color: None, bold: false },
                i == selected,
            ));
            let reason = row.reason(now);
            if reason != "—" || matches!(group, Group::Blocked | Group::Done | Group::Idle) && row.kind.is_some() {
                out.push((
                    Line { text: format!("      {reason}"), color: Some(Color::DarkGrey), bold: false },
                    false,
                ));
            }
        }
    }
    if out.is_empty() {
        out.push((Line { text: "No panes".into(), color: Some(Color::DarkGrey), bold: false }, false));
    }
    out
}

/// `  Claude  見出し…   idle  12m  1.2M  40%`
pub fn row_text(row: &Row, _now: i64) -> String {
    let kind = row
        .kind
        .map(|k| k.label().to_string())
        .or_else(|| row.agent.clone())
        .unwrap_or_else(|| "shell".into());
    let mut tail = vec![row.state.clone()];
    tail.push(row.elapsed.clone().unwrap_or_else(|| "-".into()));
    tail.push(row.tokens.map(detail::tokens).unwrap_or_else(|| "-".into()));
    if let Some(p) = row.progress {
        tail.push(format!("{p}%"));
    }
    format!("  {:<6} {}  ·  {}", kind, row.title, tail.join("  "))
}

fn columns(text: &str) -> usize {
    text.chars().map(char_width).sum()
}

/// Cut to `width` columns, padding nothing.
fn fit(text: &str, width: usize) -> String {
    if columns(text) <= width {
        return text.to_string();
    }
    let mut out = String::new();
    let mut used = 0;
    for ch in text.chars() {
        let w = char_width(ch);
        if used + w + 1 > width {
            break;
        }
        out.push(ch);
        used += w;
    }
    out.push('…');
    out
}

/// Break a line into pieces of at most `width` columns.
fn wrap(text: &str, width: usize) -> Vec<String> {
    let width = width.max(8);
    if text.is_empty() {
        return vec![String::new()];
    }
    let mut out = Vec::new();
    let mut current = String::new();
    let mut used = 0;
    for ch in text.chars() {
        let w = char_width(ch);
        if used + w > width {
            out.push(std::mem::take(&mut current));
            used = 0;
        }
        current.push(ch);
        used += w;
    }
    out.push(current);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fit_counts_wide_characters() {
        assert_eq!(fit("見出し", 6), "見出し");
        assert_eq!(fit("見出しです", 6), "見出…");
        assert!(columns(&fit("abcdefghij", 5)) <= 5);
    }

    #[test]
    fn wrap_never_exceeds_width() {
        let pieces = wrap("あいうえおかきくけこ abcdefghij", 8);
        assert!(pieces.iter().all(|p| columns(p) <= 8));
        assert_eq!(pieces.concat(), "あいうえおかきくけこ abcdefghij");
    }
}
