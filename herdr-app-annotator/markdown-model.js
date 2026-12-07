/**
 * Original Markdown block parser and UTF-16 source-position mapper.
 * Pure ESM with zero Herdr/GPUI runtime dependencies.
 *
 * Invariant: for every parsed block,
 *   doc.source.slice(block.startOffset, block.endOffset) === block.raw
 */

const ESCAPED_CHAR_RE = /\\([\\`*_{}[\]()#+\-.!|>~])/g;

/**
 * Safely slices a string without splitting UTF-16 surrogate pairs.
 */
export function safeSlice(str, start = 0, end = str.length) {
  const text = String(str ?? "");
  let s = Math.max(0, Math.min(text.length, Math.trunc(start)));
  let e = Math.max(s, Math.min(text.length, Math.trunc(end)));
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s);
    if (code >= 0xdc00 && code <= 0xdfff) {
      const prev = text.charCodeAt(s - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) s -= 1;
    }
  }
  if (e > s && e < text.length) {
    const code = text.charCodeAt(e);
    if (code >= 0xdc00 && code <= 0xdfff) {
      const prev = text.charCodeAt(e - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) e += 1;
    }
  }
  return text.slice(s, e);
}

/**
 * Truncates text to maxLen UTF-16 code units without breaking surrogate pairs.
 */
export function truncateText(str, maxLen = 80, ellipsis = "…") {
  const text = String(str ?? "");
  if (text.length <= maxLen) return text;
  if (maxLen <= 0) return "";
  if (maxLen <= ellipsis.length) return safeSlice(ellipsis, 0, maxLen);
  let cut = maxLen - ellipsis.length;
  if (cut > 0 && cut < text.length) {
    const prev = text.charCodeAt(cut - 1);
    const next = text.charCodeAt(cut);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      cut -= 1;
    }
  }
  return text.slice(0, cut) + ellipsis;
}

/**
 * Builds a UTF-16 line offset index supporting both LF (\n) and CRLF (\r\n).
 */
export function buildLineIndex(source) {
  const text = String(source ?? "");
  const lineStarts = [0];
  const lineEnds = [];

  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13 /* \r */) {
      lineEnds.push(i);
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10 /* \n */) {
        i += 1;
      }
      lineStarts.push(i + 1);
    } else if (ch === 10 /* \n */) {
      lineEnds.push(i);
      lineStarts.push(i + 1);
    }
  }
  lineEnds.push(text.length);

  return {
    lineStarts,
    lineEnds,
    lineCount: lineStarts.length,
    length: text.length,
  };
}

function findLineIdxForOffset(lineStarts, offset) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(0, hi);
}

/**
 * Maps a UTF-16 offset into 1-based { line, column }.
 */
export function offsetToPosition(lineIndex, offset) {
  const clamped = Math.max(0, Math.min(lineIndex.length, Math.trunc(offset)));
  const idx = findLineIdxForOffset(lineIndex.lineStarts, clamped);
  const lineEnd = lineIndex.lineEnds[idx];
  const effective = Math.min(clamped, lineEnd);
  return {
    line: idx + 1,
    column: effective - lineIndex.lineStarts[idx] + 1,
  };
}

/** Exact source ranges of a GFM table's header and data rows, excluding its separator. */
export function tableRowRanges(doc, block) {
  if (!doc?.lineIndex || block?.kind !== 'table') return [];
  return [block.startLine, ...block.rows.map((_, i) => block.startLine + 2 + i)].map(lineNumber => {
    const index = lineNumber - 1;
    return { lineNumber, startOffset: doc.lineIndex.lineStarts[index], endOffset: doc.lineIndex.lineEnds[index] };
  }).filter(row => Number.isInteger(row.startOffset) && Number.isInteger(row.endOffset));
}

/**
 * Maps 1-based { line, column } back into a clamped UTF-16 offset.
 */
export function positionToOffset(lineIndex, line, column = 1) {
  const lineNum = Math.max(1, Math.min(lineIndex.lineCount, Math.trunc(line)));
  const idx = lineNum - 1;
  const start = lineIndex.lineStarts[idx];
  const end = lineIndex.lineEnds[idx];
  const maxCol = end - start + 1;
  const col = Math.max(1, Math.min(maxCol, Math.trunc(column)));
  return start + (col - 1);
}

/**
 * Maps a UTF-16 range [startOffset, endOffset) into 1-based line/column spans.
 */
export function rangeToLines(lineIndex, startOffset, endOffset) {
  const s = Math.max(0, Math.min(lineIndex.length, Math.trunc(startOffset)));
  const e = Math.max(s, Math.min(lineIndex.length, Math.trunc(endOffset)));
  const startPos = offsetToPosition(lineIndex, s);

  if (e === s) {
    return {
      startLine: startPos.line,
      startColumn: startPos.column,
      endLine: startPos.line,
      endColumn: startPos.column,
    };
  }

  const effIdx = findLineIdxForOffset(lineIndex.lineStarts, e - 1);
  const lineEnd = lineIndex.lineEnds[effIdx];
  const clampedEnd = Math.min(e, lineEnd);

  return {
    startLine: startPos.line,
    startColumn: startPos.column,
    endLine: effIdx + 1,
    endColumn: clampedEnd - lineIndex.lineStarts[effIdx] + 1,
  };
}

/**
 * Extracts prefix, exact slice, and suffix context around [startOffset, endOffset).
 */
export function extractContextSnippet(source, startOffset, endOffset, radius = 32) {
  const text = String(source ?? "");
  const s = Math.max(0, Math.min(text.length, Math.trunc(startOffset)));
  const e = Math.max(s, Math.min(text.length, Math.trunc(endOffset)));
  const prefix = safeSlice(text, Math.max(0, s - radius), s);
  const exact = text.slice(s, e);
  const suffix = safeSlice(text, e, Math.min(text.length, e + radius));
  return { prefix, exact, suffix };
}

/**
 * Finds all UTF-16 start indices of `needle` inside `haystack`.
 */
export function findAllOccurrences(haystack, needle) {
  const src = String(haystack ?? "");
  const query = String(needle ?? "");
  if (!query) return [];
  const hits = [];
  let idx = src.indexOf(query);
  while (idx !== -1) {
    hits.push(idx);
    idx = src.indexOf(query, idx + 1);
  }
  return hits;
}

/**
 * Builds a character-level mapping from stripped plain text back to UTF-16
 * offsets inside Markdown source `raw`, so plain selections from TextView
 * map accurately even across inline formatting and block prefixes.
 */
export function buildPlainTextOffsetMap(raw) {
  const text = String(raw ?? "");
  const chars = [];
  const starts = [];
  const ends = [];

  const pushChar = (ch, s, e) => {
    chars.push(ch);
    starts.push(s);
    ends.push(e);
  };

  let i = 0;
  let atLineStart = true;
  const openTwo = new Set();
  const openOne = new Set();

  const findClosing = (token, fromIdx) => {
    const lineEnd = text.indexOf("\n", fromIdx);
    const limit = lineEnd === -1 ? text.length : lineEnd;
    const found = text.indexOf(token, fromIdx);
    return found !== -1 && found < limit ? found : -1;
  };

  while (i < text.length) {
    if (atLineStart) {
      atLineStart = false;
      openTwo.clear();
      openOne.clear();
      const lineEndIdx = text.indexOf("\n", i);
      const lineSlice = text.slice(i, lineEndIdx === -1 ? text.length : lineEndIdx);

      const hMatch = lineSlice.match(/^ {0,3}#{1,6}[ \t]+/);
      if (hMatch) {
        i += hMatch[0].length;
        continue;
      }
      const bqMatch = lineSlice.match(/^ {0,3}> ?/);
      if (bqMatch) {
        i += bqMatch[0].length;
        continue;
      }
      const lMatch = lineSlice.match(/^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/);
      if (lMatch) {
        i += lMatch[0].length;
        continue;
      }
    }

    const ch = text[i];

    if (ch === "\r" && text[i + 1] === "\n") {
      pushChar("\n", i, i + 2);
      i += 2;
      atLineStart = true;
      continue;
    }
    if (ch === "\n") {
      pushChar("\n", i, i + 1);
      i += 1;
      atLineStart = true;
      continue;
    }

    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|>~]/.test(text[i + 1])) {
      pushChar(text[i + 1], i + 1, i + 2);
      i += 2;
      continue;
    }

    if (ch === "`") {
      let tickCount = 1;
      while (text[i + tickCount] === "`") tickCount += 1;
      const closeFence = "`".repeat(tickCount);
      const closeIdx = findClosing(closeFence, i + tickCount);
      if (closeIdx !== -1) {
        for (let k = i + tickCount; k < closeIdx; k++) {
          pushChar(text[k], k, k + 1);
        }
        i = closeIdx + tickCount;
        continue;
      }
    }

    if ((ch === "!" && text[i + 1] === "[") || ch === "[") {
      const labelStart = ch === "!" ? i + 2 : i + 1;
      const closeBracket = findClosing("]", labelStart);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findClosing(")", closeBracket + 2);
        if (closeParen !== -1) {
          const inner = text.slice(labelStart, closeBracket);
          const innerMap = buildPlainTextOffsetMap(inner);
          for (let m = 0; m < innerMap.plain.length; m++) {
            pushChar(
              innerMap.plain[m],
              labelStart + innerMap.starts[m],
              labelStart + innerMap.ends[m]
            );
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    const two = text.slice(i, i + 2);
    if (two === "**" || two === "__" || two === "~~") {
      if (openTwo.has(two)) {
        openTwo.delete(two);
        i += 2;
        continue;
      }
      if (findClosing(two, i + 2) !== -1) {
        openTwo.add(two);
        i += 2;
        continue;
      }
    }

    if ((ch === "*" || ch === "_") && text[i + 1] !== ch) {
      if (openOne.has(ch)) {
        openOne.delete(ch);
        i += 1;
        continue;
      }
      const prev = i > 0 ? text[i - 1] : "";
      const next = text[i + 1] ?? "";
      const snakeMiddle = ch === "_" && /[a-zA-Z0-9]/.test(prev) && /[a-zA-Z0-9]/.test(next);
      if (!snakeMiddle && next && !/\s/.test(next) && findClosing(ch, i + 1) !== -1) {
        openOne.add(ch);
        i += 1;
        continue;
      }
    }

    pushChar(ch, i, i + 1);
    i += 1;
  }

  return {
    plain: chars.join(""),
    starts,
    ends,
  };
}

/**
 * Maps a [plainStart, plainEnd) slice on `map.plain` back to UTF-16 source
 * offsets { start, end }.
 */
export function mapPlainRangeToSource(map, plainStart, plainEnd) {
  if (!map || !map.starts?.length) return null;
  const s = Math.max(0, Math.min(map.plain.length, Math.trunc(plainStart)));
  const e = Math.max(s, Math.min(map.plain.length, Math.trunc(plainEnd)));
  if (e <= s) return null;
  return {
    start: map.starts[s],
    end: map.ends[e - 1],
  };
}

/**
 * Strips common inline Markdown markers into readable plain text.
 */
export function stripInlineMarkdown(text) {
  let out = String(text ?? "");
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  out = out.replace(/`([^`]*)`/g, "$1");
  out = out.replace(/(\*\*|__)(.*?)\1/g, "$2");
  out = out.replace(/(\*|_)(.*?)\1/g, "$2");
  out = out.replace(/~~(.*?)~~/g, "$1");
  out = out.replace(ESCAPED_CHAR_RE, "$1");
  return out;
}

function makeSlug(title, usedSlugs) {
  const base = title
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "section";
  const count = usedSlugs.get(base) ?? 0;
  usedSlugs.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const THEMATIC_BREAK_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const BLOCKQUOTE_RE = /^ {0,3}> ?(.*)$/;
const LIST_ITEM_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\][ \t]+(.*)$/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const TABLE_SEP_SINGLE_RE = /^ {0,3}\|[ \t]*:?-{3,}:?[ \t]*\|[ \t]*$/;
const TABLE_SEP_MULTI_RE = /^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)+\|?[ \t]*$/;

function parseAtxTitle(rawContent) {
  if (!rawContent) return "";
  let s = rawContent.trim();
  if (/^#+$/.test(s)) return "";
  const trailing = s.match(/^(.*?)[ \t]+#+$/);
  if (trailing) s = trailing[1].trim();
  return stripInlineMarkdown(s).trim();
}

function splitTableCells(line) {
  const trimmed = line.trim();
  let inner = trimmed;
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|") && !inner.endsWith("\\|")) inner = inner.slice(0, -1);
  const cells = [];
  let current = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length && inner[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (inner[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += inner[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line) {
  if (!TABLE_SEP_MULTI_RE.test(line) && !TABLE_SEP_SINGLE_RE.test(line)) {
    return null;
  }
  const cells = splitTableCells(line);
  if (!cells.length) return null;
  const alignments = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    alignments.push(left && right ? "center" : right ? "right" : left ? "left" : "none");
  }
  return alignments;
}

function isBlank(line) {
  return /^[ \t]*$/.test(line);
}

function startsBlockInterrupt(line, nextLine) {
  if (isBlank(line)) return true;
  const fence = line.match(FENCE_OPEN_RE);
  if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) return true;
  if (ATX_HEADING_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (THEMATIC_BREAK_RE.test(line)) return true;
  if (LIST_ITEM_RE.test(line)) return true;
  if (line.includes("|") && nextLine !== null && parseTableSeparator(nextLine) !== null) return true;
  return false;
}

/**
 * Parses Markdown into structured blocks with exact UTF-16 source ranges and
 * 1-based line numbers.
 */
export function parseMarkdownDocument(source, meta = {}) {
  const text = String(source ?? "");
  const lineIndex = buildLineIndex(text);
  const { lineStarts, lineEnds, lineCount } = lineIndex;

  const lineAt = (idx) => text.slice(lineStarts[idx], lineEnds[idx]);

  let effectiveLineCount = lineCount;
  if (
    effectiveLineCount > 1 &&
    lineStarts[effectiveLineCount - 1] === lineEnds[effectiveLineCount - 1] &&
    (text.endsWith("\n") || text.endsWith("\r"))
  ) {
    effectiveLineCount -= 1;
  }

  const blocks = [];
  const headings = [];
  const headingStack = [];
  const usedSlugs = new Map();

  const pushHeading = (level, title, block) => {
    while (headingStack.length && headingStack[headingStack.length - 1].level >= level) {
      headingStack.pop();
    }
    const slug = makeSlug(title, usedSlugs);
    const entry = {
      id: block.id,
      blockIndex: block.index,
      level,
      title,
      slug,
      startLine: block.startLine,
      endLine: block.endLine,
      startOffset: block.startOffset,
      endOffset: block.endOffset,
    };
    headingStack.push(entry);
    headings.push(entry);
    block.level = level;
    block.title = title;
    block.slug = slug;
    block.headingPath = headingStack.map((h) => h.title);
  };

  const makeBlock = (kind, startIdx, endIdx, extra = {}) => {
    const startOffset = lineStarts[startIdx];
    const endOffset = lineEnds[endIdx];
    const block = {
      id: `blk-${blocks.length + 1}`,
      index: blocks.length,
      kind,
      startOffset,
      endOffset,
      startLine: startIdx + 1,
      endLine: endIdx + 1,
      headingPath: headingStack.map((h) => h.title),
      raw: text.slice(startOffset, endOffset),
      text: "",
      ...extra,
    };
    blocks.push(block);
    return block;
  };

  let i = 0;
  while (i < effectiveLineCount) {
    const line = lineAt(i);
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    // 1. Fenced code block
    const fenceMatch = line.match(FENCE_OPEN_RE);
    if (fenceMatch && !(fenceMatch[1][0] === "`" && fenceMatch[2].includes("`"))) {
      const fence = fenceMatch[1];
      const fenceChar = fence[0];
      const info = fenceMatch[2].trim();
      const language = info ? info.split(/\s+/)[0] : "";
      let j = i + 1;
      let closed = false;
      while (j < effectiveLineCount) {
        const candidate = lineAt(j);
        const closeMatch = candidate.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fence.length) {
          closed = true;
          break;
        }
        j += 1;
      }
      const endIdx = closed ? j : effectiveLineCount - 1;
      const innerEndIdx = closed ? j : effectiveLineCount;
      const lines = [];
      for (let k = i + 1; k < innerEndIdx; k++) {
        lines.push({
          lineNumber: k + 1,
          text: lineAt(k),
          startOffset: lineStarts[k],
          endOffset: lineEnds[k],
        });
      }
      const code = lines.map((l) => l.text).join("\n");
      makeBlock("code_block", i, endIdx, {
        fence,
        info,
        language,
        closed,
        code,
        lines,
        text: code,
      });
      i = closed ? j + 1 : effectiveLineCount;
      continue;
    }

    // 2. ATX Heading
    const atxMatch = line.match(ATX_HEADING_RE);
    if (atxMatch) {
      const level = atxMatch[1].length;
      const title = parseAtxTitle(atxMatch[2] ?? "");
      const block = makeBlock("heading", i, i, { setext: false, text: title });
      pushHeading(level, title, block);
      i += 1;
      continue;
    }

    // 3. Thematic break
    if (THEMATIC_BREAK_RE.test(line)) {
      makeBlock("thematic_break", i, i, { text: "---" });
      i += 1;
      continue;
    }

    // 4. Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      let j = i;
      const innerLines = [];
      while (j < effectiveLineCount) {
        const cur = lineAt(j);
        const m = cur.match(BLOCKQUOTE_RE);
        if (!m) break;
        innerLines.push(m[1]);
        j += 1;
      }
      const plain = stripInlineMarkdown(innerLines.join("\n")).trim();
      makeBlock("blockquote", i, j - 1, { text: plain });
      i = j;
      continue;
    }

    // 5. GFM Table
    if (i + 1 < effectiveLineCount && line.includes("|")) {
      const alignments = parseTableSeparator(lineAt(i + 1));
      const headers = splitTableCells(line).map((c) => stripInlineMarkdown(c));
      if (alignments && alignments.length === headers.length) {
        let j = i + 2;
        const rows = [];
        while (j < effectiveLineCount) {
          const cur = lineAt(j);
          const next = j + 1 < effectiveLineCount ? lineAt(j + 1) : null;
          if (isBlank(cur)) break;
          if (
            ATX_HEADING_RE.test(cur) ||
            BLOCKQUOTE_RE.test(cur) ||
            THEMATIC_BREAK_RE.test(cur) ||
            FENCE_OPEN_RE.test(cur) ||
            (LIST_ITEM_RE.test(cur) && !cur.includes("|"))
          ) {
            break;
          }
          if (!cur.includes("|")) break;
          const rowCells = splitTableCells(cur).map((c) => stripInlineMarkdown(c));
          while (rowCells.length < headers.length) rowCells.push("");
          rows.push(rowCells.slice(0, headers.length));
          if (next === null) {
            j += 1;
            break;
          }
          j += 1;
        }
        const summary = [headers.join(" | "), ...rows.map((r) => r.join(" | "))].join("\n");
        makeBlock("table", i, j - 1, {
          headers,
          alignments,
          rows,
          text: summary,
        });
        i = j;
        continue;
      }
    }

    // 6. List (bullet / ordered / task)
    const firstItem = line.match(LIST_ITEM_RE);
    if (firstItem) {
      const items = [];
      const ordered = /\d/.test(firstItem[2]);
      let j = i;

      while (j < effectiveLineCount) {
        const cur = lineAt(j);
        const m = cur.match(LIST_ITEM_RE);
        if (!m) break;

        const itemStartIdx = j;
        const indent = m[1].length;
        const marker = m[2];
        const itemOrdered = /\d/.test(marker);
        if (items.length > 0 && indent === 0 && itemOrdered !== ordered) break;

        let bodyLines = [m[3]];
        let checked = null;
        const taskMatch = m[3].match(TASK_PREFIX_RE);
        if (taskMatch) {
          checked = taskMatch[1].toLowerCase() === "x";
          bodyLines[0] = taskMatch[2];
        }

        let k = j + 1;
        let lastContentIdx = j;
        while (k < effectiveLineCount) {
          const cont = lineAt(k);
          if (isBlank(cont)) {
            if (k + 1 < effectiveLineCount) {
              const afterBlank = lineAt(k + 1);
              const nextMatch = afterBlank.match(LIST_ITEM_RE);
              if (nextMatch) {
                const nextOrdered = /\d/.test(nextMatch[2]);
                if (nextMatch[1].length === 0 && nextOrdered !== ordered) {
                  break;
                }
                k += 1;
                break;
              }
              if (/^[ \t]{2,}\S/.test(afterBlank)) {
                bodyLines.push("");
                k += 1;
                continue;
              }
            }
            break;
          }
          if (LIST_ITEM_RE.test(cont)) break;
          const next = k + 1 < effectiveLineCount ? lineAt(k + 1) : null;
          if (startsBlockInterrupt(cont, next)) break;
          if (/^[ \t]+\S/.test(cont) || !isBlank(cont)) {
            bodyLines.push(cont.trim());
            lastContentIdx = k;
            k += 1;
          } else {
            break;
          }
        }

        const itemStartOffset = lineStarts[itemStartIdx];
        const itemEndOffset = lineEnds[lastContentIdx];
        const itemRaw = text.slice(itemStartOffset, itemEndOffset);
        const itemText = stripInlineMarkdown(bodyLines.filter((l, idx) => l !== "" || idx > 0).join("\n")).trim();

        items.push({
          id: `item-${blocks.length + 1}-${items.length + 1}`,
          index: items.length,
          startOffset: itemStartOffset,
          endOffset: itemEndOffset,
          startLine: itemStartIdx + 1,
          endLine: lastContentIdx + 1,
          indent,
          marker,
          ordered: itemOrdered,
          checked,
          raw: itemRaw,
          text: itemText,
        });

        if (k < effectiveLineCount && isBlank(lineAt(k))) {
          j = lastContentIdx + 1;
          break;
        }
        j = k;
        if (j < effectiveLineCount && !LIST_ITEM_RE.test(lineAt(j))) {
          break;
        }
      }

      const endIdx = items[items.length - 1].endLine - 1;
      const summary = items.map((it) => {
        const prefix = it.checked === true ? "[x] " : it.checked === false ? "[ ] " : "";
        return `${prefix}${it.text}`;
      }).join("\n");
      makeBlock("list", i, endIdx, {
        ordered,
        items,
        text: summary,
      });
      i = endIdx + 1;
      continue;
    }

    // 7. Paragraph or Setext Heading
    let j = i;
    let setextLevel = 0;
    const paraLines = [];
    while (j < effectiveLineCount) {
      const cur = lineAt(j);
      if (j > i) {
        const setext = cur.match(SETEXT_RE);
        if (setext) {
          setextLevel = setext[1][0] === "=" ? 1 : 2;
          j += 1;
          break;
        }
        const next = j + 1 < effectiveLineCount ? lineAt(j + 1) : null;
        if (startsBlockInterrupt(cur, next)) break;
      }
      paraLines.push(cur);
      j += 1;
    }

    if (setextLevel > 0) {
      const title = stripInlineMarkdown(paraLines.join(" ")).trim();
      const block = makeBlock("heading", i, j - 1, { setext: true, text: title });
      pushHeading(setextLevel, title, block);
    } else {
      const plain = stripInlineMarkdown(paraLines.join("\n")).trim();
      makeBlock("paragraph", i, j - 1, { text: plain });
    }
    i = j;
  }

  return {
    source: text,
    lineIndex,
    blocks,
    headings,
    meta: { ...meta },
  };
}

/**
 * Finds the block overlapping the given UTF-16 offset, or the nearest block if
 * offset lands in blank lines between blocks.
 */
export function findBlockAtOffset(doc, offset) {
  const blocks = doc?.blocks ?? [];
  if (!blocks.length) return null;
  const target = Math.max(0, Math.trunc(offset));

  for (const b of blocks) {
    if (target >= b.startOffset && target <= b.endOffset) {
      return b;
    }
  }
  for (const b of blocks) {
    if (b.startOffset >= target) return b;
  }
  return blocks[blocks.length - 1];
}

/**
 * Finds all blocks intersecting [startOffset, endOffset).
 */
export function findBlocksInRange(doc, startOffset, endOffset) {
  const blocks = doc?.blocks ?? [];
  const s = Math.min(startOffset, endOffset);
  const e = Math.max(startOffset, endOffset);
  return blocks.filter((b) => {
    if (s === e) return s >= b.startOffset && s <= b.endOffset;
    return b.startOffset < e && b.endOffset > s;
  });
}

/**
 * Finds the block covering 1-based line number, or the nearest block.
 */
export function findBlockAtLine(doc, line) {
  const blocks = doc?.blocks ?? [];
  if (!blocks.length) return null;
  const target = Math.max(1, Math.trunc(line));
  for (const b of blocks) {
    if (target >= b.startLine && target <= b.endLine) return b;
  }
  for (const b of blocks) {
    if (b.startLine >= target) return b;
  }
  return blocks[blocks.length - 1];
}

/**
 * Clips a full-document UTF-16 range [startOffset, endOffset) into local
 * offsets inside block.raw, or returns null when there is no overlap.
 */
export function clipRangeToBlock(block, startOffset, endOffset) {
  if (!block) return null;
  const s = Math.max(block.startOffset, Math.min(startOffset, endOffset));
  const e = Math.min(block.endOffset, Math.max(startOffset, endOffset));
  if (e <= s) return null;
  return {
    start: s - block.startOffset,
    end: e - block.startOffset,
  };
}
