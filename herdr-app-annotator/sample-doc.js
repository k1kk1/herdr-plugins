/**
 * Built-in sample Markdown document and check-mode demo data.
 */

import { parseMarkdownDocument } from "./markdown-model.js";
import {
  createAnchorFromCodeLine,
  createAnchorFromRange,
  createMarkdownAnnotation,
} from "./annotations.js";
import { buildSplitDiffRows, parseUnifiedDiff } from "./diff.js";

export const SAMPLE_FILE_PATH = "sample/herdr-annotator-demo.md";
export const SAMPLE_TITLE = "Herdr Annotator Demo";

export const SAMPLE_MARKDOWN = `# Herdr 統合レビュー Annotator ガイド

このサンプルは、**コード差分レビュー**と **Markdown リッチ表示・注釈**を同一ワークスペース内でシームレスに切り替えてレビューするためのデモドキュメントです。

## 1. Popup と分割 Pane の両対応

- **Popup 表示 (\`mod.open\`)**: 一時的に大きく開いてレビューし、\`Esc\` で閉じる
- **分割 Pane 表示 (\`pane.split\` right / down)**: ターミナルの横に常駐させて作業しながら参照・注釈する
- どちらで開いても同じストレージ (\`appHome()/data/herdr-annotator\`) に保存され、差分注釈と Markdown 注釈を統合送信できます

## 2. 位置関係の保持（UTF-16 オフセットと行番号）

本文中で *装飾されたテキスト* や \`inline_code()\` をドラッグ選択すると、リッチ表示の見た目ではなく元の Markdown ソース上の正確な UTF-16 オフセットと \`1-based\` 行番号へ逆引きされます。絵文字 🚀 や日本語を含む文章でも位置ズレしません。

## 3. コードブロックと行番号注釈

\`\`\`js
export function buildReviewTarget(filePath, line) {
  const anchor = { filePath, line };
  return \`\${anchor.filePath}:L\${anchor.line}\`;
}
\`\`\`

## 4. 安全なエージェント送信設計

> 注釈データは勝手にエージェントへ送信されません。対象エージェント・リポジトリ一致・状態を確認し、ユーザーが明示的に確定したときだけ \`hc send --json --if\` で渡されます。
`;

/** Creates deterministic sample annotations anchored to SAMPLE_MARKDOWN. */
export function createSampleMarkdownAnnotations(
  doc = parseMarkdownDocument(SAMPLE_MARKDOWN, { filePath: SAMPLE_FILE_PATH }),
  repoRoot = ""
) {
  const out = [];
  const targetPhrase = "元の Markdown ソース上の正確な UTF-16 オフセット";
  const idx = doc.source.indexOf(targetPhrase);
  if (idx >= 0) {
    const anchor = createAnchorFromRange(doc, idx, idx + targetPhrase.length, {
      mode: "range",
      selectedText: targetPhrase,
    });
    if (anchor) {
      out.push(
        createMarkdownAnnotation({
          repoRoot,
          doc,
          filePath: SAMPLE_FILE_PATH,
          id: "sample_md_1",
          category: "suggestion",
          body: "差分ファイル一覧から .md を開いた場合も同じ注釈配列に蓄積されます。",
          anchor,
          now: 1765000000000,
        })
      );
    }
  }

  const codeBlock = doc.blocks.find((b) => b.kind === "code_block");
  const targetCodeLine = codeBlock?.lines?.find((l) => l.text.includes("const anchor"));
  if (codeBlock && targetCodeLine) {
    const anchor = createAnchorFromCodeLine(doc, codeBlock, targetCodeLine);
    if (anchor) {
      out.push(
        createMarkdownAnnotation({
          repoRoot,
          doc,
          filePath: SAMPLE_FILE_PATH,
          id: "sample_md_2",
          category: "question",
          body: "Split / Unified どちらの差分表示から Markdown 表示に切り替えても、この行注釈が維持されますか？",
          anchor,
          now: 1765000060000,
        })
      );
    }
  }

  return out;
}

/** Creates minimal static diff data exercised exclusively during `herdr-app check`. */
export function createCheckSampleDiff() {
  const raw = [
    "@@ -1,4 +1,5 @@ export function demo()",
    " export function reviewTarget(file, line) {",
    "-  return `${file}:${line}`;",
    "+  const safeLine = Math.max(1, line);",
    "+  return `${file}:L${safeLine}`;",
    " }",
  ].join("\n");
  const rows = parseUnifiedDiff(raw);
  const splitRows = buildSplitDiffRows(rows);
  return {
    files: [
      { path: "src/review.js", xy: " M", status: "M", untracked: false, staged: false, unstaged: true, add: 2, del: 1, binary: false },
      { path: SAMPLE_FILE_PATH, xy: "??", status: "A", untracked: true, staged: false, unstaged: true, add: 36, del: 0, binary: false },
    ],
    selectedFile: "src/review.js",
    rows,
    splitRows,
  };
}
