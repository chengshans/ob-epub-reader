import { describe, expect, it } from "vitest";
import {
  isRectInVisiblePage,
  resolveNoteIconRect,
} from "../src/noteIconPlacement";

/**
 * 批注想法图标跨页残留回归验证（issue #18）。
 *
 * epub.js 分页模式几何（pageTurnGesture.test.ts 同款约定）：
 * - 章节 iframe 元素宽度 = 页宽 × 章节页数 N；
 * - 翻页靠宿主容器 scrollLeft 平移，第 k 页时 iframe 随容器左移 k × 页宽；
 * - iframe 内 clientX = k × 页宽 + f × 页宽（f 为可视页内位置 0..1）。
 *
 * #18 现象：前几页的批注翻到后面几页后图标仍显示。
 *
 * 两条绘制路径的两类错位：
 * 1. 兜底 Range 路径（syncAllNoteIcons 第二级）：iframe 内部坐标恒在
 *    x ∈ [0, 页宽×N]，若不按 frameRect 平移换算，落在非可视页的矩形
 *    （x < 0 或 x > 页宽）也会画出图标 → 必须换算 + 越界丢弃；
 * 2. 主路径 marks-pane mark：mark 的 SVG 坐标是渲染时烘焙死的，
 *    翻页后 rect 相对宿主整体平移，越界矩形同样必须丢弃。
 */

const PAGE_WIDTH = 800;
const READER_LEFT = 0;
const READER_TOP = 0;

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    left,
    top,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
    x: left,
    y: top,
  } as DOMRect;
}

describe("isRectInVisiblePage", () => {
  it("keeps a rect fully inside the visible page", () => {
    const r = rect(100, 200, 300, 220);
    expect(isRectInVisiblePage(r, PAGE_WIDTH)).toBe(true);
  });

  it("keeps an empty rect (let upstream handle zero-size)", () => {
    const r = rect(100, 200, 100, 200);
    expect(isRectInVisiblePage(r, PAGE_WIDTH)).toBe(true);
  });

  it("drops a rect shifted into the previous page (baked mark after page turn)", () => {
    // 翻页后烘焙坐标 mark 的 rect 整体落在 x ∈ [-页宽, 0]
    const r = rect(-600, 200, -300, 220);
    expect(isRectInVisiblePage(r, PAGE_WIDTH)).toBe(false);
  });

  it("drops a rect shifted into the next page", () => {
    const r = rect(900, 200, 1200, 220);
    expect(isRectInVisiblePage(r, PAGE_WIDTH)).toBe(false);
  });

  it("keeps a rect straddling the page edge with visible part", () => {
    const r = rect(700, 200, 900, 220);
    expect(isRectInVisiblePage(r, PAGE_WIDTH)).toBe(true);
  });

  it("handles a non-zero reader left", () => {
    const r = rect(1200, 200, 1500, 220);
    // 可视页起点 1200
    expect(isRectInVisiblePage(r, PAGE_WIDTH, 1200)).toBe(true);
  });
});

describe("resolveNoteIconRect (fallback Range path)", () => {
  const readerRect = rect(READER_LEFT, READER_TOP, PAGE_WIDTH, 600);
  const frameRect = { left: -PAGE_WIDTH, top: 0 } as DOMRect; // 第 k 页时 iframe 左移 k×页宽

  it("maps iframe-local rect into the visible page via frameRect", () => {
    // 可视页为第 1 列（frameRect=0）：iframe 内 x=50 换算后仍在可视页内
    const local = rect(50, 100, 300, 120);
    const resolved = resolveNoteIconRect({
      rect: local,
      readerRect,
      frameRect: null,
      pageWidth: PAGE_WIDTH,
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.left).toBe(50);
    expect(resolved!.right).toBe(300);
  });

  it("maps a rect from the second iframe column into the visible page", () => {
    // 第 k 页时第 k+1 列内容换算后落在可视页：local x=850（第 2 列），frameRect=-800
    const local = rect(850, 100, 1100, 120);
    const resolved = resolveNoteIconRect({
      rect: local,
      readerRect,
      frameRect,
      pageWidth: PAGE_WIDTH,
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.left).toBe(850 - PAGE_WIDTH); // frameRect.left 平移
    expect(resolved!.right).toBe(1100 - PAGE_WIDTH);
  });

  it("drops a rect outside the visible page after mapping", () => {
    // 第 1 列矩形换算后在上一页（x ∈ [-页宽, 0]）→ 丢弃
    const local = rect(50, 100, 300, 120);
    const nextFrame = { left: PAGE_WIDTH, top: 0 } as DOMRect;
    const resolved = resolveNoteIconRect({
      rect: local,
      readerRect,
      frameRect: nextFrame,
      pageWidth: PAGE_WIDTH,
    });
    expect(resolved).toBeNull();
  });

  it("keeps host-coordinate rect when frameRect is null (main mark path)", () => {
    const hostRect = rect(100, 200, 300, 220);
    const resolved = resolveNoteIconRect({
      rect: hostRect,
      readerRect,
      frameRect: null,
      pageWidth: PAGE_WIDTH,
    });
    expect(resolved).not.toBeNull();
    expect(resolved!.left).toBe(100);
  });

  it("drops a host-coordinate baked-mark rect outside the visible page", () => {
    const stale = rect(-600, 200, -300, 220);
    const resolved = resolveNoteIconRect({
      rect: stale,
      readerRect,
      frameRect: null,
      pageWidth: PAGE_WIDTH,
    });
    expect(resolved).toBeNull();
  });

  it("drops a zero-size rect", () => {
    const empty = rect(100, 200, 100, 200);
    const resolved = resolveNoteIconRect({
      rect: empty,
      readerRect,
      frameRect: null,
      pageWidth: PAGE_WIDTH,
    });
    expect(resolved).toBeNull();
  });
});
