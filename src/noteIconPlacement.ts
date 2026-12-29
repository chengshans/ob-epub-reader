/**
 * 批注想法图标落点校验（issue #18：前几页的批注翻到后面几页后图标仍显示）。
 *
 * epub.js 分页模式几何（pageTurnGesture.test.ts 同款约定）：
 * - 章节 iframe 元素宽度 = 页宽 × 章节页数 N；翻页靠宿主容器 scrollLeft
 *   平移，第 k 页时 iframe 随容器左移 k × 页宽；
 * - syncAllNoteIcons 的两条绘制路径：
 *   1. 主路径 marks-pane mark：mark 的 SVG rect 坐标是渲染时烘焙死的
 *      （marks-pane Highlight.render()），翻页后 rect 相对宿主整体平移，
 *      非可视页的矩形也会被 placeNoteIconAtClientRect 直接画出；
 *   2. 兜底 Range 路径：iframe 内部坐标恒在 x ∈ [0, 页宽×N]，与宿主
 *      scrollLeft 无关，必须按 frameRect 平移换算回宿主坐标后再校验。
 *
 * 这里只做纯几何计算与可视页校验，DOM 仍由 EpubReaderView 构建。
 */

/** 矩形与当前可视页（宿主坐标 x ∈ [pageLeft, pageLeft + pageWidth]）是否相交。
 *  零尺寸矩形放行（越界判定对零尺寸无意义，由上游决定是否丢弃）。 */
export function isRectInVisiblePage(
  rect: { left: number; right: number; width: number },
  pageWidth: number,
  pageLeft = 0
): boolean {
  if (rect.width <= 0) return true;
  const pageRight = pageLeft + pageWidth;
  return rect.left < pageRight && rect.right > pageLeft;
}

type RectLike = { left: number; top: number; right: number; bottom: number; width: number; height: number };
type ReaderRectLike = { left: number; top: number };
type FrameRectLike = { left: number; top: number } | null;

export type NoteIconRectInput = {
  /** mark 或 Range 矩形（iframe 内部坐标或宿主坐标，取决于 frameRect） */
  rect: RectLike;
  /** 阅读区在宿主页面中的边界（placeNoteIconAtClientRect 的换算基准） */
  readerRect: ReaderRectLike;
  /** 矩形所在 iframe 元素的宿主边界；宿主坐标矩形传 null */
  frameRect: FrameRectLike;
  /** 可视页宽（宿主坐标） */
  pageWidth: number;
};

/** 换算到宿主坐标并做可视页校验；越界或零尺寸返回 null（上游跳过该批注）。
 *  返回值是相对于 readerRect 的落点（placeNoteIconAtClientRect 现行约定）。 */
export function resolveNoteIconRect(
  input: NoteIconRectInput
): { left: number; top: number; right: number; bottom: number; width: number; height: number } | null {
  const { rect, readerRect, frameRect, pageWidth } = input;
  if (rect.width <= 0 || rect.height <= 0) return null;

  const frameLeft = frameRect?.left ?? 0;
  const frameTop = frameRect?.top ?? 0;
  // iframe 内部坐标 → 宿主页面坐标（marks-pane Highlight 渲染 rect 属性时
  // 同样以容器为基准烘焙，故两路径统一按此换算）
  const hostLeft = frameLeft + rect.left;
  const hostTop = frameTop + rect.top;

  if (!isRectInVisiblePage({ ...rect, left: hostLeft, right: frameLeft + rect.right }, pageWidth, readerRect.left)) {
    return null;
  }

  return {
    left: hostLeft - readerRect.left,
    top: hostTop - readerRect.top,
    right: frameLeft + rect.right - readerRect.left,
    bottom: frameTop + rect.bottom - readerRect.top,
    width: rect.width,
    height: rect.height,
  };
}
