//! Terminal-only rendering of the same read-only detail used by `show`.

use super::*;
use crate::transcript::EventKind;

type Span = (String, Style);
type ContentLine = Vec<Span>;

fn span(text: impl Into<String>, style: Style) -> Span {
    (text.into(), style)
}

fn line(text: impl Into<String>, style: Style) -> ContentLine {
    vec![span(text, style)]
}

fn dim() -> Style {
    Style::fg(Color::DarkGrey)
}

/// Wrap styled text in display cells without splitting a double-width glyph.
/// Preserve embedded newlines, including blank lines in the last reply.
fn wrap_line(spans: &ContentLine, width: usize) -> Vec<Vec<Cell>> {
    let mut lines = vec![Vec::new()];
    for (text, style) in spans {
        for ch in text.chars() {
            if ch == '\n' {
                lines.push(Vec::new());
                continue;
            }
            let ch = if ch.is_control() { ' ' } else { ch };
            let glyph_width = char_width(ch);
            if glyph_width > width {
                continue;
            }
            if lines.last().unwrap().len() + glyph_width > width {
                lines.push(Vec::new());
            }
            let current = lines.last_mut().unwrap();
            current.push(Cell {
                ch,
                style: *style,
                continuation: false,
            });
            if glyph_width == 2 {
                current.push(Cell {
                    ch: ' ',
                    style: *style,
                    continuation: true,
                });
            }
        }
    }
    lines
}

fn paste(target: &mut Frame, source: &Frame, x: usize, y: usize) {
    if x >= target.width || y >= target.height {
        return;
    }
    let cols = source.width.min(target.width - x);
    for sy in 0..source.height.min(target.height - y) {
        for sx in 0..cols {
            let cell = source.cells[sy * source.width + sx];
            // A clipped wide glyph must not extend past the target edge.
            if !cell.continuation && char_width(cell.ch) == 2 && sx + 1 >= cols {
                continue;
            }
            target.cells[(y + sy) * target.width + x + sx] = cell;
        }
    }
}

fn content(width: usize, lines: Vec<ContentLine>) -> Frame {
    let mut wrapped = Vec::new();
    for line in &lines {
        wrapped.extend(wrap_line(line, width));
    }
    let mut frame = Frame::new(width, wrapped.len());
    for (y, line) in wrapped.into_iter().enumerate() {
        for (x, cell) in line.into_iter().enumerate().take(width) {
            frame.cells[y * width + x] = cell;
        }
    }
    frame
}

fn boxed(width: usize, title: &str, color: Color, lines: Vec<ContentLine>) -> Frame {
    let inner_width = width.saturating_sub(4);
    let inner = content(inner_width, lines);
    let mut frame = Frame::new(width, inner.height + 2);
    let border = Style::fg(color);
    if width == 0 {
        return frame;
    }
    if width == 1 {
        for y in 0..frame.height {
            frame.text(0, y, "│", 1, border);
        }
        return frame;
    }
    frame.text(0, 0, "╭", 1, border);
    frame.text(width - 1, 0, "╮", 1, border);
    let heading = format!("─ {} ", fit(title, width.saturating_sub(5)));
    frame.text(1, 0, &"─".repeat(width - 2), width - 2, border);
    frame.text(1, 0, &heading, width - 2, border.bold());
    for y in 1..frame.height - 1 {
        frame.text(0, y, "│", 1, border);
        frame.text(width - 1, y, "│", 1, border);
    }
    let bottom = frame.height - 1;
    frame.text(0, bottom, "╰", 1, border);
    frame.text(1, bottom, &"─".repeat(width - 2), width - 2, border);
    frame.text(width - 1, bottom, "╯", 1, border);
    paste(&mut frame, &inner, 2, 1);
    frame
}

fn header(width: usize, view: &detail::View<'_>) -> Frame {
    let row = view.row;
    let (badge, badge_bg) = match row.kind {
        Some(Kind::Claude) => ("CL", Color::DarkMagenta),
        Some(Kind::Codex) => ("CX", Color::DarkCyan),
        None => ("--", Color::DarkGrey),
    };
    let mut lines = vec![
        vec![
            span(
                format!("{} ", icon(row.group, view.now)),
                Style::fg(group_color(row.group)).bold(),
            ),
            span(badge, Style::fg(Color::White).on(badge_bg).bold()),
            span(format!(" {}", row.title), Style::default().bold()),
        ],
        line(
            format!(
                "{} · {} · {} · {} · {}",
                row.group.label(),
                row.state,
                row.place,
                row.pane_id,
                row.elapsed.as_deref().unwrap_or("—")
            ),
            dim(),
        ),
    ];
    if let Some(reason) = &row.unreadable {
        lines.push(line(reason, dim()));
    }
    if view.session.is_some_and(Session::truncated) {
        lines.push(line("（ログが大きいため末尾だけを読んでいる）", dim()));
    }
    content(width, lines)
}

fn reason(width: usize, view: &detail::View<'_>) -> Frame {
    let hot =
        matches!(view.reason(), Some((_, DeclState::Active))) && view.row.group == Group::NeedsYou;
    let border = if hot { Color::Yellow } else { Color::DarkGrey };
    let lines = match view.reason() {
        None if view.row.undeclared_need() => vec![line(
            format!("{}  Herdr では blocked", crate::board::UNDECLARED),
            Style::fg(group_color(view.row.group)),
        )],
        None => vec![line("—", dim())],
        Some((decl, DeclState::Active)) => vec![
            vec![
                span(
                    format!(" {} ", decl.kind.label()),
                    Style::fg(Color::Black)
                        .on(group_color(view.row.group))
                        .bold(),
                ),
                span(
                    format!(
                        " → {}  {} 前から",
                        decl.waiting_for,
                        time::ago(view.now - decl.since_epoch())
                    ),
                    Style::default(),
                ),
            ],
            line(&decl.what, Style::default()),
        ],
        Some((decl, state)) => {
            let note = match state {
                DeclState::Stale => "（stale: Herdr では作業中）",
                DeclState::Expired => "（失効: 宣言のあとに新しいターン）",
                DeclState::Active => unreachable!(),
            };
            vec![line(
                format!(
                    "{} · {} · {} · {}{}",
                    decl.kind.label(),
                    decl.waiting_for,
                    decl.what,
                    time::ago(view.now - decl.since_epoch()),
                    note
                ),
                dim(),
            )]
        }
    };
    boxed(width, "理由", border, lines)
}

/// Allocate a fixed number of cells to the four usage categories.
fn segments(values: [u64; 4], width: usize) -> [usize; 4] {
    let total: u128 = values.iter().map(|&n| n as u128).sum();
    let mut counts = [0; 4];
    if total == 0 {
        return counts;
    }
    let nonzero = values.iter().filter(|&&n| n > 0).count();
    let reserve = usize::from(nonzero <= width);
    let remaining = width - nonzero * reserve;
    let mut remainder = [(0u128, 0usize); 4];
    for (i, n) in values.into_iter().enumerate() {
        let product = n as u128 * remaining as u128;
        counts[i] = (product / total) as usize + if n > 0 { reserve } else { 0 };
        remainder[i] = (product % total, i);
    }
    remainder.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let missing = width - counts.iter().sum::<usize>();
    for &(_, i) in remainder.iter().take(missing) {
        counts[i] += 1;
    }
    counts
}

fn usage(width: usize, view: &detail::View<'_>) -> Frame {
    let Some(session) = view.session else {
        return boxed(width, "使用量", Color::DarkGrey, vec![line("—", dim())]);
    };
    let u = &session.usage;
    let values = [u.input, u.output, u.cache_read, u.cache_write];
    let colors = [Color::Blue, Color::Magenta, Color::Cyan, Color::Yellow];
    let labels = ["in", "out", "cache read", "cache write"];
    let bar_width = width.saturating_sub(4).min(30);
    let counts = segments(values, bar_width);
    let bar = if counts.iter().all(|n| *n == 0) {
        vec![span("░".repeat(bar_width), dim())]
    } else {
        counts
            .into_iter()
            .zip(colors)
            .map(|(n, color)| span("█".repeat(n), Style::fg(color)))
            .collect()
    };
    let legend = |i: usize| {
        vec![
            span("■ ", Style::fg(colors[i])),
            span(
                format!("{} {}", labels[i], detail::tokens(values[i])),
                dim(),
            ),
        ]
    };
    let mut first = legend(0);
    first.push(span("  ", dim()));
    first.extend(legend(1));
    boxed(
        width,
        "使用量",
        Color::DarkGrey,
        vec![
            bar,
            line(
                format!("合計 {}", detail::tokens(u.total)),
                Style::default(),
            ),
            first,
            legend(2),
            legend(3),
        ],
    )
}

fn activity(width: usize, view: &detail::View<'_>) -> Frame {
    if view.session.is_none() {
        return boxed(width, "活動 30 分", Color::DarkGrey, vec![line("—", dim())]);
    }
    let stuck = stalled(view.row, view.session, view.now);
    let color = if stuck.is_some() {
        Color::Yellow
    } else if view.row.group == Group::Working {
        Color::Green
    } else {
        Color::DarkGrey
    };
    let status = stuck
        .map(|m| format!("working のまま {m}m 動きなし"))
        .unwrap_or_else(|| "1 分ごとのツール実行・返信の数".into());
    boxed(
        width,
        "活動 30 分",
        Color::DarkGrey,
        vec![
            line(spark_minutes(view.session, view.now, 30), Style::fg(color)),
            line("30m前                       今", dim()),
            line(
                status,
                if stuck.is_some() {
                    Style::fg(Color::Yellow)
                } else {
                    dim()
                },
            ),
        ],
    )
}

fn plan(width: usize, view: &detail::View<'_>) -> Frame {
    let Some(session) = view.session.filter(|s| !s.plan.is_empty()) else {
        return boxed(width, "計画", Color::DarkGrey, vec![line("—", dim())]);
    };
    let done = session.plan.iter().filter(|item| item.done()).count();
    let percent = session.progress().unwrap_or(0);
    let bar_width = width.saturating_sub(4).saturating_sub(13).min(24);
    let filled = (bar_width * percent.min(100) as usize + 50) / 100;
    let mut lines = vec![vec![
        span("█".repeat(filled), Style::fg(Color::Green)),
        span("░".repeat(bar_width - filled), dim()),
        span(
            format!(" {percent}%  {done}/{}", session.plan.len()),
            Style::default(),
        ),
    ]];
    for item in &session.plan {
        let (symbol, style) = match item.status.as_str() {
            "completed" | "done" => ("✔", dim()),
            "in_progress" => ("▶", Style::fg(Color::Green)),
            _ => ("○", Style::default()),
        };
        lines.push(line(format!("{symbol} {}", item.text), style));
    }
    boxed(width, "計画", Color::DarkGrey, lines)
}

fn turns(width: usize, view: &detail::View<'_>) -> Frame {
    let Some(session) = view.session else {
        return boxed(width, "ターン 0", Color::DarkGrey, vec![line("—", dim())]);
    };
    let mut lines = Vec::new();
    let skip = session.turns.len().saturating_sub(12);
    if skip > 0 {
        lines.push(line(format!("…前の {skip} ターン"), dim()));
    }
    for (i, turn) in session.turns.iter().enumerate().skip(skip) {
        let last = i + 1 == session.turns.len();
        let prompt = crate::transcript::first_line(&turn.prompt);
        lines.push(vec![
            span(
                if last { "◉ " } else { "● " },
                Style::fg(if last { Color::White } else { Color::Cyan }),
            ),
            span(
                format!("#{} {}  ", i + 1, time::clock(turn.start, view.now)),
                dim(),
            ),
            span(
                if prompt.is_empty() {
                    "（プロンプトなし）".into()
                } else {
                    prompt
                },
                Style::default(),
            ),
        ]);
        let reply = turn
            .reply
            .as_deref()
            .map(crate::transcript::first_line)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "—".into());
        lines.push(vec![
            span(if last { "  " } else { "│ " }, dim()),
            span(format!("→ {reply}"), dim()),
        ]);
    }
    if lines.is_empty() {
        lines.push(line("—", dim()));
    }
    boxed(
        width,
        &format!("ターン {}", session.turns.len()),
        Color::DarkGrey,
        lines,
    )
}

fn timeline(width: usize, view: &detail::View<'_>) -> Frame {
    let mut lines = Vec::new();
    if let Some(session) = view.session {
        for event in session
            .timeline
            .iter()
            .skip(session.timeline.len().saturating_sub(80))
        {
            let (mark, color) = match event.kind {
                EventKind::TurnStart => ("▸", Color::Cyan),
                EventKind::Tool => ("·", Color::DarkGrey),
                EventKind::Plan => ("◆", Color::Green),
                EventKind::Reply => ("✉", Color::Cyan),
                EventKind::TurnEnd => ("✓", Color::Green),
                EventKind::Compact => ("↻", Color::Magenta),
            };
            lines.push(vec![
                span(format!("{} ", time::clock(event.at, view.now)), dim()),
                span(
                    format!("{mark} {:<7} ", event.kind.label()),
                    Style::fg(color),
                ),
                span(&event.text, Style::default()),
            ]);
        }
    }
    if lines.is_empty() {
        lines.push(line("—", dim()));
    }
    boxed(width, "Timeline", Color::DarkGrey, lines)
}

fn reply(width: usize, view: &detail::View<'_>) -> Frame {
    let text = view.session.and_then(|s| s.last_reply.as_deref());
    boxed(
        width,
        "最終返信",
        Color::DarkGrey,
        vec![line(
            text.unwrap_or("—"),
            if text.is_some() {
                Style::default()
            } else {
                dim()
            },
        )],
    )
}

fn document(width: usize, view: &detail::View<'_>) -> Frame {
    let mut parts = vec![header(width, view), reason(width, view)];
    if width >= 70 {
        let left_width = (width - 1) / 2;
        let right_width = width - left_width - 1;
        let left = usage(left_width, view);
        let right = activity(right_width, view);
        let mut pair = Frame::new(width, left.height.max(right.height));
        paste(&mut pair, &left, 0, 0);
        paste(&mut pair, &right, left_width + 1, 0);
        parts.push(pair);
    } else {
        parts.push(usage(width, view));
        parts.push(activity(width, view));
    }
    // Without a plan there is nothing to show progress against: no box.
    if view.session.is_some_and(|s| !s.plan.is_empty()) {
        parts.push(plan(width, view));
    }
    parts.push(turns(width, view));
    parts.push(timeline(width, view));
    parts.push(reply(width, view));
    let height = parts.iter().map(|part| part.height).sum();
    let mut doc = Frame::new(width, height);
    let mut y = 0;
    for part in parts {
        paste(&mut doc, &part, 0, y);
        y += part.height;
    }
    doc
}

pub(super) fn render_detail(
    frame: &mut Frame,
    view: Option<&detail::View<'_>>,
    scroll: usize,
    left: usize,
    top: usize,
    width: usize,
    height: usize,
) {
    let Some(view) = view else { return };
    let doc = document(width, view);
    let scroll = scroll.min(doc.height.saturating_sub(height));
    for y in 0..height.min(doc.height - scroll) {
        if top + y >= frame.height || left >= frame.width {
            break;
        }
        let count = width.min(frame.width - left);
        for x in 0..count {
            let cell = doc.cells[(scroll + y) * width + x];
            if !cell.continuation && char_width(cell.ch) == 2 && x + 1 >= count {
                continue;
            }
            frame.cells[(top + y) * frame.width + left + x] = cell;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::board::DeclState;
    use crate::ui::tests::fixture;

    #[test]
    fn meter_layout_switches_at_seventy_cells() {
        let (model, _, now) = fixture();
        let row = &model.rows[0];
        let view = detail::View::new(row, model.sessions.get(row.session.as_ref().unwrap()), now);
        for width in [69, 70] {
            let screen = document(width, &view).snapshot();
            let usage = screen.lines().position(|l| l.contains("使用量")).unwrap();
            let activity = screen
                .lines()
                .position(|l| l.contains("活動 30 分"))
                .unwrap();
            if width == 69 {
                assert!(activity > usage);
            } else {
                assert_eq!(activity, usage);
            }
            assert!(screen.contains("cache read 630.3k"));
            assert!(screen.contains("cache write 34.3k"));
        }
    }

    #[test]
    fn reason_highlight_and_old_declarations() {
        let (mut model, _, now) = fixture();
        let view = detail::View::new(&model.rows[0], None, now);
        let hot = reason(60, &view);
        assert!(hot
            .cells
            .iter()
            .any(|c| c.ch == '╭' && c.style.fg == Color::Yellow));
        assert!(hot
            .cells
            .iter()
            .any(|c| c.ch == 'a' && c.style.bg == Color::Yellow));
        for (state, text) in [
            (DeclState::Stale, "stale: Herdr では作業中"),
            (DeclState::Expired, "失効: 宣言のあとに新しいターン"),
        ] {
            model.rows[0].decl.as_mut().unwrap().1 = state;
            let view = detail::View::new(&model.rows[0], None, now);
            let old = reason(120, &view);
            assert!(old.snapshot().contains(text));
            assert!(old
                .cells
                .iter()
                .filter(|c| c.ch == '╭')
                .all(|c| c.style.fg == Color::DarkGrey));
            assert!(old.cells.iter().all(|c| c.style.bg != Color::Yellow));
        }
    }

    #[test]
    fn usage_segments_fit_and_preserve_small_nonzero_categories() {
        for width in 0..40 {
            let counts = segments([u64::MAX, 1, 0, 2], width);
            assert_eq!(counts.iter().sum::<usize>(), width);
            assert_eq!(counts[2], 0);
            if width >= 3 {
                assert!(counts[0] > 0 && counts[1] > 0 && counts[3] > 0);
            }
        }
        assert_eq!(segments([0; 4], 30), [0; 4]);
    }

    #[test]
    fn stalled_activity_and_plan_styles_are_visible() {
        let (model, _, now) = fixture();
        let row = &model.rows[4];
        let view = detail::View::new(row, model.sessions.get(row.session.as_ref().unwrap()), now);
        let result = activity(50, &view);
        assert!(result.snapshot().contains("working のまま 12m 動きなし"));
        assert!(result
            .cells
            .iter()
            .any(|c| c.ch == 'w' && c.style.fg == Color::Yellow));

        let row = &model.rows[3];
        let view = detail::View::new(row, model.sessions.get(row.session.as_ref().unwrap()), now);
        let result = plan(80, &view);
        let text = result.snapshot();
        assert!(text.contains("40%  2/5"));
        assert!(text.contains("✔ 台帳を確認"));
        assert!(text.contains("▶ AIDD-030 の判定器を実装"));
        assert!(result
            .cells
            .iter()
            .any(|c| c.ch == '✔' && c.style.fg == Color::DarkGrey));
        assert!(result
            .cells
            .iter()
            .any(|c| c.ch == '▶' && c.style.fg == Color::Green));
    }

    #[test]
    fn rail_timeline_reply_and_scrolling_keep_all_content() {
        let (mut model, _, now) = fixture();
        let path = model.rows[0].session.clone().unwrap();
        let session = model.sessions.get_mut(&path).unwrap();
        let at = time::format_rfc3339(now);
        session.feed(
            &serde_json::json!({"type":"user", "timestamp":at,
            "message":{"content":"2つ目の依頼"}})
            .to_string(),
        );
        session.feed(
            &serde_json::json!({"type":"assistant", "timestamp":at,
            "message":{"content":[{"type":"tool_use","name":"TodoWrite","input":{"todos":[]}},
            {"type":"text","text":"前半の日本語\n\n最後の行"}]}})
            .to_string(),
        );
        let row = &model.rows[0];
        let view = detail::View::new(row, model.sessions.get(&path), now);
        let rail = turns(55, &view).snapshot();
        assert!(rail.contains("● #1"));
        assert!(rail.contains("│ →"));
        assert!(rail.contains("◉ #2"));
        let events = timeline(55, &view).snapshot();
        for symbol in ["▸ turn", "· tool", "◆ plan", "✉ reply", "✓ done"] {
            assert!(events.contains(symbol), "{symbol}");
        }
        let last = reply(20, &view).snapshot();
        assert!(last.contains("前半の日本語"));
        assert!(last.contains("最後の行"));
        let mut screen = Frame::new(55, 8);
        render_detail(&mut screen, Some(&view), usize::MAX, 0, 0, 55, 8);
        assert!(screen.snapshot().contains("最後の行"));
        let plain = detail::lines(row, view.session, now)
            .into_iter()
            .map(|l| l.text)
            .collect::<Vec<_>>()
            .join("\n");
        assert!(plain.contains("Timeline\n"));
        assert!(!plain.contains("╭"));
    }

    #[test]
    fn wrapping_and_tiny_detail_are_safe() {
        let lines = wrap_line(&line("日本語\n\n末尾", Style::default()), 4);
        let text: Vec<String> = lines
            .iter()
            .map(|row| {
                row.iter()
                    .filter(|c| !c.continuation)
                    .map(|c| c.ch)
                    .collect()
            })
            .collect();
        assert_eq!(text, vec!["日本", "語", "", "末尾"]);
        assert!(lines.iter().all(|row| row.len() <= 4));
        let (model, _, now) = fixture();
        let row = &model.rows[0];
        let view = detail::View::new(row, model.sessions.get(row.session.as_ref().unwrap()), now);
        for width in 0..20 {
            let _ = document(width, &view);
        }
    }
}
