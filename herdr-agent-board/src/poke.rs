//! Telling an open board that Herdr saw a state change.
//!
//! The manifest's `[[events]]` hook runs `herdr-agent-board poke` on every
//! `pane.agent_status_changed`. That process lives for a moment; the board is
//! a separate, long-lived one. A named pipe joins them: the board reads it,
//! the hook writes one byte to it, and when no board is open the write side
//! cannot even open the pipe, so the hook exits having done nothing.

use std::ffi::CString;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;

fn fifo_path() -> Option<PathBuf> {
    herdr_plugin_kit::config::state_dir(crate::PLUGIN_ID).map(|dir| dir.join("poke.fifo"))
}

pub struct Listener {
    file: File,
}

impl Listener {
    /// Start listening; `None` means the board falls back to its timer alone.
    pub fn open() -> Option<Self> {
        let path = fifo_path()?;
        if !path.exists() {
            let c = CString::new(path.as_os_str().as_bytes()).ok()?;
            // SAFETY: a valid NUL-terminated path.
            if unsafe { libc::mkfifo(c.as_ptr(), 0o600) } != 0 {
                return None;
            }
        }
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&path)
            .ok()?;
        Some(Self { file })
    }

    /// Whether anything was poked since the last call.
    pub fn drain(&self) -> bool {
        let mut buf = [0u8; 256];
        let mut any = false;
        let mut file = &self.file;
        while let Ok(n) = file.read(&mut buf) {
            if n == 0 {
                break;
            }
            any = true;
        }
        any
    }
}

/// Poke the open board, if there is one. Never fails the hook.
pub fn poke() {
    let Some(path) = fifo_path() else { return };
    // O_NONBLOCK on the write side fails with ENXIO when no board is reading.
    if let Ok(mut file) = OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&path)
    {
        let _ = file.write_all(b"\n");
    }
}
