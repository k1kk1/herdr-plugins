/**
 * Unified review Markdown prompt formatter & explicit-only `herdr.annotator.review_bundle` v1 builder.
 * Combines Code Diff (`diff-line` / `file-line`) and Markdown (`markdown-range`) annotations into one review payload.
 * Pure ESM with zero Herdr/GPUI runtime dependencies.
 */

import {
  CATEGORIES,
  countAnnotationsBySurface,
  formatTargetLabel,
  sortAnnotations,
} from "./annotations.js";
import { DIFF_SCOPES } from "./diff.js";

export const HANDOFF_SCHEMA_VERSION = 1;
export const HANDOFF_KIND = "herdr.annotator.review_bundle";
export const DELIVERY_POLICY = "explicit_only";

/** Chooses a backtick fence longer than any backtick run inside the snippet. */
export function fenceForSnippet(lines) {
  const joined = Array.isArray(lines) ? lines.join("\n") : String(lines ?? "");
  let maxRun = 2;
  for (const match of joined.match(/`+/g) ?? []) {
    if (match.length > maxRun) maxRun = match.length;
  }
  return "`".repeat(maxRun + 1);
}

/** Formats 1-based line span from a Markdown anchor. */
export function formatLineRange(anchor) {
  if (!anchor) return "L?";
  const s = anchor.startLine ?? 1;
  const e = anchor.endLine ?? s;
  return s === e ? `L${s}` : `L${s}-L${e}`;
}

/**
 * Formats unified Diff + Markdown annotations and optional overall summary
 * into a structured Markdown review prompt ready for explicit agent delivery or clipboard copy.
 */
export function formatUnifiedReviewPrompt({
  repoName = "",
  repoRoot = "",
  branch = "",
  scope = "head",
  summary = "",
  annotations = [],
  includeResolved = false,
  includeRaw = true,
} = {}) {
  const all = sortAnnotations(annotations);
  const counts = countAnnotationsBySurface(all);
  const included = includeResolved ? all : all.filter((ann) => ann.status !== "resolved");
  const trimmedSummary = typeof summary === "string" ? summary.trim() : "";

  if (included.length === 0 && !trimmedSummary) {
    return {
      empty: true,
      text: "",
      count: 0,
      openCount: counts.open,
      resolvedCount: counts.resolved,
      diffCount: 0,
      markdownCount: 0,
      fileCount: 0,
      charCount: 0,
    };
  }

  const includedCounts = countAnnotationsBySurface(included);
  const files = new Set(included.map((ann) => ann.target.file));
  const hasDiff = includedCounts.diff > 0;
  const hasMarkdown = includedCounts.markdown > 0;

  const heading =
    hasDiff && hasMarkdown
      ? "# 統合レビュー注釈 (コード差分・Markdown)"
      : hasMarkdown && !hasDiff
        ? "# Markdown レビュー注釈"
        : "# コードレビュー注釈";

  const lines = [
    heading,
    "",
    `- リポジトリ: ${repoName || repoRoot || "(不明)"}`,
    `- ブランチ: ${branch || "(不明)"}`,
  ];
  if (hasDiff || included.length === 0) {
    lines.push(`- 差分対象: ${DIFF_SCOPES[scope] ?? scope}`);
  }
  lines.push(
    `- 注釈件数: ${included.length} 件 (差分 ${includedCounts.diff} / Markdown ${includedCounts.markdown} · 未解決 ${counts.open} / 解決済み ${counts.resolved} · ${files.size} ファイル)`
  );

  if (trimmedSummary) {
    lines.push("", "## 全体コメント", "", trimmedSummary);
  }

  if (included.length > 0) {
    lines.push("", "## 注釈一覧");

    // Group consecutively by file (already sorted deterministically by file then position).
    let currentFile = null;
    included.forEach((ann, index) => {
      const target = ann.target;
      if (target.file !== currentFile) {
        currentFile = target.file;
        lines.push("", `### \`${currentFile}\``);
      }

      const catLabel = CATEGORIES[ann.category]?.label ?? ann.category;
      const statusTag = ann.status === "resolved" ? " [RESOLVED]" : "";
      const surfaceTag = target.kind === "markdown-range" ? "Markdown" : "差分";
      const targetLabel = formatTargetLabel(target);

      lines.push("", `#### ${index + 1}. [${catLabel} / ${surfaceTag}]${statusTag} \`${targetLabel}\``);

      if (target.kind === "diff-line") {
        if (target.hunkHeader) {
          lines.push(`- Hunk: \`${target.hunkHeader}\``);
        }
        if (includeRaw && Array.isArray(target.snippet) && target.snippet.length > 0) {
          const fence = fenceForSnippet(target.snippet);
          lines.push("", `${fence}diff`, ...target.snippet, fence);
        }
      } else if (target.kind === "markdown-range") {
        const a = target.anchor ?? {};
        const headingPath = a.headingPath?.length ? a.headingPath.join(" > ") : null;
        const driftTag =
          a.drift === "stale" ? " [STALE]" : a.drift === "reanchored" ? " [REANCHORED]" : "";
        const occTag =
          typeof a.occurrenceCount === "number" &&
          a.occurrenceCount > 1 &&
          typeof a.occurrenceIndex === "number" &&
          a.occurrenceIndex >= 0
            ? ` · 出現 ${a.occurrenceIndex + 1}/${a.occurrenceCount}`
            : "";
        lines.push(
          `- 位置: ${formatLineRange(a)}${driftTag} (${a.blockKind ?? "unknown"}, offset ${a.startOffset ?? 0}..${a.endOffset ?? 0}${occTag})${headingPath ? ` · セクション: ${headingPath}` : ""}`
        );
        if (a.quote) {
          const quoted = String(a.quote)
            .split(/\r?\n/)
            .map((line) => `> ${line}`);
          lines.push("", ...quoted);
        }
        const rawTrimmed = String(a.rawExcerpt ?? "").trim();
        const quoteTrimmed = String(a.quote ?? "").trim();
        if (
          includeRaw &&
          rawTrimmed &&
          (a.blockKind === "code_block" || rawTrimmed !== quoteTrimmed)
        ) {
          const fence = fenceForSnippet(rawTrimmed);
          const lang = a.blockKind === "code_block" ? "" : "markdown";
          lines.push("", `${fence}${lang}`, rawTrimmed, fence);
        }
      } else if (target.kind === "file-line") {
        if (includeRaw && Array.isArray(target.snippet) && target.snippet.length > 0) {
          const fence = fenceForSnippet(target.snippet);
          lines.push("", fence, ...target.snippet, fence);
        }
      }

      lines.push("", ann.body);
    });
  }

  lines.push(
    "",
    "---",
    "上記の注釈を確認し、修正が必要な箇所の対応と質問への回答をお願いします。"
  );

  const text = lines.join("\n");
  return {
    empty: false,
    text,
    count: included.length,
    openCount: counts.open,
    resolvedCount: counts.resolved,
    diffCount: includedCounts.diff,
    markdownCount: includedCounts.markdown,
    fileCount: files.size,
    charCount: text.length,
  };
}

/**
 * Builds a `herdr.annotator.review_bundle` v1 payload spanning both Code Diff and Markdown annotations.
 */
export function buildUnifiedHandoffPayload({
  repoName = "",
  repoRoot = "",
  branch = "",
  scope = "head",
  summary = "",
  annotations = [],
  doc = null,
  targetAgent = null,
  includeResolved = false,
  includeRaw = true,
  now = new Date().toISOString(),
} = {}) {
  const all = sortAnnotations(annotations);
  const totalCounts = countAnnotationsBySurface(all);
  const included = includeResolved ? all : all.filter((a) => a.status !== "resolved");
  const includedCounts = countAnnotationsBySurface(included);
  const formatted = formatUnifiedReviewPrompt({
    repoName,
    repoRoot,
    branch,
    scope,
    summary,
    annotations: all,
    includeResolved,
    includeRaw,
  });

  return {
    schemaVersion: HANDOFF_SCHEMA_VERSION,
    kind: HANDOFF_KIND,
    sourceKind: "unified",
    deliveryPolicy: DELIVERY_POLICY,
    createdAt: now,
    target: {
      repoName: repoName || null,
      repoRoot: repoRoot || null,
      branch: branch || null,
      scope,
      filePath: doc?.meta?.filePath ?? null,
      machine: doc?.meta?.machine ?? null,
    },
    targetAgent: targetAgent
      ? {
          address: targetAgent.address,
          title: targetAgent.title ?? "",
          app: targetAgent.app ?? targetAgent.programName ?? null,
        }
      : null,
    summaryNote: String(summary ?? "").trim(),
    counts: {
      total: totalCounts.total,
      open: totalCounts.open,
      resolved: totalCounts.resolved,
      included: included.length,
      diff: includedCounts.diff,
      markdown: includedCounts.markdown,
    },
    isEmpty: formatted.empty,
    annotations: included,
    reviewMarkdown: formatted.text,
    promptMarkdown: formatted.text,
  };
}

/**
 * Explicit-action dispatcher for parent/sibling integrators.
 * Never runs automatically without direct user confirmation.
 */
export function prepareExplicitHandoff(payload, handlers = {}) {
  if (!payload || payload.kind !== HANDOFF_KIND) {
    return { ok: false, mode: "invalid", message: "Invalid handoff bundle kind" };
  }
  if (payload.deliveryPolicy !== DELIVERY_POLICY) {
    return { ok: false, mode: "blocked", message: "Only explicit_only delivery policy is permitted" };
  }

  if (typeof handlers.onHandoff === "function") {
    handlers.onHandoff(payload);
    return { ok: true, mode: "callback", message: "統合ハンドラへレビュー束を渡しました" };
  }

  if (typeof handlers.writeShared === "function" && typeof handlers.sharedKey === "string" && handlers.sharedKey) {
    handlers.writeShared(handlers.sharedKey, payload);
    return { ok: true, mode: "shared", message: `共有キー (${handlers.sharedKey}) へレビュー束を書き出しました` };
  }

  return { ok: false, mode: "none", message: "統合先ハンドラが未設定です（コピーまたはエージェント送信を利用できます）" };
}
