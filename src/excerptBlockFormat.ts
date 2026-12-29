import { extractEpubCfiLiteral } from "./cfi/cfiString";
import {
  CHAPTER_BODY_END,
  CHAPTER_BODY_START,
  CHAPTER_TOC_END,
  CHAPTER_TOC_START,
  stripChapterHeadingPrefix,
} from "./excerptChapterLayout";
import {
  buildCalloutHeaderLine,
  hasLegacyStandaloneGotoLink,
  parseCalloutHeader,
  resolveAnnotationId,
} from "./excerptHeader";
import {
  buildEpubWikiLink,
  extractCfiFromWikiLink,
  isSourceLinkLine,
  parseEpubSubpath,
  parseEpubWikiLinkMarkdown,
} from "./epubSubpath";
import {
  currentLinkAlias,
  isKnownLinkAlias,
  legacyGotoMarkdownPattern,
  wikiLinkAliasSuffixPattern,
} from "./i18n/excerptAliases";
import { isI18nInitialized, t } from "./i18n/i18n";
import {
  Annotation,
  AnnotationSegment,
  colorHex,
  getHighlightColors,
  HighlightColor,
  normalizeNoteType,
  NoteType,
  NoteTypeDef,
  SourceLinkFormat,
} from "./types";

const CALLOUT_PREFIX = "ob-epub";
const NOTE_TYPE_COMMENT_RE = /^<!--\s*ob-epub-note-type:\s*([a-z]+)\s*-->$/;
const CFI_COMMENT_RE = /^<!--\s*ob-epub-cfi:\s*epubcfi\([\s\S]*?\)\s*-->$/;
/** Persisted chapter for non-callout formats (avoids ##-context inheritance bugs). */
const ANN_CHAPTER_COMMENT_RE = /^<!--\s*ob-epub-ann-chapter:\s*([\s\S]*?)\s*-->$/;
/** 多段并入批注的段列表注释（URI 编码 JSON，段间以注释顺序为并入顺序）。
 *  不锚定行尾/块尾：注释可出现在块中段（备注节之前）。 */
const SEGMENTS_COMMENT_RE = /^<!--\s*ob-epub-segments:\s*([\s\S]*?)\s*-->$/;
/** 行内定位（从整块文本中找段注释行，不要求块尾） */
const SEGMENTS_LINE_RE = /^<!--\s*ob-epub-segments:\s*([\s\S]*?)\s*-->\s*$/;

export const DEFAULT_EXCERPT_HIGHLIGHT_COLOR: HighlightColor = "yellow";

/** Legacy chapter TOC headings written before i18n (zh / en). */
const LEGACY_CHAPTER_TOC_HEADINGS = ["## 章节目录", "## Table of contents"] as const;

function isChapterTocHeading(text: string): boolean {
  const trimmed = text.trim();
  if (isI18nInitialized() && trimmed === t("excerpt.chapterToc")) return true;
  return (LEGACY_CHAPTER_TOC_HEADINGS as readonly string[]).includes(trimmed);
}

function coloredInlineRe(): RegExp {
  return new RegExp(
    `<span\\s+style="color:\\s*(#[0-9a-fA-F]{3,8})\\s*;?">\\s*([\\s\\S]*?)\\s*<\\/span>\\s*(\\[\\[[^\\n]+\\.epub#cfi=[^\\n]+${wikiLinkAliasSuffixPattern()})`
  );
}

function inlineSuffixLinkRe(): RegExp {
  return new RegExp(`\\[\\[[^\\n]+\\.epub#cfi=[^\\n]+${wikiLinkAliasSuffixPattern()}`);
}

function lineHasLinkAliasSuffix(line: string): boolean {
  return new RegExp(wikiLinkAliasSuffixPattern()).test(line);
}

export interface ParseExcerptOptions {
  /** 不保存颜色的格式在解析时使用的画线颜色 */
  defaultColor?: HighlightColor;
}

const LAYOUT_LINE_RE =
  /^<!--\s*ob-epub-chapter-|^<!--\s*ob-epub-segments:|^- \[\[#|^##\s|^\s*$/;

export function highlightColorFromHex(
  hex: string,
  defaultColor: HighlightColor = DEFAULT_EXCERPT_HIGHLIGHT_COLOR
): HighlightColor {
  const normalized = hex.trim().toLowerCase();
  const found = getHighlightColors().find((c) => c.hex.toLowerCase() === normalized);
  return found?.id ?? defaultColor;
}

function extractCfiFromExcerptChunk(text: string): string | null {
  const commentMatch = text.match(/<!--\s*ob-epub-cfi:\s*([\s\S]*?)\s*-->/);
  if (commentMatch) {
    const literal = extractEpubCfiLiteral(commentMatch[1]);
    if (literal) return literal;
  }

  const linkMatch = text.match(legacyGotoMarkdownPattern());
  if (linkMatch) {
    try {
      const query = linkMatch[1].replace(/>$/, "");
      const params = new URLSearchParams(query);
      const cfi = params.get("cfi");
      if (cfi) {
        const literal = extractEpubCfiLiteral(cfi) ?? extractEpubCfiLiteral(decodeURIComponent(cfi));
        if (literal) return literal;
        return cfi;
      }
    } catch {
      /* fall through */
    }
  }

  const wikiCfi = extractCfiFromWikiLink(text);
  if (wikiCfi) return wikiCfi;

  const cfiIdx = text.indexOf("cfi=");
  if (cfiIdx >= 0) {
    const literal = extractEpubCfiLiteral(text.slice(cfiIdx + 4));
    if (literal) {
      try {
        return decodeURIComponent(literal);
      } catch {
        return literal;
      }
    }
  }
  return null;
}

function buildAnnChapterComment(chapter: string): string | null {
  const trimmed = chapter.trim();
  if (!trimmed) return null;
  // HTML comments must not contain `--`
  const safe = trimmed.replace(/--+/g, "—");
  return `<!-- ob-epub-ann-chapter: ${safe} -->`;
}

function extractAnnChapterComment(text: string): string {
  const match = text.match(/<!--\s*ob-epub-ann-chapter:\s*([\s\S]*?)\s*-->/);
  return match?.[1]?.trim() ?? "";
}

function appendAnnChapterComment(parts: string[], ann: Annotation): void {
  const comment = buildAnnChapterComment(ann.chapter);
  if (comment) parts.push(comment);
  const segmentsComment = buildSegmentsComment(ann.segments);
  if (segmentsComment) parts.push(segmentsComment);
}

/** 段列表注释：URI 编码 JSON；quote 后再把 `--` 转义为 %2D%2D（HTML 注释禁止 `--`）。 */
export function buildSegmentsComment(segments?: AnnotationSegment[]): string | null {
  if (!segments || segments.length < 2) return null;
  const raw = JSON.stringify(segments.map((s) => ({ c: s.cfiRange, t: s.text })));
  const encoded = encodeURIComponent(raw).replace(/--/g, "%2D%2D");
  return `<!-- ob-epub-segments: ${encoded} -->`;
}

/** 解析段列表注释；损坏或非法 JSON 返回 null（主字段兜底，块仍可读）。
 *  从整块文本按行扫描（注释可出现在块中段，备注节之前）。 */
export function parseSegmentsComment(text: string): AnnotationSegment[] | null {
  const line = text.split("\n").find((l) => SEGMENTS_LINE_RE.test(l.trim()));
  if (!line) return null;
  const match = line.trim().match(SEGMENTS_LINE_RE);
  if (!match) return null;
  try {
    const decoded = decodeURIComponent(match[1].replace(/%2D%2D/gi, "--"));
    const raw = JSON.parse(decoded) as Array<{ c?: unknown; t?: unknown }>;
    if (!Array.isArray(raw)) return null;
    const segments: AnnotationSegment[] = [];
    for (const entry of raw) {
      if (typeof entry?.c !== "string" || typeof entry?.t !== "string") return null;
      if (!entry.c) return null;
      segments.push({ cfiRange: entry.c, text: entry.t });
    }
    return segments.length >= 2 ? segments : null;
  } catch {
    return null;
  }
}

function appendNoteSection(parts: string[], ann: Annotation): void {
  if (!ann.note) return;
  parts.push("", `<!-- ob-epub-note-type: ${ann.noteType ?? "note"} -->`, ann.note);
}

function buildCalloutBlock(
  ann: Annotation,
  epubPath: string,
  formatDate: (date: Date) => string
): string {
  const headerContent = buildCalloutHeaderLine(
    ann,
    epubPath,
    "callout-title",
    formatDate
  );
  const headerLine = `> [!${CALLOUT_PREFIX}|${ann.color}] ${headerContent}`;
  const textLines = ann.text.split("\n").map((l) => `> ${l}`).join("\n");
  const parts: string[] = [headerLine, textLines];
  // chapter 注释 + 段列表注释（多段画线批注）：quote 后、note 节前。
  // 此前漏调导致 callout 格式（默认）落库丢 segments → 只有主段高亮（回归修复）
  appendAnnChapterComment(parts, ann);
  appendNoteSection(parts, ann);
  return parts.join("\n");
}

function buildInlineSuffixBlock(ann: Annotation, epubPath: string): string {
  const link = buildEpubWikiLink(epubPath, { cfiRange: ann.cfiRange }, currentLinkAlias());
  const lines = ann.text.split("\n");
  if (lines.length === 0) {
    const parts = [link];
    appendAnnChapterComment(parts, ann);
    appendNoteSection(parts, ann);
    return parts.join("\n");
  }
  lines[lines.length - 1] = `${lines[lines.length - 1]}${link}`;
  const parts: string[] = [lines.join("\n")];
  appendAnnChapterComment(parts, ann);
  appendNoteSection(parts, ann);
  return parts.join("\n");
}

function buildInlineColoredBlock(ann: Annotation, epubPath: string): string {
  const hex = colorHex(ann.color);
  const link = buildEpubWikiLink(epubPath, { cfiRange: ann.cfiRange }, currentLinkAlias());
  const span = `<span style="color: ${hex};">${ann.text}</span> ${link}`;
  const parts: string[] = [span];
  appendAnnChapterComment(parts, ann);
  appendNoteSection(parts, ann);
  return parts.join("\n");
}

function buildWikiTextAliasBlock(ann: Annotation, epubPath: string): string {
  const alias = ann.text.split("\n").join(" ").trim();
  const link = buildEpubWikiLink(epubPath, { cfiRange: ann.cfiRange }, alias);
  const parts: string[] = [link];
  appendAnnChapterComment(parts, ann);
  appendNoteSection(parts, ann);
  return parts.join("\n");
}

function buildPlainTextBlock(ann: Annotation): string {
  const parts: string[] = [ann.text];
  appendNoteSection(parts, ann);
  return parts.join("\n");
}

/** 摘录块末尾的图片嵌入行（`![[路径]]`，callout 内可能带 `> ` 前缀） */
const IMAGE_EMBED_LINE_RE = /^>?\s*!\[\[([^\]\n]+)\]\]$/;

export function extractImageEmbedPaths(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.split("\n")) {
    const match = line.trim().match(IMAGE_EMBED_LINE_RE);
    const path = match?.[1]?.trim();
    if (path && !paths.includes(path)) paths.push(path);
  }
  return paths;
}

function stripImageEmbedLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !IMAGE_EMBED_LINE_RE.test(line.trim()))
    .join("\n")
    .trim();
}

function appendImageSection(block: string, ann: Annotation): string {
  const images = ann.images ?? [];
  if (images.length === 0) return block;
  return `${block}\n\n${images.map((path) => `![[${path}]]`).join("\n")}`;
}

export function buildExcerptBlock(
  ann: Annotation,
  epubPath: string,
  format: SourceLinkFormat,
  formatDate: (date: Date) => string
): string {
  let block: string;
  switch (format) {
    case "callout-title":
      block = buildCalloutBlock(ann, epubPath, formatDate);
      break;
    case "inline-suffix":
      block = buildInlineSuffixBlock(ann, epubPath);
      break;
    case "inline-colored":
      block = buildInlineColoredBlock(ann, epubPath);
      break;
    case "wiki-text-alias":
      block = buildWikiTextAliasBlock(ann, epubPath);
      break;
    case "plain-text":
      block = buildPlainTextBlock(ann);
      break;
    default:
      block = buildCalloutBlock(ann, epubPath, formatDate);
  }
  return appendImageSection(block, ann);
}

interface ParsedNote {
  note?: string;
  noteType?: NoteType;
}

function parseExcerptNote(lines: string[], startIndex: number, noteTypes: NoteTypeDef[]): ParsedNote {
  const noteLines: string[] = [];
  let parsedNoteType: NoteType | undefined;

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    if (isSourceLinkLine(line)) continue;
    if (line.trim() === "") continue;
    const lineTrim = line.trim();
    const typeMatch = lineTrim.match(NOTE_TYPE_COMMENT_RE);
    if (typeMatch) {
      parsedNoteType = normalizeNoteType(typeMatch[1], noteTypes);
      continue;
    }
    if (CFI_COMMENT_RE.test(lineTrim)) continue;
    if (ANN_CHAPTER_COMMENT_RE.test(lineTrim)) continue;
    if (SEGMENTS_COMMENT_RE.test(lineTrim)) continue;
    noteLines.push(line);
  }

  const note = noteLines.join("\n").trim() || undefined;
  const noteType = note ? (parsedNoteType ?? "note") : undefined;
  return { note, noteType };
}

/** Strip chapter TOC / heading lines accidentally included in a block. */
function stripLayoutFromBlock(text: string): string {
  return stripChapterHeadingPrefix(
    text
      .split("\n")
      .filter((line) => {
        const trimmed = line.trim();
        if (!trimmed) return false;
        if (trimmed === CHAPTER_TOC_START || trimmed === CHAPTER_TOC_END) return false;
        if (trimmed === CHAPTER_BODY_START || trimmed === CHAPTER_BODY_END) return false;
        if (LAYOUT_LINE_RE.test(trimmed)) return false;
        return true;
      })
      .join("\n")
      .trim()
  );
}

function isCorruptAnnotationText(text: string): boolean {
  return (
    text.includes("<!-- ob-epub-chapter-") ||
    isChapterTocHeading(text) ||
    /(^|\n)##\s/.test(text)
  );
}

/** Recover quote text from a corrupted wiki alias that contains layout HTML. */
function salvageTextFromCorruptAlias(alias: string): string | null {
  const spans = [...alias.matchAll(/<span[^>]*>\s*([\s\S]*?)\s*<\/span>/gi)];
  for (let i = spans.length - 1; i >= 0; i--) {
    const inner = spans[i][1].trim();
    if (inner) return inner;
  }
  return null;
}

function parseCalloutChunk(trimmed: string, noteTypes: NoteTypeDef[]): Annotation | null {
  const headerMatch = trimmed.match(/^>\s*\[!ob-epub\|([a-z]+)\]\s+(.+)$/m);
  if (!headerMatch) return null;

  const color = headerMatch[1] as HighlightColor;
  if (!getHighlightColors().find((c) => c.id === color)) return null;

  const parsedHeader = parseCalloutHeader(headerMatch[2], trimmed);
  if (!parsedHeader) return null;

  const cfiRange = extractCfiFromExcerptChunk(trimmed);
  if (!cfiRange) return null;

  const id = resolveAnnotationId(parsedHeader.annId, cfiRange);
  const { chapter, createdIso } = parsedHeader;

  const lines = trimmed.split("\n");
  const headerLineIndex = lines.findIndex((line) =>
    /^>\s*\[!ob-epub\|([a-z]+)\]\s+/.test(line)
  );
  const textLines: string[] = [];
  let quoteEndIndex = lines.length;

  if (headerLineIndex >= 0) {
    for (let i = headerLineIndex + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.startsWith(">")) {
        quoteEndIndex = i;
        break;
      }
      const stripped = line.replace(/^>\s?/, "");
      if (stripped.startsWith(`[!${CALLOUT_PREFIX}`)) continue;
      if (/^\^ann-/.test(stripped)) continue;
      if (legacyGotoMarkdownPattern().test(stripped)) continue;
      if (SEGMENTS_COMMENT_RE.test(stripped.trim())) continue;
      textLines.push(stripped);
      quoteEndIndex = i + 1;
    }
  }

  const text = textLines.join("\n").trim();
  const { note, noteType } = parseExcerptNote(lines, quoteEndIndex, noteTypes);

  return { id, cfiRange, text, color, note, noteType, chapter, created: createdIso };
}

function parseWikiTextAliasChunk(
  trimmed: string,
  noteTypes: NoteTypeDef[],
  defaultColor: HighlightColor
): Annotation | null {
  const body = stripLayoutFromBlock(trimmed);
  const lines = body.split("\n");
  const firstLine = lines[0]?.trim() ?? "";
  const wikiOnly = /^\[\[[^\n]+\.epub#cfi=[^\n]+\|[^\n]+\]\]\s*$/.test(firstLine);
  if (!wikiOnly) return null;

  const parsedLink = parseEpubWikiLinkMarkdown(firstLine);
  if (!parsedLink || isKnownLinkAlias(parsedLink.alias)) return null;

  const params = parseEpubSubpath(
    parsedLink.subpath.startsWith("#") ? parsedLink.subpath : `#${parsedLink.subpath}`
  );
  if (!params?.cfi) return null;

  const cfiRange = params.cfi;
  const id = resolveAnnotationId(null, cfiRange);
  const { note, noteType } = parseExcerptNote(lines, 1, noteTypes);

  let text = parsedLink.alias;
  if (isCorruptAnnotationText(text)) {
    const salvaged = salvageTextFromCorruptAlias(parsedLink.alias);
    if (!salvaged) return null;
    text = salvaged;
  }

  return {
    id,
    cfiRange,
    text,
    color: defaultColor,
    note,
    noteType,
    chapter: extractAnnChapterComment(trimmed),
    created: new Date(0).toISOString(),
  };
}

function parseInlineColoredChunk(
  trimmed: string,
  noteTypes: NoteTypeDef[],
  defaultColor: HighlightColor
): Annotation | null {
  const body = stripLayoutFromBlock(trimmed);
  const match = body.match(coloredInlineRe());
  if (!match) return null;

  const parsedLink = parseEpubWikiLinkMarkdown(match[3]);
  if (!parsedLink) return null;

  const params = parseEpubSubpath(
    parsedLink.subpath.startsWith("#") ? parsedLink.subpath : `#${parsedLink.subpath}`
  );
  if (!params?.cfi) return null;

  const cfiRange = params.cfi;
  const id = resolveAnnotationId(null, cfiRange);
  const color = highlightColorFromHex(match[1], defaultColor);
  const text = match[2].trim();
  const lines = trimmed.split("\n");
  const linkIdx = lines.findIndex((l) => lineHasLinkAliasSuffix(l));
  const { note, noteType } = parseExcerptNote(lines, linkIdx >= 0 ? linkIdx + 1 : lines.length, noteTypes);

  return {
    id,
    cfiRange,
    text,
    color,
    note,
    noteType,
    chapter: extractAnnChapterComment(trimmed),
    created: new Date(0).toISOString(),
  };
}

function parseInlineSuffixChunk(
  trimmed: string,
  noteTypes: NoteTypeDef[],
  defaultColor: HighlightColor
): Annotation | null {
  const body = stripLayoutFromBlock(trimmed);
  const linkMatch = body.match(inlineSuffixLinkRe());
  if (!linkMatch) return null;

  const parsedLink = parseEpubWikiLinkMarkdown(linkMatch[0]);
  if (!parsedLink) return null;

  const params = parseEpubSubpath(
    parsedLink.subpath.startsWith("#") ? parsedLink.subpath : `#${parsedLink.subpath}`
  );
  if (!params?.cfi) return null;

  const linkIndex = body.indexOf(linkMatch[0]);
  let text = body.slice(0, linkIndex).trimEnd();
  const spanWrap = text.match(/^<span[^>]*>\s*([\s\S]*?)\s*<\/span>$/i);
  if (spanWrap) {
    text = spanWrap[1].trim();
  }
  text = text.replace(/^<span[^>]*>\s*<\/span>\s*/i, "").trim();

  const cfiRange = params.cfi;
  const id = resolveAnnotationId(null, cfiRange);
  const lines = trimmed.split("\n");
  const linkIdx = lines.findIndex((l) => lineHasLinkAliasSuffix(l));
  const { note, noteType } = parseExcerptNote(lines, linkIdx >= 0 ? linkIdx + 1 : lines.length, noteTypes);

  return {
    id,
    cfiRange,
    text,
    color: defaultColor,
    note,
    noteType,
    chapter: extractAnnChapterComment(trimmed),
    created: new Date(0).toISOString(),
  };
}

function isPlainTextChunkBody(body: string): boolean {
  if (/^>\s*\[!ob-epub\|/m.test(body)) return false;
  if (inlineSuffixLinkRe().test(body)) return false;
  if (coloredInlineRe().test(body)) return false;
  if (/\[\[[^\n]+\.epub#cfi=/.test(body)) return false;
  return true;
}

function parsePlainTextChunk(
  trimmed: string,
  noteTypes: NoteTypeDef[],
  defaultColor: HighlightColor
): Annotation | null {
  const body = stripLayoutFromBlock(trimmed);
  if (!isPlainTextChunkBody(body)) return null;

  const lines = trimmed.split("\n");
  let noteStartIdx = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const lineTrim = lines[i].trim();
    if (CFI_COMMENT_RE.test(lineTrim) || /^<!--\s*ob-epub-cfi:/.test(lineTrim)) continue;
    if (ANN_CHAPTER_COMMENT_RE.test(lineTrim)) continue;
    if (SEGMENTS_COMMENT_RE.test(lineTrim)) continue;
    if (NOTE_TYPE_COMMENT_RE.test(lineTrim)) {
      noteStartIdx = i;
      break;
    }
  }

  const textLines: string[] = [];
  for (let i = 0; i < noteStartIdx; i++) {
    const lineTrim = lines[i].trim();
    if (CFI_COMMENT_RE.test(lineTrim) || /^<!--\s*ob-epub-cfi:/.test(lineTrim)) continue;
    if (ANN_CHAPTER_COMMENT_RE.test(lineTrim)) continue;
    if (SEGMENTS_COMMENT_RE.test(lineTrim)) continue;
    textLines.push(lines[i]);
  }
  while (textLines.length > 0 && textLines[textLines.length - 1].trim() === "") {
    textLines.pop();
  }
  const text = textLines.join("\n");

  const { note, noteType } = parseExcerptNote(lines, noteStartIdx, noteTypes);
  if (!text && !note) return null;

  let cfiRange = "";
  let id = "";
  const cfiLine = lines.find((line) => /^<!--\s*ob-epub-cfi:/.test(line.trim()));
  if (cfiLine) {
    const commentMatch = cfiLine.match(/<!--\s*ob-epub-cfi:\s*([\s\S]*?)\s*-->/);
    if (commentMatch) {
      cfiRange =
        extractEpubCfiLiteral(commentMatch[1]) ?? commentMatch[1].trim();
      if (cfiRange) id = resolveAnnotationId(null, cfiRange);
    }
  }

  return {
    id,
    cfiRange,
    text,
    color: defaultColor,
    note,
    noteType,
    chapter: extractAnnChapterComment(trimmed),
    created: new Date(0).toISOString(),
  };
}

export function parseExcerptChunk(
  chunk: string,
  _epubFilePath: string,
  noteTypes: NoteTypeDef[],
  options?: ParseExcerptOptions
): Annotation | null {
  const trimmed = stripLayoutFromBlock(chunk).trim() || chunk.trim();
  if (!trimmed) return null;

  const defaultColor = options?.defaultColor ?? DEFAULT_EXCERPT_HIGHLIGHT_COLOR;

  const callout = parseCalloutChunk(trimmed, noteTypes);
  const wikiAlias = parseWikiTextAliasChunk(trimmed, noteTypes, defaultColor);
  const colored = parseInlineColoredChunk(trimmed, noteTypes, defaultColor);
  const inline = parseInlineSuffixChunk(trimmed, noteTypes, defaultColor);
  const plain = parsePlainTextChunk(trimmed, noteTypes, defaultColor);
  const ann = callout ?? wikiAlias ?? colored ?? inline ?? plain;
  if (!ann) return null;

  // 多段并入批注：段列表注释（单段批注无此注释，主字段即全部内容）
  const segments = parseSegmentsComment(chunk);
  if (segments) {
    ann.segments = segments;
  }

  const images = extractImageEmbedPaths(trimmed);
  if (images.length > 0) {
    ann.images = images;
    const cleanedText = stripImageEmbedLines(ann.text);
    ann.text = cleanedText;
    if (ann.note) {
      const cleanedNote = stripImageEmbedLines(ann.note);
      ann.note = cleanedNote || undefined;
      if (!ann.note) ann.noteType = undefined;
    }
  }

  return ann;
}

export function isChunkInCurrentFormat(
  chunk: string,
  ann: Annotation,
  epubPath: string,
  format: SourceLinkFormat,
  formatDate: (date: Date) => string
): boolean {
  if (hasLegacyStandaloneGotoLink(chunk)) return false;
  if (chunk.includes("<!-- ob-epub-cfi:")) return false;

  const expected = buildExcerptBlock(ann, epubPath, format, formatDate).trimEnd();
  return chunk.trimEnd() === expected;
}
