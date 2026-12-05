// The mod's own settings: `agent-board.json` in Herdr App's home
// (~/.config/herdr-app/agent-board.json). No file means every default. A file
// that is not JSON, an unknown key, or a value of the wrong type or range is
// ignored with a short reason; the board keeps running on the defaults for it.
// Pure: reading the file is the caller's (hub.js), so this can be checked alone.

/** Every setting and its default. agent-board.example.json is this, written out. */
export const DEFAULTS = {
  drawer: { show: true },
  badge: { show: true },
  card: { sparkline: true, elapsed: true, tokens: true },
  detail: { preset: "full", usage: true, activity: true, turns: true, timeline: true, last_reply: true },
  spaces: { git_diff: true },
  refresh: { board_seconds: 2, drawer_seconds: 5 },
};

export const FILE = "agent-board.json";

const PRESETS = ["full", "short"];
const SECONDS = [1, 60];

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// How each leaf is checked: the reason when it is wrong, else null.
function check(path, value) {
  if (path === "detail.preset") {
    return PRESETS.includes(value) ? null : `${path} は "full" か "short"`;
  }
  if (path.startsWith("refresh.")) {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${path} が数でない`;
    if (value < SECONDS[0] || value > SECONDS[1]) return `${path} は ${SECONDS[0]}〜${SECONDS[1]} 秒`;
    return null;
  }
  return typeof value === "boolean" ? null : `${path} が真偽値でない`;
}

/**
 * The settings from the file's text (null when there is no file), and the
 * reasons anything in it was ignored.
 */
export function parseConfig(text) {
  const config = clone(DEFAULTS);
  const errors = [];
  if (text == null || text.trim() === "") return { config, errors };
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { config, errors: ["JSON として読めない"] };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { config, errors: ["一番外がオブジェクトでない"] };
  }
  for (const [section, values] of Object.entries(raw)) {
    if (!(section in DEFAULTS)) {
      errors.push(`知らない項目 ${section}`);
      continue;
    }
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      errors.push(`${section} がオブジェクトでない`);
      continue;
    }
    for (const [key, value] of Object.entries(values)) {
      const path = `${section}.${key}`;
      if (!(key in DEFAULTS[section])) {
        errors.push(`知らない項目 ${path}`);
        continue;
      }
      const why = check(path, value);
      if (why) errors.push(why);
      else config[section][key] = value;
    }
  }
  return { config, errors };
}

/** Which detail boxes show, after the preset: "short" keeps the reason and the last reply. */
export function detailParts(config) {
  const d = config.detail;
  const full = d.preset === "full";
  return {
    usage: full && d.usage,
    activity: full && d.activity,
    plan: full,
    turns: full && d.turns,
    timeline: full && d.timeline,
    last_reply: d.last_reply || !full,
  };
}

/** `設定: a、b` for the footer, or null when the file was fine. */
export function errorText(errors) {
  if (!errors.length) return null;
  return `設定: ${errors.join("、")}`;
}
