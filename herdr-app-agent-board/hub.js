// One feed for every copy of the mod. The dialog and the drawer can be open at
// once; they share what `herdr-agent-board feed` last printed instead of each
// running it. Module code runs once per source version and is shared by the
// copies, so the cache lives here; a small shared value tells the other copies
// to redraw when a new feed arrives.

import { exec, home, appHome, setShared, setBadge } from "herdr";

const hub = {
  feed: null,
  error: null,
  loading: false,
  again: false,
  loadedAt: 0,
  bin: null,
  badge: undefined,
};

// Where `herdr-agent-board` may be: built beside this mod (the repo), or installed.
function binaries() {
  return [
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

/** NEEDS YOU on the Dock icon, set once per change whichever copy notices it. */
export function showBadge(needsYou) {
  const text = needsYou > 0 ? String(needsYou) : null;
  if (hub.badge === text) return;
  hub.badge = text;
  setBadge(text);
}
