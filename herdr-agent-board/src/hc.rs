//! herdr-core, read through its `hc` command: which terminals exist, and what
//! each one runs. Only `hc ls` and `hc get` are used; nothing is started,
//! typed into or ended.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Command;

use serde_json::{json, Value};

use herdr_plugin_kit::{bail, Result};

use crate::board::{self, PaneFacts};

/// `$AGENT_BOARD_HC`, else `hc` on PATH, else `~/.local/bin/hc`, where the
/// installer puts it (a Mod's `exec` may run with a shorter PATH).
fn program() -> PathBuf {
    if let Some(path) = std::env::var_os("AGENT_BOARD_HC").filter(|p| !p.is_empty()) {
        return PathBuf::from(path);
    }
    let on_path = std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join("hc").is_file()))
        .unwrap_or(false);
    if !on_path {
        if let Some(home) = std::env::var_os("HOME") {
            let local = PathBuf::from(home).join(".local/bin/hc");
            if local.is_file() {
                return local;
            }
        }
    }
    PathBuf::from("hc")
}

fn json(args: &[&str]) -> Result<Value> {
    let out = Command::new(program())
        .args(args)
        .output()
        .map_err(|err| herdr_plugin_kit::anyhow!("cannot run hc: {err}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!("hc {} failed: {}", args.join(" "), stderr.trim());
    }
    serde_json::from_slice(&out.stdout).map_err(|err| herdr_plugin_kit::anyhow!("hc {}: not JSON: {err}", args.join(" ")))
}

/// `hc ls --json`, and `hc get` of every live terminal, asked side by side.
pub fn terminals() -> Result<(Value, HashMap<String, Value>)> {
    let ls = json(&["ls", "--json"])?;
    let addresses: Vec<String> = ls["terminals"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t["state"].as_str().is_none_or(|s| s == "live"))
        .filter_map(|t| t["address"].as_str().map(str::to_string))
        .collect();
    let details = std::thread::scope(|scope| {
        let handles: Vec<_> = addresses
            .iter()
            .map(|address| scope.spawn(move || (address.clone(), json(&["get", address, "--json"]).ok())))
            .collect();
        handles
            .into_iter()
            .filter_map(|h| h.join().ok())
            .filter_map(|(address, detail)| Some((address, detail?)))
            .collect()
    });
    Ok((ls, details))
}

/// Every agent terminal in herdr-core, as board panes.
pub fn panes() -> Result<Vec<PaneFacts>> {
    let (ls, details) = terminals()?;
    Ok(board::parse_terminals(&ls, &details, crate::time::now() * 1000))
}

/// One terminal as a board pane, from `hc get` alone.
pub fn pane(address: &str) -> Result<Option<PaneFacts>> {
    let detail = json(&["get", address, "--json"])?;
    let ls = json!({ "terminals": [{
        "address": address,
        "agent": detail["foreground"]["name"],
        "cwd": detail["cwd"],
        "state": detail["state"],
    }] });
    let details = HashMap::from([(address.to_string(), detail)]);
    Ok(board::parse_terminals(&ls, &details, crate::time::now() * 1000).into_iter().next())
}
