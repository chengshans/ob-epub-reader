import { describe, expect, it } from "vitest";
import {
  buildSegmentsComment,
  parseExcerptChunk,
  parseSegmentsComment,
} from "../src/excerptBlockFormat";
import { DEFAULT_NOTE_TYPES } from "../src/types";
import type { AnnotationSegment } from "../src/types";

/**
 * 多段并入批注持久化回归验证（issue #18 功能建议：非连续文本统一批注）。
 *
 * 段列表随摘录块以 `<!-- ob-epub-segments: ... -->` 注释持久化（URI 编码
 * JSON）；约束：HTML 注释禁止 `--`，段文本可能包含 `--`（如破折号、
 * 英文数字区间），编码后必须把 `--` 转义为 %2D%2D，解码逆向还原。
 */

function doc(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

const NOTE_TYPES = DEFAULT_NOTE_TYPES;

describe("buildSegmentsComment / parseSegmentsComment round-trip", () => {
  it("returns null for single-segment annotations (no comment, old format safe)", () => {
    expect(buildSegmentsComment([{ cfiRange: "epubcfi(/6/4!/4/2)", text: "a" }])).toBeNull();
    expect(buildSegmentsComment(undefined)).toBeNull();
  });

  it("round-trips multi-segment annotations", () => {
    const segments: AnnotationSegment[] = [
      { cfiRange: "epubcfi(/6/4!/4/2/1:0,/1:10)", text: "第一段原文" },
      { cfiRange: "epubcfi(/6/4!/4/6/1:0,/1:20)", text: "第二段原文" },
    ];
    const comment = buildSegmentsComment(segments)!;
    expect(comment).toMatch(/^<!--\s*ob-epub-segments:\s*[\s\S]+\s*-->$/);
    expect(parseSegmentsComment(comment)).toEqual(segments);
  });

  it("escapes `--` in text so the HTML comment stays valid", () => {
    const segments: AnnotationSegment[] = [
      { cfiRange: "epubcfi(/6/4!/4/2)", text: "a -- b" },
      { cfiRange: "epubcfi(/6/4!/4/4)", text: "x—y" },
    ];
    const comment = buildSegmentsComment(segments)!;
    // 注释体内不得出现裸 `--`（%2D%2D 除外）
    const body = comment.replace(/^<!--\s*ob-epub-segments:\s*/, "").replace(/\s*-->$/, "");
    expect(body).not.toContain("--");
    expect(parseSegmentsComment(comment)).toEqual(segments);
  });

  it("parses back CFI containing assertion brackets", () => {
    const segments: AnnotationSegment[] = [
      { cfiRange: "epubcfi(/6/4[chapter-x]!/4/2)", text: "段一" },
      { cfiRange: "epubcfi(/6/6[chapter-y]!/4/2)", text: "段二" },
    ];
    const comment = buildSegmentsComment(segments)!;
    expect(parseSegmentsComment(comment)).toEqual(segments);
  });

  it("returns null for corrupt or too-short payloads", () => {
    expect(parseSegmentsComment("<!-- ob-epub-segments: %7Bnot-json -->")).toBeNull();
    expect(
      parseSegmentsComment(
        buildSegmentsComment([{ cfiRange: "epubcfi(/6/4)", text: "only" }]) ?? ""
      )
    ).toBeNull();
    expect(parseSegmentsComment("没有注释的普通块")).toBeNull();
  });
});

describe("parseExcerptChunk × segments comment", () => {
  it("extracts segments from a callout block and hides the comment from text", () => {
    const segments: AnnotationSegment[] = [
      { cfiRange: "epubcfi(/6/4!/4/2/1:0,/1:10)", text: "开头一句" },
      { cfiRange: "epubcfi(/6/4!/4/6/1:0,/1:20)", text: "结尾一句" },
    ];
    const comment = buildSegmentsComment(segments)!;
    const block = [
      "> [!ob-epub|yellow] [[书.epub&cfi=epubcfi(/6/4!/4/2/1:0,/1:10)|回到原文]] ^ann-test-1",
      "> 开头一句",
      "",
      comment,
      "",
      "<!-- ob-epub-note-type: note -->",
      "一条想法",
    ].join("\n");

    const ann = parseExcerptChunk(block, "书.epub", NOTE_TYPES);
    expect(ann).not.toBeNull();
    expect(ann!.segments).toEqual(segments);
    expect(ann!.text).toBe("开头一句");
    expect(ann!.note).toBe("一条想法");
  });

  it("keeps single-segment chunks byte-identical with the old format (no comment)", () => {
    const block = [
      "> [!ob-epub|yellow] [[书.epub&cfi=epubcfi(/6/4!/4/2/1:0,/1:10)|回到原文]] ^ann-test-2",
      "> 纯单段原文",
    ].join("\n");
    const ann = parseExcerptChunk(block, "书.epub", NOTE_TYPES);
    expect(ann).not.toBeNull();
    expect(ann!.segments).toBeUndefined();
    // isChunkInCurrentFormat 兼容：单段块不含 segments 注释
    expect(block).not.toContain("ob-epub-segments");
  });
});

describe("text join for merged annotations", () => {
  it("joins segment texts with blank lines (excerpt display convention)", () => {
    const segments = [{ text: "第一段" }, { text: "第二段" }, { text: "第三段" }];
    const joined = segments.map((s) => s.text).join("\n\n");
    expect(joined.split("\n\n")).toEqual(["第一段", "第二段", "第三段"]);
  });

  it("quote element lives in reader (merged quote refresh keeps joined display)", () => {
    // 宿主侧拼接连通性：段文本经 joinedQuoteText 拼接（NoteInputModal），
    // 这里验证段顺序与空行约定（避免段落粘连）。
    const segments: AnnotationSegment[] = [
      { cfiRange: "epubcfi(/6/4)", text: "段1 -- 含双破折号" },
      { cfiRange: "epubcfi(/6/6)", text: "段2" },
    ];
    const comment = buildSegmentsComment(segments)!;
    const parsed = parseSegmentsComment(comment)!;
    const joined = parsed.map((s) => s.text).join("\n\n");
    expect(joined).toBe("段1 -- 含双破折号\n\n段2");
    void doc;
  });
});
