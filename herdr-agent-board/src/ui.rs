//! The board itself: a popup TUI that refreshes on Herdr events and on a timer.
//!
//! Read-only by construction. The only thing it changes outside itself is
//! Herdr's focus, when Enter is pressed.

use std::io::{Stdout, Write};
use std::time::{Duration, Instant};

use crossterm::event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use crossterm::style::{
    Attribute, Color, Print, ResetColor, SetAttribute, SetBackgroundColor, SetForegroundColor,
};
use crossterm::terminal::{self, Clear, ClearType, EnterAlternateScreen, LeaveAlternateScreen};
use crossterm::{cursor, queue};

use herdr_plugin_kit::herdr::Herdr;
use herdr_plugin_kit::layout::char_width;
use herdr_plugin_kit::Result;

use crate::board::{DeclState, Group, Model, Row};
use crate::detail;
use crate::transcript::{Kind, Session};
use crate::{poke, time};

mod graphical_detail;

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
            KeyCode::Tab | KeyCode::Right | KeyCode::Char('l') => {
                self.detail_open = !self.detail_open
            }
            KeyCode::PageDown | KeyCode::Char(' ') => self.detail_scroll += 10,
            KeyCode::PageUp | KeyCode::Char('b') => {
                self.detail_scroll = self.detail_scroll.saturating_sub(10)
            }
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
        let frame = render(ui, model, evented, w as usize, h as usize, time::now());
        queue!(self.out, Clear(ClearType::All))?;
        for y in 0..frame.height {
            queue!(self.out, cursor::MoveTo(0, y as u16))?;
            let mut style = None;
            // Writing the bottom-right cell can scroll some terminals.
            let end = if y + 1 == frame.height {
                frame.width.saturating_sub(1)
            } else {
                frame.width
            };
            for cell in &frame.cells[y * frame.width..y * frame.width + end] {
                if cell.continuation {
                    continue;
                }
                if style != Some(cell.style) {
                    queue!(
                        self.out,
                        SetForegroundColor(cell.style.fg),
                        SetBackgroundColor(cell.style.bg),
                        SetAttribute(if cell.style.bold {
                            Attribute::Bold
                        } else {
                            Attribute::NormalIntensity
                        })
                    )?;
                    style = Some(cell.style);
                }
                queue!(self.out, Print(cell.ch))?;
            }
        }
        queue!(
            self.out,
            ResetColor,
            SetAttribute(Attribute::NormalIntensity)
        )?;
        self.out.flush()?;
        Ok(())
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        self.close();
    }
}

/// A small styled cell buffer gives the interactive display and snapshots the
/// same layout and clipping rules while retaining the existing backend.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Style {
    fg: Color,
    bg: Color,
    bold: bool,
}
impl Default for Style {
    fn default() -> Self {
        Self {
            fg: Color::Reset,
            bg: Color::Reset,
            bold: false,
        }
    }
}
impl Style {
    fn fg(fg: Color) -> Self {
        Self {
            fg,
            ..Self::default()
        }
    }
    fn bold(mut self) -> Self {
        self.bold = true;
        self
    }
    fn on(mut self, bg: Color) -> Self {
        self.bg = bg;
        self
    }
}
#[derive(Clone, Copy)]
struct Cell {
    ch: char,
    style: Style,
    continuation: bool,
}
struct Frame {
    width: usize,
    height: usize,
    cells: Vec<Cell>,
}
impl Frame {
    fn new(width: usize, height: usize) -> Self {
        Self {
            width,
            height,
            cells: vec![
                Cell {
                    ch: ' ',
                    style: Style::default(),
                    continuation: false
                };
                width.saturating_mul(height)
            ],
        }
    }
    fn fill(&mut self, x: usize, y: usize, width: usize, style: Style) {
        if y >= self.height {
            return;
        }
        for col in x.min(self.width)..x.saturating_add(width).min(self.width) {
            self.cells[y * self.width + col] = Cell {
                ch: ' ',
                style,
                continuation: false,
            };
        }
    }
    fn text(&mut self, x: usize, y: usize, text: &str, max: usize, style: Style) -> usize {
        if y >= self.height || x >= self.width {
            return 0;
        }
        let limit = max.min(self.width - x);
        let mut used = 0;
        for ch in text.chars() {
            let ch = if ch.is_control() { ' ' } else { ch };
            let w = char_width(ch);
            if used + w > limit {
                break;
            }
            let pos = y * self.width + x + used;
            self.cells[pos] = Cell {
                ch,
                style,
                continuation: false,
            };
            if w == 2 {
                self.cells[pos + 1] = Cell {
                    ch: ' ',
                    style,
                    continuation: true,
                };
            }
            used += w;
        }
        used
    }
    #[cfg(test)]
    fn snapshot(&self) -> String {
        let mut out = String::new();
        for line in self.cells.chunks(self.width.max(1)).take(self.height) {
            let row: String = line
                .iter()
                .filter(|c| !c.continuation)
                .map(|c| c.ch)
                .collect();
            out.push_str(row.trim_end());
            out.push('\n');
        }
        out
    }
}

const SELECTED_BG: Color = Color::Rgb {
    r: 37,
    g: 52,
    b: 44,
};
const STALL_SECONDS: i64 = 10 * 60;

fn render(ui: &Ui, model: &Model, evented: bool, width: usize, height: usize, now: i64) -> Frame {
    let mut frame = Frame::new(width, height);
    if width == 0 || height == 0 {
        return frame;
    }
    header(&mut frame, model);
    let body = height.saturating_sub(2);
    let selected = ui.index(model);
    let split = width >= SPLIT_WIDTH;
    let view = model.rows.get(selected).map(|row| {
        detail::View::new(
            row,
            row.session.as_ref().and_then(|p| model.sessions.get(p)),
            now,
        )
    });
    if split {
        let left = (width * 45 / 100).max(40).min(width.saturating_sub(1));
        render_list(&mut frame, model, selected, now, 1, left, body);
        for y in 1..1 + body {
            frame.text(left, y, "│", 1, Style::fg(Color::DarkGrey));
        }
        graphical_detail::render_detail(
            &mut frame,
            view.as_ref(),
            ui.detail_scroll,
            left + 1,
            1,
            width - left - 1,
            body,
        );
    } else if ui.detail_open {
        graphical_detail::render_detail(
            &mut frame,
            view.as_ref(),
            ui.detail_scroll,
            0,
            1,
            width,
            body,
        );
    } else {
        render_list(&mut frame, model, selected, now, 1, width, body);
    }
    if height > 1 {
        footer(&mut frame, ui, model, evented, split);
    }
    frame
}

fn header(frame: &mut Frame, model: &Model) {
    let mut x = 0;
    let w = frame.width;
    let mut put = |text: &str, style: Style| {
        let n = frame.text(x, 0, text, w.saturating_sub(x), style);
        x += n;
    };
    put("◆ Agent Board", Style::fg(Color::Cyan).bold());
    put(
        &format!("  {} panes  ", model.rows.len()),
        Style::fg(Color::DarkGrey),
    );
    let ribbon_width = 20usize.min(w.saturating_sub(35));
    let total = model.rows.len();
    if total > 0 {
        let counts: Vec<usize> = Group::ORDER
            .iter()
            .map(|&g| model.rows.iter().filter(|r| r.group == g).count())
            .collect();
        let sizes = ribbon_sizes(&counts, ribbon_width);
        for (group, size) in Group::ORDER.into_iter().zip(sizes) {
            put(&"█".repeat(size), Style::fg(group_color(group)));
        }
    }
    for group in [Group::NeedsYou, Group::Stopped, Group::Working] {
        let n = model.rows.iter().filter(|r| r.group == group).count();
        if n > 0 {
            put("  ", Style::default());
            put(
                &format!(" {} {} ", group.label(), n),
                Style::fg(Color::Black).on(group_color(group)).bold(),
            );
        }
    }
}

/// Give every occupied group a cell when possible, then distribute the rest
/// proportionally. The ribbon never exceeds the available width.
fn ribbon_sizes(counts: &[usize], width: usize) -> Vec<usize> {
    let total: usize = counts.iter().sum();
    let occupied = counts.iter().filter(|&&n| n > 0).count();
    let mut sizes = vec![0; counts.len()];
    if total == 0 || width == 0 {
        return sizes;
    }
    let reserve = if occupied <= width { 1 } else { 0 };
    let remaining = width - reserve * occupied;
    let mut assigned = 0;
    let mut remainders = Vec::new();
    for (i, &n) in counts.iter().enumerate() {
        if n == 0 {
            continue;
        }
        let product = n * remaining;
        sizes[i] = reserve + product / total;
        assigned += sizes[i];
        remainders.push((product % total, i));
    }
    remainders.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    for &(_, i) in remainders.iter().take(width - assigned) {
        sizes[i] += 1;
    }
    sizes
}

fn footer(frame: &mut Frame, ui: &Ui, model: &Model, evented: bool, split: bool) {
    let y = frame.height - 1;
    let mode = if evented { "● events" } else { "polling" };
    let width = frame.width.saturating_sub(1);
    let mode_width = columns(mode).min(width);
    let text = match &model.error {
        Some(err) => format!(" ! {err}"),
        None if split => " ↑↓ move  Enter focus  PgUp/PgDn detail  r refresh  q close".into(),
        None if ui.detail_open => " Esc back  PgUp/PgDn scroll  Enter focus  q close".into(),
        None => " ↑↓ move  Tab detail  Enter focus  r refresh  q close".into(),
    };
    let color = if model.error.is_some() {
        Color::Red
    } else {
        Color::DarkGrey
    };
    frame.text(
        0,
        y,
        &fit(&text, width.saturating_sub(mode_width + 1)),
        width.saturating_sub(mode_width + 1),
        Style::fg(color),
    );
    frame.text(
        width - mode_width,
        y,
        mode,
        mode_width,
        Style::fg(if evented {
            Color::Green
        } else {
            Color::DarkGrey
        }),
    );
}

#[derive(Clone, Copy)]
enum ListLine {
    Heading(Group, usize),
    Card(usize, bool),
}
fn render_list(
    frame: &mut Frame,
    model: &Model,
    selected: usize,
    now: i64,
    top: usize,
    width: usize,
    height: usize,
) {
    let mut lines = Vec::new();
    for group in Group::ORDER {
        let indices: Vec<usize> = model
            .rows
            .iter()
            .enumerate()
            .filter_map(|(i, r)| (r.group == group).then_some(i))
            .collect();
        if indices.is_empty() {
            continue;
        }
        lines.push(ListLine::Heading(group, indices.len()));
        for i in indices {
            lines.push(ListLine::Card(i, false));
            lines.push(ListLine::Card(i, true));
        }
    }
    if lines.is_empty() {
        frame.text(
            1,
            top,
            "No panes",
            width.saturating_sub(1),
            Style::fg(Color::DarkGrey),
        );
        return;
    }
    let pos = lines
        .iter()
        .position(|line| matches!(line, ListLine::Card(i, false) if *i == selected))
        .unwrap_or(0);
    // Keep both lines visible, including when moving down through a long list.
    let scroll = (pos + 2).saturating_sub(height);
    for (y, line) in lines.into_iter().skip(scroll).take(height).enumerate() {
        let y = top + y;
        match line {
            ListLine::Heading(group, count) => {
                let label = format!("{} {} ", group.label(), count);
                let head = format!(
                    "{label}{}",
                    "─".repeat(width.saturating_sub(columns(&label)))
                );
                frame.text(0, y, &head, width, Style::fg(group_color(group)).bold());
            }
            ListLine::Card(i, second) => {
                let row = &model.rows[i];
                let session = row.session.as_ref().and_then(|p| model.sessions.get(p));
                card(frame, row, session, now, y, width, i == selected, second);
            }
        }
    }
}

fn muted(group: Group) -> Color {
    match group {
        Group::NeedsYou | Group::Blocked => Color::DarkYellow,
        Group::WaitingOnOthers => Color::DarkBlue,
        Group::Stopped => Color::DarkRed,
        Group::Working => Color::DarkGreen,
        Group::Done => Color::DarkCyan,
        Group::Idle | Group::Other => Color::DarkGrey,
    }
}
fn icon(group: Group, now: i64) -> char {
    match group {
        Group::NeedsYou => '●',
        Group::WaitingOnOthers => '◔',
        Group::Stopped => '■',
        Group::Working => ['◐', '◓', '◑', '◒']
            [(now + time::local_offset(now)).div_euclid(2).rem_euclid(4) as usize],
        Group::Blocked => '▲',
        Group::Done => '✓',
        Group::Idle | Group::Other => '○',
    }
}
fn spark(session: Option<&Session>, now: i64) -> String {
    spark_minutes(session, now, 10)
}

fn spark_minutes(session: Option<&Session>, now: i64, minutes: usize) -> String {
    let counts = session
        .map(|s| s.activity(now, minutes))
        .unwrap_or_else(|| vec![0; minutes]);
    let max = counts.iter().copied().max().unwrap_or(0);
    let glyphs = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'];
    counts
        .into_iter()
        .map(|n| {
            glyphs[if max == 0 {
                0
            } else {
                (n as usize * 7 / max as usize).min(7)
            }]
        })
        .collect()
}
pub(crate) fn stalled(row: &Row, session: Option<&Session>, now: i64) -> Option<i64> {
    if row.group != Group::Working {
        return None;
    }
    let last = session?.last_event.filter(|&t| t > 0)?;
    let elapsed = now.saturating_sub(last);
    (elapsed >= STALL_SECONDS).then_some(elapsed / 60)
}
fn card(
    frame: &mut Frame,
    row: &Row,
    session: Option<&Session>,
    now: i64,
    y: usize,
    width: usize,
    selected: bool,
    second: bool,
) {
    let bg = if selected { SELECTED_BG } else { Color::Reset };
    let base = Style::default().on(bg);
    let color = group_color(row.group);
    frame.fill(0, y, width, base);
    frame.text(
        0,
        y,
        "│",
        width,
        Style::fg(if selected { color } else { muted(row.group) }).on(bg),
    );
    if second {
        let start = 5usize.min(width);
        let stall = stalled(row, session, now).map(|m| format!("停滞 {m}m"));
        let stall_width = stall.as_ref().map(|s| columns(s) + 1).unwrap_or(0);
        let available = width.saturating_sub(start).saturating_sub(stall_width);
        match &row.decl {
            Some((d, DeclState::Active)) => {
                let kind = d.kind.label();
                let k = frame.text(start, y, kind, available, Style::fg(color).on(bg).bold());
                let rest = format!(
                    " · {} · {} · {}",
                    d.waiting_for,
                    d.what,
                    time::ago(now - d.since_epoch())
                );
                frame.text(
                    start + k,
                    y,
                    &fit(&rest, available.saturating_sub(k)),
                    available.saturating_sub(k),
                    Style::fg(Color::DarkGrey).on(bg),
                );
            }
            Some((d, DeclState::Stale)) => {
                let reason = format!("stale: {} · {}", d.kind.label(), d.what);
                frame.text(
                    start,
                    y,
                    &fit(&reason, available),
                    available,
                    Style::fg(Color::DarkGrey).on(bg),
                );
            }
            _ if row.undeclared_need() => {
                frame.text(start, y, crate::board::UNDECLARED, available, Style::fg(color).on(bg));
            }
            _ => {
                if let Some(p) = row.progress {
                    let filled = ((p.min(100) as usize * 16) + 50) / 100;
                    let gauge = format!("{}{}", "█".repeat(filled), "░".repeat(16 - filled));
                    let g = frame.text(start, y, &gauge, available, Style::fg(Color::Green).on(bg));
                    frame.text(
                        start + g,
                        y,
                        &format!(" {p}%"),
                        available.saturating_sub(g),
                        Style::fg(Color::DarkGrey).on(bg),
                    );
                } else {
                    // No reason and no plan: the start of the last reply.
                    let said = session
                        .and_then(|s| s.last_reply.as_deref())
                        .map(crate::transcript::first_line)
                        .filter(|l| !l.is_empty())
                        .unwrap_or_else(|| "—".into());
                    frame.text(start, y, &fit(&said, available), available, Style::fg(Color::DarkGrey).on(bg));
                }
            }
        }
        if let Some(stall) = stall {
            let x = width.saturating_sub(columns(&stall));
            if x >= start {
                frame.text(x, y, &stall, width - x, Style::fg(Color::Yellow).on(bg));
            }
        }
        return;
    }
    let mut x = 2usize;
    x += frame.text(
        x,
        y,
        &format!("{} ", icon(row.group, now)),
        width.saturating_sub(x),
        Style::fg(color).on(bg).bold(),
    );
    let (badge, badge_bg) = match row.kind {
        Some(Kind::Claude) => ("CL", Color::DarkMagenta),
        Some(Kind::Codex) => ("CX", Color::DarkCyan),
        None => ("--", Color::DarkGrey),
    };
    x += frame.text(
        x,
        y,
        badge,
        width.saturating_sub(x),
        Style::fg(Color::White).on(badge_bg).bold(),
    );
    x += frame.text(x, y, " ", width.saturating_sub(x), base);
    let tail = format!(
        " {}  {}  {}",
        spark(session, now),
        right(row.elapsed.as_deref().unwrap_or("—"), 5),
        right(
            &row.tokens.map(detail::tokens).unwrap_or_else(|| "—".into()),
            6
        )
    );
    let tail_width = columns(&tail);
    let title_width = width.saturating_sub(x).saturating_sub(tail_width);
    let title = fit(&row.title, title_width);
    frame.text(
        x,
        y,
        &title,
        title_width,
        if selected { base.bold() } else { base },
    );
    let tail_x = x + title_width;
    let spark_color = if stalled(row, session, now).is_some() {
        Color::Yellow
    } else if row.group == Group::Working {
        Color::Green
    } else {
        Color::DarkGrey
    };
    let sp = format!(" {}", spark(session, now));
    let n = frame.text(
        tail_x,
        y,
        &sp,
        width.saturating_sub(tail_x),
        Style::fg(spark_color).on(bg),
    );
    frame.text(
        tail_x + n,
        y,
        &tail[sp.len()..],
        width.saturating_sub(tail_x + n),
        Style::fg(Color::DarkGrey).on(bg),
    );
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
    if width == 0 {
        return String::new();
    }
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

fn right(text: &str, width: usize) -> String {
    let value = fit(text, width);
    format!(
        "{}{}",
        " ".repeat(width.saturating_sub(columns(&value))),
        value
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW_TEXT: &str = "2026-12-05T12:00:00Z";

    pub(super) fn fixture() -> (Model, Ui, i64) {
        use crate::declare::{DeclKind, Declaration};
        use std::path::PathBuf;
        // Local noon on the fixture date, with a deterministic animation frame.
        let noon = time::parse(NOW_TEXT).unwrap();
        let now = noon - time::local_offset(noon);
        let mut model = Model::new();
        let samples = [
            (
                Group::NeedsYou,
                Kind::Claude,
                "ADE Orca スマホ接続エラー",
                "idle",
                "12m",
                39_300,
                Some((
                    DeclKind::Approval,
                    "you",
                    "実機での読み取り可否を判断",
                    DeclState::Active,
                )),
                None,
            ),
            (
                Group::WaitingOnOthers,
                Kind::Codex,
                "AIDD-024 配布読込",
                "idle",
                "40m",
                820_000,
                Some((
                    DeclKind::Review,
                    "Worker | aidd-030",
                    "判定器の結果待ち",
                    DeclState::Active,
                )),
                None,
            ),
            (
                Group::Stopped,
                Kind::Claude,
                "f1-metrics データ取込",
                "idle",
                "1h05m",
                1_100_000,
                Some((DeclKind::Limit, "you", "5時間枠の上限", DeclState::Active)),
                None,
            ),
            (
                Group::Working,
                Kind::Codex,
                "再開して次のAIDDを進める",
                "working",
                "3m",
                1_200_000,
                None,
                Some(40),
            ),
            (
                Group::Working,
                Kind::Claude,
                "herdr-plugins Agent Board 照合",
                "working",
                "8m",
                210_000,
                Some((DeclKind::Question, "you", "方針の確認", DeclState::Stale)),
                None,
            ),
            (
                Group::Done,
                Kind::Claude,
                "README 更新",
                "done",
                "2h",
                88_000,
                None,
                None,
            ),
            (
                Group::Idle,
                Kind::Claude,
                "dotfiles 整理",
                "idle",
                "1d3h",
                12_000,
                None,
                None,
            ),
        ];
        for (i, (group, kind, title, state, elapsed, tokens, decl, progress)) in
            samples.into_iter().enumerate()
        {
            let path = PathBuf::from(format!("/fixture/{i}"));
            let mut session = Session::open(kind, format!("s{i}"), &path);
            if i == 0 {
                session.usage = crate::transcript::Usage {
                    input: 28_000,
                    output: 4_900,
                    cache_read: 630_300,
                    cache_write: 34_300,
                    total: 39_300,
                };
                let at = time::format_rfc3339(now - 12 * 60);
                session.feed(
                    &serde_json::json!({"type":"user", "timestamp":at,
                    "message":{"content":"スマホから Orca に接続できません"}})
                    .to_string(),
                );
                let at = time::format_rfc3339(now - 11 * 60);
                session.feed(&serde_json::json!({"type":"assistant", "timestamp":at,
                    "message":{"content":[{"type":"text","text":"接続先のネットワークを確認してください。"}]}}).to_string());
            }
            if i == 3 {
                use crate::transcript::PlanItem;
                session.usage = crate::transcript::Usage {
                    input: 300_000,
                    output: 45_000,
                    cache_read: 820_000,
                    cache_write: 35_000,
                    total: 1_200_000,
                };
                session.plan = [
                    ("台帳を確認", "completed"),
                    ("AIDD-023 を再計画", "completed"),
                    ("AIDD-030 の判定器を実装", "in_progress"),
                    ("テスト", "pending"),
                    ("報告", "pending"),
                ]
                .into_iter()
                .map(|(text, status)| PlanItem {
                    id: None,
                    text: text.into(),
                    status: status.into(),
                })
                .collect();
                let at = time::format_rfc3339(now - 10 * 60);
                session.feed(
                    &serde_json::json!({"type":"event_msg", "timestamp":at,
                    "payload":{"type":"task_started"}})
                    .to_string(),
                );
                session.feed(
                    &serde_json::json!({"type":"event_msg", "timestamp":at,
                    "payload":{"type":"user_message", "message":"次の AIDD を進めて"}})
                    .to_string(),
                );
            }
            if i == 5 {
                // No declaration and no plan: the card shows the last reply.
                let at = time::format_rfc3339(now - 2 * 3600);
                session.feed(&serde_json::json!({"type":"assistant", "timestamp":at,
                    "message":{"content":[{"type":"text","text":"README の表を更新しました。\n詳細は差分を見てください。"}]}}).to_string());
            }
            if i != 0 {
                for minute in [9, 7, 4, 1, 0] {
                    let delta = if i == 4 { 12 * 60 } else { minute * 60 };
                    let timestamp = time::format_rfc3339(now - delta);
                    let value = match kind {
                        Kind::Claude => {
                            serde_json::json!({"type":"assistant", "timestamp":timestamp, "message":{"content":[{"type":"tool_use","name":"Bash"}]}})
                        }
                        Kind::Codex => {
                            serde_json::json!({"type":"response_item", "timestamp":timestamp, "payload":{"type":"function_call", "name":"exec"}})
                        }
                    };
                    session.feed(&value.to_string());
                }
            }
            model.sessions.insert(path.clone(), session);
            let decl = decl.map(|(kind, waiting_for, what, state)| {
                (
                    Declaration {
                        session: format!("s{i}"),
                        kind,
                        waiting_for: waiting_for.into(),
                        what: what.into(),
                        since: time::format_rfc3339(now - 5 * 60),
                        pane: None,
                    },
                    state,
                )
            });
            model.rows.push(Row {
                pane_id: format!("w:p{i}"),
                place: "COS/1".into(),
                agent: None,
                kind: Some(kind),
                title: title.into(),
                state: state.into(),
                group,
                elapsed: Some(elapsed.into()),
                tokens: Some(tokens),
                progress,
                decl,
                session: Some(path),
                cwd: None,
                unreadable: None,
            });
        }
        let mut ui = Ui::default();
        ui.clamp(&model);
        (model, ui, now)
    }

    #[test]
    fn snapshots() {
        let (model, mut ui, now) = fixture();
        let wide = render(&ui, &model, true, 150, 42, now).snapshot();
        let narrow = render(&ui, &model, false, 90, 30, now).snapshot();
        ui.detail_open = true;
        let narrow_detail = render(&ui, &model, false, 90, 30, now).snapshot();
        ui.select(&model, 3);
        let wide_plan = render(&ui, &model, true, 150, 42, now).snapshot();
        assert!(narrow_detail.contains("理由"));
        assert!(!narrow_detail.contains("WAITING ON OTHERS"));
        assert!(wide_plan.contains("AIDD-030 の判定器を実装"));
        for (name, actual) in [
            ("wide", wide),
            ("narrow", narrow),
            ("narrow-detail", narrow_detail),
            ("wide-plan", wide_plan),
        ] {
            let path = format!("{}/tests/snapshots/{name}.txt", env!("CARGO_MANIFEST_DIR"));
            if std::env::var_os("UPDATE_AGENT_BOARD_SNAPSHOTS").is_some() {
                std::fs::write(&path, &actual).unwrap();
            }
            let expected = std::fs::read_to_string(path).unwrap();
            assert_eq!(actual, expected, "{name} snapshot changed");
        }
    }

    #[test]
    fn selection_scroll_and_styles_are_preserved() {
        let (model, mut ui, now) = fixture();
        ui.select(&model, 6);
        let frame = render(&ui, &model, true, 90, 8, now);
        let snap = frame.snapshot();
        assert!(snap.contains("dotfiles 整理"));
        assert!(snap.contains("—"));
        let stripe = frame
            .cells
            .iter()
            .find(|c| c.ch == '│' && c.style.bg == SELECTED_BG);
        assert!(stripe.is_some());
        ui.select(&model, 4);
        let frame = render(&ui, &model, true, 90, 30, now);
        assert!(frame.snapshot().contains("停滞 12m"));
        assert!(frame
            .cells
            .iter()
            .any(|c| c.ch == '停' && c.style.fg == Color::Yellow));
        assert!(frame
            .cells
            .iter()
            .any(|c| c.ch == 'C' && c.style.bg == Color::DarkMagenta));
    }

    #[test]
    fn ribbon_represents_all_groups_and_fits() {
        for width in 0..30 {
            let sizes = ribbon_sizes(&[1, 1000, 1, 0, 2], width);
            assert_eq!(sizes.iter().sum::<usize>(), width);
            assert_eq!(sizes[3], 0);
            if width >= 4 {
                assert!(sizes[0] > 0 && sizes[1] > 0 && sizes[2] > 0 && sizes[4] > 0);
            }
        }
        assert!("█░─│▁▂▃▄▅▆▇".chars().all(|ch| char_width(ch) == 1));
    }

    #[test]
    fn stall_requires_a_known_old_event_and_is_working_only() {
        let (mut model, _, now) = fixture();
        let row = &model.rows[4];
        let session = model.sessions.get(row.session.as_ref().unwrap()).unwrap();
        assert_eq!(stalled(row, Some(session), now), Some(12));
        assert_eq!(stalled(row, Some(session), now - 121), None);
        assert_eq!(stalled(row, None, now), None);
        model.rows[4].group = Group::Idle;
        let row = &model.rows[4];
        assert_eq!(
            stalled(row, model.sessions.get(row.session.as_ref().unwrap()), now),
            None
        );
    }

    #[test]
    fn list_columns_are_aligned_even_for_long_values() {
        let (mut model, ui, now) = fixture();
        model.rows[0].elapsed = Some("120d12h".into());
        model.rows[0].tokens = Some(u64::MAX);
        for width in [90, 150] {
            let output = render(&ui, &model, true, width, 42, now).snapshot();
            let starts: Vec<_> = output
                .lines()
                .filter(|line| {
                    line.starts_with("│ ") && (line.contains(" CL ") || line.contains(" CX "))
                })
                .map(|line| columns(&line[..line.find(|c| "▁▂▃▄▅▆▇█".contains(c)).unwrap()]))
                .collect();
            assert_eq!(starts.len(), 7);
            assert!(starts.iter().all(|&col| col == starts[0]));
        }
    }

    #[test]
    fn rendering_never_exceeds_screen_columns() {
        let (model, ui, now) = fixture();
        for width in [25, 40, 90, 110, 150] {
            let output = render(&ui, &model, true, width, 30, now).snapshot();
            assert!(output.lines().all(|line| columns(line) <= width));
        }
    }

    #[test]
    fn very_small_frames_are_safe() {
        let (model, ui, now) = fixture();
        for width in 0..20 {
            for height in 0..5 {
                let _ = render(&ui, &model, true, width, height, now);
            }
        }
    }

    #[test]
    fn fit_counts_wide_characters() {
        assert_eq!(fit("見出し", 6), "見出し");
        assert_eq!(fit("見出しです", 6), "見出…");
        assert!(columns(&fit("abcdefghij", 5)) <= 5);
    }
}
