//! Herdr Agent Board — every agent pane on one board, grouped by what it needs.
//!
//! A mechanical projection of standard data: Herdr's pane state, the Claude
//! Code and Codex transcripts, and one kind of added record — a declaration of
//! why a session stopped. Read-only apart from moving Herdr's focus; no
//! network, no model calls.

mod board;
mod declare;
mod detail;
mod locate;
mod mcp;
mod poke;
mod tail;
mod time;
mod transcript;
mod ui;

use herdr_plugin_kit::herdr::Herdr;
use herdr_plugin_kit::{bail, Result};

use crate::board::Model;
use crate::declare::{DeclKind, Declaration};

pub const PLUGIN_ID: &str = "agent-board";
/// Plugin pane entrypoint id declared in `herdr-plugin.toml`.
const UI_ENTRYPOINT: &str = "board";

const USAGE: &str = "\
herdr-agent-board — every agent pane on one board

Usage:
  herdr-agent-board launch
      Open the board in a Herdr popup.

  herdr-agent-board ui
      Run the board. Herdr invokes this inside the plugin pane.

  herdr-agent-board list [--stats]
      Print the board as text. --stats adds the bytes read from disk.

  herdr-agent-board show <pane-id>
      Print one pane's detail as text.

  herdr-agent-board log [YYYY-MM-DD]
      Print the day's events of the sessions on the board (default: today).

  herdr-agent-board declare --kind <kind> --waiting-for <who> --what <text>
                            [--session <id>] [--since <rfc3339>]
      Append a declaration to board.jsonl. Without --session, the session
      running in this pane ($HERDR_PANE_ID) is used.
      kind: approval | question | input | review | limit | error

  herdr-agent-board mcp
      Serve the board_declare tool over stdio (MCP).

  herdr-agent-board poke
      Tell an open board to refresh. Used by the [[events]] hook.
";

fn main() {
    if let Err(err) = run() {
        eprintln!("agent-board: {err:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().map(String::as_str).unwrap_or("ui");
    match command {
        "launch" => Herdr::connect()?.open_plugin_pane(PLUGIN_ID, UI_ENTRYPOINT, &[], true),
        "ui" => ui::run(&Herdr::connect()?),
        "list" => list(&Herdr::connect()?, args.iter().any(|a| a == "--stats")),
        "show" => {
            let Some(pane) = args.get(1) else { bail!("show needs a pane id\n\n{USAGE}") };
            show(&Herdr::connect()?, pane)
        }
        "log" => log(&Herdr::connect()?, args.get(1).map(String::as_str)),
        "declare" => {
            let flag = |name: &str| {
                args.iter()
                    .position(|a| a == name)
                    .and_then(|i| args.get(i + 1))
                    .cloned()
            };
            let decl = build_declaration(
                flag("--kind").unwrap_or_default().as_str(),
                flag("--waiting-for").unwrap_or_default(),
                flag("--what").unwrap_or_default(),
                flag("--session"),
                flag("--since"),
            )?;
            let path = declare::append(&decl)?;
            println!("{}", serde_json::to_string(&decl)?);
            eprintln!("→ {}", path.display());
            Ok(())
        }
        "mcp" => mcp::serve(),
        "poke" => {
            poke::poke();
            Ok(())
        }
        "help" | "--help" | "-h" => {
            print!("{USAGE}");
            Ok(())
        }
        "--version" | "-V" => {
            println!("herdr-agent-board {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        other => bail!("unknown command `{other}`\n\n{USAGE}"),
    }
}

/// Make a declaration, filling in the session and time when not given.
pub fn build_declaration(
    kind: &str,
    waiting_for: String,
    what: String,
    session: Option<String>,
    since: Option<String>,
) -> Result<Declaration> {
    let kind: DeclKind = serde_json::from_value(serde_json::Value::String(kind.to_string()))
        .map_err(|_| herdr_plugin_kit::anyhow!("kind must be one of {}", DeclKind::ALL.join(", ")))?;
    let pane = herdr_plugin_kit::context::self_pane_id();
    let session = match session.filter(|s| !s.trim().is_empty()) {
        Some(s) => s,
        None => resolve_session(pane.as_deref())?,
    };
    let decl = Declaration {
        session,
        kind,
        waiting_for: waiting_for.trim().to_string(),
        what: what.trim().to_string(),
        since: since.unwrap_or_else(|| time::format_rfc3339(time::now())),
        pane,
    };
    decl.validate().map_err(anyhow::Error::msg)?;
    Ok(decl)
}

/// The session id of the agent running in `pane`.
fn resolve_session(pane: Option<&str>) -> Result<String> {
    let Some(pane) = pane else {
        bail!("no --session given and not inside a Herdr pane (HERDR_PANE_ID is unset)");
    };
    let herdr = Herdr::connect()?;
    let snapshot = herdr.call("session.snapshot", serde_json::json!({}))?;
    let snapshot = snapshot.get("snapshot").cloned().unwrap_or(snapshot);
    let Some(hint) = board::hint_for(&snapshot, pane) else {
        bail!("pane {pane} has no Claude Code or Codex agent; pass --session");
    };
    let mut locator = locate::Locator::new();
    match locator.locate(&[hint]).remove(pane) {
        Some(found) => Ok(found.id),
        None => bail!("could not find the transcript of pane {pane}; pass --session"),
    }
}

fn list(herdr: &Herdr, stats: bool) -> Result<()> {
    let mut model = Model::new();
    model.refresh(herdr)?;
    let now = time::now();
    let mut group = None;
    for row in &model.rows {
        if group != Some(row.group) {
            println!("{}", row.group.label());
            group = Some(row.group);
        }
        println!("{}\t{}", row.pane_id, ui::row_text(row, now).trim());
        let reason = row.reason(now);
        if reason != "—" {
            println!("\t  {reason}");
        }
    }
    if stats {
        eprintln!(
            "read {} bytes · {} sessions · {} declarations ({} rejected lines)",
            tail::bytes_read(),
            model.sessions.len(),
            model.declarations.declarations.len(),
            model.declarations.rejected
        );
    }
    Ok(())
}

fn show(herdr: &Herdr, pane: &str) -> Result<()> {
    let mut model = Model::new();
    model.refresh(herdr)?;
    let Some(row) = model.rows.iter().find(|r| r.pane_id == pane) else {
        bail!("no pane {pane} on the board");
    };
    let session = row.session.as_ref().and_then(|p| model.sessions.get(p));
    for line in detail::lines(row, session, time::now()) {
        println!("{}", line.text);
    }
    Ok(())
}

/// The day's timeline across every session on the board, oldest first.
fn log(herdr: &Herdr, date: Option<&str>) -> Result<()> {
    let mut model = Model::new();
    model.refresh(herdr)?;
    let now = time::now();
    let date = date.map(str::to_string).unwrap_or_else(|| time::local_date(now));
    let mut events = Vec::new();
    for row in &model.rows {
        let Some(session) = row.session.as_ref().and_then(|p| model.sessions.get(p)) else { continue };
        for event in &session.timeline {
            if time::local_date(event.at) == date {
                events.push((event.at, row.title.clone(), event.kind, event.text.clone()));
            }
        }
    }
    events.sort_by_key(|e| e.0);
    for (at, title, kind, text) in events {
        println!("{} [{title}] {:<7} {text}", time::clock(at, at), kind.label());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    //! The board's guarantees, checked against its own source: it only reads
    //! Herdr (plus moving focus and opening its own popup), never touches the
    //! network, and writes files only where it has to.

    const SOURCES: [(&str, &str); 11] = [
        ("main.rs", include_str!("main.rs")),
        ("board.rs", include_str!("board.rs")),
        ("declare.rs", include_str!("declare.rs")),
        ("detail.rs", include_str!("detail.rs")),
        ("locate.rs", include_str!("locate.rs")),
        ("mcp.rs", include_str!("mcp.rs")),
        ("poke.rs", include_str!("poke.rs")),
        ("tail.rs", include_str!("tail.rs")),
        ("transcript.rs", include_str!("transcript.rs")),
        ("ui.rs", include_str!("ui.rs")),
        ("ui/graphical_detail.rs", include_str!("ui/graphical_detail.rs")),
    ];

    /// Code before the file's test module, where fixtures may write freely.
    fn code(source: &str) -> &str {
        source.split("#[cfg(test)]").next().unwrap_or(source)
    }

    #[test]
    fn herdr_is_only_read_apart_from_focus_and_the_popup() {
        let allowed = ["session.snapshot"];
        for (name, source) in SOURCES {
            for (i, _) in code(source).match_indices(".call(\"") {
                let rest = &code(source)[i + 7..];
                let method = &rest[..rest.find('"').unwrap()];
                assert!(allowed.contains(&method), "{name} calls Herdr method {method}");
            }
            let code = code(source);
            for kit_write in [
                "move_pane", "close_pane", "close_tab", "create_tab", "create_workspace", "split_pane",
                "start_agent", "rename_tab", "swap_panes", "set_split_ratio", "zoom_pane", "move_tab",
                "invoke_plugin_action", "notify(",
            ] {
                assert!(!code.contains(&format!(".{kit_write}")), "{name} uses {kit_write}");
            }
        }
    }

    #[test]
    fn nothing_opens_a_network_connection() {
        for (name, source) in SOURCES {
            for net in ["TcpStream", "UdpSocket", "TcpListener", "http://", "https://", "ToSocketAddrs"] {
                assert!(!code(source).contains(net), "{name} mentions {net}");
            }
        }
    }

    #[test]
    fn files_are_written_only_by_the_declaration_and_the_poke_pipe() {
        for (name, source) in SOURCES {
            let writes = ["File::create", "fs::write", ".append(true)", ".write(true)", "remove_file", "fs::rename", "mkfifo"];
            for write in writes {
                if code(source).contains(write) {
                    assert!(
                        matches!(name, "declare.rs" | "poke.rs"),
                        "{name} writes files ({write})"
                    );
                }
            }
        }
    }
}
