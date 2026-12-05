//! Reading files that only grow.
//!
//! Transcripts are append-only and can be large (the Pi measured 1.53 GB over
//! 1,081 of them), so every file is read once and then only from where the last
//! read stopped. A line is handed out only when its newline has arrived: the
//! writer may be half-way through it, and a half line is not JSON.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

/// Bytes read from disk by this process, for `list --stats` and the
/// acceptance check that the board stays incremental.
static BYTES_READ: AtomicU64 = AtomicU64::new(0);

pub fn bytes_read() -> u64 {
    BYTES_READ.load(Ordering::Relaxed)
}

pub fn count(bytes: usize) {
    BYTES_READ.fetch_add(bytes as u64, Ordering::Relaxed);
}

/// The most of one file read on first sight. Older history than this is not
/// shown; the session is marked as truncated instead of stalling the board.
pub const FIRST_READ_CAP: u64 = 32 * 1024 * 1024;

/// Serializable so `feed`, a fresh process each time, can resume where the
/// previous run stopped.
#[derive(Debug, Serialize, Deserialize)]
pub struct Tail {
    path: PathBuf,
    offset: u64,
    partial: Vec<u8>,
    /// The first read started part-way through the file.
    pub truncated: bool,
    cap: u64,
}

impl Tail {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self::with_cap(path, FIRST_READ_CAP)
    }

    pub fn with_cap(path: impl Into<PathBuf>, cap: u64) -> Self {
        Self {
            path: path.into(),
            offset: 0,
            partial: Vec::new(),
            truncated: false,
            cap,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Bytes consumed so far, including a held-back partial line.
    pub fn offset(&self) -> u64 {
        self.offset
    }

    /// Complete lines appended since the last call.
    ///
    /// Returns `Ok(None)` when the file shrank, which means it was replaced:
    /// the caller should rebuild whatever it derived from it.
    pub fn read_new(&mut self) -> std::io::Result<Option<Vec<String>>> {
        let mut file = File::open(&self.path)?;
        let len = file.metadata()?.len();
        if len < self.offset {
            return Ok(None);
        }
        if len == self.offset {
            return Ok(Some(Vec::new()));
        }

        let mut skip_first = false;
        if self.offset == 0 && len > self.cap {
            self.offset = len - self.cap;
            self.truncated = true;
            skip_first = true;
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut buf = Vec::with_capacity((len - self.offset) as usize);
        file.take(len - self.offset).read_to_end(&mut buf)?;
        count(buf.len());
        self.offset += buf.len() as u64;

        let mut data = std::mem::take(&mut self.partial);
        data.extend_from_slice(&buf);

        let mut lines = Vec::new();
        let mut start = 0;
        for (i, byte) in data.iter().enumerate() {
            if *byte == b'\n' {
                if skip_first {
                    skip_first = false;
                } else if i > start {
                    lines.push(String::from_utf8_lossy(&data[start..i]).into_owned());
                }
                start = i + 1;
            }
        }
        self.partial = data[start..].to_vec();
        if skip_first {
            // No newline at all in the window: nothing complete yet.
            self.partial.clear();
        }
        Ok(Some(lines))
    }
}

/// Read at most `max` bytes from the end of a file, cut to whole lines.
pub fn read_tail(path: &Path, max: u64) -> std::io::Result<Vec<String>> {
    let mut file = File::open(path)?;
    let len = file.metadata()?.len();
    let start = len.saturating_sub(max);
    file.seek(SeekFrom::Start(start))?;
    let mut buf = Vec::new();
    file.take(len - start).read_to_end(&mut buf)?;
    count(buf.len());
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    if start > 0 && !lines.is_empty() {
        lines.remove(0);
    }
    Ok(lines)
}

/// The first line of a file, read in bounded chunks.
pub fn read_first_line(path: &Path, max: usize) -> std::io::Result<Option<String>> {
    let mut file = File::open(path)?;
    let mut out = Vec::new();
    let mut chunk = [0u8; 64 * 1024];
    while out.len() < max {
        let n = file.read(&mut chunk)?;
        if n == 0 {
            break;
        }
        count(n);
        if let Some(pos) = chunk[..n].iter().position(|b| *b == b'\n') {
            out.extend_from_slice(&chunk[..pos]);
            return Ok(Some(String::from_utf8_lossy(&out).into_owned()));
        }
        out.extend_from_slice(&chunk[..n]);
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("agent-board-tail-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(name)
    }

    #[test]
    fn holds_back_an_unfinished_line_until_its_newline_arrives() {
        let path = temp("partial.jsonl");
        std::fs::write(&path, "{\"a\":1}\n{\"b\":").unwrap();
        let mut tail = Tail::new(&path);
        assert_eq!(tail.read_new().unwrap().unwrap(), vec!["{\"a\":1}"]);

        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(b"2}\n").unwrap();
        assert_eq!(tail.read_new().unwrap().unwrap(), vec!["{\"b\":2}"]);
        assert!(tail.read_new().unwrap().unwrap().is_empty());
    }

    #[test]
    fn reads_only_what_was_appended() {
        let path = temp("grow.jsonl");
        std::fs::write(&path, "one\n").unwrap();
        let mut tail = Tail::new(&path);
        tail.read_new().unwrap();
        let before = bytes_read();
        let mut f = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        f.write_all(b"two\n").unwrap();
        assert_eq!(tail.read_new().unwrap().unwrap(), vec!["two"]);
        // Other tests may read concurrently, so only a lower bound on growth
        // is meaningful; the offset itself proves the skip.
        assert!(bytes_read() >= before + 4);
        assert_eq!(tail.offset, 8);
    }

    #[test]
    fn a_huge_file_starts_from_the_cap_and_drops_the_cut_line() {
        let path = temp("huge.jsonl");
        std::fs::write(&path, "aaaaaaaaaa\nbbbb\ncccc\n").unwrap();
        let mut tail = Tail::with_cap(&path, 8);
        let lines = tail.read_new().unwrap().unwrap();
        assert_eq!(lines, vec!["cccc"]);
        assert!(tail.truncated);
    }

    #[test]
    fn a_shrunk_file_asks_for_a_rebuild() {
        let path = temp("shrink.jsonl");
        std::fs::write(&path, "one\ntwo\n").unwrap();
        let mut tail = Tail::new(&path);
        tail.read_new().unwrap();
        std::fs::write(&path, "x\n").unwrap();
        assert!(tail.read_new().unwrap().is_none());
    }
}
