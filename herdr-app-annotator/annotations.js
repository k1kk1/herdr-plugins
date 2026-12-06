/**
 * Unified annotation schema (`SCHEMA_VERSION = 2`) supporting Git code diffs
 * (`diff-line`, `file-line`) and rich Markdown documents (`markdown-range`) in one
 * shared annotation array per review workspace.
 * Pure ESM with zero Herdr/GPUI/Node runtime dependencies.
 */

import {
  buildPlainTextOffsetMap,
  clipRangeToBlock,
  extractContextSnippet,
  findAllOccurrences,
  findBlockAtOffset,
  mapPlainRangeToSource,
  rangeToLines,
  stripInlineMarkdown,
} from "./markdown-model.js";
import { relativeRepoPath } from "./workspace-state.js";

export const SCHEMA_VERSION = 2;

export const ANNOTATION_CATEGORIES = ["suggestion", "issue", "question", "comment"];

export const CATEGORIES = {
  suggestion: { id: "suggestion", label: "修正提案", short: "提案", badge: "SUGGEST", colorKey: "ansi2" },
  issue: { id: "issue", label: "問題", short: "問題", badge: "ISSUE", colorKey: "ansi1" },
  question: { id: "question", label: "質問", short: "質問", badge: "QUESTION", colorKey: "ansi4" },
  comment: { id: "comment", label: "コメント", short: "注釈", badge: "COMMENT", colorKey: "accent" },
};

export const KIND_META = CATEGORIES;

export const VALID_TARGET_KINDS = ["diff-line", "markdown-range", "file-line"];
const DIFF_SIDES = new Set(["new", "old", "context", "file"]);

let idSequence = 0;

/** Normalizes category aliases (mapping legacy "note" to "comment"). */
export function normalizeCategory(raw, { strict = false } = {}) {
  if (raw === undefined || raw === null) return "comment";
  if (raw === "note") return "comment";
  if (ANNOTATION_CATEGORIES.includes(raw)) return raw;
  if (strict) {
    throw new Error(`未知のカテゴリです: ${String(raw)}`);
  }
  return "comment";
}

/** Normalizes a file path to repo-relative when it lies inside repoRoot. */
export function canonicalizeTargetFile(filePath, repoRoot = "") {
  if (!filePath || typeof filePath !== "string") return "";
  const rel = relativeRepoPath(repoRoot, filePath);
  return rel !== null && rel !== "" ? rel : filePath;
}

/**
 * Normalizes a #rgb / #rrggbb / #rrggbbaa hex color and applies alphaHex (00..ff).
 */
export function withAlpha(hex, alphaHex = "33") {
  const raw = typeof hex === "string" ? hex.trim() : "";
  let base = "#888888";
  if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(raw)) {
    base = raw.slice(0, 7);
  } else if (/^#[0-9a-fA-F]{3}([0-9a-fA-F])?$/.test(raw)) {
    base = `#${raw[1]}${raw[1]}${raw[2]}${raw[2]}${raw[3]}${raw[3]}`;
  }
  const alpha = /^[0-9a-fA-F]{2}$/.test(alphaHex) ? alphaHex : "33";
  return `${base}${alpha}`;
}

function clampRange(source, startOffset, endOffset) {
  const len = source.length;
  const a = Math.max(0, Math.min(len, Math.trunc(Number(startOffset) || 0)));
  const b = Math.max(0, Math.min(len, Math.trunc(Number(endOffset) || 0)));
  return a <= b ? [a, b] : [b, a];
}

function normalizeAnchorShape(rawAnchor, fallbackQuote = "") {
  if (!rawAnchor || typeof rawAnchor !== "object" || Array.isArray(rawAnchor)) {
    throw new Error("Markdown anchor が不正です");
  }
  const startOffset = Number(rawAnchor.startOffset);
  const endOffset = Number(rawAnchor.endOffset);
  if (!Number.isInteger(startOffset) || startOffset < 0 || !Number.isInteger(endOffset) || endOffset < startOffset) {
    throw new Error("Markdown オフセット範囲が不正です");
  }
  const quote = typeof rawAnchor.quote === "string" ? rawAnchor.quote : String(fallbackQuote ?? "");
  const rawExcerpt = typeof rawAnchor.rawExcerpt === "string" ? rawAnchor.rawExcerpt : quote;
  if (!quote.trim() && !rawExcerpt.trim()) {
    throw new Error("Markdown 引用テキストが必要です");
  }
  const startLine = Number.isInteger(rawAnchor.startLine) && rawAnchor.startLine >= 1 ? rawAnchor.startLine : 1;
  const endLine =
    Number.isInteger(rawAnchor.endLine) && rawAnchor.endLine >= startLine
      ? rawAnchor.endLine
      : startLine;

  return {
    mode: typeof rawAnchor.mode === "string" ? rawAnchor.mode : "range",
    startOffset,
    endOffset,
    startLine,
    startColumn: Number.isInteger(rawAnchor.startColumn) && rawAnchor.startColumn >= 1 ? rawAnchor.startColumn : 1,
    endLine,
    endColumn: Number.isInteger(rawAnchor.endColumn) && rawAnchor.endColumn >= 1 ? rawAnchor.endColumn : 1,
    blockId: typeof rawAnchor.blockId === "string" ? rawAnchor.blockId : null,
    blockKind: typeof rawAnchor.blockKind === "string" ? rawAnchor.blockKind : "unknown",
    blockType: typeof rawAnchor.blockType === "string" ? rawAnchor.blockType : (typeof rawAnchor.blockKind === "string" ? rawAnchor.blockKind : "unknown"),
    blockIndex: Number.isInteger(rawAnchor.blockIndex) ? rawAnchor.blockIndex : null,
    headingPath: Array.isArray(rawAnchor.headingPath) ? rawAnchor.headingPath.map(String) : [],
    quote: quote || rawExcerpt,
    rawExcerpt,
    rawSnippet: typeof rawAnchor.rawSnippet === "string" ? rawAnchor.rawSnippet : rawExcerpt,
    prefix: typeof rawAnchor.prefix === "string" ? rawAnchor.prefix : "",
    suffix: typeof rawAnchor.suffix === "string" ? rawAnchor.suffix : "",
    codeLine: Number.isInteger(rawAnchor.codeLine) ? rawAnchor.codeLine : (rawAnchor.mode === "code_line" ? startLine : null),
    occurrenceIndex: Number.isInteger(rawAnchor.occurrenceIndex) ? rawAnchor.occurrenceIndex : 0,
    occurrenceCount: Number.isInteger(rawAnchor.occurrenceCount) ? rawAnchor.occurrenceCount : 1,
    mappingQuality: typeof rawAnchor.mappingQuality === "string" ? rawAnchor.mappingQuality : "exact_range",
    confidence: typeof rawAnchor.confidence === "string" ? rawAnchor.confidence : "high",
    drift: typeof rawAnchor.drift === "string" ? rawAnchor.drift : "exact",
  };
}

/**
 * Validates and normalizes any target (`diff-line` | `file-line` | `markdown-range`).
 * Supports legacy v1 `markdown-range` shapes as well as rich anchored v2 shapes.
 */
export function validateTarget(target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    throw new Error("注釈対象が不正です");
  }
  const { kind, file } = target;
  if (!VALID_TARGET_KINDS.includes(kind)) {
    throw new Error(`未対応の注釈対象種別です: ${String(kind)}`);
  }
  if (typeof file !== "string" || !file.trim()) {
    throw new Error("対象ファイルパスが必要です");
  }

  if (kind === "diff-line") {
    if (!DIFF_SIDES.has(target.side)) {
      throw new Error(`不正な diff side です: ${String(target.side)}`);
    }
    const startLine = target.startLine ?? target.newStart ?? target.oldStart ?? null;
    const endLine = target.endLine ?? target.newEnd ?? target.oldEnd ?? startLine;
    if (target.side !== "file") {
      if (
        !Number.isInteger(startLine) ||
        startLine < 1 ||
        !Number.isInteger(endLine) ||
        endLine < startLine
      ) {
        throw new Error("行範囲が不正です");
      }
    }
    const oldStartLine = Number.isInteger(target.oldStartLine)
      ? target.oldStartLine
      : Number.isInteger(target.oldStart)
        ? target.oldStart
        : null;
    const oldEndLine = Number.isInteger(target.oldEndLine)
      ? target.oldEndLine
      : Number.isInteger(target.oldEnd)
        ? target.oldEnd
        : null;
    return {
      kind: "diff-line",
      file,
      scope: typeof target.scope === "string" ? target.scope : "head",
      side: target.side,
      startLine: target.side === "file" ? null : startLine,
      endLine: target.side === "file" ? null : endLine,
      oldStartLine,
      oldEndLine,
      hunkHeader: typeof target.hunkHeader === "string" ? target.hunkHeader : null,
      snippet: Array.isArray(target.snippet) ? target.snippet.map(String) : [],
    };
  }

  if (kind === "markdown-range") {
    const rawAnchor = target.anchor
      ? target.anchor
      : {
          mode: "range",
          startOffset: target.startOffset,
          endOffset: target.endOffset,
          startLine: target.startLine ?? 1,
          endLine: target.endLine ?? target.startLine ?? 1,
          headingPath: target.heading ? [target.heading] : [],
          quote: target.quote,
          rawExcerpt: target.quote,
        };
    return {
      kind: "markdown-range",
      file,
      anchor: normalizeAnchorShape(rawAnchor, target.quote ?? ""),
    };
  }

  if (
    !Number.isInteger(target.startLine) ||
    target.startLine < 1 ||
    !Number.isInteger(target.endLine) ||
    target.endLine < target.startLine
  ) {
    throw new Error("ファイル行範囲が不正です");
  }
  return {
    kind: "file-line",
    file,
    startLine: target.startLine,
    endLine: target.endLine,
    snippet: Array.isArray(target.snippet) ? target.snippet.map(String) : [],
  };
}

function buildAnchorObject(doc, start, end, options = {}) {
  const mode = options.mode ?? "range";
  const span = rangeToLines(doc.lineIndex, start, end);
  const block =
    options.block ??
    (options.blockId
      ? (doc.blocks ?? []).find((b) => b.id === options.blockId) ?? findBlockAtOffset(doc, start)
      : findBlockAtOffset(doc, start));
  const rawExcerpt = doc.source.slice(start, end);
  const selected = typeof options.selectedText === "string" ? options.selectedText.trim() : "";
  const stripped = stripInlineMarkdown(rawExcerpt).trim();
  const quote = selected || stripped || rawExcerpt.trim() || options.fallbackQuote || "";
  const { prefix, suffix } = extractContextSnippet(doc.source, start, end, 64);
  const occurrences = rawExcerpt ? findAllOccurrences(doc.source, rawExcerpt) : [];
  const occurrenceIndex = occurrences.indexOf(start);

  return {
    mode,
    startOffset: start,
    endOffset: end,
    startLine: span.startLine,
    startColumn: span.startColumn,
    endLine: span.endLine,
    endColumn: span.endColumn,
    blockId: block?.id ?? null,
    blockIndex: block?.index ?? null,
    blockKind: block?.kind ?? "unknown",
    blockType: block?.kind ?? "unknown",
    headingPath: block?.headingPath ? [...block.headingPath] : [],
    quote,
    rawExcerpt,
    rawSnippet: rawExcerpt,
    prefix,
    suffix,
    codeLine: mode === "code_line" ? span.startLine : null,
    occurrenceIndex,
    occurrenceCount: occurrences.length,
    mappingQuality: options.mappingQuality ?? "exact_range",
    confidence: options.confidence ?? "high",
    drift: options.drift ?? "exact",
  };
}

/**
 * Creates a Markdown range anchor from UTF-16 offsets into `doc.source`.
 */
export function createAnchorFromRange(doc, startOffset, endOffset, options = {}) {
  if (!doc || typeof doc.source !== "string") return null;
  const [start, end] = clampRange(doc.source, startOffset, endOffset);
  if (end <= start) return null;
  return buildAnchorObject(doc, start, end, { ...options, mode: options.mode ?? "range" });
}

/**
 * Creates a Markdown anchor covering an entire parsed block.
 */
export function createAnchorFromBlock(doc, block) {
  if (!doc || !block) return null;
  return createAnchorFromRange(doc, block.startOffset, block.endOffset, {
    mode: "block",
    selectedText: block.text || block.raw,
    blockId: block.id,
    block,
  });
}

/**
 * Creates an anchor for a single line inside a fenced Markdown code block.
 */
export function createAnchorFromCodeLine(doc, block, lineEntry) {
  if (!doc || !block || !lineEntry) return null;
  const [start, end] = clampRange(doc.source, lineEntry.startOffset, lineEntry.endOffset);
  if (end > start) {
    return buildAnchorObject(doc, start, end, {
      mode: "code_line",
      selectedText: lineEntry.text,
      blockId: block.id,
      block,
    });
  }
  const { prefix, suffix } = extractContextSnippet(doc.source, start, start, 64);
  return {
    mode: "code_line",
    startOffset: start,
    endOffset: start,
    startLine: lineEntry.lineNumber,
    startColumn: 1,
    endLine: lineEntry.lineNumber,
    endColumn: 1,
    blockId: block.id,
    blockIndex: block.index ?? null,
    blockKind: block.kind,
    blockType: block.kind,
    headingPath: block.headingPath ? [...block.headingPath] : [],
    quote: "(empty line)",
    rawExcerpt: "",
    rawSnippet: "",
    prefix,
    suffix,
    codeLine: lineEntry.lineNumber,
    occurrenceIndex: -1,
    occurrenceCount: 0,
    mappingQuality: "exact_range",
    confidence: "high",
    drift: "exact",
  };
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Resolves a Herdr `TextViewSelection` into one or more source-anchored candidates,
 * returning disambiguation metadata when the same phrase appears multiple times.
 */
export function resolveSelectionAnchor(doc, selection, { block = null, occurrencePick = 0 } = {}) {
  if (!doc || typeof doc.source !== "string" || !selection) return null;

  const scopeText = block ? block.raw : doc.source;
  const baseOffset = block ? block.startOffset : 0;

  if (
    selection.range &&
    typeof selection.range.start === "number" &&
    typeof selection.range.end === "number" &&
    selection.range.start !== selection.range.end
  ) {
    const rawS = Math.min(selection.range.start, selection.range.end);
    const rawE = Math.max(selection.range.start, selection.range.end);
    const s = Math.max(0, Math.min(scopeText.length, Math.trunc(rawS)));
    const e = Math.max(s, Math.min(scopeText.length, Math.trunc(rawE)));
    if (e > s) {
      const anchor = createAnchorFromRange(doc, baseOffset + s, baseOffset + e, {
        mode: "range",
        selectedText: selection.text,
        blockId: block?.id ?? null,
        block,
        mappingQuality: "exact_range",
        confidence: "high",
      });
      if (anchor) {
        return {
          anchor,
          ambiguous: false,
          candidateIndex: 0,
          candidateCount: 1,
          candidates: [anchor],
        };
      }
    }
  }

  const query = typeof selection.text === "string" ? selection.text.trim() : "";
  if (!query) return null;

  let ranges = findAllOccurrences(scopeText, query).map((idx) => ({
    start: baseOffset + idx,
    end: baseOffset + idx + query.length,
  }));

  if (!ranges.length) {
    const plainMap = buildPlainTextOffsetMap(scopeText);
    const plainHits = findAllOccurrences(plainMap.plain, query).map((idx) => ({
      start: idx,
      end: idx + query.length,
    }));

    if (!plainHits.length && /\s/.test(query)) {
      const pattern = query
        .trim()
        .split(/\s+/)
        .map(escapeRegExp)
        .join("\\s+");
      if (pattern) {
        const re = new RegExp(pattern, "g");
        let m;
        while ((m = re.exec(plainMap.plain)) !== null) {
          if (m[0].length === 0) break;
          plainHits.push({ start: m.index, end: m.index + m[0].length });
        }
      }
    }

    ranges = plainHits
      .map((h) => mapPlainRangeToSource(plainMap, h.start, h.end))
      .filter(Boolean)
      .map((mapped) => ({
        start: baseOffset + mapped.start,
        end: baseOffset + mapped.end,
      }));
  }

  if (ranges.length > 0) {
    const ambiguous = ranges.length > 1;
    const candidates = ranges
      .map((r) =>
        createAnchorFromRange(doc, r.start, r.end, {
          mode: "range",
          selectedText: query,
          blockId: block?.id ?? null,
          block,
          mappingQuality: ambiguous ? "ambiguous_text_match" : "unique_text_match",
          confidence: ambiguous ? "low" : "high",
        })
      )
      .filter(Boolean);

    if (candidates.length > 0) {
      const count = candidates.length;
      const idx = ((Math.trunc(occurrencePick) % count) + count) % count;
      return {
        anchor: candidates[idx],
        ambiguous: count > 1,
        candidateIndex: idx,
        candidateCount: count,
        candidates,
      };
    }
  }

  if (block) {
    const fallback = createAnchorFromBlock(doc, block);
    if (fallback) {
      fallback.quote = query;
      fallback.mappingQuality = "block_fallback";
      fallback.confidence = "low";
      return {
        anchor: fallback,
        ambiguous: false,
        candidateIndex: 0,
        candidateCount: 1,
        candidates: [fallback],
      };
    }
  }

  return null;
}

function parseTimestampMs(raw, fallback = 0) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * Validates and normalizes either v2 unified or legacy v1 code/markdown annotation records.
 * Returns null if invalid.
 */
export function normalizeAnnotation(item, defaultRepoRoot = "") {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  if (typeof item.id !== "string" || !item.id.trim()) return null;
  const body = typeof item.body === "string" ? item.body.trim() : "";
  if (!body) return null;

  let rawTarget = item.target;
  if (!rawTarget && item.anchor && typeof item.anchor === "object") {
    const file = canonicalizeTargetFile(item.filePath || item.file || "", defaultRepoRoot);
    rawTarget = {
      kind: "markdown-range",
      file,
      anchor: item.anchor,
    };
  }
  if (!rawTarget) return null;

  let target;
  try {
    target = validateTarget(rawTarget);
  } catch {
    return null;
  }

  const category = normalizeCategory(item.category ?? item.kind ?? "comment");
  const status = item.status === "resolved" ? "resolved" : "open";
  const createdAt = parseTimestampMs(item.createdAt, 0);
  const updatedAt = parseTimestampMs(item.updatedAt, createdAt);

  return {
    id: item.id,
    version: SCHEMA_VERSION,
    repoRoot: typeof item.repoRoot === "string" ? item.repoRoot : defaultRepoRoot,
    category,
    status,
    body,
    target,
    createdAt,
    updatedAt,
  };
}

/** Formats a concise human-readable target label for cards and review prompts. */
export function formatTargetLabel(target) {
  if (!target) return "";
  if (target.kind === "diff-line") {
    if (target.side === "file") return `${target.file} (ファイル全体)`;
    const prefix = target.side === "old" ? "old " : "";
    const range =
      target.startLine === target.endLine
        ? `L${target.startLine}`
        : `L${target.startLine}-L${target.endLine}`;
    return `${target.file}:${prefix}${range}`;
  }
  if (target.kind === "markdown-range") {
    const a = target.anchor ?? {};
    const s = a.startLine ?? 1;
    const e = a.endLine ?? s;
    const lineRange = s === e ? `L${s}` : `L${s}-L${e}`;
    const heading = a.headingPath?.length ? ` · ${a.headingPath[a.headingPath.length - 1]}` : "";
    return `${target.file}:${lineRange}${heading}`;
  }
  const range =
    target.startLine === target.endLine
      ? `L${target.startLine}`
      : `L${target.startLine}-L${target.endLine}`;
  return `${target.file}:${range}`;
}

/**
 * Creates a validated unified annotation record (`diff-line`, `file-line`, or `markdown-range`).
 */
export function createAnnotation({
  repoRoot = "",
  target,
  body,
  category,
  kind,
  status = "open",
  id,
  now = Date.now(),
}) {
  const trimmedBody = typeof body === "string" ? body.trim() : "";
  if (!trimmedBody) {
    throw new Error("注釈本文が空です");
  }
  const resolvedCategory = normalizeCategory(category ?? kind ?? "suggestion", { strict: true });
  const validStatus = status === "resolved" ? "resolved" : "open";
  const normalizedTarget = validateTarget(target);
  idSequence += 1;
  const generatedId =
    id || `ann_${now}_${idSequence}_${Math.random().toString(36).slice(2, 7)}`;

  return {
    id: generatedId,
    version: SCHEMA_VERSION,
    repoRoot: repoRoot ?? "",
    category: resolvedCategory,
    status: validStatus,
    body: trimmedBody,
    target: normalizedTarget,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Convenience constructor for Markdown-anchored annotations using parsed document + anchor.
 */
export function createMarkdownAnnotation({
  repoRoot = "",
  doc = null,
  filePath = null,
  anchor,
  body,
  category = "comment",
  kind = null,
  status = "open",
  id,
  now = Date.now(),
} = {}) {
  const rawFile = filePath ?? doc?.meta?.filePath ?? "";
  const canonical = canonicalizeTargetFile(rawFile, repoRoot);
  if (!canonical) {
    throw new Error("Markdown ファイルパスが必要です");
  }
  return createAnnotation({
    repoRoot,
    target: {
      kind: "markdown-range",
      file: canonical,
      anchor,
    },
    body,
    category: kind ?? category,
    status,
    id,
    now,
  });
}

/** Returns a new annotation array with the specified annotation updated. */
export function updateAnnotation(list, id, patch = {}, now = Date.now()) {
  return (list ?? []).map((item) => {
    if (item.id !== id) return item;
    const rawCat = patch.category !== undefined ? patch.category : patch.kind;
    const nextCategory =
      rawCat !== undefined
        ? normalizeCategory(rawCat, { strict: true })
        : item.category;
    const nextBody = patch.body !== undefined ? String(patch.body).trim() : item.body;
    if (!nextBody) {
      throw new Error("注釈本文が空です");
    }
    const nextStatus =
      patch.status === "resolved" || patch.status === "open"
        ? patch.status
        : item.status ?? "open";
    const nextTarget = patch.target !== undefined ? validateTarget(patch.target) : item.target;
    return {
      ...item,
      category: nextCategory,
      status: nextStatus,
      body: nextBody,
      target: nextTarget,
      updatedAt: now,
    };
  });
}

/** Toggles `open` <-> `resolved` on a single annotation. */
export function toggleAnnotationStatus(list, id, now = Date.now()) {
  const target = (list ?? []).find((ann) => ann.id === id);
  if (!target) return [...(list ?? [])];
  const nextStatus = target.status === "resolved" ? "open" : "resolved";
  return updateAnnotation(list, id, { status: nextStatus }, now);
}

/** Returns a new annotation array without the matching annotation ID. */
export function removeAnnotation(list, id) {
  return (list ?? []).filter((item) => item.id !== id);
}

function commonSuffixLength(a, b) {
  const limit = Math.min(a.length, b.length);
  let count = 0;
  while (count < limit && a.charCodeAt(a.length - 1 - count) === b.charCodeAt(b.length - 1 - count)) {
    count += 1;
  }
  return count;
}

function commonPrefixLength(a, b) {
  const limit = Math.min(a.length, b.length);
  let count = 0;
  while (count < limit && a.charCodeAt(count) === b.charCodeAt(count)) {
    count += 1;
  }
  return count;
}

function arraysEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function scoreHeadingPath(savedPath = [], candidatePath = []) {
  if (!savedPath?.length && !candidatePath?.length) return 0;
  if (arraysEqual(savedPath, candidatePath)) return 100;
  const savedLeaf = savedPath?.[savedPath.length - 1];
  const candLeaf = candidatePath?.[candidatePath.length - 1];
  if (savedLeaf && candLeaf && savedLeaf === candLeaf) return 40;
  return 0;
}

/**
 * Re-anchors Markdown annotations inside the unified annotation array when the
 * target Markdown file reloads, leaving Diff and other files' annotations untouched.
 */
export function reanchorMarkdownAnnotations(list, nextDoc, targetFile = null) {
  if (!nextDoc || typeof nextDoc.source !== "string") return [...(list ?? [])];
  const src = nextDoc.source;

  return (list ?? []).map((ann) => {
    if (ann?.target?.kind !== "markdown-range") return ann;
    if (targetFile && ann.target.file !== targetFile) return ann;
    const a = ann.target.anchor;
    if (!a) return ann;

    const raw = a.rawExcerpt ?? "";
    if (raw.length > 0) {
      const matches = findAllOccurrences(src, raw);

      if (src.slice(a.startOffset, a.endOffset) === raw) {
        const blockAtOld = findBlockAtOffset(nextDoc, a.startOffset);
        const sameSection =
          !a.headingPath?.length || arraysEqual(a.headingPath, blockAtOld?.headingPath ?? []);
        if ((matches.length <= 1 && (a.occurrenceCount ?? 1) <= 1) || sameSection) {
          const refreshed = buildAnchorObject(nextDoc, a.startOffset, a.endOffset, {
            mode: a.mode,
            selectedText: a.quote,
            mappingQuality: a.mappingQuality,
            confidence: "high",
            drift: "exact",
          });
          return { ...ann, target: { ...ann.target, anchor: refreshed } };
        }
      }

      if (matches.length > 0) {
        let bestIdx = -1;
        let bestScore = -1;
        let secondScore = -1;
        let bestDist = Infinity;

        for (let ord = 0; ord < matches.length; ord++) {
          const idx = matches[ord];
          const candBlock = findBlockAtOffset(nextDoc, idx);
          const ctxBefore = src.slice(Math.max(0, idx - 64), idx);
          const ctxAfter = src.slice(idx + raw.length, Math.min(src.length, idx + raw.length + 64));

          const headingScore = scoreHeadingPath(a.headingPath, candBlock?.headingPath);
          const contextScore =
            commonSuffixLength(a.prefix ?? "", ctxBefore) +
            commonPrefixLength(a.suffix ?? "", ctxAfter);
          const blockScore = a.blockKind && candBlock?.kind === a.blockKind ? 15 : 0;
          let ordinalScore = 0;
          if (typeof a.occurrenceIndex === "number" && a.occurrenceIndex >= 0) {
            if (matches.length === a.occurrenceCount && ord === a.occurrenceIndex) {
              ordinalScore = 25;
            } else if (ord === a.occurrenceIndex) {
              ordinalScore = 10;
            }
          }

          const score = headingScore + contextScore + blockScore + ordinalScore;
          const dist = Math.abs(idx - a.startOffset);

          if (score > bestScore || (score === bestScore && dist < bestDist)) {
            secondScore = bestScore;
            bestIdx = idx;
            bestScore = score;
            bestDist = dist;
          } else if (score > secondScore) {
            secondScore = score;
          }
        }

        if (bestIdx !== -1) {
          const confidence = matches.length > 1 && bestScore === secondScore ? "low" : "high";
          const drift = bestIdx === a.startOffset ? "exact" : "reanchored";
          const refreshed = buildAnchorObject(nextDoc, bestIdx, bestIdx + raw.length, {
            mode: a.mode,
            selectedText: a.quote,
            mappingQuality: a.mappingQuality,
            confidence,
            drift,
          });
          return { ...ann, target: { ...ann.target, anchor: refreshed } };
        }
      }
    }

    const [clampedStart, clampedEnd] = clampRange(src, a.startOffset, a.endOffset);
    return {
      ...ann,
      target: {
        ...ann.target,
        anchor: {
          ...a,
          startOffset: clampedStart,
          endOffset: clampedEnd,
          confidence: "low",
          drift: "stale",
        },
      },
    };
  });
}

function positionKey(ann) {
  const t = ann?.target;
  if (!t) return 0;
  if (t.kind === "markdown-range") return t.anchor?.startLine ?? t.anchor?.startOffset ?? 0;
  if (t.kind === "diff-line" && t.side === "file") return 0;
  return t.startLine ?? 0;
}

/** Sorts unified annotations deterministically by file, position, and creation time. */
export function sortAnnotations(list) {
  return [...(list ?? [])].sort((a, b) => {
    const fileCmp = String(a?.target?.file ?? "").localeCompare(String(b?.target?.file ?? ""));
    if (fileCmp !== 0) return fileCmp;

    const posCmp = positionKey(a) - positionKey(b);
    if (posCmp !== 0) return posCmp;

    const offA = a?.target?.anchor?.startOffset ?? 0;
    const offB = b?.target?.anchor?.startOffset ?? 0;
    if (offA !== offB) return offA - offB;

    const timeCmp = (a?.createdAt ?? 0) - (b?.createdAt ?? 0);
    if (timeCmp !== 0) return timeCmp;

    return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
  });
}

/**
 * Filters unified annotations by surface (`all` | `diff` | `markdown`), status, category, file, or query.
 */
export function filterAnnotations(
  list,
  { surface = "all", status = "all", category = "all", file = null, query = "" } = {}
) {
  const q = String(query ?? "").trim().toLowerCase();
  const normCat = category !== "all" ? normalizeCategory(category) : "all";
  const filtered = (list ?? []).filter((ann) => {
    const kind = ann?.target?.kind;
    if (surface === "diff" && kind !== "diff-line" && kind !== "file-line") return false;
    if (surface === "markdown" && kind !== "markdown-range") return false;
    if (status !== "all" && (ann.status ?? "open") !== status) return false;
    if (normCat !== "all" && ann.category !== normCat) return false;
    if (file && ann?.target?.file !== file) return false;
    if (q) {
      const hay = [
        ann.body,
        ann.target?.file,
        ann.target?.anchor?.quote,
        ann.target?.anchor?.rawExcerpt,
        ...(ann.target?.anchor?.headingPath ?? []),
        ...(ann.target?.snippet ?? []),
      ]
        .join("\n")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  return sortAnnotations(filtered);
}

/** Counts annotations grouped by file path. */
export function countAnnotationsByFile(list) {
  const counts = {};
  for (const ann of list ?? []) {
    const file = ann?.target?.file;
    if (!file) continue;
    counts[file] = (counts[file] ?? 0) + 1;
  }
  return counts;
}

/** Summarizes total, open, resolved, diff, and markdown annotation counts. */
export function countAnnotationsBySurface(list) {
  let total = 0;
  let open = 0;
  let resolved = 0;
  let diff = 0;
  let markdown = 0;

  for (const ann of list ?? []) {
    if (!ann?.target) continue;
    total += 1;
    if (ann.status === "resolved") resolved += 1;
    else open += 1;

    if (ann.target.kind === "markdown-range") markdown += 1;
    else diff += 1;
  }

  return { total, open, resolved, diff, markdown };
}

/** Returns Markdown annotations belonging to a specific canonical file path. */
export function annotationsForMarkdownFile(list, filePath) {
  if (!filePath) return [];
  return sortAnnotations(
    (list ?? []).filter(
      (ann) => ann?.target?.kind === "markdown-range" && ann.target.file === filePath
    )
  );
}

/** Returns Markdown annotations intersecting a block (or stale annotations previously anchored there). */
export function annotationsForMarkdownBlock(list, block, filePath = null) {
  if (!block) return [];
  const candidates = filePath ? annotationsForMarkdownFile(list, filePath) : (list ?? []);
  return sortAnnotations(
    candidates.filter((ann) => {
      if (ann?.target?.kind !== "markdown-range") return false;
      const a = ann.target.anchor;
      if (!a) return false;
      if (a.drift === "stale") return a.blockId === block.id;
      if (a.endOffset === a.startOffset) {
        return a.startOffset >= block.startOffset && a.startOffset <= block.endOffset;
      }
      return a.startOffset < block.endOffset && a.endOffset > block.startOffset;
    })
  );
}

function resolveCategoryColor(category, themeColors = {}) {
  const meta = CATEGORIES[category] ?? CATEGORIES.comment;
  return themeColors?.[meta.colorKey] ?? themeColors?.accent ?? "#3b82f6";
}

function sortHighlightsActiveLast(items) {
  return items.sort((a, b) => Number(a.active) - Number(b.active) || a.start - b.start);
}

/**
 * Computes block-local TextView `highlight_range` descriptors.
 * Active highlight is ordered last so it paints over overlapping ranges.
 */
export function highlightsForMarkdownBlock(list, block, activeId = null, themeColors = {}, filePath = null) {
  if (!block) return [];
  const candidates = filePath ? annotationsForMarkdownFile(list, filePath) : (list ?? []);
  const out = [];
  for (const ann of candidates) {
    if (ann?.target?.kind !== "markdown-range") continue;
    const a = ann.target.anchor;
    if (!a || a.drift === "stale") continue;
    const clipped = clipRangeToBlock(block, a.startOffset, a.endOffset);
    if (!clipped) continue;
    const active = ann.id === activeId;
    const baseHex = resolveCategoryColor(ann.category, themeColors);
    const alpha = active ? "7a" : ann.status === "resolved" ? "22" : "4d";
    out.push({
      start: clipped.start,
      end: clipped.end,
      color: withAlpha(baseHex, alpha),
      annotationId: ann.id,
      active,
    });
  }
  return sortHighlightsActiveLast(out);
}

/**
 * Computes full-document TextView `highlight_range` descriptors.
 */
export function highlightsForMarkdownDocument(list, docLength, activeId = null, themeColors = {}, filePath = null) {
  const len = Math.max(0, Math.trunc(Number(docLength) || 0));
  const candidates = filePath ? annotationsForMarkdownFile(list, filePath) : (list ?? []);
  const out = [];
  for (const ann of candidates) {
    if (ann?.target?.kind !== "markdown-range") continue;
    const a = ann.target.anchor;
    if (!a || a.drift === "stale") continue;
    const s = Math.max(0, Math.min(len, a.startOffset));
    const e = Math.max(0, Math.min(len, a.endOffset));
    if (e <= s) continue;
    const active = ann.id === activeId;
    const baseHex = resolveCategoryColor(ann.category, themeColors);
    const alpha = active ? "7a" : ann.status === "resolved" ? "22" : "4d";
    out.push({
      start: s,
      end: e,
      color: withAlpha(baseHex, alpha),
      annotationId: ann.id,
      active,
    });
  }
  return sortHighlightsActiveLast(out);
}
