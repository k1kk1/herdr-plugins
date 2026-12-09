import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  SCAN_TRANSCRIPTS_SCRIPT,
  buildResumeArgv,
  firstMeaningfulLine,
  idFromFilename,
  isAcceptedClaudeTranscript,
  isAcceptedCodexTranscript,
  nodeScanCandidates,
  parseClaudeTail,
  parseCodexHead,
  sanitizeSessionId,
  scanTranscripts,
  sessionHeading,
  stripAttachmentMarkers,
  truncateText,
} from "../transcripts.js";

const execFileAsync = promisify(execFile);

function runNodeScript(homeDir, limit) {
  return execFileAsync("node", ["-e", SCAN_TRANSCRIPTS_SCRIPT, homeDir, String(limit)], {
    timeout: 8000,
  });
}

test("sanitizeSessionId accepts safe IDs and rejects flag-like or unsafe inputs", () => {
  assert.equal(
    sanitizeSessionId("  3ebd1a0d-395a-4eb0-815c-9c6184d88d67  "),
    "3ebd1a0d-395a-4eb0-815c-9c6184d88d67",
  );
  assert.equal(sanitizeSessionId("session_01.ok"), "session_01.ok");
  assert.equal(sanitizeSessionId("-bad"), null);
  assert.equal(sanitizeSessionId("--exec=rm"), null);
  assert.equal(sanitizeSessionId(" -leading"), null);
  assert.equal(sanitizeSessionId("."), null);
  assert.equal(sanitizeSessionId(".."), null);
  assert.equal(sanitizeSessionId("id;rm -rf /"), null);
  assert.equal(sanitizeSessionId("id/with/slash"), null);
  assert.equal(sanitizeSessionId(""), null);
  assert.equal(sanitizeSessionId(null), null);
});

test("idFromFilename extracts UUIDs from Claude and Codex transcript names", () => {
  assert.equal(
    idFromFilename("/x/3ebd1a0d-395a-4eb0-815c-9c6184d88d67.jsonl"),
    "3ebd1a0d-395a-4eb0-815c-9c6184d88d67",
  );
  assert.equal(
    idFromFilename(
      "/x/rollout-2026-07-23T00-07-10-019f8a5d-ca5e-7b73-87fd-64a56753fbd2.jsonl",
    ),
    "019f8a5d-ca5e-7b73-87fd-64a56753fbd2",
  );
  assert.equal(idFromFilename("C:\\sessions\\rollout-2026-01-01-short.jsonl"), "rollout-2026-01-01-short");
  assert.equal(idFromFilename("-malicious.jsonl"), null);
});

test("transcript file acceptance excludes Claude subagents and Codex non-rollouts", () => {
  const claudeRoot = "/h/.claude/projects";
  assert.equal(
    isAcceptedClaudeTranscript(claudeRoot, "/h/.claude/projects/-Users-x/3ebd1a0d.jsonl"),
    true,
  );
  assert.equal(
    isAcceptedClaudeTranscript(
      claudeRoot,
      "/h/.claude/projects/-Users-x/3ebd1a0d/subagents/agent-a20.jsonl",
    ),
    false,
  );
  assert.equal(
    isAcceptedClaudeTranscript(claudeRoot, "/h/.claude/projects/root-level.jsonl"),
    false,
  );

  assert.equal(
    isAcceptedCodexTranscript("rollout-2026-08-19T20-07-05-01a0.jsonl"),
    true,
  );
  assert.equal(isAcceptedCodexTranscript("/x/2026/08/19/index.jsonl"), false);
  assert.equal(isAcceptedCodexTranscript("rollout-.jsonl"), false);
});

test("parseClaudeTail skips partial leading line, handles junk, and takes latest records", () => {
  const tail = [
    'pe":"user","cwd":"/tmp/broken"}',
    '{"type":"user","cwd":"/tmp/proj","gitBranch":"main","sessionId":"abc-123"}',
    "not valid json",
    '{"type":"ai-title","aiTitle":"old title"}',
    '{"type":"ai-title","aiTitle":"latest title"}',
    '{"type":"last-prompt","lastPrompt":"fix the bug"}',
  ].join("\n");

  const parsed = parseClaudeTail(tail, "fallback-id", true);
  assert.equal(parsed.id, "abc-123");
  assert.equal(parsed.title, "latest title");
  assert.equal(parsed.lastPrompt, "fix the bug");
  assert.equal(parsed.cwd, "/tmp/proj");
  assert.equal(parsed.branch, "main");

  const unsafeId = parseClaudeTail('{"type":"user","sessionId":"--evil"}', "safe-fb", false);
  assert.equal(unsafeId.id, "safe-fb");
});

test("parseCodexHead handles both event_msg and response_item formats while skipping injected context", () => {
  const eventFmt = [
    '{"type":"session_meta","payload":{"session_id":"019f-ev","cwd":"/tmp/c","git":{"branch":"dev"}}}',
    '{"type":"event_msg","payload":{"type":"user_message","message":"plan it"}}',
    '{"type":"event_msg","payload":{"type":"user_message","message":"later"}}',
  ].join("\n");
  const r1 = parseCodexHead(eventFmt);
  assert.equal(r1.id, "019f-ev");
  assert.equal(r1.cwd, "/tmp/c");
  assert.equal(r1.branch, "dev");
  assert.equal(r1.lastPrompt, "plan it");

  const respFmt = [
    '{"type":"session_meta","payload":{"session_id":"01a0-resp","cwd":"/tmp/d"}}',
    '{"type":"response_item","payload":{"type":"message","role":"developer","content":[{"type":"input_text","text":"system"}]}}',
    '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\\n<cwd>/tmp/d</cwd>"}]}}',
    '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions"}]}}',
    '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"ビルドして確認してください"}]}}',
  ].join("\n");
  const r2 = parseCodexHead(respFmt);
  assert.equal(r2.id, "01a0-resp");
  assert.equal(r2.cwd, "/tmp/d");
  assert.equal(r2.lastPrompt, "ビルドして確認してください");

  // Prompts past line 400 are ignored
  const filler = new Array(405).fill('{"type":"response_item","payload":{"type":"other"}}');
  filler[0] = '{"type":"session_meta","payload":{"session_id":"01a0-cap","cwd":"/tmp/cap"}}';
  filler.push('{"type":"event_msg","payload":{"type":"user_message","message":"too late"}}');
  const r3 = parseCodexHead(filler.join("\n"));
  assert.equal(r3.id, "01a0-cap");
  assert.equal(r3.lastPrompt, null);
});

test("buildResumeArgv validates kind and sanitized session ID", () => {
  assert.deepEqual(buildResumeArgv("claude", "abc-123"), ["claude", "--resume", "abc-123"]);
  assert.deepEqual(buildResumeArgv("codex", "019f-xyz"), ["codex", "resume", "019f-xyz"]);
  assert.equal(buildResumeArgv("claude", "--evil"), null);
  assert.equal(buildResumeArgv("codex", "-f"), null);
  assert.equal(buildResumeArgv("other", "abc"), null);
});

test("text helpers strip attachment markers and truncate on code point boundaries", () => {
  assert.equal(stripAttachmentMarkers("[Image #1] hello"), "hello");
  assert.equal(firstMeaningfulLine("[Image #1]\n\n[a][b] fix icons"), "fix icons");
  assert.equal(truncateText("セッション一覧を表示する", 5), "セッショ…");
  assert.equal(
    sessionHeading({ id: "x", title: null, lastPrompt: "[Image #2] 日本語プロンプト" }),
    "日本語プロンプト",
  );
});

test("SCAN_TRANSCRIPTS_SCRIPT executes in Node on temp fixtures with tail/head caps, exclusion, and mtime sorting", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-reopen-scan-"));
  try {
    const claudeProj = path.join(tmpHome, ".claude", "projects", "-Users-kikki-app");
    const claudeSub = path.join(claudeProj, "c-new", "subagents");
    const codexDay = path.join(tmpHome, ".codex", "sessions", "2026", "12", "07");
    fs.mkdirSync(claudeSub, { recursive: true });
    fs.mkdirSync(codexDay, { recursive: true });

    // Large Claude transcript (> 70KB) where metadata sits only in the tail 64KB
    const bigClaude = path.join(claudeProj, "c-big.jsonl");
    const padLine = JSON.stringify({ type: "assistant", text: "x".repeat(900) }) + "\n";
    const bigBody =
      padLine.repeat(85) +
      '{"type":"user","cwd":"/tmp/big","gitBranch":"feat/reopen","sessionId":"claude-big-1"}\n' +
      '{"type":"ai-title","aiTitle":"Big Tail Title"}\n' +
      '{"type":"last-prompt","lastPrompt":"resume big session"}\n';
    fs.writeFileSync(bigClaude, bigBody);

    const claudeOld = path.join(claudeProj, "c-old.jsonl");
    fs.writeFileSync(claudeOld, '{"type":"ai-title","aiTitle":"Old Claude"}\n');
    const claudeMid = path.join(claudeProj, "c-mid.jsonl");
    fs.writeFileSync(claudeMid, '{"type":"ai-title","aiTitle":"Mid Claude"}\n');

    // Subagent transcript that must be excluded even with newest mtime
    const subagentFile = path.join(claudeSub, "agent-sub.jsonl");
    fs.writeFileSync(subagentFile, '{"type":"ai-title","aiTitle":"Subagent"}\n');

    // Codex rollouts + excluded index.jsonl + rejected flag-like id
    const codex1 = path.join(
      codexDay,
      "rollout-2026-12-07T10-00-00-019f8a5d-ca5e-7b73-87fd-64a56753fbd2.jsonl",
    );
    fs.writeFileSync(
      codex1,
      [
        '{"type":"session_meta","payload":{"session_id":"019f8a5d-ca5e-7b73-87fd-64a56753fbd2","cwd":"/tmp/codex1"}}',
        '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>skip"}]}}',
        '{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Codex real prompt"}]}}',
      ].join("\n"),
    );

    const codexIgnored = path.join(codexDay, "index.jsonl");
    fs.writeFileSync(codexIgnored, '{"type":"session_meta","payload":{"session_id":"bad"}}\n');

    const nowSec = Math.floor(Date.now() / 1000);
    fs.utimesSync(claudeOld, nowSec - 300, nowSec - 300);
    fs.utimesSync(claudeMid, nowSec - 100, nowSec - 100);
    fs.utimesSync(bigClaude, nowSec - 20, nowSec - 20);
    fs.utimesSync(subagentFile, nowSec - 5, nowSec - 5);
    fs.utimesSync(codex1, nowSec - 10, nowSec - 10);

    // limit = 2 per tool -> c-old excluded, subagent excluded, bigClaude + claudeMid + codex1 included
    const { stdout } = await runNodeScript(tmpHome, 2);
    const parsed = JSON.parse(stdout);

    assert.equal(parsed.length, 3);
    assert.deepEqual(
      parsed.map((s) => s.id),
      ["019f8a5d-ca5e-7b73-87fd-64a56753fbd2", "claude-big-1", "c-mid"],
    );

    const bigEntry = parsed.find((s) => s.id === "claude-big-1");
    assert.equal(bigEntry.title, "Big Tail Title");
    assert.equal(bigEntry.lastPrompt, "resume big session");
    assert.equal(bigEntry.cwd, "/tmp/big");
    assert.equal(bigEntry.branch, "feat/reopen");

    const codexEntry = parsed.find((s) => s.kind === "codex");
    assert.equal(codexEntry.lastPrompt, "Codex real prompt");
    assert.equal(codexEntry.cwd, "/tmp/codex1");

    // Verify scanTranscripts wrapper handles real exec + error paths
    const okRes = await scanTranscripts({
      exec: (_cmd, args) => execFileAsync("node", args).then((r) => ({ code: 0, ...r })),
      homeDir: tmpHome,
      limit: 2,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.sessions.length, 3);

    const failRes = await scanTranscripts({
      exec: async () => ({ code: 1, stdout: "", stderr: "boom" }),
      homeDir: tmpHome,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.error, "boom");
    assert.deepEqual(failRes.sessions, []);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("nodeScanCandidates returns ordered binary candidates with stripped trailing slashes and pure argv zsh fallback", () => {
  const candidates = nodeScanCandidates("/Users/kikki///", 30);
  assert.deepEqual(
    candidates.map((c) => c.command),
    [
      "node",
      "/Users/kikki/.local/share/mise/installs/node/latest/bin/node",
      "/Users/kikki/.local/share/mise/shims/node",
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "/Users/kikki/.volta/bin/node",
      "/Users/kikki/.asdf/shims/node",
      "/bin/zsh",
    ],
  );
  assert.deepEqual(candidates[0].args, ["-e", SCAN_TRANSCRIPTS_SCRIPT, "/Users/kikki///", "30"]);
  assert.deepEqual(candidates[7].args, [
    "-lc",
    'exec node "$@"',
    "zsh",
    "-e",
    SCAN_TRANSCRIPTS_SCRIPT,
    "/Users/kikki///",
    "30",
  ]);
});

test("scanTranscripts falls back from missing bare node to mise node and stops on genuine errors", async () => {
  const calls1 = [];
  const res1 = await scanTranscripts({
    homeDir: "/Users/kikki/",
    limit: 25,
    exec: async (command, args) => {
      calls1.push({ command, args });
      if (command === "node") {
        throw new Error("'herdr.exec': cannot run node: No such file or directory (os error 2)");
      }
      if (command === "/Users/kikki/.local/share/mise/installs/node/latest/bin/node") {
        return {
          code: 0,
          stdout: JSON.stringify([
            {
              kind: "claude",
              id: "sess-mise-1",
              title: "Recovered via mise",
              lastPrompt: "hi",
              cwd: "/Users/kikki/proj",
              branch: "main",
              modifiedMs: 123456,
              path: "/Users/kikki/.claude/projects/x/sess-mise-1.jsonl",
            },
          ]),
          stderr: "",
        };
      }
      throw new Error(`unexpected candidate: ${command}`);
    },
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.error, null);
  assert.equal(res1.sessions.length, 1);
  assert.equal(res1.sessions[0].id, "sess-mise-1");
  assert.deepEqual(
    calls1.map((c) => c.command),
    ["node", "/Users/kikki/.local/share/mise/installs/node/latest/bin/node"],
  );

  // Falls back on exit 127 / 126 / missing-binary stderr through /bin/zsh
  const calls2 = [];
  const res2 = await scanTranscripts({
    homeDir: "/Users/kikki",
    exec: async (command) => {
      calls2.push(command);
      if (command === "node") return { code: 127, stdout: "", stderr: "zsh:1: command not found: node" };
      if (command.endsWith("mise/installs/node/latest/bin/node")) return { code: 126, stdout: "", stderr: "permission denied" };
      if (command.endsWith("mise/shims/node")) return { code: 1, stdout: "", stderr: "mise: no such file or directory" };
      if (command === "/bin/zsh") return { code: 0, stdout: "[]", stderr: "" };
      return { code: 127, stdout: "", stderr: "not found" };
    },
  });
  assert.equal(res2.ok, true);
  assert.equal(calls2[calls2.length - 1], "/bin/zsh");

  // Stops immediately on genuine non-zero exit without calling fallbacks
  const calls3 = [];
  const res3 = await scanTranscripts({
    homeDir: "/Users/kikki",
    exec: async (command) => {
      calls3.push(command);
      return { code: 1, stdout: "", stderr: "SyntaxError: bad script" };
    },
  });
  assert.equal(res3.ok, false);
  assert.equal(res3.error, "SyntaxError: bad script");
  assert.deepEqual(calls3, ["node"]);

  // Stops immediately on non-missing thrown error
  const calls4 = [];
  const res4 = await scanTranscripts({
    homeDir: "/Users/kikki",
    exec: async (command) => {
      calls4.push(command);
      throw new Error("timed out after 8000ms");
    },
  });
  assert.equal(res4.ok, false);
  assert.match(res4.error, /timed out/);
  assert.deepEqual(calls4, ["node"]);
});
