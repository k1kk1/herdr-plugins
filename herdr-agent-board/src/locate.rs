//! Which transcript belongs to which pane.
//!
//! Herdr can carry the agent's session reference (`agent_session`), and when
//! it does that is the answer. Claude Code and Codex do not always report it,
//! so the fallback is the same inference the Sessions plugin documents: the
//! transcript in the pane's directory whose title matches the pane's title,
//! else the most recently written one no other pane has claimed.
//!
//! Only candidates are read here, and only their ends (Claude) or first line
//! (Codex); the full read happens once per matched session in `transcript`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::tail;
use crate::transcript::Kind;

/// How far back a Codex rollout can have been written and still belong to a
/// live pane. A resumed old session is appended to, which refreshes it.
const CODEX_RECENT: Duration = Duration::from_secs(14 * 86_400);
const CLAUDE_CANDIDATES: usize = 40;
const TITLE_TAIL: u64 = 64 * 1024;

#[derive(Debug, Clone)]
pub struct Found {
    pub kind: Kind,
    pub id: String,
    pub path: PathBuf,
}

/// What the board knows about a pane when looking for its transcript.
#[derive(Debug, Clone)]
pub struct PaneHint {
    pub pane_id: String,
    pub kind: Kind,
    pub cwds: Vec<String>,
    pub title: Option<String>,
    /// `agent_session` from Herdr: (`id` | `path`, value).
    pub session_ref: Option<(String, String)>,
}

#[derive(Debug, Clone)]
struct Candidate {
    path: PathBuf,
    id: String,
    modified: SystemTime,
    title: Option<String>,
}

/// Cached facts about transcript files, keyed by path and invalidated by size.
///
/// Serializable so `feed` can keep them between runs; `home` and the set of
/// files looked at this run are not kept.
#[derive(Default, Serialize, Deserialize)]
pub struct Locator {
    claude_titles: HashMap<PathBuf, (u64, Option<String>)>,
    codex_meta: HashMap<PathBuf, (Option<String>, Option<String>)>,
    codex_index: (Option<SystemTime>, HashMap<String, String>),
    #[serde(skip)]
    home: Option<PathBuf>,
    #[serde(skip)]
    seen: HashSet<PathBuf>,
}

impl Locator {
    pub fn new() -> Self {
        Self {
            home: std::env::var_os("HOME").map(PathBuf::from),
            ..Self::default()
        }
    }

    /// A cached locator, pointed at this run's home.
    pub fn restored(mut self) -> Self {
        self.home = std::env::var_os("HOME").map(PathBuf::from);
        self
    }

    /// Forget facts about files this run did not look at, so a kept cache
    /// only holds what live panes can still need.
    pub fn forget_unseen(&mut self) {
        let seen = std::mem::take(&mut self.seen);
        self.claude_titles.retain(|path, _| seen.contains(path));
        self.codex_meta.retain(|path, _| seen.contains(path));
    }

    #[cfg(test)]
    pub fn set_home(&mut self, home: &Path) {
        self.home = Some(home.to_path_buf());
    }

    #[cfg(test)]
    pub fn with_home(home: &Path) -> Self {
        Self {
            home: Some(home.to_path_buf()),
            ..Self::default()
        }
    }

    /// Codex thread names from `session_index.jsonl`, re-read when it changes.
    pub fn codex_titles(&mut self) -> &HashMap<String, String> {
        let Some(path) = self.home.as_ref().map(|h| h.join(".codex/session_index.jsonl")) else {
            return &self.codex_index.1;
        };
        let modified = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
        if modified != self.codex_index.0 {
            let mut map = HashMap::new();
            if let Ok(raw) = std::fs::read_to_string(&path) {
                tail::count(raw.len());
                for line in raw.lines() {
                    let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
                    if let (Some(id), Some(name)) = (
                        v.get("id").and_then(Value::as_str),
                        v.get("thread_name").and_then(Value::as_str),
                    ) {
                        map.insert(id.to_string(), name.to_string());
                    }
                }
            }
            self.codex_index = (modified, map);
        }
        &self.codex_index.1
    }

    /// Match every pane to a transcript, one transcript per pane at most.
    pub fn locate(&mut self, panes: &[PaneHint]) -> HashMap<String, Found> {
        let mut claimed: HashSet<PathBuf> = HashSet::new();
        let mut out = HashMap::new();

        // Explicit references first, so inference never steals their files.
        for pane in panes {
            if let Some(found) = self.by_reference(pane) {
                claimed.insert(found.path.clone());
                out.insert(pane.pane_id.clone(), found);
            }
        }
        // Then title matches, then the newest unclaimed file.
        for pass in [true, false] {
            for pane in panes {
                if out.contains_key(&pane.pane_id) || pane.session_ref.is_some() {
                    continue;
                }
                let candidates = self.candidates(pane);
                let pick = candidates.into_iter().filter(|c| !claimed.contains(&c.path)).find(|c| {
                    !pass || (c.title.is_some() && c.title.as_deref() == pane.title.as_deref())
                });
                if let Some(c) = pick {
                    claimed.insert(c.path.clone());
                    out.insert(
                        pane.pane_id.clone(),
                        Found {
                            kind: pane.kind,
                            id: c.id,
                            path: c.path,
                        },
                    );
                }
            }
        }
        out
    }

    fn by_reference(&mut self, pane: &PaneHint) -> Option<Found> {
        let (kind, value) = pane.session_ref.as_ref()?;
        if kind == "path" {
            let path = PathBuf::from(value);
            if path.is_file() {
                let id = id_from_path(pane.kind, &path);
                return Some(Found { kind: pane.kind, id, path });
            }
            return None;
        }
        // An id: look for the file that carries it.
        self.candidates(pane)
            .into_iter()
            .find(|c| c.id == *value)
            .map(|c| Found {
                kind: pane.kind,
                id: c.id,
                path: c.path,
            })
    }

    /// Transcripts that could belong to `pane`, newest first.
    fn candidates(&mut self, pane: &PaneHint) -> Vec<Candidate> {
        match pane.kind {
            Kind::Claude => self.claude_candidates(&pane.cwds),
            Kind::Codex => self.codex_candidates(&pane.cwds),
        }
    }

    fn claude_candidates(&mut self, cwds: &[String]) -> Vec<Candidate> {
        let Some(home) = self.home.clone() else { return Vec::new() };
        let mut out = Vec::new();
        for cwd in cwds {
            let dir = home.join(".claude/projects").join(claude_project_dir(cwd));
            let mut files = jsonl_files(&dir);
            files.sort_by(|a, b| b.1.cmp(&a.1));
            for (path, modified, len) in files.into_iter().take(CLAUDE_CANDIDATES) {
                self.seen.insert(path.clone());
                let title = match self.claude_titles.get(&path) {
                    Some((cached_len, title)) if *cached_len == len => title.clone(),
                    _ => {
                        let title = claude_title(&path);
                        self.claude_titles.insert(path.clone(), (len, title.clone()));
                        title
                    }
                };
                let id = id_from_path(Kind::Claude, &path);
                out.push(Candidate {
                    path,
                    id,
                    modified,
                    title,
                });
            }
        }
        out.sort_by(|a, b| b.modified.cmp(&a.modified));
        out
    }

    fn codex_candidates(&mut self, cwds: &[String]) -> Vec<Candidate> {
        let Some(home) = self.home.clone() else { return Vec::new() };
        let cutoff = SystemTime::now() - CODEX_RECENT;
        let mut files = Vec::new();
        collect_rollouts(&home.join(".codex/sessions"), cutoff, &mut files, 0);
        files.sort_by(|a, b| b.1.cmp(&a.1));
        let titles = self.codex_titles().clone();
        let mut out = Vec::new();
        for (path, modified) in files {
            self.seen.insert(path.clone());
            let (id, cwd) = match self.codex_meta.get(&path) {
                Some(meta) => meta.clone(),
                None => {
                    let meta = codex_meta(&path);
                    self.codex_meta.insert(path.clone(), meta.clone());
                    meta
                }
            };
            if !cwd.as_ref().is_some_and(|c| cwds.contains(c)) {
                continue;
            }
            let id = id.unwrap_or_else(|| id_from_path(Kind::Codex, &path));
            out.push(Candidate {
                title: titles.get(&id).cloned(),
                path,
                id,
                modified,
            });
        }
        out
    }
}

/// Claude Code's project directory name for a working directory: every
/// character other than an ASCII letter or digit becomes `-`.
pub fn claude_project_dir(cwd: &str) -> String {
    cwd.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn id_from_path(kind: Kind, path: &Path) -> String {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("").to_string();
    match kind {
        Kind::Claude => stem,
        // rollout-2026-11-20T09-15-00-<uuid>: the uuid is the last 5 groups.
        Kind::Codex => {
            let parts: Vec<&str> = stem.split('-').collect();
            if parts.len() >= 5 {
                parts[parts.len() - 5..].join("-")
            } else {
                stem
            }
        }
    }
}

fn jsonl_files(dir: &Path) -> Vec<(PathBuf, SystemTime, u64)> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    entries
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            if path.extension().and_then(|x| x.to_str()) != Some("jsonl") {
                return None;
            }
            let meta = e.metadata().ok()?;
            Some((path, meta.modified().ok()?, meta.len()))
        })
        .collect()
}

fn collect_rollouts(dir: &Path, cutoff: SystemTime, out: &mut Vec<(PathBuf, SystemTime)>, depth: usize) {
    if depth > 4 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else { continue };
        if meta.is_dir() {
            collect_rollouts(&path, cutoff, out, depth + 1);
        } else if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with("rollout-") && n.ends_with(".jsonl"))
        {
            if let Ok(modified) = meta.modified() {
                if modified >= cutoff {
                    out.push((path, modified));
                }
            }
        }
    }
}

/// The newest `ai-title` in the last 64 KB of a Claude transcript.
fn claude_title(path: &Path) -> Option<String> {
    let lines = tail::read_tail(path, TITLE_TAIL).ok()?;
    lines.iter().rev().find_map(|line| {
        if !line.contains("\"ai-title\"") {
            return None;
        }
        let v: Value = serde_json::from_str(line).ok()?;
        v.get("aiTitle").and_then(Value::as_str).map(str::to_string)
    })
}

/// Session id and cwd from a Codex rollout's first line.
fn codex_meta(path: &Path) -> (Option<String>, Option<String>) {
    let Some(line) = tail::read_first_line(path, 4 * 1024 * 1024).ok().flatten() else {
        return (None, None);
    };
    let Ok(v) = serde_json::from_str::<Value>(&line) else { return (None, None) };
    let payload = &v["payload"];
    (
        payload.get("id").and_then(Value::as_str).map(str::to_string),
        payload.get("cwd").and_then(Value::as_str).map(str::to_string),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn home(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("agent-board-locate-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn hint(pane: &str, kind: Kind, cwd: &str, title: Option<&str>) -> PaneHint {
        PaneHint {
            pane_id: pane.into(),
            kind,
            cwds: vec![cwd.into()],
            title: title.map(str::to_string),
            session_ref: None,
        }
    }

    #[test]
    fn project_dir_encoding() {
        assert_eq!(claude_project_dir("/Users/kikki/src/ai-companion"), "-Users-kikki-src-ai-companion");
        assert_eq!(claude_project_dir("/a/b.c_d"), "-a-b-c-d");
    }

    #[test]
    fn claude_panes_in_one_directory_split_by_title_then_recency() {
        let home = home("claude");
        let dir = home.join(".claude/projects/-w");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("aaa.jsonl"), "{\"type\":\"ai-title\",\"aiTitle\":\"first\"}\n").unwrap();
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(dir.join("bbb.jsonl"), "{\"type\":\"ai-title\",\"aiTitle\":\"second\"}\n").unwrap();

        let mut locator = Locator::with_home(&home);
        let found = locator.locate(&[
            hint("w1:p1", Kind::Claude, "/w", Some("first")),
            hint("w1:p2", Kind::Claude, "/w", Some("unknown")),
        ]);
        assert_eq!(found["w1:p1"].id, "aaa");
        // No title match: newest file not already claimed.
        assert_eq!(found["w1:p2"].id, "bbb");
    }

    #[test]
    fn codex_matches_cwd_and_thread_name() {
        let home = home("codex");
        let dir = home.join(".codex/sessions/2026/11/21");
        std::fs::create_dir_all(&dir).unwrap();
        let a = "01a1aaaa-0000-0000-0000-000000000001";
        let b = "01a1aaaa-0000-0000-0000-000000000002";
        std::fs::write(
            dir.join(format!("rollout-2026-11-21T00-00-00-{a}.jsonl")),
            format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{a}\",\"cwd\":\"/repo\"}}}}\n"),
        )
        .unwrap();
        std::fs::write(
            dir.join(format!("rollout-2026-11-21T00-00-01-{b}.jsonl")),
            format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{b}\",\"cwd\":\"/other\"}}}}\n"),
        )
        .unwrap();
        std::fs::write(
            home.join(".codex/session_index.jsonl"),
            format!("{{\"id\":\"{a}\",\"thread_name\":\"直す\"}}\n"),
        )
        .unwrap();

        let mut locator = Locator::with_home(&home);
        let found = locator.locate(&[hint("w1:p1", Kind::Codex, "/repo", Some("直す"))]);
        assert_eq!(found["w1:p1"].id, a);
        assert_eq!(locator.codex_titles().get(a).map(String::as_str), Some("直す"));
    }
}
