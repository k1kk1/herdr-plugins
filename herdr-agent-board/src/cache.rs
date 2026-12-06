//! What `feed` keeps between runs.
//!
//! `feed` is a fresh process every couple of seconds, so the reading positions
//! and what was derived from the lines before them are saved here and the next
//! run continues from them: a transcript is read whole once, then only what
//! was appended. Everything here can be deleted at any time; the next run
//! reads the transcripts again.
//!
//! ```text
//! ~/.local/state/herdr/plugins/agent-board/feed-cache/
//!   state.json              transcript facts for locating, board.jsonl read so far
//!   sessions/<id>.json      one session: offset, unfinished line, turns, plan, …
//! ```

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::{Deserialize, Serialize};

use crate::board::Model;
use crate::declare::{self, Board};
use crate::locate::{Found, Locator};
use crate::transcript::Session;

/// Bumped whenever a cached shape or its meaning changes; older caches are
/// then ignored and rebuilt.
const VERSION: u32 = 4;
/// Session files nobody read for this long are removed.
const KEEP: Duration = Duration::from_secs(14 * 86_400);

#[derive(Serialize, Deserialize)]
struct State {
    version: u32,
    locator: Locator,
    declarations: Board,
}

#[derive(Serialize, Deserialize)]
struct Saved {
    version: u32,
    session: Session,
}

/// `$AGENT_BOARD_CACHE`, else `feed-cache` in the plugin's state directory.
pub fn dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("AGENT_BOARD_CACHE").filter(|d| !d.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    herdr_plugin_kit::config::state_dir(crate::PLUGIN_ID).map(|d| d.join("feed-cache"))
}

pub struct Cache {
    dir: Option<PathBuf>,
    /// Offsets of the sessions handed out, to save only those that moved.
    loaded: HashMap<String, u64>,
    state_text: Option<String>,
}

impl Cache {
    pub fn open(dir: Option<PathBuf>) -> Self {
        Self {
            dir,
            loaded: HashMap::new(),
            state_text: None,
        }
    }

    /// A model holding the cached locator facts and declarations.
    pub fn model(&mut self) -> Model {
        let mut model = Model::new();
        let Some(dir) = &self.dir else { return model };
        let Ok(text) = std::fs::read_to_string(dir.join("state.json")) else { return model };
        let Ok(state) = serde_json::from_str::<State>(&text) else { return model };
        if state.version != VERSION {
            return model;
        }
        model.locator = state.locator.restored();
        if state.declarations.reads(declare::board_path().as_deref()) {
            model.declarations = state.declarations;
        }
        self.state_text = Some(text);
        model
    }

    /// The cached session for a located transcript, if one was saved.
    pub fn session(&mut self, found: &Found) -> Option<Session> {
        let path = self.session_path(&found.id)?;
        let text = std::fs::read_to_string(path).ok()?;
        let saved: Saved = serde_json::from_str(&text).ok()?;
        if saved.version != VERSION {
            return None;
        }
        self.loaded.insert(found.id.clone(), saved.session.offset());
        Some(saved.session)
    }

    /// Save what moved since it was loaded, and drop long-unread sessions.
    pub fn save(&self, model: &mut Model) -> std::io::Result<()> {
        let Some(dir) = &self.dir else { return Ok(()) };
        let sessions = dir.join("sessions");
        std::fs::create_dir_all(&sessions)?;

        for session in model.sessions.values() {
            if self.loaded.get(&session.id) == Some(&session.offset()) {
                continue;
            }
            let Some(path) = self.session_path(&session.id) else { continue };
            let text = serde_json::to_string(&SavedRef {
                version: VERSION,
                session,
            })?;
            write_atomic(&path, &text)?;
        }

        model.locator.forget_unseen();
        let state = serde_json::to_string(&StateRef {
            version: VERSION,
            locator: &model.locator,
            declarations: &model.declarations,
        })?;
        if self.state_text.as_deref() != Some(state.as_str()) {
            write_atomic(&dir.join("state.json"), &state)?;
        }

        // Touch what is still in use so pruning by age spares it.
        let live: Vec<PathBuf> = model.sessions.values().filter_map(|s| self.session_path(&s.id)).collect();
        prune(&sessions, &live);
        Ok(())
    }

    fn session_path(&self, id: &str) -> Option<PathBuf> {
        let dir = self.dir.as_ref()?;
        let safe: String = id
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        (!safe.is_empty()).then(|| dir.join("sessions").join(format!("{safe}.json")))
    }
}

#[derive(Serialize)]
struct SavedRef<'a> {
    version: u32,
    session: &'a Session,
}

#[derive(Serialize)]
struct StateRef<'a> {
    version: u32,
    locator: &'a Locator,
    declarations: &'a Board,
}

/// Write through a temporary file and rename, so a concurrent run never
/// reads half a cache.
fn write_atomic(path: &Path, text: &str) -> std::io::Result<()> {
    let tmp = path.with_extension(format!("tmp{}", std::process::id()));
    std::fs::write(&tmp, text)?;
    std::fs::rename(&tmp, path)
}

fn prune(dir: &Path, live: &[PathBuf]) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let cutoff = SystemTime::now() - KEEP;
    for entry in entries.flatten() {
        let path = entry.path();
        if live.contains(&path) {
            continue;
        }
        let old = entry.metadata().and_then(|m| m.modified()).is_ok_and(|m| m < cutoff);
        if old {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::locate::Found;
    use crate::transcript::Kind;

    #[test]
    fn an_old_parser_cache_is_rejected_for_rebuild() {
        let dir = std::env::temp_dir().join(format!("agent-board-old-cache-{}", std::process::id()));
        let sessions = dir.join("sessions");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&sessions).unwrap();
        let session = Session::open(Kind::Codex, "worker", "/unused");
        let saved = Saved { version: VERSION - 1, session };
        std::fs::write(sessions.join("worker.json"), serde_json::to_string(&saved).unwrap()).unwrap();

        let mut cache = Cache::open(Some(dir.clone()));
        let found = Found { kind: Kind::Codex, id: "worker".into(), path: PathBuf::from("/unused") };
        assert!(cache.session(&found).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }
}
