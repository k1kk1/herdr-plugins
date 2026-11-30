mod grid;

use std::collections::HashMap;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;
use std::time::Duration;

use herdr_plugin_kit::config;

use herdr_plugin_kit::herdr::{Agent, AgentStatus, Herdr};
use herdr_plugin_kit::ui::{show_error, status_color, Interrupt, Key, Menu, Row, Term};
use herdr_plugin_kit::{bail, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;

fn main() {
    if let Err(err) = run() {
        eprintln!("agent-inbox: {err:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let command = args.next();
    let mode = args
        .next()
        .or_else(|| std::env::var("AGENT_INBOX_MODE").ok());
    let mut questions = match mode.as_deref() {
        Some("questions") => true,
        None | Some("active") => false,
        Some(mode) => bail!("Unknown Agent Inbox mode: {mode}"),
    };
    let herdr = Herdr::connect()?;
    match command.as_deref() {
        Some("launch") => herdr.open_plugin_pane(
            "agent-inbox",
            "inbox",
            &[(
                "AGENT_INBOX_MODE",
                if questions { "questions" } else { "active" }.into(),
            )],
            true,
        ),
        None | Some("ui") => {
            let mut term = Term::open()?;
            let result = pick(&herdr, &mut term, &mut questions);
            if let Err(err) = &result {
                let _ = show_error(&mut term, "Agent Inbox", err);
            }
            term.close();
            if let Some(pane_id) = result? {
                herdr.focus_pane(&pane_id)?;
            }
            Ok(())
        }
        Some(command) => bail!("Unknown Agent Inbox command: {command}"),
    }
}

const STATUS_OPTIONS: [(AgentStatus, &str); 4] = [
    (AgentStatus::Working, "作業中"),
    (AgentStatus::Blocked, "応答待ち"),
    (AgentStatus::Done, "完了"),
    (AgentStatus::Idle, "待機中"),
];

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
struct Filters {
    working: bool,
    blocked: bool,
    done: bool,
    idle: bool,
}

impl Default for Filters {
    fn default() -> Self {
        Self {
            working: true,
            blocked: false,
            done: false,
            idle: false,
        }
    }
}

impl Filters {
    fn flag(&mut self, status: AgentStatus) -> &mut bool {
        match status {
            AgentStatus::Working => &mut self.working,
            AgentStatus::Blocked => &mut self.blocked,
            AgentStatus::Done => &mut self.done,
            AgentStatus::Idle => &mut self.idle,
            AgentStatus::Unknown => unreachable!("unknown is not a filter option"),
        }
    }

    fn includes(&self, status: AgentStatus, questions: bool) -> bool {
        if questions {
            return status == AgentStatus::Blocked;
        }
        match status {
            AgentStatus::Working => self.working,
            AgentStatus::Blocked => self.blocked,
            AgentStatus::Done => self.done,
            AgentStatus::Idle => self.idle,
            AgentStatus::Unknown => false,
        }
    }

    fn load(path: &Path) -> Result<Self> {
        match fs::read(path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(Self::default()),
            Err(err) => Err(err.into()),
        }
    }

    fn save(&self, path: &Path) -> Result<()> {
        let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
        fs::write(&temporary, serde_json::to_vec_pretty(self)?)?;
        if let Err(err) = fs::rename(&temporary, path) {
            let _ = fs::remove_file(&temporary);
            return Err(err.into());
        }
        Ok(())
    }
}

fn edit_filters(term: &mut Term, filters: &mut Filters, path: &Path) -> Result<()> {
    loop {
        let mut menu = Menu::new("Agent Inbox · 表示する状態")
            .numbered()
            .accept_also(&[Key::Char(' ')])
            .footer("↑↓ 選択 · Space / Enter 切替 · Esc 戻る");
        for (status, label) in STATUS_OPTIONS {
            let mark = if filters.includes(status, false) {
                "[x]"
            } else {
                "[ ]"
            };
            menu.item(Row::item(format!("{mark} {label}")), status);
        }
        let Some(status) = menu.run_with(term, |_| Interrupt::Unhandled)? else {
            return Ok(());
        };
        let flag = filters.flag(status);
        *flag = !*flag;
        filters.save(path)?;
    }
}

fn pick(herdr: &Herdr, term: &mut Term, questions: &mut bool) -> Result<Option<String>> {
    let Some(path) = config::state_dir("agent-inbox").map(|dir| dir.join("filters.json")) else {
        bail!("Agent Inbox の設定保存先を開けません。");
    };
    let mut filters = Filters::load(&path)?;
    loop {
        if *questions {
            let inbox = Inbox::load(herdr, true, &filters)?;
            let mut menu = inbox.questions(herdr);
            let mut interrupted = None;
            let selection = menu.run_with(term, |key| match key {
                Key::Tab | Key::Char('r' | 'f') => {
                    interrupted = Some(key);
                    Interrupt::Close
                }
                _ => Interrupt::Unhandled,
            })?;
            match interrupted {
                Some(Key::Tab) => *questions = false,
                Some(Key::Char('f')) => {
                    edit_filters(term, &mut filters, &path)?;
                    *questions = false;
                }
                Some(_) => {}
                None => return Ok(selection),
            }
            continue;
        }

        let mut selected = 0;
        let mut selected_id = None::<String>;
        loop {
            let inbox = Inbox::load(herdr, false, &filters)?;
            selected = selected_id
                .as_ref()
                .and_then(|id| inbox.agents.iter().position(|agent| &agent.pane_id == id))
                .unwrap_or(selected.min(inbox.agents.len().saturating_sub(1)));
            let grid = grid::Grid::current()?;
            let capacity = grid.capacity();
            let start = selected / capacity * capacity;
            let snapshots: Vec<_> = inbox
                .agents
                .iter()
                .skip(start)
                .take(capacity)
                .map(|agent| {
                    snapshot(herdr, agent).unwrap_or_else(|_| "Pane を読み込めません".into())
                })
                .collect();
            grid.render(&inbox, selected, &snapshots, start)?;
            let key = if crossterm::event::poll(Duration::from_secs(1))? {
                term.key()?
            } else {
                Key::Other
            };
            match key {
                Key::Esc | Key::Interrupt | Key::Char('q') => return Ok(None),
                Key::Enter => {
                    if let Some(agent) = inbox.agents.get(selected) {
                        return Ok(Some(agent.pane_id.clone()));
                    }
                }
                Key::Tab => {
                    *questions = true;
                    break;
                }
                Key::Char('f') => {
                    edit_filters(term, &mut filters, &path)?;
                }
                Key::Up => selected = selected.saturating_sub(1),
                Key::Down => selected = (selected + 1).min(inbox.agents.len().saturating_sub(1)),
                _ => {}
            }
            selected_id = inbox
                .agents
                .get(selected)
                .map(|agent| agent.pane_id.clone());
        }
    }
}

struct Inbox {
    status_summary: String,
    agents: Vec<Agent>,
    workspaces: HashMap<String, Option<String>>,
}

impl Inbox {
    fn load(herdr: &Herdr, questions: bool, filters: &Filters) -> Result<Self> {
        let mut agents = herdr.agents()?;
        let status_summary = STATUS_OPTIONS
            .iter()
            .map(|&(status, label)| {
                let count = agents
                    .iter()
                    .filter(|agent| agent.agent_status == status)
                    .count();
                let mark = if filters.includes(status, false) {
                    "[x]"
                } else {
                    "[ ]"
                };
                format!("{mark} {label} {count}")
            })
            .collect::<Vec<_>>()
            .join("  ");
        agents.retain(|agent| filters.includes(agent.agent_status, questions));
        agents.sort_by(|a, b| {
            a.agent_status
                .priority()
                .cmp(&b.agent_status.priority())
                .then(b.state_change_seq.cmp(&a.state_change_seq))
                .then(a.pane_id.cmp(&b.pane_id))
        });
        let workspaces = herdr
            .workspaces()?
            .into_iter()
            .map(|workspace| (workspace.workspace_id, workspace.label))
            .collect();
        Ok(Self {
            status_summary,
            agents,
            workspaces,
        })
    }

    fn workspace<'a>(&'a self, agent: &'a Agent) -> &'a str {
        self.workspaces
            .get(&agent.workspace_id)
            .and_then(Option::as_deref)
            .unwrap_or(&agent.workspace_id)
    }

    fn questions(&self, herdr: &Herdr) -> Menu<String> {
        let mut menu = Menu::new("Agent Inbox · 質問候補")
            .footer("Enter 移動 · Tab 一覧 · f 設定 · r 更新 · Esc 閉じる");
        for agent in &self.agents {
            let primary = snapshot(herdr, agent)
                .map(|text| {
                    candidate(&text)
                        .unwrap_or("質問文を取得できません。元の Pane で確認")
                        .to_owned()
                })
                .unwrap_or_else(|_| "Pane を読み込めません。元の Pane で確認".into());
            let row = Row::item(clean(&primary))
                .glyph(agent.agent_status.glyph(), status_color(agent.agent_status))
                .detail(Some(clean(&format!(
                    "{} · {}",
                    self.workspace(agent),
                    agent_title(agent)
                ))));
            menu.item(row, agent.pane_id.clone());
        }
        if menu.is_empty() {
            menu.row(Row::note("応答待ちの Agent はありません。"));
        }
        menu
    }
}

fn status_label(status: AgentStatus) -> &'static str {
    STATUS_OPTIONS
        .iter()
        .find(|(option, _)| *option == status)
        .map_or("状態不明", |(_, label)| label)
}

fn agent_title(agent: &Agent) -> &str {
    agent
        .terminal_title_stripped
        .as_deref()
        .filter(|title| !title.trim().is_empty())
        .or(agent.agent.as_deref())
        .unwrap_or("Agent")
}

fn snapshot(herdr: &Herdr, agent: &Agent) -> Result<String> {
    #[derive(Deserialize)]
    struct Snapshot {
        text: String,
    }

    herdr
        .call_field::<Snapshot>(
            "pane.read",
            json!({ "pane_id": agent.pane_id, "source": "visible", "format": "text" }),
            "read",
        )
        .map(|snapshot| snapshot.text)
}

fn candidate(screen: &str) -> Option<&str> {
    screen.lines().rev().map(str::trim).find(|line| {
        line.ends_with(['?', '？'])
            && line.chars().any(char::is_alphabetic)
            && !line.starts_with(['>', '›', '❯'])
    })
}

fn clean(text: &str) -> String {
    text.chars().filter(|ch| !ch.is_control()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_working_and_keeps_questions_independent() {
        let mut filters = Filters::default();
        for (status, _) in STATUS_OPTIONS {
            assert_eq!(
                filters.includes(status, false),
                status == AgentStatus::Working
            );
            assert_eq!(
                filters.includes(status, true),
                status == AgentStatus::Blocked
            );
        }
        *filters.flag(AgentStatus::Idle) = true;
        *filters.flag(AgentStatus::Working) = false;
        let saved = serde_json::to_vec(&filters).unwrap();
        assert_eq!(serde_json::from_slice::<Filters>(&saved).unwrap(), filters);
        assert!(filters.includes(AgentStatus::Idle, false));
        assert!(!filters.includes(AgentStatus::Working, false));
    }

    #[test]
    fn picks_latest_question_and_ignores_input_line() {
        assert_eq!(
            candidate("Before?\nこの変更を適用しますか？\n 1. はい\n › New prompt?\n"),
            Some("この変更を適用しますか？")
        );
        assert_eq!(candidate("Awaiting confirmation\n ? for shortcuts"), None);
    }
}
