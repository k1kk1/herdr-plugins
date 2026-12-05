// node --test herdr-app-agent-board/tests
import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, parseConfig, detailParts, errorText } from "../config.js";
import { readFileSync } from "node:fs";

test("no file means every default", () => {
  assert.deepEqual(parseConfig(null), { config: DEFAULTS, errors: [] });
  assert.deepEqual(parseConfig("  "), { config: DEFAULTS, errors: [] });
});

test("the example file is exactly the defaults", () => {
  const text = readFileSync(new URL("../agent-board.example.json", import.meta.url), "utf8");
  assert.deepEqual(parseConfig(text), { config: DEFAULTS, errors: [] });
});

test("valid values apply, the rest keep their defaults", () => {
  const { config, errors } = parseConfig(JSON.stringify({
    drawer: { show: false },
    card: { tokens: false },
    detail: { preset: "short" },
    refresh: { board_seconds: 10 },
  }));
  assert.deepEqual(errors, []);
  assert.equal(config.drawer.show, false);
  assert.equal(config.card.tokens, false);
  assert.equal(config.card.sparkline, true);
  assert.equal(config.refresh.board_seconds, 10);
  assert.equal(config.refresh.drawer_seconds, 5);
});

test("wrong values are ignored with a reason, and the rest still apply", () => {
  const { config, errors } = parseConfig(JSON.stringify({
    drawer: { show: "no" },
    badge: { show: false },
    detail: { preset: "tiny" },
    refresh: { board_seconds: 0, drawer_seconds: 61 },
    spaces: { git: false },
    colors: {},
    card: [],
  }));
  assert.equal(config.drawer.show, true);
  assert.equal(config.badge.show, false);
  assert.equal(config.detail.preset, "full");
  assert.equal(config.refresh.board_seconds, 2);
  assert.equal(config.refresh.drawer_seconds, 5);
  assert.deepEqual(errors, [
    "drawer.show が真偽値でない",
    'detail.preset は "full" か "short"',
    "refresh.board_seconds は 1〜60 秒",
    "refresh.drawer_seconds は 1〜60 秒",
    "知らない項目 spaces.git",
    "知らない項目 colors",
    "card がオブジェクトでない",
  ]);
});

test("text that is not JSON keeps every default", () => {
  assert.deepEqual(parseConfig("{ drawer: "), { config: DEFAULTS, errors: ["JSON として読めない"] });
  assert.deepEqual(parseConfig("[1]").errors, ["一番外がオブジェクトでない"]);
});

test("the short preset keeps only the reason and the last reply", () => {
  const short = detailParts(parseConfig('{"detail":{"preset":"short","last_reply":false}}').config);
  assert.deepEqual(short, { usage: false, activity: false, plan: false, turns: false, timeline: false, last_reply: true });
  const full = detailParts(parseConfig('{"detail":{"timeline":false}}').config);
  assert.equal(full.timeline, false);
  assert.equal(full.usage, true);
});

test("the footer text", () => {
  assert.equal(errorText([]), null);
  assert.equal(errorText(["a", "b"]), "設定: a、b");
});
