import test from "node:test";
import assert from "node:assert/strict";
import { createAnchorFromRange } from "../annotations.js";
import {
  buildLineIndex,
  buildPlainTextOffsetMap,
  clipRangeToBlock,
  extractContextSnippet,
  findAllOccurrences,
  findBlockAtLine,
  findBlockAtOffset,
  findBlocksInRange,
  mapPlainRangeToSource,
  offsetToPosition,
  parseMarkdownDocument,
  positionToOffset,
  rangeToLines,
  safeSlice,
  stripInlineMarkdown,
  truncateText,
  tableRowRanges,
} from "../markdown-model.js";

test("table row ranges retain exact original source lines with CRLF and Unicode", () => {
  const src = "# T\r\n| 名前 | 値 |\r\n| --- | --- |\r\n| 🚀 | 1 |\r\n| 猫 | 2 |\r\n";
  const doc = parseMarkdownDocument(src, {filePath:"test.md"});
  const block = doc.blocks.find(item => item.kind === "table");
  const ranges = tableRowRanges(doc, block);
  assert.deepEqual(ranges.map(row => row.lineNumber), [2, 4, 5]);
  assert.deepEqual(ranges.map(row => src.slice(row.startOffset, row.endOffset)), ["| 名前 | 値 |", "| 🚀 | 1 |", "| 猫 | 2 |"]);
  const anchor = createAnchorFromRange(doc, ranges[1].startOffset, ranges[1].endOffset);
  assert.equal(anchor.startLine, 4); assert.equal(anchor.endLine, 4); assert.equal(anchor.rawExcerpt, "| 🚀 | 1 |");
});

test("line index and position conversion handle LF, CRLF, Japanese, and emoji surrogate pairs", () => {
  const lf = "見出し\n本文 🚀 test\n最後";
  const idxLf = buildLineIndex(lf);
  assert.equal(idxLf.lineCount, 3);
  assert.deepEqual(offsetToPosition(idxLf, 0), { line: 1, column: 1 });
  assert.deepEqual(offsetToPosition(idxLf, 3), { line: 1, column: 4 });
  assert.deepEqual(offsetToPosition(idxLf, 4), { line: 2, column: 1 });

  const rocketStart = lf.indexOf("🚀");
  const posRocket = offsetToPosition(idxLf, rocketStart);
  assert.equal(posRocket.line, 2);
  assert.equal(positionToOffset(idxLf, posRocket.line, posRocket.column), rocketStart);

  const crlf = "alpha\r\nbeta\r\ngamma";
  const idxCrlf = buildLineIndex(crlf);
  assert.equal(idxCrlf.lineCount, 3);
  assert.deepEqual(idxCrlf.lineStarts, [0, 7, 13]);
  assert.deepEqual(idxCrlf.lineEnds, [5, 11, 18]);
  assert.deepEqual(rangeToLines(idxCrlf, 0, 7), {
    startLine: 1,
    startColumn: 1,
    endLine: 1,
    endColumn: 6,
  });
  assert.deepEqual(rangeToLines(idxCrlf, 0, 8), {
    startLine: 1,
    startColumn: 1,
    endLine: 2,
    endColumn: 2,
  });
});

test("safeSlice and truncateText never split UTF-16 surrogate pairs", () => {
  const text = "abc🚀xyz";
  // 🚀 occupies UTF-16 indices 3 and 4; total length is 8
  assert.equal(safeSlice(text, 3, 4), "🚀");
  assert.equal(safeSlice(text, 0, 4), "abc🚀");
  assert.equal(safeSlice(text, 4, 8), "🚀xyz");
  assert.equal(truncateText("ab🚀cd", 4, "…"), "ab…");
});

test("parseMarkdownDocument preserves exact UTF-16 block raw invariant across all block kinds", () => {
  const md = [
    "# Title One",
    "",
    "Intro **bold** and `code` with [link](https://example.com).",
    "Second line of paragraph.",
    "",
    "## Sub Section",
    "",
    "- item A",
    "- [x] task B",
    "  continuation",
    "1. ordered C",
    "",
    "> quoted line 1",
    "> quoted **line 2**",
    "",
    "```ts",
    "const x = 1;",
    "const y = x + 2;",
    "```",
    "",
    "| Col A | Col B |",
    "| :--- | ---: |",
    "| v1 | 10 |",
    "| a\\|b | 20 |",
    "",
    "---",
    "",
    "Setext Heading",
    "--------------",
    "",
    "#hashtag is paragraph not heading",
    "",
  ].join("\n");

  const doc = parseMarkdownDocument(md, { filePath: "spec.md" });

  // Strict invariant: every block's slice matches its raw source
  assert.ok(doc.blocks.length >= 9);
  for (const b of doc.blocks) {
    assert.equal(doc.source.slice(b.startOffset, b.endOffset), b.raw);
    assert.ok(b.startLine <= b.endLine);
    assert.ok(b.startOffset <= b.endOffset);
  }

  const kinds = doc.blocks.map((b) => b.kind);
  assert.deepEqual(kinds, [
    "heading",
    "paragraph",
    "heading",
    "list",
    "list",
    "blockquote",
    "code_block",
    "table",
    "thematic_break",
    "heading",
    "paragraph",
  ]);

  assert.equal(doc.headings.length, 3);
  assert.deepEqual(doc.headings.map((h) => [h.level, h.title]), [
    [1, "Title One"],
    [2, "Sub Section"],
    [2, "Setext Heading"],
  ]);

  // Heading breadcrumb stack
  const codeBlock = doc.blocks.find((b) => b.kind === "code_block");
  assert.deepEqual(codeBlock.headingPath, ["Title One", "Sub Section"]);
  assert.equal(codeBlock.language, "ts");
  assert.equal(codeBlock.closed, true);
  assert.equal(codeBlock.lines.length, 2);
  for (const line of codeBlock.lines) {
    assert.equal(doc.source.slice(line.startOffset, line.endOffset), line.text);
  }
  assert.equal(codeBlock.lines[0].lineNumber, 17);
  assert.equal(codeBlock.lines[0].text, "const x = 1;");

  // Unordered bullet/task list & separate ordered list
  const lists = doc.blocks.filter((b) => b.kind === "list");
  assert.equal(lists.length, 2);
  assert.equal(lists[0].ordered, false);
  assert.equal(lists[0].items.length, 2);
  assert.equal(lists[0].items[0].checked, null);
  assert.equal(lists[0].items[1].checked, true);
  assert.equal(lists[1].ordered, true);
  assert.equal(lists[1].items.length, 1);
  assert.equal(lists[1].items[0].ordered, true);

  // Table escaped pipe handling
  const tableBlock = doc.blocks.find((b) => b.kind === "table");
  assert.deepEqual(tableBlock.headers, ["Col A", "Col B"]);
  assert.deepEqual(tableBlock.alignments, ["left", "right"]);
  assert.deepEqual(tableBlock.rows[1], ["a|b", "20"]);

  // Hashtag stayed paragraph
  const lastBlock = doc.blocks[doc.blocks.length - 1];
  assert.equal(lastBlock.kind, "paragraph");
});

test("unclosed fenced code block and tilde fence preserve line offsets", () => {
  const md = "~~~python\nprint('hi')\n";
  const doc = parseMarkdownDocument(md);
  assert.equal(doc.blocks.length, 1);
  const block = doc.blocks[0];
  assert.equal(block.kind, "code_block");
  assert.equal(block.closed, false);
  assert.equal(block.language, "python");
  assert.equal(block.lines.length, 1);
  assert.equal(block.lines[0].lineNumber, 2);
  assert.equal(doc.source.slice(block.lines[0].startOffset, block.lines[0].endOffset), "print('hi')");
  assert.equal(doc.source.slice(block.startOffset, block.endOffset), block.raw);
});

test("clipRangeToBlock, findBlockAtOffset, findBlockAtLine, stripInlineMarkdown, and extractContextSnippet", () => {
  const md = "# Head\n\nAlpha **beta** gamma\n\nOmega";
  const doc = parseMarkdownDocument(md);
  const para = doc.blocks[1];
  const betaStart = md.indexOf("**beta**");
  const clipped = clipRangeToBlock(para, betaStart, betaStart + 8);
  assert.deepEqual(clipped, { start: 6, end: 14 });
  assert.equal(para.raw.slice(clipped.start, clipped.end), "**beta**");

  // Multi-block span clips cleanly to each block
  const spanBlocks = findBlocksInRange(doc, 0, md.length);
  assert.equal(spanBlocks.length, 3);
  assert.equal(findBlockAtOffset(doc, betaStart).id, para.id);
  assert.equal(findBlockAtLine(doc, 3).id, para.id);

  assert.equal(stripInlineMarkdown("![pic](a.png) **bold** `fn()`"), "pic bold fn()");
  const ctx = extractContextSnippet(md, betaStart, betaStart + 8, 6);
  assert.equal(ctx.prefix, "Alpha ");
  assert.equal(ctx.exact, "**beta**");
  assert.equal(ctx.suffix, " gamma");
});

test("bullet list and ordered list separated by blank line remain distinct blocks", () => {
  const md = "- a\n- b\n\n1. first\n2. second\n";
  const doc = parseMarkdownDocument(md);
  assert.equal(doc.blocks.length, 2);
  assert.equal(doc.blocks[0].kind, "list");
  assert.equal(doc.blocks[0].ordered, false);
  assert.equal(doc.blocks[1].kind, "list");
  assert.equal(doc.blocks[1].ordered, true);
});

test("findAllOccurrences and buildPlainTextOffsetMap map inline-formatted text and literal asterisks accurately", () => {
  const raw = "本文中で *装飾されたテキスト* と **太字** や `inline_code()` と [リンク](https://x.dev) と foo_bar と 3 * 4";
  const map = buildPlainTextOffsetMap(raw);
  assert.equal(map.plain, "本文中で 装飾されたテキスト と 太字 や inline_code() と リンク と foo_bar と 3 * 4");

  const idxBold = map.plain.indexOf("太字");
  const mappedBold = mapPlainRangeToSource(map, idxBold, idxBold + 2);
  assert.equal(raw.slice(mappedBold.start, mappedBold.end), "太字");

  const idxCode = map.plain.indexOf("inline_code()");
  const mappedCode = mapPlainRangeToSource(map, idxCode, idxCode + "inline_code()".length);
  assert.equal(raw.slice(mappedCode.start, mappedCode.end), "inline_code()");

  const idxLink = map.plain.indexOf("リンク");
  const mappedLink = mapPlainRangeToSource(map, idxLink, idxLink + 3);
  assert.equal(raw.slice(mappedLink.start, mappedLink.end), "リンク");

  assert.deepEqual(findAllOccurrences("aa b aa b aa", "aa"), [0, 5, 10]);
});
