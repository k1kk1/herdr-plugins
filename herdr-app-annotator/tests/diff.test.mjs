import test from "node:test";
import assert from "node:assert/strict";
import {
  annotationsForRow,
  buildDiffTarget,
  buildFileTarget,
  buildSplitDiffRows,
  collectAnnotatedRowIndices,
  countLines,
  displayColumns,
  findRowIndexForAnnotation,
  findSplitRowIndexForAnnotation,
  mergeFileSummaries,
  parseNumstat,
  parsePorcelainStatus,
  parseUnifiedDiff,
  splitSelectionToUnifiedSpan,
  synthesizeAddedFileDiff,
  untab,
} from "../diff.js";
import { createAnnotation } from "../annotations.js";

test("untab, displayColumns, and countLines handle tabs, wide glyphs, and trailing newlines", () => {
  assert.equal(untab("\tfoo"), "    foo");
  assert.equal(untab("ab\tbar"), "ab  bar");
  assert.equal(displayColumns("abc"), 3);
  assert.equal(displayColumns("日本語a"), 7);
  assert.equal(countLines(""), 0);
  assert.equal(countLines("one"), 1);
  assert.equal(countLines("one\ntwo\n"), 2);
});

test("parsePorcelainStatus parses standard, untracked, conflict, spaced, and Unicode paths", () => {
  const stdout = [
    " M src/app.js",
    "A  src/new file.js",
    "D  docs/old.md",
    "UU src/conflict.js",
    "?? docs/日本語メモ.md",
    "",
  ].join("\0");

  const entries = parsePorcelainStatus(stdout);
  assert.equal(entries.length, 5);
  assert.deepEqual(entries[0], {
    path: "src/app.js",
    xy: " M",
    status: "M",
    untracked: false,
    staged: false,
    unstaged: true,
  });
  assert.deepEqual(entries[1], {
    path: "src/new file.js",
    xy: "A ",
    status: "A",
    untracked: false,
    staged: true,
    unstaged: false,
  });
  assert.equal(entries[2].status, "D");
  assert.equal(entries[3].status, "U");
  assert.deepEqual(entries[4], {
    path: "docs/日本語メモ.md",
    xy: "??",
    status: "A",
    untracked: true,
    staged: false,
    unstaged: true,
  });
});

test("parseNumstat and mergeFileSummaries filter properly across head, staged, and unstaged", () => {
  const entries = parsePorcelainStatus(
    ["AM src/both.js", "M  src/staged-only.js", "?? src/untracked.js", "D  src/deleted.bin", ""].join("\0")
  );
  const numstat = parseNumstat(
    ["5\t2\tsrc/both.js", "3\t0\tsrc/staged-only.js", "-\t-\tsrc/deleted.bin", ""].join("\0")
  );

  const headFiles = mergeFileSummaries(entries, numstat, "head");
  assert.equal(headFiles.length, 4);
  assert.equal(headFiles[3].binary, true);

  const stagedFiles = mergeFileSummaries(entries, numstat, "staged");
  assert.deepEqual(
    stagedFiles.map((f) => [f.path, f.status]),
    [
      ["src/both.js", "A"],
      ["src/staged-only.js", "M"],
      ["src/deleted.bin", "D"],
    ]
  );

  const unstagedFiles = mergeFileSummaries(entries, numstat, "unstaged");
  assert.deepEqual(
    unstagedFiles.map((f) => [f.path, f.status]),
    [
      ["src/both.js", "M"],
      ["src/untracked.js", "A"],
    ]
  );
});

test("parseUnifiedDiff tracks multiple hunks, line numbers, no-newline marker, and truncation", () => {
  const diff = [
    "diff --git a/app.js b/app.js",
    "index 1111111..2222222 100644",
    "--- a/app.js",
    "+++ b/app.js",
    "@@ -1,3 +1,4 @@ function init()",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 20;",
    "+\tconst c = 3;",
    "@@ -10,2 +11,2 @@ function end()",
    " return a + b;",
    "\\ No newline at end of file",
  ].join("\n");

  const rows = parseUnifiedDiff(diff);
  assert.equal(rows[0].kind, "hunk");
  assert.equal(rows[0].annotatable, false);

  assert.equal(rows[1].kind, "context");
  assert.equal(rows[1].oldLine, 1);
  assert.equal(rows[1].newLine, 1);

  assert.equal(rows[2].kind, "del");
  assert.equal(rows[2].oldLine, 2);
  assert.equal(rows[2].newLine, null);
  assert.equal(rows[2].side, "old");

  assert.equal(rows[3].kind, "add");
  assert.equal(rows[3].newLine, 2);
  assert.equal(rows[3].oldLine, null);
  assert.equal(rows[3].side, "new");

  assert.equal(rows[4].displayText, "    const c = 3;");
  assert.equal(rows[4].rawText, "\tconst c = 3;");

  assert.equal(rows[5].kind, "hunk");
  assert.equal(rows[6].oldLine, 10);
  assert.equal(rows[6].newLine, 11);

  assert.equal(rows[7].kind, "meta");
  assert.equal(rows[7].annotatable, false);

  const longDiff = "@@ -1,1 +1,1 @@\n+" + "x".repeat(50);
  const longRows = parseUnifiedDiff(longDiff, { maxLineLength: 10 });
  assert.ok(longRows[1].rawText.includes("… (line truncated)"));

  const binaryRows = parseUnifiedDiff("Binary files a/img.png and b/img.png differ", { binary: true });
  assert.equal(binaryRows.length, 1);
  assert.equal(binaryRows[0].kind, "meta");
  assert.match(binaryRows[0].rawText, /Binary/);
});

test("synthesizeAddedFileDiff handles text, binary, and unreadable files", () => {
  const ok = synthesizeAddedFileDiff("alpha\nbeta\n");
  assert.equal(ok.addedLines, 2);
  assert.equal(ok.binary, false);
  assert.equal(ok.rows[0].kind, "hunk");
  assert.equal(ok.rows[1].newLine, 1);
  assert.equal(ok.rows[2].newLine, 2);

  const bin = synthesizeAddedFileDiff("abc\0def");
  assert.equal(bin.binary, true);
  assert.equal(bin.rows[0].kind, "meta");

  const missing = synthesizeAddedFileDiff(null);
  assert.equal(missing.rows[0].kind, "meta");
  assert.match(missing.rows[0].rawText, /Cannot preview/);
});

test("buildDiffTarget, annotationsForRow, and findRowIndexForAnnotation handle ranges and sides accurately", () => {
  const diff = [
    "@@ -10,4 +10,5 @@",
    " line10",
    "-old11",
    "+new11",
    "+new12",
    " line13",
  ].join("\n");
  const rows = parseUnifiedDiff(diff);

  // Hunk header alone produces null target
  assert.equal(buildDiffTarget({ file: "f.js", rows, startIndex: 0, endIndex: 0 }), null);

  // Deleted line alone produces side: "old"
  const delTarget = buildDiffTarget({ file: "f.js", scope: "head", rows, startIndex: 2, endIndex: 2 });
  assert.equal(delTarget.side, "old");
  assert.equal(delTarget.startLine, 11);
  assert.equal(delTarget.endLine, 11);

  // Reversed range selection across add lines
  const addRange = buildDiffTarget({ file: "f.js", scope: "staged", rows, startIndex: 4, endIndex: 3 });
  assert.equal(addRange.side, "new");
  assert.equal(addRange.startLine, 11);
  assert.equal(addRange.endLine, 12);
  assert.deepEqual(addRange.snippet, ["+new11", "+new12"]);

  // Mixed del + add + context produces side: "new" with oldStartLine/oldEndLine captured
  const mixed = buildDiffTarget({ file: "f.js", rows, startIndex: 2, endIndex: 5 });
  assert.equal(mixed.side, "new");
  assert.equal(mixed.startLine, 11);
  assert.equal(mixed.endLine, 13);
  assert.equal(mixed.oldStartLine, 11);
  assert.equal(mixed.oldEndLine, 12);

  const delAnn = createAnnotation({ repoRoot: "/repo", target: delTarget, body: "旧行の削除理由", now: 1 });
  const addAnn = createAnnotation({ repoRoot: "/repo", target: addRange, body: "新行を確認", now: 2 });
  const fileAnn = createAnnotation({ repoRoot: "/repo", target: buildFileTarget({ file: "f.js" }), body: "全体メモ", now: 3 });

  // Deleted line 11 matches delAnn only, not addAnn (even though newLine is also 11)
  assert.deepEqual(annotationsForRow([delAnn, addAnn, fileAnn], "f.js", rows[2]).map((a) => a.id), [delAnn.id]);
  // Added line 11 matches addAnn only
  assert.deepEqual(annotationsForRow([delAnn, addAnn, fileAnn], "f.js", rows[3]).map((a) => a.id), [addAnn.id]);
  assert.equal(findRowIndexForAnnotation(rows, delAnn), 2);
  assert.equal(findRowIndexForAnnotation(rows, addAnn), 3);
  assert.equal(findRowIndexForAnnotation(rows, fileAnn), 0);
});

test("buildSplitDiffRows, splitSelectionToUnifiedSpan, and annotation jump helpers work for side-by-side mode", () => {
  const diff = [
    "@@ -1,5 +1,6 @@",
    " keep1",
    "-del1",
    "-del2",
    "+add1",
    " keep2",
    "+pureAdd",
    "-pureDel",
    "\\ No newline at end of file",
  ].join("\n");

  const unified = parseUnifiedDiff(diff);
  const split = buildSplitDiffRows(unified);

  assert.equal(split[0].kind, "hunk");
  assert.equal(split[1].kind, "pair");
  assert.equal(split[1].left, split[1].right); // mirrored context

  // del1/del2 paired with add1 + null filler
  assert.equal(split[2].kind, "pair");
  assert.equal(split[2].left.rawText, "del1");
  assert.equal(split[2].right.rawText, "add1");
  assert.equal(split[3].left.rawText, "del2");
  assert.equal(split[3].right, null);

  // keep2 context
  assert.equal(split[4].left.rawText, "keep2");

  // pureAdd (left null)
  assert.equal(split[5].left, null);
  assert.equal(split[5].right.rawText, "pureAdd");

  // pureDel (right null)
  assert.equal(split[6].left.rawText, "pureDel");
  assert.equal(split[6].right, null);

  // meta passthrough
  assert.equal(split[7].kind, "meta");

  // Hunk selection returns null
  assert.equal(splitSelectionToUnifiedSpan(split, 0, 0), null);

  // Single click on modified pair (del1 + add1) targets right (add1)
  const modSingle = splitSelectionToUnifiedSpan(split, 2, 2);
  assert.deepEqual(modSingle, { startIndex: unified[4].index, endIndex: unified[4].index });

  // Single click on pure deletion row (del2 / null) targets left (del2)
  const delSingle = splitSelectionToUnifiedSpan(split, 3, 3);
  assert.deepEqual(delSingle, { startIndex: unified[3].index, endIndex: unified[3].index });

  // Multi-row split range spans all underlying unified lines
  const multi = splitSelectionToUnifiedSpan(split, 2, 3);
  assert.deepEqual(multi, { startIndex: unified[2].index, endIndex: unified[4].index });

  const targetAdd = buildDiffTarget({ file: "f.js", rows: unified, startIndex: modSingle.startIndex, endIndex: modSingle.endIndex });
  const targetDel = buildDiffTarget({ file: "f.js", rows: unified, startIndex: delSingle.startIndex, endIndex: delSingle.endIndex });
  const annAdd = createAnnotation({ repoRoot: "/repo", target: targetAdd, body: "新行確認", now: 1 });
  const annDel = createAnnotation({ repoRoot: "/repo", target: targetDel, body: "削除理由", now: 2 });

  assert.equal(findSplitRowIndexForAnnotation(split, annAdd), 2);
  assert.equal(findSplitRowIndexForAnnotation(split, annDel), 3);
  assert.deepEqual(collectAnnotatedRowIndices(unified, [annAdd, annDel], "f.js", "unified"), [3, 4]);
  assert.deepEqual(collectAnnotatedRowIndices(split, [annAdd, annDel], "f.js", "split"), [2, 3]);
});
