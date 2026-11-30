use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::ErrorKind;
use std::path::Path;
use std::process::Command;

use anyhow::Context;
use herdr_plugin_kit::herdr::{socket_path, Herdr, Pane, Tab, Workspace};
use herdr_plugin_kit::{config, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;

#[derive(Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Settings {
    auto_name_tabs: bool,
    auto_name_workspaces: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            auto_name_tabs: true,
            auto_name_workspaces: true,
        }
    }
}

#[derive(Default, Deserialize, Serialize, PartialEq)]
struct Names {
    tabs: BTreeMap<String, TabName>,
    #[serde(default)]
    workspaces: Option<BTreeSet<String>>,
}

#[derive(Deserialize, Serialize, PartialEq)]
struct TabName {
    label: String,
    directory: String,
    manual: bool,
}

#[derive(Deserialize)]
struct Snapshot {
    workspaces: Vec<Space>,
    tabs: Vec<NumberedTab>,
    panes: Vec<NamedPane>,
}

#[derive(Deserialize)]
struct Space {
    #[serde(flatten)]
    workspace: Workspace,
    number: usize,
}

#[derive(Deserialize)]
struct NumberedTab {
    #[serde(flatten)]
    tab: Tab,
    number: usize,
}

#[derive(Deserialize)]
struct NamedPane {
    #[serde(flatten)]
    pane: Pane,
    #[serde(default)]
    tokens: BTreeMap<String, String>,
}

fn cwd(pane: &Pane) -> Option<&str> {
    [pane.foreground_cwd.as_deref(), pane.cwd.as_deref()]
        .into_iter()
        .flatten()
        .find(|path| !path.trim().is_empty())
}

fn directory_name(path: &str) -> String {
    if std::env::var("HOME").as_deref() == Ok(path) {
        return "~".into();
    }
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(path)
        .to_owned()
}

fn workspace_name(path: &str) -> String {
    let root = Command::new("git")
        .args(["-C", path, "rev-parse", "--show-toplevel"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok());
    directory_name(
        root.as_deref()
            .map(str::trim)
            .filter(|root| !root.is_empty())
            .unwrap_or(path),
    )
}

fn short_title(title: &str) -> Option<String> {
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    if title.is_empty() {
        return None;
    }
    const MAX_TITLE_CHARS: usize = 10;
    if title.chars().count() <= MAX_TITLE_CHARS {
        return Some(title);
    }
    let mut short: String = title.chars().take(MAX_TITLE_CHARS - 1).collect();
    short.push('…');
    Some(short)
}

fn conversation(panes: &[&NamedPane], all: &[NamedPane]) -> Option<String> {
    let mut agents = panes.iter().filter(|entry| entry.pane.agent.is_some());
    let entry = agents.next()?;
    if agents.next().is_some() {
        return None;
    }
    let path = cwd(&entry.pane);
    let title = match entry.pane.agent.as_deref()? {
        "codex" => {
            // The sidebar matches Codex transcripts by cwd. Avoid assigning a
            // conversation name when multiple live Codex panes share that cwd.
            if path.is_none()
                || all
                    .iter()
                    .filter(|other| {
                        other.pane.agent.as_deref() == Some("codex") && cwd(&other.pane) == path
                    })
                    .count()
                    != 1
            {
                return None;
            }
            entry.tokens.get("task")?.as_str()
        }
        "claude" | "claude-code" => entry.pane.terminal_title_stripped.as_deref()?,
        _ => return None,
    };
    if path.is_some_and(|path| title == path || title == directory_name(path))
        || ["claude", "claude code", "codex"]
            .iter()
            .any(|name| title.eq_ignore_ascii_case(name))
    {
        return None;
    }
    short_title(title)
}

fn unnamed(label: &str, number: usize) -> bool {
    label.is_empty() || label == number.to_string()
}

pub fn sync(herdr: &Herdr) -> Result<()> {
    let (settings, _) = config::load::<Settings>(crate::PLUGIN_ID);
    if !settings.auto_name_tabs && !settings.auto_name_workspaces {
        return Ok(());
    }
    let dir =
        config::state_dir(crate::PLUGIN_ID).context("could not open naming state directory")?;
    let mut session = DefaultHasher::new();
    socket_path()?.hash(&mut session);
    let state_file = format!("automatic-names-{:016x}", session.finish());
    let path = dir.join(format!("{state_file}.json"));
    let previous: Names = match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).context("invalid automatic naming state")?,
        Err(err) if err.kind() == ErrorKind::NotFound => Names::default(),
        Err(err) => return Err(err.into()),
    };
    let snapshot: Snapshot = herdr.call_field("session.snapshot", json!({}), "snapshot")?;
    let mut next = Names::default();

    for entry in &snapshot.tabs {
        let tab = &entry.tab;
        let label = tab.label.as_deref().unwrap_or_default();
        let id = &tab.tab_id;
        let state = previous.tabs.get(id);
        let manual = state.map_or(!unnamed(label, entry.number), |state| {
            state.manual || state.label != label
        });
        let panes: Vec<_> = snapshot
            .panes
            .iter()
            .filter(|entry| entry.pane.tab_id == *id)
            .collect();
        let directory = state
            .map(|state| state.directory.clone())
            .filter(|name| !name.is_empty())
            .or_else(|| {
                panes
                    .iter()
                    .filter_map(|entry| cwd(&entry.pane))
                    .next()
                    .map(directory_name)
            })
            .unwrap_or_default();
        let desired = conversation(&panes, &snapshot.panes).unwrap_or_else(|| directory.clone());

        let mut current = label.to_owned();
        if settings.auto_name_tabs && !manual && !desired.is_empty() && desired != label {
            if let Ok(live) = herdr.tab(id) {
                if live.label.as_deref().unwrap_or_default() == label {
                    match herdr.rename_tab(id, &desired) {
                        Ok(()) => current = desired,
                        Err(err) => eprintln!("Could not name tab {id}: {err:#}"),
                    }
                }
            }
        }
        next.tabs.insert(
            id.clone(),
            TabName {
                label: current,
                directory,
                manual,
            },
        );
    }

    // A workspace gets an initial name only. Subsequent focus and cwd changes
    // update the sidebar metadata without renaming the workspace.
    let mut seen_workspaces = BTreeSet::new();
    for space in snapshot.workspaces {
        let workspace = space.workspace;
        let id = workspace.workspace_id;
        let already_seen = previous
            .workspaces
            .as_ref()
            .is_some_and(|ids| ids.contains(&id));
        if settings.auto_name_workspaces && !already_seen {
            if let Err(err) = name_workspace(
                herdr,
                &id,
                workspace.label.as_deref().unwrap_or_default(),
                space.number,
                &snapshot.panes,
                previous.workspaces.is_some(),
            ) {
                eprintln!("Could not name workspace {id}: {err:#}");
                continue;
            }
        }
        seen_workspaces.insert(id);
    }
    next.workspaces = if settings.auto_name_workspaces {
        Some(seen_workspaces)
    } else {
        previous.workspaces.clone()
    };

    if next != previous {
        let temporary = dir.join(format!(".{state_file}.{}.tmp", std::process::id()));
        std::fs::write(&temporary, serde_json::to_vec(&next)?)?;
        std::fs::rename(temporary, path)?;
    }

    Ok(())
}

fn name_workspace(
    herdr: &Herdr,
    id: &str,
    label: &str,
    number: usize,
    panes: &[NamedPane],
    newly_observed: bool,
) -> Result<()> {
    // The native create flow can use the starting directory's basename as
    // its default. Only upgrade that name on a newly observed workspace.
    let Some(root) = panes
        .iter()
        .find(|entry| entry.pane.workspace_id == id)
        .and_then(|entry| {
            entry
                .pane
                .cwd
                .as_deref()
                .filter(|path| !path.trim().is_empty())
                .or_else(|| cwd(&entry.pane))
        })
    else {
        anyhow::bail!("the initial pane does not have a working directory yet");
    };
    if !unnamed(label, number)
        && label != format!("Workspace {number}")
        && !(newly_observed && label == directory_name(root))
    {
        return Ok(());
    }
    let name = workspace_name(root);
    if name != label {
        let live: Workspace =
            herdr.call_field("workspace.get", json!({"workspace_id": id}), "workspace")?;
        if live.label.as_deref().unwrap_or_default() == label {
            herdr.call(
                "workspace.rename",
                json!({"workspace_id": id, "label": name}),
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codex(path: &str, task: &str) -> NamedPane {
        NamedPane {
            pane: Pane {
                agent: Some("codex".into()),
                foreground_cwd: Some(path.into()),
                ..Pane::default()
            },
            tokens: BTreeMap::from([("task".into(), task.into())]),
        }
    }

    #[test]
    fn a_single_codex_can_supply_the_tab_name() {
        let panes = [codex("/project", "Review\n UI")];
        assert_eq!(
            conversation(&[&panes[0]], &panes).as_deref(),
            Some("Review UI")
        );
    }

    #[test]
    fn ambiguous_conversations_leave_the_directory_name() {
        let panes = [codex("/project", "Review"), codex("/project", "Build")];
        assert_eq!(conversation(&[&panes[0]], &panes), None);
        let panes = [codex("/a", "Review"), codex("/b", "Build")];
        assert_eq!(conversation(&[&panes[0], &panes[1]], &panes), None);
    }

    #[test]
    fn conversation_titles_include_the_ellipsis_in_the_limit() {
        assert_eq!(
            short_title("一二三四五六七八九十").as_deref(),
            Some("一二三四五六七八九十")
        );
        assert_eq!(
            short_title("一二三四五六七八九十一").as_deref(),
            Some("一二三四五六七八九…")
        );
    }

    #[test]
    fn other_numeric_names_are_preserved() {
        assert!(unnamed("2", 2));
        assert!(!unnamed("2026", 2));
    }
}
