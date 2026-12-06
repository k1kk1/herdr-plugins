// One feed for every copy of the mod. The dialog and the drawer can be open at
// once; they share what `herdr-agent-board feed` last printed instead of each
// running it. Module code runs once per source version and is shared by the
// copies, so the cache lives here; a small shared value tells the other copies
// to redraw when a new feed arrives.

import { exec, home, appHome, readTextFile, setShared, setBadge } from "herdr";
import { FILE, parseConfig } from "./config.js";

const hub = {
  feed: null,
  error: null,
  loading: false,
  again: false,
  loadedAt: 0,
  bin: null,
  badge: undefined,
  // agent-board.json: the parsed settings, the reasons parts were ignored,
  // and the text they came from (to re-parse only when it changes).
  config: parseConfig(null).config,
  configErrors: [],
  configText: undefined,
  configReading: false,
};

// Where `herdr-agent-board` may be: built beside this mod (the repo), or installed.
function binaries() {
  return [
    `${appHome()}/mods/agent-board-personal/../herdr-agent-board/target/release/herdr-agent-board`,
    `${appHome()}/mods/agent-board/../herdr-agent-board/target/release/herdr-agent-board`,
    `${home()}/.local/bin/herdr-agent-board`,
    "herdr-agent-board",
  ];
}

export function feedState() {
  return hub;
}

/**
 * Run the feed unless one is running or the last one is younger than
 * `minAgeMs`. A request made while one runs is folded into one more run.
 */
export function refreshFeed(cx, minAgeMs = 0) {
  if (hub.loading) {
    hub.again = true;
    return;
  }
  if (Date.now() - hub.loadedAt < minAgeMs) return;
  hub.loading = true;
  cx.spawn(async (cx) => {
    try {
      const { feed, error } = await load();
      hub.loadedAt = Date.now();
      if (feed) {
        hub.feed = feed;
        hub.error = null;
      } else {
        hub.error = error;
      }
    } finally {
      hub.loading = false;
    }
    // Every copy redraws; this copy's cx redraws itself.
    setShared("agent-board.feed-at", hub.loadedAt);
    cx.notify();
    if (hub.again) {
      hub.again = false;
      refreshFeed(cx);
    }
  });
}

async function load() {
  const tried = [];
  for (const bin of hub.bin ? [hub.bin] : binaries()) {
    let r;
    try {
      r = await exec(bin, ["feed"], { timeout: 20000 });
    } catch (err) {
      tried.push(`${bin}: ${err}`);
      continue;
    }
    if (r.code !== 0) return { error: (r.stderr || r.stdout || `exit ${r.code}`).trim() };
    hub.bin = bin;
    try {
      return { feed: JSON.parse(r.stdout) };
    } catch (err) {
      return { error: `feed の出力が JSON でない: ${err}` };
    }
  }
  hub.bin = null;
  return { error: `herdr-agent-board が見つからない（${tried.join(" / ")}）` };
}

/**
 * Re-read agent-board.json. Called on every copy's poll tick, so a saved
 * change shows within a second; only a changed text is parsed again, and
 * then every copy redraws.
 */
export function reloadConfig(cx) {
  if (hub.configReading) return;
  hub.configReading = true;
  cx.spawn(async (cx) => {
    let text = null;
    try {
      text = await readTextFile(`${appHome()}/${FILE}`);
    } catch (err) {
      text = null;
    } finally {
      hub.configReading = false;
    }
    if (text === hub.configText) return;
    hub.configText = text;
    const { config, errors } = parseConfig(text);
    hub.config = config;
    hub.configErrors = errors;
    setShared("agent-board.config-at", Date.now());
    cx.notify();
  });
}

/**
 * NEEDS YOU on the Dock icon, set once per change whichever copy notices it.
 * With badge.show off, a badge already shown is cleared.
 */
export function showBadge(needsYou) {
  const text = hub.config.badge.show && needsYou > 0 ? String(needsYou) : null;
  if (hub.badge === text) return;
  hub.badge = text;
  setBadge(text);
}
