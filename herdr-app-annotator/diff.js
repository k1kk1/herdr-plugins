// Pure Git diff parsing, unified/split row building, selection range mapping,
// and row annotation matching. Zero Herdr/GPUI dependencies.

export const DIFF_SCOPES = {
  head: "作業ツリー (HEAD)",
  staged: "ステージ済み",
  unstaged: "未ステージ",
};

export const MAX_DIFF_LINES = 2000;
export const MAX_LINE_LENGTH = 4000;
export const MAX_PREVIEW_BYTES = 400000;

const WIDE_GLYPH = /[\p{Ideographic}\p{Emoji_Presentation}\p{Extended_Pictographic}\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6]/gu;

/** Expands tabs to 4-column stops because GPUI draws raw tab characters as empty. */
export function untab(text) {
  return String(text ?? "").replace(/[^\t]*\t/g, (segment) => {
    const col = segment.length - 1;
    return segment.slice(0, -1).padEnd(col - (col % 4) + 4, " ");
  });
}

/** Estimates monospace display columns, giving CJK and emoji glyphs width 2. */
export function displayColumns(text) {
  const str = String(text ?? "");
  let columns = str.length;
  for (const glyph of str.match(WIDE_GLYPH) ?? []) {
    if (glyph.length === 1) columns += 1;
  }
  return columns;
}

/** Counts logical lines in a UTF-8 file string. */
export function countLines(text) {
  if (!text) return 0;
  return text.split("\n").length - Number(text.endsWith("\n"));
}

function makeMetaRow(index, text, hunkHeader = null) {
  return {
    index,
    key: `r-${index}`,
    kind: "meta",
    oldLine: null,
    newLine: null,
    lineNumber: null,
    side: null,
    hunkHeader,
    prefix: "",
    rawText: text,
    displayText: untab(text) || " ",
    annotatable: false,
  };
}

function classifyStatusCode(xy, untracked) {
  const conflict = xy.includes("U") || xy === "AA" || xy === "DD";
  if (conflict) return "U";
  if (xy.includes("D")) return "D";
  if (untracked || xy.includes("A")) return "A";
  return "M";
}

function classifyColumnStatus(ch, untracked) {
  if (untracked) return "A";
  if (ch === "U") return "U";
  if (ch === "D") return "D";
  if (ch === "A") return "A";
  return "M";
}

/**
 * Parses `git status --porcelain=v1 -z --no-renames` stdout into structured file entries.
 */
export function parsePorcelainStatus(stdout) {
  if (!stdout) return [];
  const tokens = stdout.split("\0");
  const entries = [];
  for (const token of tokens) {
    if (!token || token.length < 4 || token[2] !== " ") continue;
    const xy = token.slice(0, 2);
    const path = token.slice(3);
    if (!path) continue;
    const untracked = xy === "??";
    const staged = !untracked && xy[0] !== " " && xy[0] !== "?";
    const unstaged = untracked || (xy[1] !== " " && xy[1] !== "?");
    entries.push({
      path,
      xy,
      status: classifyStatusCode(xy, untracked),
      untracked,
      staged,
      unstaged,
    });
  }
  return entries;
}

/**
 * Parses `git diff --numstat -z --no-renames` stdout into `{ [path]: { add, del, binary } }`.
 */
export function parseNumstat(stdout, initial = {}) {
  const stats = { ...initial };
  if (!stdout) return stats;
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const [a, d, ...parts] = entry.split("\t");
    if (!parts.length) continue;
    const path = parts.join("\t");
    if (!path) continue;
    const prev = stats[path] ?? { add: 0, del: 0, binary: false };
    const binary = a === "-" || d === "-";
    stats[path] = {
      add: prev.add + (binary ? 0 : Number(a) || 0),
      del: prev.del + (binary ? 0 : Number(d) || 0),
      binary: prev.binary || binary,
    };
  }
  return stats;
}

/** Filters and merges porcelain status entries with numstat counts for the active diff scope. */
export function mergeFileSummaries(statusEntries, numstatMap, scope = "head") {
  const result = [];
  for (const entry of statusEntries ?? []) {
    if (scope === "staged" && !entry.staged) continue;
    if (scope === "unstaged" && !entry.unstaged) continue;

    let status = entry.status;
    if (scope === "staged") status = classifyColumnStatus(entry.xy[0], false);
    else if (scope === "unstaged") status = classifyColumnStatus(entry.xy[1], entry.untracked);

    const stat = numstatMap?.[entry.path] ?? { add: 0, del: 0, binary: false };
    result.push({
      path: entry.path,
      xy: entry.xy,
      status,
      untracked: entry.untracked,
      staged: entry.staged,
      unstaged: entry.unstaged,
      add: stat.add,
      del: stat.del,
      binary: Boolean(stat.binary),
    });
  }
  return result;
}

/**
 * Parses unified diff text into numbered rows suitable for virtual list rendering and line selection.
 */
export function parseUnifiedDiff(rawText, options = {}) {
  const { binary = false, maxLines = MAX_DIFF_LINES, maxLineLength = MAX_LINE_LENGTH } = options;
  if (!rawText || !rawText.trim()) {
    return [makeMetaRow(0, binary ? "Binary file changed · no text diff" : "No text diff available")];
  }

  const allLines = rawText.replace(/\r?\n$/, "").split(/\r?\n/);
  const firstHunk = allLines.findIndex((line) => line.startsWith("@@"));
  if (firstHunk < 0) {
    const hasBinaryMarker = allLines.some(
      (line) => /^Binary files .* differ$/i.test(line) || /^GIT binary patch$/i.test(line)
    );
    return [makeMetaRow(0, binary || hasBinaryMarker ? "Binary file changed · no text diff" : "No text diff available")];
  }

  const relevant = allLines.slice(firstHunk);
  const truncatedByCount = relevant.length > maxLines;
  const sliced = relevant.slice(0, maxLines);
  const rows = [];
  let old = 0;
  let next = 0;
  let currentHunk = null;

  for (let i = 0; i < sliced.length; i++) {
    const raw = sliced[i];
    const line = raw.length > maxLineLength ? raw.slice(0, maxLineLength) + "… (line truncated)" : raw;
    const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunkMatch) {
      old = Number(hunkMatch[1]);
      next = Number(hunkMatch[2]);
      currentHunk = line;
      rows.push({
        index: rows.length,
        key: `r-${rows.length}`,
        kind: "hunk",
        oldLine: null,
        newLine: null,
        lineNumber: null,
        side: null,
        hunkHeader: currentHunk,
        prefix: "",
        rawText: line,
        displayText: untab(line),
        annotatable: false,
      });
      continue;
    }

    const prefix = line[0];
    if (prefix === "+") {
      const content = line.slice(1);
      const num = next++;
      rows.push({
        index: rows.length,
        key: `r-${rows.length}`,
        kind: "add",
        oldLine: null,
        newLine: num,
        lineNumber: num,
        side: "new",
        hunkHeader: currentHunk,
        prefix: "+",
        rawText: content,
        displayText: untab(content) || " ",
        annotatable: true,
      });
    } else if (prefix === "-") {
      const content = line.slice(1);
      const num = old++;
      rows.push({
        index: rows.length,
        key: `r-${rows.length}`,
        kind: "del",
        oldLine: num,
        newLine: null,
        lineNumber: num,
        side: "old",
        hunkHeader: currentHunk,
        prefix: "-",
        rawText: content,
        displayText: untab(content) || " ",
        annotatable: true,
      });
    } else if (prefix === " ") {
      const content = line.slice(1);
      const oldNum = old++;
      const newNum = next++;
      rows.push({
        index: rows.length,
        key: `r-${rows.length}`,
        kind: "context",
        oldLine: oldNum,
        newLine: newNum,
        lineNumber: newNum,
        side: "context",
        hunkHeader: currentHunk,
        prefix: " ",
        rawText: content,
        displayText: untab(content) || " ",
        annotatable: true,
      });
    } else {
      rows.push(makeMetaRow(rows.length, line, currentHunk));
    }
  }

  if (truncatedByCount) {
    rows.push(makeMetaRow(rows.length, `… (diff truncated at ${maxLines} lines)`, currentHunk));
  }
  return rows;
}

/** Synthesizes diff rows for an untracked or newly added text file. */
export function synthesizeAddedFileDiff(text, maxLines = MAX_DIFF_LINES) {
  if (text === null || text === undefined) {
    return {
      rows: [makeMetaRow(0, "Cannot preview this file (missing, too large, or unreadable)")],
      addedLines: 0,
      binary: false,
    };
  }
  if (text.includes("\0")) {
    return {
      rows: [makeMetaRow(0, "Binary file · no text diff")],
      addedLines: 0,
      binary: true,
    };
  }
  const addedLines = countLines(text);
  if (addedLines === 0) {
    return {
      rows: [makeMetaRow(0, "Empty file (0 lines)")],
      addedLines: 0,
      binary: false,
    };
  }
  const preview = text.slice(0, MAX_PREVIEW_BYTES);
  const contentLines = preview.replace(/\r?\n$/, "").split(/\r?\n/);
  const synthetic = [
    `@@ -0,0 +1,${addedLines} @@`,
    ...contentLines.map((line) => `+${line}`),
  ].join("\n");
  return {
    rows: parseUnifiedDiff(synthetic, { maxLines }),
    addedLines,
    binary: false,
  };
}

/**
 * Builds a structured `diff-line` target from a row index range `[startIndex, endIndex]`.
 */
export function buildDiffTarget({ file, scope = "head", rows, startIndex, endIndex }) {
  if (!file || !Array.isArray(rows) || !rows.length) return null;
  const lo = Math.max(0, Math.min(startIndex, endIndex));
  const hi = Math.min(rows.length - 1, Math.max(startIndex, endIndex));
  const selected = rows.slice(lo, hi + 1).filter((row) => row.annotatable);
  if (!selected.length) return null;

  const allDel = selected.every((row) => row.kind === "del");
  const hasAdd = selected.some((row) => row.kind === "add");
  const side = allDel ? "old" : hasAdd ? "new" : "context";

  const withOld = selected.filter((row) => row.oldLine != null);
  const withNew = selected.filter((row) => row.newLine != null);

  let startLine;
  let endLine;
  if (side === "old") {
    startLine = selected[0].oldLine;
    endLine = selected[selected.length - 1].oldLine;
  } else {
    startLine = withNew[0]?.newLine ?? selected[0].oldLine;
    endLine = withNew[withNew.length - 1]?.newLine ?? selected[selected.length - 1].oldLine;
  }

  const oldStartLine = withOld.length ? withOld[0].oldLine : null;
  const oldEndLine = withOld.length ? withOld[withOld.length - 1].oldLine : null;
  const hunkHeader = selected.find((row) => row.hunkHeader)?.hunkHeader ?? null;

  const snippet = selected.slice(0, 12).map((row) => `${row.prefix}${row.rawText}`);
  if (selected.length > 12) {
    snippet.push(`... (+${selected.length - 12} lines)`);
  }

  return {
    kind: "diff-line",
    file,
    scope,
    side,
    startLine,
    endLine,
    oldStartLine,
    oldEndLine,
    hunkHeader,
    snippet,
  };
}

/** Builds a file-level `diff-line` target when the user wants to annotate the file as a whole. */
export function buildFileTarget({ file, scope = "head" }) {
  if (!file) return null;
  return {
    kind: "diff-line",
    file,
    scope,
    side: "file",
    startLine: null,
    endLine: null,
    oldStartLine: null,
    oldEndLine: null,
    hunkHeader: null,
    snippet: [],
  };
}

/** Returns annotations whose `diff-line` target covers the given diff row. */
export function annotationsForRow(annotations, file, row) {
  if (!Array.isArray(annotations) || !file || !row || !row.annotatable) return [];
  return annotations.filter((ann) => {
    const target = ann?.target;
    if (!target || target.kind !== "diff-line" || target.file !== file) return false;
    if (target.side === "file") return false;
    if (target.side === "old") {
      return (
        row.side === "old" &&
        row.oldLine != null &&
        row.oldLine >= target.startLine &&
        row.oldLine <= target.endLine
      );
    }
    return (
      row.newLine != null &&
      row.newLine >= target.startLine &&
      row.newLine <= target.endLine
    );
  });
}

/** Finds the first diff row index corresponding to an annotation, or -1 if absent. */
export function findRowIndexForAnnotation(rows, annotation) {
  if (!Array.isArray(rows) || !rows.length || !annotation?.target) return -1;
  if (annotation.target.kind !== "diff-line") return -1;
  if (annotation.target.side === "file") return 0;
  return rows.findIndex((row) => annotationsForRow([annotation], annotation.target.file, row).length > 0);
}

/**
 * Pairs unified diff rows into side-by-side (`left` = old, `right` = new) rows.
 */
export function buildSplitDiffRows(unifiedRows) {
  if (!Array.isArray(unifiedRows) || !unifiedRows.length) return [];
  const split = [];
  let i = 0;

  while (i < unifiedRows.length) {
    const row = unifiedRows[i];
    if (row.kind === "hunk") {
      split.push({
        index: split.length,
        key: `s-${split.length}`,
        kind: "hunk",
        left: null,
        right: null,
        displayText: row.displayText,
        hunkHeader: row.hunkHeader,
        annotatable: false,
      });
      i += 1;
      continue;
    }
    if (row.kind === "meta") {
      split.push({
        index: split.length,
        key: `s-${split.length}`,
        kind: "meta",
        left: null,
        right: null,
        displayText: row.displayText,
        hunkHeader: row.hunkHeader ?? null,
        annotatable: false,
      });
      i += 1;
      continue;
    }
    if (row.kind === "context") {
      split.push({
        index: split.length,
        key: `s-${split.length}`,
        kind: "pair",
        left: row,
        right: row,
        displayText: row.displayText,
        hunkHeader: row.hunkHeader,
        annotatable: true,
      });
      i += 1;
      continue;
    }

    const dels = [];
    while (i < unifiedRows.length && unifiedRows[i].kind === "del") {
      dels.push(unifiedRows[i]);
      i += 1;
    }
    const adds = [];
    while (i < unifiedRows.length && unifiedRows[i].kind === "add") {
      adds.push(unifiedRows[i]);
      i += 1;
    }

    const pairCount = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairCount; k++) {
      const left = dels[k] ?? null;
      const right = adds[k] ?? null;
      split.push({
        index: split.length,
        key: `s-${split.length}`,
        kind: "pair",
        left,
        right,
        displayText: right?.displayText ?? left?.displayText ?? "",
        hunkHeader: right?.hunkHeader ?? left?.hunkHeader ?? null,
        annotatable: true,
      });
    }
  }

  return split;
}

/**
 * Maps a split-mode row index selection `[startSplitIndex, endSplitIndex]` back to
 * a `[startIndex, endIndex]` span in `unifiedRows` for `buildDiffTarget`.
 */
export function splitSelectionToUnifiedSpan(splitRows, startSplitIndex, endSplitIndex) {
  if (!Array.isArray(splitRows) || !splitRows.length) return null;
  const lo = Math.max(0, Math.min(startSplitIndex, endSplitIndex));
  const hi = Math.min(splitRows.length - 1, Math.max(startSplitIndex, endSplitIndex));
  const pairs = splitRows.slice(lo, hi + 1).filter((row) => row.kind === "pair" && row.annotatable);
  if (!pairs.length) return null;

  if (lo === hi && pairs.length === 1) {
    const pair = pairs[0];
    if (pair.right) return { startIndex: pair.right.index, endIndex: pair.right.index };
    if (pair.left) return { startIndex: pair.left.index, endIndex: pair.left.index };
    return null;
  }

  let minIdx = Infinity;
  let maxIdx = -1;
  for (const pair of pairs) {
    if (pair.left) {
      minIdx = Math.min(minIdx, pair.left.index);
      maxIdx = Math.max(maxIdx, pair.left.index);
    }
    if (pair.right) {
      minIdx = Math.min(minIdx, pair.right.index);
      maxIdx = Math.max(maxIdx, pair.right.index);
    }
  }
  return maxIdx >= minIdx ? { startIndex: minIdx, endIndex: maxIdx } : null;
}

/** Finds the first split-diff row index corresponding to an annotation, or -1 if absent. */
export function findSplitRowIndexForAnnotation(splitRows, annotation) {
  if (!Array.isArray(splitRows) || !splitRows.length || !annotation?.target) return -1;
  if (annotation.target.kind !== "diff-line") return -1;
  if (annotation.target.side === "file") return 0;
  const file = annotation.target.file;
  return splitRows.findIndex(
    (sr) =>
      sr.kind === "pair" &&
      ((sr.left && annotationsForRow([annotation], file, sr.left).length > 0) ||
        (sr.right && annotationsForRow([annotation], file, sr.right).length > 0))
  );
}

/** Returns sorted row indices carrying at least one line annotation in unified or split mode. */
export function collectAnnotatedRowIndices(rows, annotations, file, mode = "unified") {
  if (!Array.isArray(rows) || !rows.length || !Array.isArray(annotations) || !file) return [];
  const fileAnns = annotations.filter(
    (ann) => ann?.target?.kind === "diff-line" && ann.target.file === file && ann.target.side !== "file"
  );
  if (!fileAnns.length) return [];

  const indices = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (mode === "split") {
      if (
        row?.kind === "pair" &&
        ((row.left && annotationsForRow(fileAnns, file, row.left).length > 0) ||
          (row.right && annotationsForRow(fileAnns, file, row.right).length > 0))
      ) {
        indices.push(i);
      }
    } else if (row?.annotatable && annotationsForRow(fileAnns, file, row).length > 0) {
      indices.push(i);
    }
  }
  return indices;
}
