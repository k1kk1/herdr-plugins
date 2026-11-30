use std::io::{stdout, Write};

use crossterm::{
    cursor::MoveTo,
    queue,
    style::{Attribute, Color, Print, ResetColor, SetAttribute, SetForegroundColor},
    terminal::{self, Clear, ClearType},
};
use herdr_plugin_kit::ui::term::truncate;
use herdr_plugin_kit::{ui::status_color, Result};

use super::{agent_title, clean, status_label, Inbox};

const MIN_CELL_HEIGHT: u16 = 8;
const MIN_CELL_WIDTH: u16 = 48;

pub struct Grid {
    width: u16,
    height: u16,
}

impl Grid {
    pub fn current() -> Result<Self> {
        let (width, height) = terminal::size()?;
        Ok(Self { width, height })
    }

    fn columns(&self) -> usize {
        usize::from((self.width / MIN_CELL_WIDTH).max(1))
    }

    pub fn capacity(&self) -> usize {
        self.columns() * usize::from((self.height.saturating_sub(2) / MIN_CELL_HEIGHT).max(1))
    }

    pub fn render(
        &self,
        inbox: &Inbox,
        selected: usize,
        snapshots: &[String],
        start: usize,
    ) -> Result<()> {
        let Self { width, height } = *self;
        let mut out = stdout().lock();
        queue!(out, Clear(ClearType::All))?;
        if height < 5 || width < 12 {
            return Ok(out.flush()?);
        }
        let total = inbox.agents.len();
        let count = snapshots.len();
        let title = if total == 0 {
            "Agent Inbox · 選んだ状態の Agent はありません".into()
        } else {
            format!("Agent Inbox · {}–{} / {total}", start + 1, start + count)
        };
        queue!(
            out,
            MoveTo(0, 0),
            Print(fit(&title, width - 1)),
            MoveTo(0, height - 1),
            Print(fit(
                "↑↓ 選択 · Enter 移動 · Tab 質問 · f 設定 · Esc 閉じる",
                width - 1
            )),
        )?;
        if count == 0 {
            queue!(
                out,
                MoveTo(0, 2),
                Print(fit(&inbox.status_summary, width - 1)),
                MoveTo(0, 3),
                Print(fit("f で表示する状態を変更できます", width - 1)),
            )?;
            return Ok(out.flush()?);
        }
        let columns = self.columns();
        let rows = count.div_ceil(columns);
        let body_height = usize::from(height - 2);
        for row in 0..rows {
            let in_row = (count - row * columns).min(columns);
            let top = (1 + row * body_height / rows) as u16;
            let end = (1 + (row + 1) * body_height / rows) as u16;
            for column in 0..in_row {
                let index = row * columns + column;
                let left = (column * usize::from(width) / in_row) as u16;
                let right = ((column + 1) * usize::from(width) / in_row) as u16;
                let inner = right - left - 2;
                let agent = &inbox.agents[start + index];
                let marked = start + index == selected;
                let label = format!(
                    "{} {} · {} · {}",
                    if marked { "›" } else { " " },
                    status_label(agent.agent_status),
                    inbox.workspace(agent),
                    agent_title(agent)
                );
                queue!(
                    out,
                    MoveTo(left, top),
                    SetForegroundColor(if marked {
                        Color::Cyan
                    } else {
                        status_color(agent.agent_status)
                    }),
                    Print("┌"),
                    Print(fit(&clean(&label), inner)),
                    MoveTo(right - 1, top),
                    Print("┐"),
                    ResetColor,
                )?;
                let lines: Vec<_> = snapshots[index].trim_end().lines().collect();
                let used = usize::from(end - top - 2);
                let lines = &lines[lines.len().saturating_sub(used)..];
                for offset in 0..used {
                    let text = lines.get(offset).copied().unwrap_or("");
                    queue!(
                        out,
                        MoveTo(left, top + offset as u16 + 1),
                        Print("│"),
                        SetAttribute(Attribute::Dim),
                        Print(fit(&clean(text), inner)),
                        SetAttribute(Attribute::Reset),
                        MoveTo(right - 1, top + offset as u16 + 1),
                        Print("│"),
                    )?;
                }
                queue!(
                    out,
                    MoveTo(left, end - 1),
                    Print("└"),
                    Print("─".repeat(inner.into())),
                    Print("┘")
                )?;
            }
        }
        Ok(out.flush()?)
    }
}

fn fit(text: &str, width: u16) -> String {
    truncate(text, width.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capacity_tracks_columns_and_rows() {
        assert_eq!(
            Grid {
                width: 48,
                height: 7
            }
            .capacity(),
            1
        );
        assert_eq!(
            Grid {
                width: 96,
                height: 18
            }
            .capacity(),
            4
        );
        assert_eq!(
            Grid {
                width: 144,
                height: 34
            }
            .capacity(),
            12
        );
    }
}
