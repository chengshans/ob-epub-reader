/* global window: readonly, document: readonly -- eslint 配置未开 browser globals，本文件直接操作 window/document（iframe 宿主、resize 监听等） */
import { FileView, Notice, Platform, TFile, WorkspaceLeaf, normalizePath, setIcon } from "obsidian";
import ePub, { Book, Rendition, NavItem } from "epubjs";
import { AnnotationVaultStore } from "./AnnotationVaultStore";
import { BookmarkStore } from "./BookmarkStore";
import { searchEpubBook, EpubSearchHit } from "./epubSearch";
import { cfiProgressMatches, cfiSpineKey } from "./cfi/cfiMatch";
import { compareCfi } from "./cfi/compare";
import { parseEpubSubpath } from "./epubSubpath";
import { ProgressStore, normalizeCfi, normalizePercent } from "./ProgressStore";
import { t } from "./i18n/i18n";
import {
  EpubPluginSettings,
  EpubOpenBridge,
  Annotation,
  HighlightColor,
  NoteType,
  getHighlightColors,
  getReadingThemes,
  unknownChapterLabel,
  ReadingThemeId,
  colorHex,
  noteTypeIcon,
  noteTypeLabel,
  clampNoteIconSize,
  clampNoteIconOffsetX,
  clampNoteIconOffsetY,
  clampHighlightOpacity,
  clampReadingSidePadding,
  clampLineHeight,
  clampParagraphSpacing,
  clampLetterSpacing,
  EpubBookmark,
  noteIconGlyphSize,
  normalizeReadingTheme,
  normalizeReadingFont,
  resolveReadingFontFamily,
  resolveNoteTypes,
  isAnnotationsAndExcerptsEnabled,
  isCustomReadingFontId,
  ReadingFontId,
} from "./types";
import { buildExcerptBlock } from "./excerptBlockFormat";
import { resolveExcerptFolder, sanitizePathSegment } from "./excerptFolder";
import { ExcerptInsertResult, ExcerptPasteTarget, noticeExcerptCopy } from "./ExcerptPasteTarget";
import { NoteInputModal } from "./NoteInputModal";
import { ConfirmModal } from "./ConfirmModal";
import { ReadingSettingsPopover } from "./ReadingSettingsPopover";
import { ReadingFontManager } from "./ReadingFontManager";
import { fitHighlightRect } from "./highlightRectInflate";
import { colorToRgba, boostRgbaAlpha } from "./selectionColor";
import { classifyTouchGesture } from "./pageTurnGesture";
import {
  buildTocSpineIndex,
  findTocEntryForNavItem,
  joinTocPath,
  resolveChapterKeyForMigration,
  resolveChapterLabel,
  shouldMigrateAnnotationChapter,
  spineIndexFromLocation,
  TocSpineEntry,
} from "./ChapterResolver";
import {
  buildNotesChapterTree,
  flattenNotesTreeKeys,
  tocPathAncestorKeys,
  type NotesTreeNode,
} from "./notesChapterTree";
import {
  normalizeChapterName,
} from "./excerptChapterLayout";
import {
  isBlockedStylesheetHref,
  prepareSectionHtmlForSpine,
  readStylesheetHref,
  stripExecutableFromDocument,
} from "./epubStylesheetInliner";
import { excerptImageExtension, shortContentHash } from "./excerptImages";

export const EPUB_READER_VIEW_TYPE = "epub-reader";

const ANNOTATION_TYPE = "highlight";
const SEARCH_HIGHLIGHT_TYPE = "highlight";
const HIGHLIGHT_CLASS = "epub-user-highlight";
const SEARCH_HIGHLIGHT_CLASS = "epub-search-hit";
const NOTE_ICON_CLASS = "epub-note-icon";
/** 批注编辑期间的临时高亮 id（issue #17：标示正在批注的位置） */
const PENDING_NOTE_ID = "ob-epub-pending-note";
/** 标注覆盖图片时补画的整图覆盖块（位于正文 iframe 文档内） */
const IMAGE_HIGHLIGHT_MARK = "ob-epub-image-highlight";
const CFI_IGNORE_CLASSES =
  "epub-user-highlight epub-search-hit epubjs-hl epubjs-ul epub-note-icon";
const SEARCH_HIGHLIGHT_FILL = "#e8b339";
const SEARCH_HIGHLIGHT_OPACITY = "0.55";
/** 触屏边缘轻触等待窗口：期间再次轻触视为双击选词，不翻页 */
const EDGE_TAP_CONFIRM_MS = 260;
const READING_THEME_STYLE_ID = "ob-epub-reading-theme";
const READING_THEME_ATTR = "data-ob-epub-theme";

/** 焦点在文本输入区域时不拦截方向键（随视图所在文档，兼容弹出窗口） */
function isTextEntryTarget(doc: Document = document): boolean {
  const el = doc.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName?.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable;
}

/** 摘录配图与选区比对的块级容器（段落、图注、图文框等） */
const BLOCK_CONTAINER_TAGS = new Set([
  "FIGURE",
  "FIGCAPTION",
  "SECTION",
  "ARTICLE",
  "P",
  "LI",
  "TD",
  "BLOCKQUOTE",
  "DIV",
]);

function nearestBlockElement(node: Node | null, doc: Document): Element | null {
  let el: Element | null =
    node == null ? null : node.nodeType === 1 ? (node as Element) : node.parentElement;
  while (el && el !== doc.body && !BLOCK_CONTAINER_TAGS.has(el.tagName)) {
    el = el.parentElement;
  }
  return el === doc.body ? null : el;
}

/**
 * 与选区相关的图片：与选区相交的，以及选区首尾所在“同一块级容器”（段落/图注/图文框）内的。
 * 后者让"只选中图注文字"也能把同框的图片一并摘录。
 */
function relatedSelectionImages(doc: Document, range: Range): HTMLImageElement[] {
  const anchors = [
    nearestBlockElement(range.startContainer, doc),
    nearestBlockElement(range.endContainer, doc),
  ].filter((el): el is Element => el != null);
  const viewportHeight = doc.documentElement?.clientHeight ?? 0;

  const images: HTMLImageElement[] = [];
  doc.querySelectorAll("img").forEach((img) => {
    let intersects = false;
    try {
      intersects = range.intersectsNode(img);
    } catch {
      intersects = false;
    }
    if (intersects) {
      images.push(img);
      return;
    }

    const block = nearestBlockElement(img, doc);
    if (!block || !anchors.includes(block)) return;
    // 整个章节级的容器也匹配时，会退化成“任意位置都带图”，用高度拦住
    if (viewportHeight > 0 && block.getBoundingClientRect().height > viewportHeight * 1.5) return;
    const rect = img.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return; // 跳过图标类小图
    images.push(img);
  });
  return images;
}

/** 选区 rect 与图片框重叠过半 → 该 rect 来自图片，改由整图外框覆盖 */
function rectInsideImage(
  rect: { left: number; top: number; width: number; height: number },
  images: Array<{ left: number; top: number; width: number; height: number }>
): boolean {
  const area = rect.width * rect.height;
  if (area <= 0) return false;
  return images.some((image) => {
    const overlapX =
      Math.min(rect.left + rect.width, image.left + image.width) - Math.max(rect.left, image.left);
    const overlapY =
      Math.min(rect.top + rect.height, image.top + image.height) - Math.max(rect.top, image.top);
    if (overlapX <= 0 || overlapY <= 0) return false;
    return (overlapX * overlapY) / area >= 0.5;
  });
}

/** epub.js manager 最小访问面，用于分页模式同步 gap / 滚动模式重算 iframe 高度 */
type EpubLayoutManager = {
  settings?: { gap?: number };
  updateLayout?: () => void;
  container?: HTMLElement;
  views?: { forEach: (fn: (view: EpubView) => void) => void };
};

type EpubView = {
  displayed?: boolean;
  expand?: (force?: boolean) => void;
};

/** epub.js 的 d.ts 未声明 resize 的第三个参数，运行时它会透传给重排后的 display() */
type EpubResizableRendition = {
  resize: (width: number, height: number, epubcfi?: string) => void;
};

export class EpubReaderView extends FileView {
  private book: Book | null = null;
  private rendition: Rendition | null = null;
  private currentCfi: string = "";
  /** 后退栈（CFI）：Alt+← 返回跳转前位置，供脚注/目录/笔记跳转后回退 */
  private locationHistory: string[] = [];
  /** 前进栈（CFI）：Alt+→ 回到刚才被回退掉的位置（如脚注/注文） */
  private forwardHistory: string[] = [];
  /** 正在前进/后退，避免遍历动作本身又被压栈或清空前进栈 */
  private isHistoryBacking = false;
  private currentChapter: string = "";
  private tocSpineEntries: TocSpineEntry[] = [];
  private tocItems: NavItem[] = [];
  private flow: "paginated" | "scrolled";
  private fontSize: number;
  private readingTheme: ReadingThemeId;
  private themesRegistered = false;
  private lastRegisteredFontFamily = "";
  private onReadingThemeChange?: (themeId: ReadingThemeId) => Promise<void>;
  private onEpubHighlightOpacityChange?: (opacity: number) => Promise<void>;
  private onReadingSidePaddingChange?: (padding: number) => Promise<void>;
  private onFontSizeChange?: (fontSize: number) => Promise<void>;
  private onReadingFontChange?: (font: ReadingFontId) => Promise<void>;
  private onAutoPasteExcerptChange?: (enabled: boolean) => Promise<void>;
  private onSkipDeleteAnnotationConfirmChange?: (skip: boolean) => Promise<void>;
  private onLineHeightChange?: (lineHeight: number) => Promise<void>;
  private onParagraphSpacingChange?: (spacing: number) => Promise<void>;
  private onLetterSpacingChange?: (spacing: number) => Promise<void>;
  private readingFontManager: ReadingFontManager;
  private contextMenu: HTMLElement | null = null;
  private contextMenuDismissHandler: ((e: MouseEvent) => void) | null = null;
  private contextMenuContentDoc: Document | null = null;
  private contextMenuDismissTimer: ReturnType<typeof setTimeout> | null = null;
  private selectionOverlayHost: HTMLElement | null = null;
  private selectionOverlayDoc: Document | null = null;
  private selectionPaintRaf: number | null = null;
  private selectedText: string = "";
  private selectedCfi: string = "";
  /** 选区覆盖到的图片（在选区还存在时采集，摘录时落盘） */
  private selectedImages: Array<{ src: string; alt: string }> = [];
  private resizeObserver: ResizeObserver | null = null;
  private workspaceLayoutHandlersRegistered = false;
  private resizeRenditionPending = false;
  private accentColor: string = "#7b68ee";

  private openBridge: EpubOpenBridge;
  private annotationVaultStore: AnnotationVaultStore;
  private progressStore: ProgressStore;
  private bookmarkStore: BookmarkStore;
  private excerptPasteTarget: ExcerptPasteTarget;
  private settings: EpubPluginSettings;
  private pendingCfi: string = "";
  private annotationWatcherCleanup: (() => void) | null = null;
  private cachedHighlights: Annotation[] = [];
  private highlightRedrawTimer: ReturnType<typeof setTimeout> | null = null;
  private highlightSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private progressSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private loadedFilePath: string | null = null;
  private loadingFilePath: string | null = null;
  private blockProgressSave = false;
  private isBookInitializing = false;
  private locationsReady = false;
  private resumeTargetCfi = "";
  private isRefreshingHighlights = false;
  private isNavigating = false;
  private pendingNavigateCfi: string | null = null;
  /**
   * 跳转目标守护：epub.js 的 resize 会用陈旧的 location.start.cfi 重新 display，
   * 若这次重排发生在跳转之后，就会把视图拉回旧位置（表现为「只回到章节顶部」）。
   * 跳转后的一小段时间内把目标 CFI 交给 resize，让重排回到目标位置。
   */
  private navigateGuardCfi = "";
  private navigateGuardTimer: ReturnType<typeof setTimeout> | null = null;
  private highlightsInitialLoaded = false;
  private notesPanelRenderGen = 0;
  private notesSearchQuery = "";
  private notesColorFilter = new Set<HighlightColor>();
  private notesTypeFilter: NoteType | "highlight-only" | null = null;
  private notesListEl: HTMLElement | null = null;
  private notesCountEl: HTMLElement | null = null;
  private notesSearchInputEl: HTMLInputElement | null = null;
  private notesCollapseAllBtn: HTMLElement | null = null;
  private notesChapterCollapsed = new Set<string>();
  /** 当前在侧栏内联编辑批注文字的标注 id（null = 无） */
  private inlineNoteEditId: string | null = null;
  private isClosing = false;

  // Reading time tracking
  private persistedReadingSeconds = 0;
  private unsavedReadingSeconds = 0;
  private readingSessionStart: number | null = null;
  private readingTimePeriodicTimer: ReturnType<typeof setInterval> | null = null;
  private readingTimeTrackingActive = false;
  private onVisibilityChange: (() => void) | null = null;
  private onWindowBlur: (() => void) | null = null;
  private onWindowFocus: (() => void) | null = null;
  private currentPercent = 0;

  // Layout elements
  private toolbarEl: HTMLElement | null = null;
  private readingSettingsPopover: ReadingSettingsPopover;
  private sidebarEl: HTMLElement | null = null;
  private notesTabEl: HTMLElement | null = null;
  private searchTabEl: HTMLElement | null = null;
  private bookmarksTabEl: HTMLElement | null = null;
  private tocTabEl: HTMLElement | null = null;
  private tocEl: HTMLElement | null = null;
  private searchEl: HTMLElement | null = null;
  private bookmarksEl: HTMLElement | null = null;
  private notesEl: HTMLElement | null = null;
  private readerEl: HTMLElement | null = null;
  private readerMountEl: HTMLElement | null = null;
  private progressEl: HTMLElement | null = null;
  private tocToggleBtn: HTMLElement | null = null;
  private tocVisible: boolean = false;
  private tocHighlightedChapter = "";
  private sidebarMode: "toc" | "search" | "notes" | "bookmarks" = "toc";
  private searchQuery = "";
  private searchHits: EpubSearchHit[] = [];
  private searchHitIndex = -1;
  private searchRunning = false;
  private searchHighlightCfi: string | null = null;
  private pageBookmarkBadgeEl: HTMLElement | null = null;
  private bookmarkToolbarBtn: HTMLElement | null = null;
  private isFixedLayout = false;
  private keydownHandler: ((e: KeyboardEvent) => void) | null = null;
  private keyupHandler: ((e: KeyboardEvent) => void) | null = null;
  /** 按键监听挂载的窗口文档（可能是弹出窗口，不等于主窗口） */
  private navKeyDoc: Document | null = null;
  private navKeyWin: Window | null = null;
  /** 已被 keydown 消费的按键，keyup 不再重复翻页 */
  private navKeyDownAt = new Map<string, number>();
  private wheelAccum: number = 0;
  private wheelCooldown: boolean = false;
  /** 触屏边缘轻触的延迟翻页定时器（等待可能的双击选词） */
  private edgeTapTimer: number | null = null;
  private bookGeneration = 0;

  constructor(
    leaf: WorkspaceLeaf,
    openBridge: EpubOpenBridge,
    annotationVaultStore: AnnotationVaultStore,
    progressStore: ProgressStore,
    bookmarkStore: BookmarkStore,
    excerptPasteTarget: ExcerptPasteTarget,
    settings: EpubPluginSettings,
    onReadingThemeChange?: (themeId: ReadingThemeId) => Promise<void>,
    onEpubHighlightOpacityChange?: (opacity: number) => Promise<void>,
    onReadingSidePaddingChange?: (padding: number) => Promise<void>,
    onFontSizeChange?: (fontSize: number) => Promise<void>,
    onAutoPasteExcerptChange?: (enabled: boolean) => Promise<void>,
    onSkipDeleteAnnotationConfirmChange?: (skip: boolean) => Promise<void>,
    onReadingFontChange?: (font: ReadingFontId) => Promise<void>,
    onLineHeightChange?: (lineHeight: number) => Promise<void>,
    onParagraphSpacingChange?: (spacing: number) => Promise<void>,
    onLetterSpacingChange?: (spacing: number) => Promise<void>,
    readingFontManager?: ReadingFontManager
  ) {
    super(leaf);
    this.openBridge = openBridge;
    this.annotationVaultStore = annotationVaultStore;
    this.progressStore = progressStore;
    this.bookmarkStore = bookmarkStore;
    this.excerptPasteTarget = excerptPasteTarget;
    this.settings = settings;
    this.onReadingThemeChange = onReadingThemeChange;
    this.onEpubHighlightOpacityChange = onEpubHighlightOpacityChange;
    this.onReadingSidePaddingChange = onReadingSidePaddingChange;
    this.onFontSizeChange = onFontSizeChange;
    this.onAutoPasteExcerptChange = onAutoPasteExcerptChange;
    this.onSkipDeleteAnnotationConfirmChange = onSkipDeleteAnnotationConfirmChange;
    this.onReadingFontChange = onReadingFontChange;
    this.onLineHeightChange = onLineHeightChange;
    this.onParagraphSpacingChange = onParagraphSpacingChange;
    this.onLetterSpacingChange = onLetterSpacingChange;
    this.readingFontManager =
      readingFontManager ??
      new ReadingFontManager({
        app: this.app,
        manifest: { dir: "" },
        settings: this.settings,
      });
    this.flow = settings.defaultFlow;
    this.fontSize = settings.fontSize;
    this.readingTheme = normalizeReadingTheme(settings.readingTheme);
    this.readingSettingsPopover = new ReadingSettingsPopover({
      getSettings: () => this.settings,
      getReadingTheme: () => this.readingTheme,
      annotationsEnabled: () => this.annotationsEnabled(),
      isToolbarBottom: () => this.isToolbarBottom(),
      onFontSizeDelta: (delta) => this.changeFontSize(delta),
      onFontSizeInput: (size) => this.applyFontSize(size, false),
      onFontSizeCommit: (size) => this.applyFontSize(size, true),
      onReadingFontSelect: (id) => void this.applyReadingFont(id, true),
      onSidePaddingDelta: (delta) => this.changeReadingSidePadding(delta),
      onSidePaddingInput: (padding) => this.applyReadingSidePadding(padding, false),
      onSidePaddingCommit: (padding) => this.applyReadingSidePadding(padding, true),
      onThemeSelect: (id) => void this.setReadingTheme(id),
      onHighlightInput: (opacity) => {
        this.settings.epubHighlightOpacity = opacity;
        void this.refreshHighlights();
      },
      onHighlightCommit: (opacity) => {
        if (this.onEpubHighlightOpacityChange) {
          void this.onEpubHighlightOpacityChange(opacity);
        }
      },
      onAutoPasteToggle: () => {
        const next = !this.settings.autoPasteExcerpt;
        this.settings.autoPasteExcerpt = next;
        void this.onAutoPasteExcerptChange?.(next);
        this.readingSettingsPopover.sync();
      },
      onLineHeightDelta: (delta) => this.changeLineHeight(delta),
      onLineHeightCommit: (value) => this.applyLineHeight(value, true),
      onParagraphSpacingDelta: (delta) => this.changeParagraphSpacing(delta),
      onParagraphSpacingCommit: (value) => this.applyParagraphSpacing(value, true),
      onLetterSpacingDelta: (delta) => this.changeLetterSpacing(delta),
      onLetterSpacingCommit: (value) => this.applyLetterSpacing(value, true),
      getContentDocuments: () => this.collectContentDocuments(),
    });
  }

  /** 当前阅读区 iframe 文档（用于点正文关闭设置弹层） */
  private collectContentDocuments(): Document[] {
    const docs: Document[] = [];
    this.readerEl?.querySelectorAll("iframe").forEach((node) => {
      const doc = (node as HTMLIFrameElement).contentDocument;
      if (doc) docs.push(doc);
    });
    return docs;
  }

  private get resolvedNoteTypes() {
    return resolveNoteTypes(this.settings.noteTypes);
  }

  getViewType(): string {
    return EPUB_READER_VIEW_TYPE;
  }

  canAcceptExtension(extension: string): boolean {
    return extension === "epub";
  }

  getDisplayText(): string {
    return this.file?.basename ?? "EPUB Marginalia";
  }

  getIcon(): string {
    return "book-open";
  }

  setEphemeralState(state: Record<string, unknown>): void {
    super.setEphemeralState(state);
    const subpath = state?.subpath as string | undefined;
    if (!subpath?.includes("cfi=")) return;

    const params = parseEpubSubpath(subpath.startsWith("#") ? subpath : `#${subpath}`);
    if (!params?.cfi) return;

    if (this.rendition) {
      void this.navigateToCfi(params.cfi);
    } else {
      this.pendingCfi = params.cfi;
    }
  }

  async onOpen() {
    this.buildLayout();
    // 工作区恢复时 Obsidian 可能只调用 onOpen 而不触发 onLoadFile
    if (this.file) {
      await this.openBookWithSavedProgress(this.file);
    }
  }

  async onClose() {
    this.isClosing = true;
    if (this.progressSaveTimer) {
      clearTimeout(this.progressSaveTimer);
      this.progressSaveTimer = null;
    }
    await this.flushReadingTime(false).catch((err) => {
      console.error("ob-epub: reading time flush on close failed", err);
    });
    try {
      this.destroyBook();
    } catch (err) {
      console.error("ob-epub: onClose cleanup failed", err);
      this.destroyBook();
    }
    if (this.toolbarEl && this.openBridge.isStatusBarChromeAttached()) {
      this.openBridge.detachStatusBarChrome(
        this.toolbarEl,
        this.progressEl,
        this.contentEl
      );
    }
  }

  // FileView lifecycle: called by Obsidian when a file is opened in this view
  async onLoadFile(file: TFile): Promise<void> {
    await this.openBookWithSavedProgress(file);
  }

  private beginBookSession(): number {
    this.bookGeneration += 1;
    return this.bookGeneration;
  }

  private isBookSessionStale(generation: number): boolean {
    return this.isClosing || generation !== this.bookGeneration;
  }

  private async openBookWithSavedProgress(file: TFile): Promise<void> {
    if (!this.readerEl) this.buildLayout();
    if (this.loadedFilePath === file.path && this.book) return;
    if (this.loadingFilePath === file.path) return;

    this.loadingFilePath = file.path;
    try {
      const titleEl = this.toolbarEl?.querySelector("#epub-toolbar-title") as HTMLElement | null;
      if (titleEl) titleEl.textContent = file.basename;

      const jumpCfi = this.pendingCfi || this.openBridge.consumePendingCfi(file.path);
      this.pendingCfi = "";
      const savedProgress =
        (await this.annotationVaultStore.readProgress(file.path)) ??
        this.progressStore.getProgress(file.path);
      if (savedProgress) this.updateProgressBar(savedProgress.percent);
      this.currentChapter = savedProgress?.chapter?.trim() ?? "";
      this.syncStatusBarChrome();

      const startCfi = normalizeCfi(jumpCfi || savedProgress?.cfi || "");
      this.resumeTargetCfi = startCfi;
      await this.loadBook(file, startCfi);
      this.loadedFilePath = file.path;
    } finally {
      if (this.loadingFilePath === file.path) this.loadingFilePath = null;
    }
  }

  /** Jump to a CFI position (used by deep-link "回到原文"). */
  async navigateToCfi(cfi: string): Promise<void> {
    cfi = normalizeCfi(cfi);
    if (!cfi) return;
    this.cancelEdgeTapTurn();
    this.blockProgressSave = false;
    this.isBookInitializing = false;
    if (!this.rendition) {
      this.pendingCfi = cfi;
      return;
    }
    if (this.isNavigating) {
      this.pendingNavigateCfi = cfi;
      return;
    }
    this.rememberLocationBeforeJump();
    this.isNavigating = true;
    this.armNavigateGuard(cfi);
    try {
      await this.rendition.display(cfi);
    } catch (err) {
      console.error("CFI navigation failed:", err);
      new Notice(t("notice.gotoFailed"));
    } finally {
      this.isNavigating = false;
      this.scheduleHighlightSync();
      const next = this.pendingNavigateCfi;
      this.pendingNavigateCfi = null;
      if (next && next !== cfi) {
        await this.navigateToCfi(next);
      }
    }
  }

  /** 跳转前先把当前位置压栈（最多保留 20 条），并清空前进栈；遍历过程中不再压栈 */
  private rememberLocationBeforeJump(): void {
    if (this.isHistoryBacking) return;
    const current = this.getViewportTopCfi();
    if (!current) return;
    this.forwardHistory = [];
    if (this.locationHistory[this.locationHistory.length - 1] === current) return;
    this.locationHistory.push(current);
    if (this.locationHistory.length > 20) this.locationHistory.shift();
  }

  /** Alt+←：回到上一次跳转前的位置（类似浏览器的返回） */
  private async goBackInHistory(): Promise<void> {
    const target = this.locationHistory.pop();
    if (!target) return;
    const current = this.getViewportTopCfi();
    if (current && current !== target) {
      this.forwardHistory.push(current);
      if (this.forwardHistory.length > 20) this.forwardHistory.shift();
    }
    this.isHistoryBacking = true;
    try {
      await this.navigateToCfi(target);
    } finally {
      this.isHistoryBacking = false;
    }
  }

  /** Alt+→：回到被回退掉的位置（如刚查看过的脚注/注文） */
  private async goForwardInHistory(): Promise<void> {
    const target = this.forwardHistory.pop();
    if (!target) return;
    const current = this.getViewportTopCfi();
    if (current && current !== target) {
      this.locationHistory.push(current);
      if (this.locationHistory.length > 20) this.locationHistory.shift();
    }
    this.isHistoryBacking = true;
    try {
      await this.navigateToCfi(target);
    } finally {
      this.isHistoryBacking = false;
    }
  }

  /** 跳转后短暂记住目标：epub.js 重排时会 display 这个 CFI，避免被拉回旧位置。 */
  private armNavigateGuard(cfi: string): void {
    this.navigateGuardCfi = cfi;
    if (this.navigateGuardTimer) clearTimeout(this.navigateGuardTimer);
    this.navigateGuardTimer = setTimeout(() => {
      this.navigateGuardTimer = null;
      this.navigateGuardCfi = "";
    }, 1500);
  }

  // FileView lifecycle: called when switching away from this file
  async onUnloadFile(_file: TFile): Promise<void> {
    this.loadedFilePath = null;
    await this.flushReadingTime(false).catch((err) => {
      console.error("ob-epub: reading time flush on unload failed", err);
    });
    this.destroyBook();
  }

  private buildLayout() {
    const container = this.contentEl;
    container.empty();
    container.addClass("ob-epub-container");

    // Toolbar
    this.toolbarEl = container.createDiv({ cls: "epub-toolbar" });
    this.buildToolbar(this.toolbarEl);

    // Body: Sidebar (TOC / Notes) + Reader
    const bodyEl = container.createDiv({ cls: "epub-body" });

    // Sidebar with tab switcher（默认收起）
    this.sidebarEl = bodyEl.createDiv({ cls: "epub-sidebar" });
    this.sidebarEl.toggleClass("is-collapsed", !this.tocVisible);
    const tabs = this.sidebarEl.createDiv({ cls: "epub-sidebar-tabs" });
    const tocTab = tabs.createEl("button", { cls: "epub-sidebar-tab is-active", text: t("reader.sidebar.toc") });
    this.tocTabEl = tocTab;
    this.searchTabEl = tabs.createEl("button", { cls: "epub-sidebar-tab", text: t("reader.sidebar.search") });
    this.notesTabEl = tabs.createEl("button", { cls: "epub-sidebar-tab", text: t("reader.sidebar.annotations") });
    this.bookmarksTabEl = tabs.createEl("button", { cls: "epub-sidebar-tab", text: t("reader.sidebar.bookmarks") });
    tocTab.addEventListener("click", () => this.setSidebarMode("toc"));
    this.searchTabEl.addEventListener("click", () => this.setSidebarMode("search"));
    this.notesTabEl.addEventListener("click", () => this.setSidebarMode("notes"));
    this.bookmarksTabEl.addEventListener("click", () => this.setSidebarMode("bookmarks"));

    const panelsEl = this.sidebarEl.createDiv({ cls: "epub-sidebar-panels" });

    // TOC panel
    this.tocEl = panelsEl.createDiv({ cls: "epub-toc" });

    // Search panel
    this.searchEl = panelsEl.createDiv({ cls: "epub-search is-hidden" });

    // Notes panel (hidden via CSS class — avoid hide()/toggleVisibility mismatch)
    this.notesEl = panelsEl.createDiv({ cls: "epub-notes is-hidden" });

    // Bookmarks panel
    this.bookmarksEl = panelsEl.createDiv({ cls: "epub-bookmarks is-hidden" });

    // Reader area（角标与 epub.js 挂载点分离，避免 empty/renderTo 清掉角标）
    this.readerEl = bodyEl.createDiv({ cls: "epub-reader-area" });
    this.readerMountEl = this.readerEl.createDiv({ cls: "epub-reader-mount" });
    this.ensurePageBookmarkBadge();

    // Bottom progress bar（底部模式时 DOM 迁到 Obsidian 状态栏）
    this.progressEl = container.createDiv({ cls: "epub-progress-bar-wrap" });
    const progressInner = this.progressEl.createDiv({ cls: "epub-progress-inner" });
    progressInner.createDiv({ cls: "epub-progress-fill", attr: { id: "epub-progress-fill" } });
    this.progressEl.createEl("span", { cls: "epub-progress-text", attr: { id: "epub-progress-text" }, text: "0%" });

    // ResizeObserver + 工作区 layout-change：Obsidian 侧栏显隐时同步 epub.js 尺寸
    this.resizeObserver = new ResizeObserver(() => {
      this.scheduleResizeRendition();
    });
    this.resizeObserver.observe(this.contentEl);
    this.resizeObserver.observe(this.readerEl!);
    this.registerWorkspaceLayoutHandlers();
    this.applyAnnotationsFeatureState();
    this.syncFlowLayoutClass();
    this.contentEl.toggleClass("is-toolbar-bottom", this.isToolbarBottom());
    this.syncStatusBarChrome();
  }

  private isToolbarBottom(): boolean {
    return this.settings.toolbarPlacement === "bottom";
  }

  private syncFlowLayoutClass(): void {
    this.contentEl.toggleClass("epub-flow-scrolled", this.flow === "scrolled");
  }

  /** 底部模式：工具栏与进度条移入 Obsidian 底栏 */
  private shouldAttachStatusBarChrome(): boolean {
    if (!this.isToolbarBottom() || !this.containerEl.isShown()) return false;

    const activeEpub = this.app.workspace.getActiveViewOfType(EpubReaderView);
    if (activeEpub === this) return true;

    // 在设置页等场景：无活动 EPUB 时，为仍可见的 EPUB 挂上底栏
    if (!activeEpub) {
      const visibleLeaf = this.app.workspace
        .getLeavesOfType(EPUB_READER_VIEW_TYPE)
        .find((leaf) => {
          const view = leaf.view;
          return view instanceof EpubReaderView && view.containerEl.isShown();
        });
      return visibleLeaf?.view === this;
    }

    return false;
  }

  syncStatusBarChrome(): void {
    if (!this.toolbarEl) return;

    if (this.shouldAttachStatusBarChrome()) {
      if (!this.openBridge.isStatusBarChromeAttached()) {
        this.openBridge.attachStatusBarChrome(
          this.toolbarEl,
          this.progressEl,
          this.contentEl
        );
      }
    } else if (this.openBridge.isStatusBarChromeAttached()) {
      this.openBridge.detachStatusBarChrome(
        this.toolbarEl,
        this.progressEl,
        this.contentEl
      );
    }
  }

  private annotationsEnabled(): boolean {
    return isAnnotationsAndExcerptsEnabled(this.settings);
  }

  private applyAnnotationsFeatureState(): void {
    const enabled = this.annotationsEnabled();
    this.notesTabEl?.toggleVisibility(enabled);
    if (!enabled && this.sidebarMode === "notes") {
      this.setSidebarMode("toc");
    }
  }

  private buildToolbar(toolbar: HTMLElement) {
    toolbar.empty();

    // TOC toggle
    this.tocToggleBtn = toolbar.createEl("button", { cls: "epub-toolbar-btn", text: "☰" });
    this.tocToggleBtn.title = t("reader.toolbar.toggleToc");
    this.tocToggleBtn.addEventListener("click", () => this.toggleToc());

    // Book title
    const titleEl = toolbar.createEl("span", { cls: "epub-toolbar-title", text: this.file?.basename ?? "EPUB Marginalia" });
    titleEl.id = "epub-toolbar-title";

    // Spacer
    toolbar.createEl("span", { cls: "epub-toolbar-spacer" });

    const settingsBtn = toolbar.createEl("button", {
      cls: "epub-toolbar-btn epub-reading-settings-btn",
      attr: { type: "button", id: "epub-reading-settings-btn" },
    });
    setIcon(settingsBtn, "settings");
    settingsBtn.title = t("reader.toolbar.openReadingSettings");
    settingsBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleReadingSettingsPopover(settingsBtn);
    });

    const searchBtn = toolbar.createEl("button", {
      cls: "epub-toolbar-btn",
      attr: { type: "button", id: "epub-search-btn" },
    });
    setIcon(searchBtn, "search");
    searchBtn.title = t("reader.toolbar.openSearch");
    searchBtn.addEventListener("click", () => {
      this.tocVisible = true;
      this.sidebarEl?.removeClass("is-collapsed");
      this.setSidebarMode("search");
      this.scheduleResizeRendition();
    });

    const bookmarkBtn = toolbar.createEl("button", {
      cls: "epub-toolbar-btn",
      attr: { type: "button", id: "epub-bookmark-btn" },
    });
    this.bookmarkToolbarBtn = bookmarkBtn;
    setIcon(bookmarkBtn, "bookmark");
    bookmarkBtn.title = t("reader.toolbar.addBookmark");
    bookmarkBtn.addEventListener("click", () => void this.toggleBookmarkAtCurrentLocation());

    // Flow toggle
    const flowBtn = toolbar.createEl("button", {
      cls: "epub-toolbar-btn",
      text: this.flowButtonText(),
      attr: { id: "epub-flow-btn" },
    });
    flowBtn.title = t("reader.toolbar.toggleFlow");
    flowBtn.addEventListener("click", () => this.toggleFlow());

    // Prev / Next
    const prevBtn = toolbar.createEl("button", { cls: "epub-toolbar-btn", text: "◀" });
    prevBtn.title = t("reader.toolbar.prevPage");
    prevBtn.addEventListener("click", () => this.turnPage("prev"));

    const nextBtn = toolbar.createEl("button", { cls: "epub-toolbar-btn", text: "▶" });
    nextBtn.title = t("reader.toolbar.nextPage");
    nextBtn.addEventListener("click", () => this.turnPage("next"));

    // 跳转历史后退/前进（桌面快捷键 Alt+←/→ 的可视化入口，触屏无键盘时的替代）
    const historyBackBtn = toolbar.createEl("button", {
      cls: "epub-toolbar-btn",
      attr: { type: "button", "aria-label": t("reader.toolbar.historyBack") },
    });
    setIcon(historyBackBtn, "undo-2");
    historyBackBtn.title = t("reader.toolbar.historyBack");
    historyBackBtn.addEventListener("click", () => void this.goBackInHistory());

    const historyForwardBtn = toolbar.createEl("button", {
      cls: "epub-toolbar-btn",
      attr: { type: "button", "aria-label": t("reader.toolbar.historyForward") },
    });
    setIcon(historyForwardBtn, "redo-2");
    historyForwardBtn.title = t("reader.toolbar.historyForward");
    historyForwardBtn.addEventListener("click", () => void this.goForwardInHistory());
  }

  private registerWorkspaceLayoutHandlers(): void {
    if (this.workspaceLayoutHandlersRegistered) return;
    this.workspaceLayoutHandlersRegistered = true;

    const onLayoutChange = () => {
      this.scheduleResizeRendition();
    };
    this.registerEvent(this.app.workspace.on("layout-change", onLayoutChange));
    this.registerEvent(this.app.workspace.on("resize", onLayoutChange));
  }

  /** 等布局稳定后再 resize（侧栏动画、分屏拖拽） */
  private scheduleResizeRendition(): void {
    if (this.resizeRenditionPending) return;
    this.resizeRenditionPending = true;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        this.resizeRenditionPending = false;
        this.resizeRendition();
      });
    });
  }

  private resizeRendition(): void {
    if (!this.rendition || !this.readerEl) return;
    const r = this.readerEl.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      this.syncPaginatedLayoutGap();
      // epub.js 重排后会 display 传入的 CFI（缺省为陈旧的 location.start.cfi）。
      // 刚跳转完的重排必须回到跳转目标，否则会被拉回跳转前的位置。
      (this.rendition as unknown as EpubResizableRendition).resize(
        r.width,
        r.height,
        this.navigateGuardCfi || undefined
      );
      // epub.js resize 会重写 body 内联 padding，需重新注入主题覆盖
      this.applyThemeToAllContents();
    }
  }

  /** 滚动模式：主题 CSS 注入后按实际正文高度重算 iframe，避免底部大块空白 */
  private syncScrolledContentHeight(): void {
    if (this.flow !== "scrolled" || !this.rendition) return;
    const manager = this.getEpubLayoutManager();
    manager?.views?.forEach((view) => {
      if (view.displayed === false) return;
      view.expand?.(true);
    });
  }

  private scheduleScrolledContentHeightSync(): void {
    if (this.flow !== "scrolled") return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => this.syncScrolledContentHeight());
    });
  }

  /** 分页/双栏：epub.js 用 gap/2 作为左右留白，与设置项对齐 */
  private getReadingLayoutGap(): number {
    return clampReadingSidePadding(this.settings.readingSidePadding) * 2;
  }

  private getEpubLayoutManager(): EpubLayoutManager | undefined {
    return (this.rendition as { manager?: EpubLayoutManager } | null)?.manager;
  }

  /** 将 settings.readingSidePadding 同步到 epub.js 分页 layout.gap 并重算栏宽 */
  private syncPaginatedLayoutGap(): void {
    if (this.flow !== "paginated" || !this.rendition) return;
    const manager = this.getEpubLayoutManager();
    if (!manager?.settings) return;
    manager.settings.gap = this.getReadingLayoutGap();
    manager.updateLayout?.();
  }

  private applyReadingBodyPaddingInline(body: HTMLElement): void {
    const bodyPadding = this.getReadingBodyPadding();
    const sidePx = `${clampReadingSidePadding(this.settings.readingSidePadding)}px`;
    body.style.removeProperty("padding");
    body.style.removeProperty("padding-left");
    body.style.removeProperty("padding-right");
    body.style.removeProperty("padding-top");
    body.style.removeProperty("padding-bottom");
    body.style.setProperty("padding", bodyPadding, "important");
    body.style.setProperty("padding-left", sidePx, "important");
    body.style.setProperty("padding-right", sidePx, "important");
  }

  private refreshReadingSidePadding(): void {
    this.syncPaginatedLayoutGap();
    this.applyThemeToAllContents();
    if (this.flow === "paginated") {
      this.scheduleResizeRendition();
    }
  }

  private getReadingBodyPadding(): string {
    const side = `${clampReadingSidePadding(this.settings.readingSidePadding)}px`;
    if (this.isToolbarBottom()) {
      return this.flow === "scrolled" ? `0.75em ${side} 0.25em` : `1em ${side} 0.25em`;
    }
    return this.flow === "scrolled" ? `0.75em ${side} 0.25em` : `2em ${side}`;
  }

  private toggleToc() {
    this.tocVisible = !this.tocVisible;
    // 用 CSS 类收起侧边栏，避免 toggleVisibility 在 flex 布局中仍占位
    this.sidebarEl?.toggleClass("is-collapsed", !this.tocVisible);
    this.scheduleResizeRendition();
  }

  private setSidebarMode(mode: "toc" | "search" | "notes" | "bookmarks") {
    this.sidebarMode = mode;
    this.tocEl?.toggleClass("is-hidden", mode !== "toc");
    this.searchEl?.toggleClass("is-hidden", mode !== "search");
    this.notesEl?.toggleClass("is-hidden", mode !== "notes");
    this.bookmarksEl?.toggleClass("is-hidden", mode !== "bookmarks");

    const tabMap: Record<typeof mode, HTMLElement | null> = {
      toc: this.tocTabEl,
      search: this.searchTabEl,
      notes: this.notesTabEl,
      bookmarks: this.bookmarksTabEl,
    };
    for (const [key, tab] of Object.entries(tabMap)) {
      tab?.toggleClass("is-active", key === mode);
    }

    if (mode === "notes") void this.renderNotesPanel();
    if (mode === "search") this.renderSearchPanel();
    if (mode === "bookmarks") void this.renderBookmarksPanel();
  }

  private changeFontSize(delta: number) {
    const next = Math.max(10, Math.min(32, this.settings.fontSize + delta));
    this.applyFontSize(next, true);
  }

  private applyFontSize(size: number, persist: boolean) {
    const next = Math.min(32, Math.max(10, Math.round(size)));
    if (next === this.settings.fontSize) return;
    this.settings.fontSize = next;
    this.fontSize = next;
    if (this.rendition) {
      this.rendition.themes.fontSize(`${this.fontSize}px`);
    }
    if (persist && this.onFontSizeChange) {
      void this.onFontSizeChange(next);
    }
    this.readingSettingsPopover.sync();
  }

  private applyReadingFont(id: ReadingFontId, persist: boolean) {
    const next = normalizeReadingFont(id, this.settings.customFonts);
    const changed =
      next !== normalizeReadingFont(this.settings.readingFont, this.settings.customFonts);
    if (changed) {
      this.settings.readingFont = next;
      if (persist) {
        void this.onReadingFontChange?.(next);
      }
      this.readingSettingsPopover.sync();
    }
    void (async () => {
      await this.readingFontManager.ensureAvailable(next);
      this.applyThemeSafe();
      // 确保异步 FontFace / blob 注入完成（applyTheme 内为 fire-and-forget）
      await this.applyThemeToAllContents();
      this.readingSettingsPopover.sync();
    })();
  }

  private toggleReadingSettingsPopover(anchorEl: HTMLElement): void {
    this.readingSettingsPopover.toggle(anchorEl);
  }

  private dismissReadingSettingsPopover(): void {
    this.readingSettingsPopover.close();
  }

  private changeReadingSidePadding(delta: number) {
    const next = clampReadingSidePadding(this.settings.readingSidePadding + delta);
    this.applyReadingSidePadding(next, true);
  }

  private applyReadingSidePadding(padding: number, persist: boolean) {
    const next = clampReadingSidePadding(padding);
    if (next === clampReadingSidePadding(this.settings.readingSidePadding)) return;
    this.settings.readingSidePadding = next;
    this.refreshReadingSidePadding();
    if (persist && this.onReadingSidePaddingChange) {
      void this.onReadingSidePaddingChange(next);
    }
    this.readingSettingsPopover.sync();
  }

  private resolvedLineHeight(): number {
    return clampLineHeight(this.settings.lineHeight ?? 1.8);
  }

  private resolvedParagraphSpacing(): number {
    return clampParagraphSpacing(this.settings.paragraphSpacing ?? 0);
  }

  private resolvedLetterSpacing(): number {
    return clampLetterSpacing(this.settings.letterSpacing ?? 0);
  }

  private changeLineHeight(delta: number): void {
    this.applyLineHeight(this.resolvedLineHeight() + delta, true);
  }

  private applyLineHeight(value: number, persist: boolean): void {
    const next = clampLineHeight(value);
    if (next === this.resolvedLineHeight() && persist) return;
    this.settings.lineHeight = next;
    this.applyThemeToAllContents();
    if (persist) void this.onLineHeightChange?.(next);
    this.readingSettingsPopover.sync();
  }

  private changeParagraphSpacing(delta: number): void {
    this.applyParagraphSpacing(this.resolvedParagraphSpacing() + delta, true);
  }

  private applyParagraphSpacing(value: number, persist: boolean): void {
    const next = clampParagraphSpacing(value);
    if (next === this.resolvedParagraphSpacing() && persist) return;
    this.settings.paragraphSpacing = next;
    this.applyThemeToAllContents();
    if (persist) void this.onParagraphSpacingChange?.(next);
    this.readingSettingsPopover.sync();
  }

  private changeLetterSpacing(delta: number): void {
    this.applyLetterSpacing(this.resolvedLetterSpacing() + delta, true);
  }

  private applyLetterSpacing(value: number, persist: boolean): void {
    const next = clampLetterSpacing(value);
    if (next === this.resolvedLetterSpacing() && persist) return;
    this.settings.letterSpacing = next;
    this.applyThemeToAllContents();
    if (persist) void this.onLetterSpacingChange?.(next);
    this.readingSettingsPopover.sync();
  }

  private renderSearchPanel(): void {
    if (!this.searchEl) return;
    this.searchEl.empty();

    const toolbar = this.searchEl.createDiv({ cls: "epub-search-toolbar" });
    const inputRow = toolbar.createDiv({ cls: "epub-search-input-row" });
    const input = inputRow.createEl("input", {
      cls: "epub-search-input",
      type: "search",
      attr: { placeholder: t("reader.search.placeholder") },
    });
    input.value = this.searchQuery;
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void this.runBookSearch(input.value);
      if (e.key === "Escape") this.clearBookSearch();
    });

    const clearBtn = inputRow.createEl("button", {
      cls: "epub-toolbar-btn epub-search-clear",
      text: "×",
      attr: {
        type: "button",
        title: t("reader.search.clear"),
        "aria-label": t("reader.search.clear"),
      },
    });
    clearBtn.toggleVisibility(!!this.searchQuery || this.searchHits.length > 0);
    clearBtn.addEventListener("click", () => this.clearBookSearch());

    const searchBtn = toolbar.createEl("button", {
      cls: "epub-toolbar-btn",
      text: t("reader.search.button"),
    });
    searchBtn.addEventListener("click", () => void this.runBookSearch(input.value));

    const nav = toolbar.createDiv({ cls: "epub-search-nav" });
    const prevBtn = nav.createEl("button", { cls: "epub-toolbar-btn", text: "◀" });
    prevBtn.title = t("reader.search.prev");
    prevBtn.addEventListener("click", () => this.navigateSearchHit(-1));
    const nextBtn = nav.createEl("button", { cls: "epub-toolbar-btn", text: "▶" });
    nextBtn.title = t("reader.search.next");
    nextBtn.addEventListener("click", () => this.navigateSearchHit(1));

    const status = this.searchEl.createDiv({ cls: "epub-search-status" });
    if (this.searchRunning) {
      status.setText(t("reader.search.running"));
    } else if (this.searchQuery && this.searchHits.length === 0) {
      status.setText(t("reader.search.noResults"));
    } else if (this.searchHits.length > 0) {
      status.setText(
        t("reader.search.resultCount", {
          current: this.searchHitIndex + 1,
          total: this.searchHits.length,
        })
      );
    }

    const list = this.searchEl.createDiv({ cls: "epub-search-results" });
    this.searchHits.forEach((hit, index) => {
      const item = list.createDiv({
        cls: `epub-search-result${index === this.searchHitIndex ? " is-active" : ""}`,
      });
      const excerptEl = item.createDiv({ cls: "epub-search-excerpt" });
      this.appendHighlightedExcerpt(excerptEl, hit.excerpt, this.searchQuery);
      item.addEventListener("click", () => {
        this.searchHitIndex = index;
        void this.jumpToSearchHit(index);
        this.renderSearchPanel();
      });
    });
  }

  private clearBookSearch(): void {
    this.searchQuery = "";
    this.searchHits = [];
    this.searchHitIndex = -1;
    this.searchRunning = false;
    this.clearSearchHighlight();
    this.renderSearchPanel();
  }

  /** Append excerpt text with query matches wrapped in <mark> (no innerHTML). */
  private appendHighlightedExcerpt(parent: HTMLElement, excerpt: string, query: string): void {
    const q = query.trim();
    if (!q) {
      parent.appendText(excerpt);
      return;
    }
    const lower = excerpt.toLowerCase();
    const needle = q.toLowerCase();
    let start = 0;
    let pos = lower.indexOf(needle);
    while (pos >= 0) {
      if (pos > start) parent.appendText(excerpt.slice(start, pos));
      parent.createEl("mark", {
        cls: "epub-search-hit-mark",
        text: excerpt.slice(pos, pos + needle.length),
      });
      start = pos + needle.length;
      pos = lower.indexOf(needle, start);
    }
    if (start < excerpt.length) parent.appendText(excerpt.slice(start));
  }

  private clearSearchHighlight(): void {
    if (!this.rendition || !this.searchHighlightCfi) {
      this.searchHighlightCfi = null;
      return;
    }
    try {
      this.rendition.annotations.remove(this.searchHighlightCfi, SEARCH_HIGHLIGHT_TYPE);
    } catch {
      /* ignore */
    }
    this.searchHighlightCfi = null;
  }

  private applySearchHitHighlight(cfi: string): void {
    if (!this.rendition || !cfi) return;
    this.clearSearchHighlight();
    try {
      this.rendition.annotations.add(
        SEARCH_HIGHLIGHT_TYPE,
        cfi,
        { id: "ob-epub-search-hit" },
        undefined,
        SEARCH_HIGHLIGHT_CLASS,
        {
          fill: SEARCH_HIGHLIGHT_FILL,
          "fill-opacity": SEARCH_HIGHLIGHT_OPACITY,
          "mix-blend-mode": this.highlightBlendMode(),
        }
      );
      this.searchHighlightCfi = cfi;
    } catch (err) {
      console.warn("ob-epub: search highlight failed", err);
    }
  }

  private async jumpToSearchHit(index: number): Promise<void> {
    const hit = this.searchHits[index];
    if (!hit) return;
    this.searchHitIndex = index;
    await this.navigateToCfi(hit.cfi);
    this.applySearchHitHighlight(hit.cfi);
  }

  private async runBookSearch(query: string): Promise<void> {
    this.searchQuery = query.trim();
    this.searchHits = [];
    this.searchHitIndex = -1;
    this.clearSearchHighlight();
    if (!this.searchQuery || !this.book) {
      this.renderSearchPanel();
      return;
    }
    this.searchRunning = true;
    this.renderSearchPanel();
    try {
      this.searchHits = await searchEpubBook(this.book, this.searchQuery);
      if (this.searchHits.length > 0) {
        await this.jumpToSearchHit(0);
      }
    } catch (err) {
      console.error("ob-epub: book search failed", err);
      new Notice(t("reader.search.failed"));
    } finally {
      this.searchRunning = false;
      this.renderSearchPanel();
    }
  }

  private navigateSearchHit(delta: number): void {
    if (this.searchHits.length === 0) return;
    const next =
      (this.searchHitIndex + delta + this.searchHits.length) % this.searchHits.length;
    void this.jumpToSearchHit(next).then(() => this.renderSearchPanel());
  }

  private async renderBookmarksPanel(): Promise<void> {
    if (!this.bookmarksEl || !this.file) return;
    this.bookmarksEl.empty();
    this.bookmarksEl.createDiv({ cls: "epub-bookmarks-heading", text: t("reader.bookmarks.heading") });

    const bookmarks = this.bookmarkStore.getByFile(this.file.path);
    if (bookmarks.length === 0) {
      this.bookmarksEl.createDiv({ cls: "epub-bookmarks-empty", text: t("reader.bookmarks.empty") });
      return;
    }

    const list = this.bookmarksEl.createDiv({ cls: "epub-bookmarks-list" });
    for (const bookmark of bookmarks) {
      const item = list.createDiv({ cls: "epub-bookmark-item" });
      const preview = bookmark.label?.trim() || bookmark.chapter;
      item.createDiv({ cls: "epub-bookmark-label", text: preview });
      if (bookmark.chapter && bookmark.chapter !== preview) {
        item.createDiv({ cls: "epub-bookmark-chapter", text: bookmark.chapter });
      }
      const actions = item.createDiv({ cls: "epub-bookmark-actions" });
      const jumpBtn = actions.createEl("button", {
        cls: "epub-toolbar-btn",
        text: t("reader.bookmarks.jump"),
      });
      jumpBtn.addEventListener("click", () => void this.navigateToCfi(bookmark.cfi));
      const deleteBtn = actions.createEl("button", {
        cls: "epub-toolbar-btn",
        text: t("reader.bookmarks.remove"),
      });
      deleteBtn.addEventListener("click", async () => {
        await this.bookmarkStore.remove(this.file!.path, bookmark.id);
        this.syncPageBookmarkIndicator();
        void this.renderBookmarksPanel();
      });
    }
  }

  /**
   * Find a bookmark on the currently visible page only.
   * Paginated: CFI within location start..end.
   * Scrolled: DOM geometry vs iframe viewport (~one screen = one page).
   */
  private findBookmarkOnCurrentPage(): EpubBookmark | null {
    if (!this.file || !this.currentCfi) return null;
    const bookmarks = this.bookmarkStore.getByFile(this.file.path);
    if (bookmarks.length === 0) return null;

    if (this.flow === "scrolled") {
      return this.findBookmarkInScrolledViewport(bookmarks);
    }

    const range = this.getVisibleLocationRange();
    if (range) {
      for (const bm of bookmarks) {
        if (cfiSpineKey(bm.cfi) !== cfiSpineKey(range.start)) continue;
        if (compareCfi(bm.cfi, range.start) >= 0 && compareCfi(bm.cfi, range.end) <= 0) {
          return bm;
        }
      }
      return null;
    }

    for (const bm of bookmarks) {
      if (
        cfiProgressMatches(bm.cfi, this.currentCfi, {
          minContentSteps: 3,
          offsetTolerance: 48,
        })
      ) {
        return bm;
      }
    }
    return null;
  }

  /**
   * Among bookmarks whose start position still lies in the scrolled reading viewport
   * (~one screen), pick nearest to the visible top.
   *
   * epub.js scrolled-doc scrolls the manager container while the iframe is expanded to
   * full chapter height — so iframe innerHeight is NOT the visible page. Compare in
   * parent coordinates: iframeRect + rangeRect vs containerRect.
   * Use the range top (bookmark anchor), not full-block overlap, so a tall paragraph
   * does not keep blocking new bookmarks after ~one screen of scroll.
   */
  private findBookmarkInScrolledViewport(bookmarks: EpubBookmark[]): EpubBookmark | null {
    const viewport = this.getScrolledVisibleViewportRect();
    if (!viewport) return null;

    const margin = 8;
    let best: EpubBookmark | null = null;
    let bestDist = Infinity;
    for (const bm of bookmarks) {
      const pageRect = this.getBookmarkPageRect(bm.cfi);
      if (!pageRect) continue;
      const y = pageRect.top;
      if (!(y > viewport.top - margin && y < viewport.bottom - margin)) continue;
      const dist = Math.abs(y - viewport.top);
      if (dist < bestDist) {
        bestDist = dist;
        best = bm;
      }
    }
    return best;
  }

  /** Visible reading area in page coordinates (epub.js manager container). */
  private getScrolledVisibleViewportRect(): DOMRect | null {
    const manager = this.getEpubLayoutManager();
    const container = manager?.container;
    if (container) {
      const rect = container.getBoundingClientRect();
      if (rect.height > 0) return rect;
    }
    // Fallback: reader host (still better than tall iframe innerHeight)
    const host = this.readerEl;
    if (!host) return null;
    const rect = host.getBoundingClientRect();
    return rect.height > 0 ? rect : null;
  }

  /**
   * Bookmark CFI → axis-aligned rect in the parent page coordinate space
   * (iframe local rect translated by the iframe element's page offset).
   */
  private getBookmarkPageRect(cfi: string): { top: number; bottom: number } | null {
    try {
      const range = (this.rendition as { getRange?: (c: string) => Range | null } | null)?.getRange?.(
        cfi
      );
      if (!range) return null;
      const local = range.getBoundingClientRect();
      if (local.width === 0 && local.height === 0 && local.top === 0 && local.bottom === 0) {
        return null;
      }

      const ownerDoc = range.startContainer.ownerDocument;
      const iframe = ownerDoc?.defaultView?.frameElement as HTMLIFrameElement | null;
      if (iframe) {
        const iframeRect = iframe.getBoundingClientRect();
        return {
          top: iframeRect.top + local.top,
          bottom: iframeRect.top + local.bottom,
        };
      }
      // Already in the same coordinate space as the reader
      return { top: local.top, bottom: local.bottom };
    } catch {
      return null;
    }
  }

  /** Visible page CFI range for paginated mode (handles spread arrays). */
  private getVisibleLocationRange(): { start: string; end: string } | null {
    try {
      const raw = this.rendition?.currentLocation?.() as
        | { start?: { cfi?: string }; end?: { cfi?: string } }
        | Array<{ start?: { cfi?: string }; end?: { cfi?: string } }>
        | undefined;
      const page = Array.isArray(raw) ? raw[0] : raw;
      const start = normalizeCfi(page?.start?.cfi || this.currentCfi);
      let end = normalizeCfi(page?.end?.cfi || start);
      if (!start) return null;
      if (compareCfi(end, start) < 0) end = start;
      return { start, end };
    } catch {
      return null;
    }
  }

  /** Prefer live location.start (viewport top) over possibly stale currentCfi. */
  private getViewportTopCfi(): string {
    return normalizeCfi(this.getVisibleLocationRange()?.start || this.currentCfi);
  }

  private extractFirstLineAtLocation(atCfi?: string): string {
    try {
      const cfi = normalizeCfi(atCfi || this.currentCfi);
      if (this.rendition && cfi) {
        const range = (this.rendition as { getRange?: (c: string) => Range | null }).getRange?.(cfi);
        if (range) {
          const node =
            range.startContainer.nodeType === Node.TEXT_NODE
              ? range.startContainer.parentElement
              : (range.startContainer as Element | null);
          const block =
            node?.closest?.("p, li, h1, h2, h3, h4, h5, h6, blockquote, div") ?? node;
          const raw = (block?.textContent ?? "").replace(/\s+/g, " ").trim();
          if (raw) return raw.slice(0, 100);
        }
      }

      const iframe = this.readerEl?.querySelector("iframe") as HTMLIFrameElement | null;
      const text = (iframe?.contentDocument?.body?.innerText ?? "").trim();
      if (!text) return "";
      const first =
        text
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find((s) => s.length > 0) ?? "";
      return first.slice(0, 100);
    } catch {
      return "";
    }
  }

  private ensurePageBookmarkBadge(): void {
    if (!this.readerEl) return;
    if (this.pageBookmarkBadgeEl?.isConnected) return;
    this.pageBookmarkBadgeEl = this.readerEl.createDiv({
      cls: "epub-page-bookmark-badge is-hidden",
      attr: {
        title: t("reader.bookmarks.pageBadge"),
        "aria-label": t("reader.bookmarks.pageBadge"),
      },
    });
    setIcon(this.pageBookmarkBadgeEl, "bookmark");
    this.pageBookmarkBadgeEl.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      void this.toggleBookmarkAtCurrentLocation();
    });
  }

  private syncPageBookmarkIndicator(): void {
    const existing = this.findBookmarkOnCurrentPage();
    const on = !!existing;
    this.pageBookmarkBadgeEl?.toggleClass("is-hidden", !on);
    this.pageBookmarkBadgeEl?.toggleClass("is-active", on);

    if (this.bookmarkToolbarBtn) {
      this.bookmarkToolbarBtn.toggleClass("is-bookmarked", on);
      this.bookmarkToolbarBtn.title = on
        ? t("reader.toolbar.removeBookmark")
        : t("reader.toolbar.addBookmark");
      this.bookmarkToolbarBtn.empty();
      setIcon(this.bookmarkToolbarBtn, on ? "bookmark-check" : "bookmark");
    }
  }

  private async toggleBookmarkAtCurrentLocation(): Promise<void> {
    const cfi = this.getViewportTopCfi();
    if (!this.file || !cfi) {
      new Notice(t("reader.bookmarks.noLocation"));
      return;
    }

    const existing = this.findBookmarkOnCurrentPage();
    if (existing) {
      await this.bookmarkStore.remove(this.file.path, existing.id);
      new Notice(t("reader.bookmarks.removed"));
      this.syncPageBookmarkIndicator();
      if (this.sidebarMode === "bookmarks") void this.renderBookmarksPanel();
      return;
    }

    const firstLine = this.extractFirstLineAtLocation(cfi);
    const chapter = this.currentChapter || unknownChapterLabel();
    const bookmark: EpubBookmark = {
      id: `bm-${Date.now()}`,
      cfi,
      label: firstLine || chapter,
      chapter,
      createdAt: new Date().toISOString(),
    };
    await this.bookmarkStore.add(this.file.path, bookmark);
    new Notice(t("reader.bookmarks.added"));
    this.syncPageBookmarkIndicator();
    if (this.sidebarMode === "bookmarks") void this.renderBookmarksPanel();
  }

  private flowButtonText(): string {
    return this.flow === "paginated"
      ? `📄 ${t("reader.toolbar.flowPaginated")}`
      : `📜 ${t("reader.toolbar.flowScrolled")}`;
  }

  private toggleFlow() {
    this.cancelEdgeTapTurn();
    this.flow = this.flow === "paginated" ? "scrolled" : "paginated";
    this.syncFlowLayoutClass();
    const btn = this.toolbarEl?.querySelector("#epub-flow-btn") as HTMLElement | null;
    if (btn) btn.textContent = this.flowButtonText();

    if (this.file) {
      const savedCfi = this.currentCfi;
      this.destroyBook();
      void this.loadBook(this.file, savedCfi, { preserveFlow: true });
    }
  }

  private safeCleanup(label: string, fn: () => void): void {
    try {
      fn();
    } catch (err) {
      console.error(`ob-epub: cleanup failed (${label})`, err);
    }
  }

  private destroyBook(invalidateSession = true) {
    if (invalidateSession) this.bookGeneration += 1;
    this.safeCleanup("teardownReadingTimeTracking", () => this.teardownReadingTimeTracking());
    this.safeCleanup("dismissContextMenu", () => this.dismissContextMenu());
    this.safeCleanup("dismissReadingSettingsPopover", () => this.dismissReadingSettingsPopover());
    this.safeCleanup("annotationWatcher", () => {
      this.annotationWatcherCleanup?.();
      this.annotationWatcherCleanup = null;
    });
    if (this.highlightRedrawTimer) {
      clearTimeout(this.highlightRedrawTimer);
      this.highlightRedrawTimer = null;
    }
    if (this.highlightSyncTimer) {
      clearTimeout(this.highlightSyncTimer);
      this.highlightSyncTimer = null;
    }
    if (this.navigateGuardTimer) {
      clearTimeout(this.navigateGuardTimer);
      this.navigateGuardTimer = null;
    }
    this.cancelEdgeTapTurn();
    this.navigateGuardCfi = "";
    this.locationHistory = [];
    this.forwardHistory = [];
    this.isHistoryBacking = false;
    this.cachedHighlights = [];
    this.highlightsInitialLoaded = false;
    this.locationsReady = false;
    if (this.file?.path) {
      this.annotationVaultStore.clearChapterOrder(this.file.path);
    }
    this.tocSpineEntries = [];
    this.tocHighlightedChapter = "";
    if (invalidateSession) this.resetNotesFilters();

    this.safeCleanup("resizeObserver", () => {
      this.resizeObserver?.disconnect();
      this.resizeObserver = null;
    });
    this.safeCleanup("keydownHandler", () => {
      const doc = this.navKeyDoc;
      const win = this.navKeyWin;
      if (this.keydownHandler && doc && win) {
        win.removeEventListener("keydown", this.keydownHandler, { capture: true });
        doc.removeEventListener("keydown", this.keydownHandler, { capture: true });
      }
      this.keydownHandler = null;
      if (this.keyupHandler && doc && win) {
        win.removeEventListener("keyup", this.keyupHandler, { capture: true });
        doc.removeEventListener("keyup", this.keyupHandler, { capture: true });
      }
      this.keyupHandler = null;
      this.navKeyDoc = null;
      this.navKeyWin = null;
      this.navKeyDownAt.clear();
    });
    this.safeCleanup("rendition", () => {
      if (this.rendition) {
        this.rendition.destroy();
      }
      this.rendition = null;
      this.themesRegistered = false;
      this.lastRegisteredFontFamily = "";
    });
    this.safeCleanup("book", () => {
      if (this.book) {
        this.book.destroy();
      }
      this.book = null;
    });
    this.safeCleanup("readerEl", () => {
      this.readerMountEl?.empty();
    });
  }

  private async loadBook(
    file: TFile,
    startCfi: string = "",
    opts?: { preserveFlow?: boolean }
  ) {
    if (!this.readerEl || !this.readerMountEl) return;
    this.readerMountEl.empty();
    this.ensurePageBookmarkBadge();
    const generation = this.beginBookSession();
    this.destroyBook(false);
    this.ensurePageBookmarkBadge();

    if (this.progressSaveTimer) {
      clearTimeout(this.progressSaveTimer);
      this.progressSaveTimer = null;
    }

    const resumeCfi = normalizeCfi(startCfi);
    this.blockProgressSave = !!resumeCfi;
    this.isBookInitializing = true;

    const loadingEl = this.readerMountEl.createEl("div", { cls: "epub-loading", text: t("reader.loading") });

    try {
      const arrayBuffer = await this.app.vault.adapter.readBinary(file.path);
      if (this.isBookSessionStale(generation)) return;
      // 移动端 WKWebView 有 jetsam 内存上限，EPUB 会整本解压进内存，
      // 超大文件（如漫画/扫描版）可能被系统回收，提前提示用户
      if (Platform.isMobile && file.stat.size > 100 * 1024 * 1024) {
        new Notice(t("notice.largeFileMobile"), 8000);
      }
      this.book = ePub(arrayBuffer as ArrayBuffer);

      await this.book.ready;
      if (this.isBookSessionStale(generation)) return;

      // Strip scripts at parse time; inline blob stylesheets before iframe srcdoc load.
      this.book.spine.hooks.content.register((doc: Document) => {
        if (this.isBookSessionStale(generation)) return;
        stripExecutableFromDocument(doc);
        // 在章节文档进入 iframe 前同步注入 @font-face，避免首帧回退系统字体
        this.injectReadingThemeIntoDocument(
          doc,
          this.readingFontManager.getFontFaceCssSync(
            normalizeReadingFont(this.settings.readingFont, this.settings.customFonts)
          )
        );
      });
      await this.book.replacements();
      if (this.isBookSessionStale(generation)) return;
      this.book.spine.hooks.serialize.register(async (_output: string, section: { output?: string }) => {
        if (this.isBookSessionStale(generation)) return;
        const html = section.output ?? _output;
        try {
          const prepared = await prepareSectionHtmlForSpine(html);
          if (!this.isBookSessionStale(generation)) section.output = prepared;
        } catch (err) {
          console.warn("ob-epub: section sanitize failed", err);
        }
      });

      loadingEl.remove();

      await this.loadTocData();
      if (this.isBookSessionStale(generation)) return;

      if (this.file) {
        this.annotationVaultStore.setChapterOrder(
          this.file.path,
          this.tocSpineEntries.map((e) => e.key)
        );
        await this.annotationVaultStore.rewriteExcerptGrouping(this.file.path);
        if (this.isBookSessionStale(generation)) return;
      }

      if (!opts?.preserveFlow) {
        this.applyPublicationReadingHints();
      }

      // 等一帧确保 readerEl 已有真实布局尺寸
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (this.isBookSessionStale(generation)) return;

      const rect = this.readerEl.getBoundingClientRect();
      const w = Math.max(rect.width || 600, 300);
      const h = Math.max(rect.height || 500, 200);

      // Render
      const renderOpts: Record<string, unknown> = {
        flow: this.flow === "scrolled" ? "scrolled-doc" : "paginated",
        width: w,
        height: h,
        // iOS WKWebView（WebKit bug 218086）会拦截宿主注入 sandbox（无 allow-scripts）
        // iframe 的事件监听回调，导致移动端选区菜单、链接点击、触摸翻页全部失效；
        // 桌面 Chromium 按规范放行所以无感。打开 allow-scripts 规避，章节内脚本安全
        // 由 prepareSectionHtmlForSpine 注入的 CSP meta（script-src 'none'）兜底。
        allowScriptedContent: true,
        ignoreClass: CFI_IGNORE_CLASSES,
      };
      if (this.isFixedLayout) {
        renderOpts.flow = "paginated";
        renderOpts.spread = "none";
      }
      this.rendition = this.book.renderTo(this.readerMountEl, renderOpts);
      // Apply font size
      this.rendition.themes.fontSize(`${this.fontSize}px`);

      // 预热字体 CSS 缓存，后续换章可同步注入 @font-face
      await this.readingFontManager.ensureAvailable(
        normalizeReadingFont(this.settings.readingFont, this.settings.customFonts),
        { quiet: true }
      );
      await this.readingFontManager.buildFontFaceCss(
        normalizeReadingFont(this.settings.readingFont, this.settings.customFonts)
      );
      if (this.isBookSessionStale(generation)) return;

      // Apply theme CSS variables
      this.applyTheme();

      // Register selection listener
      this.rendition.on("selected", (cfiRange: string, contents: any) => {
        const selection = contents?.window?.getSelection();
        const text = selection?.toString() ?? "";
        if (text.trim()) {
          this.selectedText = text.trim();
          this.selectedCfi = cfiRange;
          this.selectedImages = this.collectSelectionImages(contents);
          this.showContextMenu(contents);
        }
      });

      // Click on an existing drawn line / note → edit menu
      this.rendition.on("markClicked", (cfiRange: string, data?: { id?: string }) => {
        void this.handleHighlightMarkClick(data?.id ?? "", cfiRange);
      });

      // Mouse wheel + keyboard navigation (bound inside each iframe document)
      // 注意：不得返回 Promise。epub.js 会等 content hook 全部 resolve 才 show；
      // 换章时旧 view 已卸，若此处 await 字体会造成空白闪烁。
      this.rendition.hooks.content.register((contents: { document?: Document }) => {
        if (this.isBookSessionStale(generation)) return;
        try {
          const fontId = normalizeReadingFont(this.settings.readingFont, this.settings.customFonts);
          this.injectReadingThemeIntoDocument(
            contents?.document,
            this.readingFontManager.getFontFaceCssSync(fontId)
          );
          this.applyFixedLayoutStyles(contents?.document);
          this.attachContentNavigation(contents);
        } catch (err) {
          console.warn("ob-epub: content hook (sync) failed", err);
        }
        void this.finalizeContentDocument(contents, generation);
      });

      // Track location changes
      this.rendition.on("relocated", (location: any) => {
        // 初始化已结束后仍阻塞保存 → 视为异常残留，解除以免进度永久不写
        if (!this.isBookInitializing && this.blockProgressSave) {
          this.blockProgressSave = false;
        }
        this.currentCfi = normalizeCfi(location?.start?.cfi);
        this.syncChapterFromLocation(location);
        this.applyProgressFromLocation(location);
        this.syncPageBookmarkIndicator();
        if (!this.isNavigating) {
          this.scheduleHighlightSync();
        }
      });

      // Draw highlights only after epub.js finishes rendering the page iframe.
      this.rendition.on("rendered", () => {
        // 新视图渲染后旧覆盖层与新 iframe 坐标错位，清理避免残留
        this.dismissContextMenu();
        if (this.isNavigating) return;
        this.scheduleScrolledContentHeightSync();
        if (this.highlightRedrawTimer) clearTimeout(this.highlightRedrawTimer);
        this.highlightRedrawTimer = setTimeout(() => {
          this.highlightRedrawTimer = null;
          if (!this.highlightsInitialLoaded) {
            void this.refreshHighlights().then(() => {
              this.highlightsInitialLoaded = true;
              this.scheduleHighlightSync();
              if (this.searchHighlightCfi) {
                this.applySearchHitHighlight(this.searchHighlightCfi);
              }
            });
          } else {
            // Re-sync after layout changes (resize / re-render) to fix orphan marks.
            this.scheduleHighlightSync();
            if (this.searchHighlightCfi) {
              this.applySearchHitHighlight(this.searchHighlightCfi);
            }
          }
        }, 150);
      });

      await this.rendition.started;
      this.syncPaginatedLayoutGap();

      // Navigate to saved position or start (highlights load on first "rendered")
      if (resumeCfi) {
        const savedProgress = this.progressStore.getProgress(file.path);
        try {
          await this.rendition.display(resumeCfi);
          const arrived = await this.waitForResumeCfi(resumeCfi, 5000);
          if (arrived) {
            this.finishBookInit({ allowProgressSave: true });
          } else {
            await this.rendition.display(resumeCfi);
            const retry = await this.waitForResumeCfi(resumeCfi, 3000);
            if (retry) {
              this.finishBookInit({ allowProgressSave: true });
            } else {
              console.warn("ob-epub: resume timed out, keeping saved progress", resumeCfi);
              if (savedProgress) this.updateProgressBar(savedProgress.percent);
              // 必须解除 block，否则后续翻页/停留都不会写进度与阅读时长
              this.finishBookInit({ allowProgressSave: true });
            }
          }
        } catch (err) {
          console.warn("ob-epub: resume CFI failed", resumeCfi, err);
          try {
            await this.rendition.display();
          } catch (fallbackErr) {
            console.error("ob-epub: fallback display failed", fallbackErr);
          }
          if (savedProgress) this.updateProgressBar(savedProgress.percent);
          this.finishBookInit({ allowProgressSave: true });
        }
      } else {
        this.finishBookInit({ allowProgressSave: true });
        await this.rendition.display();
      }

      const loc = await Promise.resolve(this.rendition.currentLocation?.());
      this.syncChapterFromLocation(loc ?? undefined);

      if (!this.isBookInitializing) {
        this.beginReadingTimeTracking(file);
      }

      // epub.js 的 percentage 依赖 locations 索引，需在后台生成
      void this.book.locations.generate(1600).then(async () => {
        if (this.isBookSessionStale(generation)) return;
        this.locationsReady = true;
        await this.applyProgressFromCurrentLocation();
      }).catch((err) => {
        console.warn("ob-epub: locations generation failed", err);
      });

      // Register vault file watcher for external edits
      if (this.annotationsEnabled()) {
        this.annotationWatcherCleanup = this.annotationVaultStore.watchFile(
          file.path,
          () => this.refreshHighlights()
        );
      }

      // Keyboard navigation at the host level
      this.registerKeyboardNavigation();

      this.renderToc();

      // Refresh notes panel if currently shown
      if (this.sidebarMode === "notes") this.renderNotesPanel();
    } catch (err) {
      loadingEl.textContent = t("reader.loadFailed", { error: String(err) });
      console.error("EPUB load error:", err);
    } finally {
      if (this.isBookSessionStale(generation)) {
        loadingEl.remove();
      }
    }
  }

  private finishBookInit(opts: { allowProgressSave: boolean }): void {
    this.isBookInitializing = false;
    if (opts.allowProgressSave) {
      this.blockProgressSave = false;
    }
  }

  // ---------- Navigation: wheel + keyboard ----------

  /**
   * content hook 的异步收尾：不阻塞 epub.js show。
   * 内联被 CSP 拦截的 stylesheet，并在字体 CSS 缓存未命中时补注入。
   */
  private async finalizeContentDocument(
    contents: { document?: Document },
    generation: number
  ): Promise<void> {
    if (this.isBookSessionStale(generation)) return;
    try {
      const fontId = normalizeReadingFont(this.settings.readingFont, this.settings.customFonts);
      const before = this.readingFontManager.getFontFaceCssSync(fontId);
      await this.inlineBlockedStylesheets(contents);
      if (this.isBookSessionStale(generation)) return;
      await this.readingFontManager.ensureAvailable(fontId, { quiet: true });
      const fontFaceCss = await this.readingFontManager.buildFontFaceCss(fontId);
      if (this.isBookSessionStale(generation)) return;
      if (fontFaceCss !== before) {
        this.injectReadingThemeIntoDocument(contents?.document, fontFaceCss);
      }
      await this.readingFontManager.applyCustomFontToDocument(
        contents?.document,
        (contents as { window?: Window }).window ?? contents?.document?.defaultView
      );
    } catch (err) {
      console.warn("ob-epub: content finalize failed", err);
    }
  }

  /** Obsidian CSP blocks blob:/data: stylesheet links in EPUB iframes. */
  private async inlineBlockedStylesheets(contents: any): Promise<void> {
    if (!contents?.document || !contents?.content || !contents?.window) return;
    const doc: Document = contents.document;
    stripExecutableFromDocument(doc);

    const links = Array.from(doc.querySelectorAll('link[rel="stylesheet"]'));
    for (const node of links) {
      const link = node as HTMLLinkElement;
      const href = link.getAttribute("href");
      if (!href || !isBlockedStylesheetHref(href)) continue;
      try {
        const css = await readStylesheetHref(href);
        if (!css) {
          link.remove();
          continue;
        }
        const style = doc.createElement("style");
        style.setAttribute("data-ob-epub-inlined", "1");
        style.textContent = css;
        link.parentNode?.insertBefore(style, link);
        link.remove();
      } catch (err) {
        console.warn("ob-epub: inline stylesheet failed", href, err);
        link.remove();
      }
    }
  }

  private attachContentNavigation(contents: any) {
    const doc: Document | undefined = contents?.document;
    if (!doc) return;

    doc.addEventListener(
      "wheel",
      (e: WheelEvent) => {
        if (this.flow !== "paginated" || !this.rendition) return;
        e.preventDefault();
        // 批注框/浮球存在时翻页：先把未提交的批注自动保存，再正常翻页
        this.commitPendingNoteBeforePageTurn();
        if (this.wheelCooldown) return;
        this.wheelAccum += e.deltaY;
        const threshold = 30;
        if (this.wheelAccum > threshold) {
          this.wheelAccum = 0;
          this.turnPage("next");
        } else if (this.wheelAccum < -threshold) {
          this.wheelAccum = 0;
          this.turnPage("prev");
        }
      },
      { passive: false }
    );

    doc.addEventListener("keydown", (e: KeyboardEvent) => this.handleNavKey(e));

    // iOS WKWebView：长按/选词会同时弹出原生菜单与自绘选区菜单，移动端拦截
    // contextmenu 抑制原生菜单；桌面右键行为不变
    if (Platform.isMobile) {
      doc.addEventListener("contextmenu", (e: MouseEvent) => e.preventDefault());
    }

    // 内容内链接（脚注、章内锚点）由 epub.js 自行 display，捕获阶段先记录当前位置，
    // 这样才能用 Alt+← 回到点击链接前的那一页。
    doc.addEventListener(
      "click",
      (e: MouseEvent) => {
        const target = e.target as Element | null;
        const anchor = target && typeof target.closest === "function" ? target.closest("a[href]") : null;
        if (!anchor) return;
        const href = anchor.getAttribute("href") || "";
        if (!href || href.startsWith("mailto:") || href.includes("://")) return;
        this.rememberLocationBeforeJump();
      },
      { capture: true }
    );

    // 点击正文后把焦点交回宿主文档：sandbox iframe 内的 keydown 不可靠，
    // 只靠 iframe 监听会出现「点正文后方向键失效、点目录后才正常」。
    const win: Window | null = contents?.window ?? doc.defaultView;
    doc.addEventListener(
      "pointerup",
      () => {
        if (!win) return;
        const sel = win.getSelection?.();
        if (sel && sel.rangeCount > 0 && !sel.isCollapsed) return; // 选词时保留 iframe 焦点
        (win.frameElement as HTMLElement | null)?.blur();
      },
      { passive: true }
    );

    this.attachSelectionTracking(contents);
    this.attachTouchPageNavigation(contents);

    if (doc.documentElement.getAttribute("data-ob-epub-settings-dismiss") !== "1") {
      doc.documentElement.setAttribute("data-ob-epub-settings-dismiss", "1");
      doc.addEventListener(
        "pointerdown",
        () => {
          if (this.readingSettingsPopover.isOpen()) {
            this.dismissReadingSettingsPopover();
          }
        },
        { capture: true }
      );
    }
  }

  /** 拖选过程中实时画强调色覆盖层，避免松手后才变色 */
  private attachSelectionTracking(contents: {
    document?: Document;
    window?: Window;
  }) {
    const doc = contents.document;
    if (!doc?.documentElement) return;
    if (doc.documentElement.getAttribute("data-ob-epub-sel-track") === "1") return;
    doc.documentElement.setAttribute("data-ob-epub-sel-track", "1");

    const schedule = () => {
      if (this.selectionPaintRaf != null) return;
      this.selectionPaintRaf = window.requestAnimationFrame(() => {
        this.selectionPaintRaf = null;
        this.syncLiveSelectionOverlay(contents);
      });
    };

    doc.addEventListener("selectionchange", schedule);
  }

  private syncLiveSelectionOverlay(contents: {
    document?: Document;
    window?: Window;
  }) {
    const sel = contents.window?.getSelection?.();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
      // 菜单打开时保留覆盖层，直到 dismiss
      if (!this.contextMenu) this.clearSelectionOverlay();
      return;
    }
    // 双击选词会先产生非折叠选区：撤销待执行的边缘轻触翻页，避免选词时误翻页
    this.cancelEdgeTapTurn();
    this.paintSelectionOverlay(contents);
  }

  /**
   * 触屏/手写笔：分页模式下轻触左右边缘或横向滑动翻页。
   * 鼠标不参与，避免影响桌面端点选文字；拖选文字或点中链接/标注时不翻页。
   * 轻触页面中间（非边缘非链接/标注）→ 呼出/收起目录侧栏（issue #16）。
   */
  private attachTouchPageNavigation(contents: {
    document?: Document;
    window?: Window;
  }) {
    const doc = contents.document;
    const win = contents.window;
    if (!doc?.documentElement || !win) return;
    if (doc.documentElement.getAttribute("data-ob-epub-touch-nav") === "1") return;
    doc.documentElement.setAttribute("data-ob-epub-touch-nav", "1");

    let start: { x: number; y: number; time: number; pointerId: number } | null = null;
    const clearStart = () => {
      start = null;
    };

    doc.addEventListener(
      "pointerdown",
      (e: PointerEvent) => {
        // 任何新手势都先撤销上一次轻触的延迟翻页（第二击即双击选词）
        this.cancelEdgeTapTurn();
        if (e.pointerType === "mouse" || !e.isPrimary) {
          clearStart();
          return;
        }
        const viewport = this.getTouchViewport(win, doc);
        start = {
          x: viewport.left + e.clientX,
          y: viewport.top + e.clientY,
          time: Date.now(),
          pointerId: e.pointerId,
        };
      },
      { passive: true }
    );

    doc.addEventListener("pointercancel", clearStart, { passive: true });

    doc.addEventListener(
      "pointerup",
      (e: PointerEvent) => {
        const gestureStart = start;
        clearStart();
        if (!gestureStart || gestureStart.pointerId !== e.pointerId) return;
        if (e.pointerType === "mouse" || !e.isPrimary) return;
        if (this.flow !== "paginated" || this.contextMenu || this.wheelCooldown) return;
        // 批注框/浮球存在时触屏翻页/呼出目录：先自动保存未提交批注
        this.commitPendingNoteBeforePageTurn();
        if (this.isPageTurnBlockedTarget(e.target)) return;

        const selection = win.getSelection?.();
        if (selection && selection.rangeCount > 0 && !selection.isCollapsed) return;

        const viewport = this.getTouchViewport(win, doc);
        const gesture = classifyTouchGesture({
          startX: gestureStart.x,
          startY: gestureStart.y,
          endX: viewport.left + e.clientX,
          endY: viewport.top + e.clientY,
          elapsedMs: Date.now() - gestureStart.time,
          viewportWidth: viewport.width,
          rtl: this.isRtlDirection(),
        });
        if (!gesture.direction && gesture.kind !== "menu") return;
        if (gesture.kind === "swipe" && gesture.direction) {
          this.cancelEdgeTapTurn();
          this.turnPage(gesture.direction);
        } else if (gesture.kind === "menu") {
          // 轻触页面中间：呼出/收起目录侧栏（issue #16）
          this.cancelEdgeTapTurn();
          this.toggleToc();
        } else if (gesture.direction) {
          this.scheduleEdgeTapTurn(gesture.direction);
        }
      },
      { passive: true }
    );
  }

  /**
   * 内容 iframe 内的指针坐标 → 阅读区局部坐标。
   * 分页模式下 epub.js 的章节 iframe 宽度是「可视页宽 × 章节页数」，靠容器
   * scrollLeft 平移翻页，所以 iframe 内的 clientX 与 win.innerWidth 都不是
   * 可视页坐标系；必须借 frameElement 的边界换算回阅读区再判定左右边缘。
   */
  private getTouchViewport(
    win: Window,
    doc: Document
  ): { left: number; top: number; width: number } {
    const area = this.readerEl?.getBoundingClientRect();
    const frame = win.frameElement as HTMLElement | null;
    const frameRect = frame?.getBoundingClientRect();
    if (frameRect && area && area.width > 0) {
      return {
        left: frameRect.left - area.left,
        top: frameRect.top - area.top,
        width: area.width,
      };
    }
    return {
      left: 0,
      top: 0,
      width: win.innerWidth || doc.documentElement.clientWidth,
    };
  }

  /** 延迟 260ms 再翻页；期间再次轻触边缘视为双击选词，取消翻页 */
  private scheduleEdgeTapTurn(dir: "prev" | "next") {
    if (this.edgeTapTimer != null) {
      this.cancelEdgeTapTurn();
      return;
    }
    this.edgeTapTimer = window.setTimeout(() => {
      this.edgeTapTimer = null;
      if (this.isClosing || !this.rendition) return;
      this.turnPage(dir);
    }, EDGE_TAP_CONFIRM_MS);
  }

  private cancelEdgeTapTurn() {
    if (this.edgeTapTimer != null) {
      window.clearTimeout(this.edgeTapTimer);
      this.edgeTapTimer = null;
    }
  }

  private isRtlDirection(): boolean {
    const meta = (
      this.book as unknown as
        | { package?: { metadata?: { direction?: string } } }
        | null
    )?.package?.metadata;
    return meta?.direction === "rtl";
  }

  private isPageTurnBlockedTarget(target: EventTarget | null): boolean {
    const el = target as Element | null;
    if (!el || typeof el.closest !== "function") return false;
    return Boolean(
      el.closest(
        `a[href], [ref="${HIGHLIGHT_CLASS}"], [ref="${SEARCH_HIGHLIGHT_CLASS}"], .epubjs-hl, .epubjs-ul, .${NOTE_ICON_CLASS}`
      )
    );
  }

  private turnPage(dir: "next" | "prev") {
    // 翻页放弃未落库的多段画线会话（#18 方式二：会话仅在同一页菜单闭环内有效）
    this.resetMergeSession();
    if (!this.rendition) return;
    this.cancelEdgeTapTurn();
    // 翻页前清理上一页的选中覆盖层与上下文菜单，避免跨章节残留蓝色高亮
    this.dismissContextMenu();
    this.blockProgressSave = false;
    this.isBookInitializing = false;
    this.wheelCooldown = true;
    const p = dir === "next" ? this.rendition.next() : this.rendition.prev();
    Promise.resolve(p).finally(() => {
      window.setTimeout(() => {
        this.wheelCooldown = false;
      }, 180);
    });
  }

  /** 处理翻页与历史按键，返回是否已消费；scope 与 document 两条通道共用，避免重复翻页 */
  private handleNavKey(e: KeyboardEvent): boolean {
    const state = e as KeyboardEvent & { __obEpubNavHandled?: boolean };
    if (state.__obEpubNavHandled) return true;
    // 同时兼容 code / key / keyCode：部分输入法或布局下 code 会是 "Unidentified"
    const isLeft = e.code === "ArrowLeft" || e.key === "ArrowLeft" || e.keyCode === 37;
    const isRight = e.code === "ArrowRight" || e.key === "ArrowRight" || e.keyCode === 39;
    const isPgUp = e.code === "PageUp" || e.key === "PageUp" || e.keyCode === 33;
    const isPgDn = e.code === "PageDown" || e.key === "PageDown" || e.keyCode === 34;
    // 批注框/浮球存在时键盘翻页：先自动保存未提交批注，再正常处理
    if ((isLeft || isRight || isPgUp || isPgDn) && this.pendingNoteCfis.length > 0) {
      this.commitPendingNoteBeforePageTurn();
    }
    // Alt+← / Alt+→：在跳转历史中后退/前进（如脚注 → 原文 → 注文）
    if (e.altKey && isLeft) {
      if (this.locationHistory.length === 0) return false;
      state.__obEpubNavHandled = true;
      e.preventDefault();
      void this.goBackInHistory();
      return true;
    }
    if (e.altKey && isRight) {
      if (this.forwardHistory.length === 0) return false;
      state.__obEpubNavHandled = true;
      e.preventDefault();
      void this.goForwardInHistory();
      return true;
    }
    if (isRight || isPgDn) {
      state.__obEpubNavHandled = true;
      e.preventDefault();
      this.turnPage("next");
      return true;
    }
    if (isLeft || isPgUp) {
      state.__obEpubNavHandled = true;
      e.preventDefault();
      this.turnPage("prev");
      return true;
    }
    return false;
  }

  private registerKeyboardNavigation() {
    if (this.keydownHandler) return;
    const doc = this.containerEl.ownerDocument;
    const win = doc.defaultView ?? window;
    this.navKeyDoc = doc;
    this.navKeyWin = win;
    // Obsidian/Electron 会把「裸方向键」用于组件焦点导航，事件在到达 JS 前就被消费
    // （实测 window/document 捕获与 keyup 均收不到），插件无法截获；因此这里主要
    // 承接 PageUp/PageDown 与 Alt+方向键，方向键分支只在未被系统拦截的环境生效。
    const handle = (phase: "keydown" | "keyup") => (e: KeyboardEvent) => {
      const id = `${e.code || e.key}|${e.altKey ? "alt" : ""}`;
      if (phase === "keyup") {
        const at = this.navKeyDownAt.get(id);
        if (at != null && Date.now() - at < 500) return; // keydown 已处理，避免翻两页
      }
      if (isTextEntryTarget(doc)) return;
      if (!this.containerEl.isShown()) return;
      if (this.app.workspace.getActiveViewOfType(EpubReaderView) !== this) return;
      if (!this.handleNavKey(e)) return;
      if (phase === "keydown") this.navKeyDownAt.set(id, Date.now());
      e.stopPropagation();
    };
    this.keydownHandler = handle("keydown");
    this.keyupHandler = handle("keyup");
    win.addEventListener("keydown", this.keydownHandler, { capture: true });
    doc.addEventListener("keydown", this.keydownHandler, { capture: true });
    win.addEventListener("keyup", this.keyupHandler, { capture: true });
    doc.addEventListener("keyup", this.keyupHandler, { capture: true });
  }

  private cssVar(name: string, fallback: string): string {
    const v = getComputedStyle(document.body).getPropertyValue(name).trim();
    return v || fallback;
  }

  private resolveReadingFontCss(): string {
    const obsidianFallback = this.cssVar(
      "--font-text",
      '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif'
    );
    return resolveReadingFontFamily(this.settings, obsidianFallback);
  }

  private async setReadingTheme(id: ReadingThemeId) {
    this.readingTheme = id;
    this.readingSettingsPopover.sync();
    this.applyThemeSafe();
    // 混合模式随亮/暗主题变化，需重画标注层
    void this.refreshHighlights();
    if (this.onReadingThemeChange) {
      try {
        await this.onReadingThemeChange(id);
      } catch (err) {
        console.warn("ob-epub: save reading theme failed", err);
      }
    }
  }

  private resolveThemeColors(): {
    background: string;
    textColor: string;
    linkColor: string;
    selectionBg: string;
    accent: string;
  } {
    const isDark = document.body.hasClass("theme-dark");
    if (this.readingTheme === "obsidian") {
      return {
        background: this.cssVar("--background-primary", isDark ? "#1e1e1e" : "#ffffff"),
        textColor: this.cssVar("--text-normal", isDark ? "#dcddde" : "#1a1a1a"),
        linkColor: this.cssVar("--link-color", "#5b8def"),
        selectionBg: this.cssVar(
          "--text-selection",
          isDark ? "rgba(123,104,238,0.55)" : "rgba(123,104,238,0.4)"
        ),
        accent: this.cssVar("--interactive-accent", "#7b68ee"),
      };
    }

    const theme = getReadingThemes().find((themeDef) => themeDef.id === this.readingTheme)!;
    return {
      background: theme.background,
      textColor: theme.text,
      linkColor: theme.link,
      selectionBg: theme.selection,
      accent: this.cssVar("--interactive-accent", "#7b68ee"),
    };
  }

  private buildThemeRules(
    background: string,
    textColor: string,
    linkColor: string,
    selectionBg: string,
    fontFamily: string
  ): Record<string, Record<string, string>> {
    const bodyPadding = this.getReadingBodyPadding();
    return {
      "html, body": {
        background: `${background} !important`,
        color: `${textColor} !important`,
      },
      body: {
        "font-family": `${fontFamily} !important`,
        "line-height": String(this.resolvedLineHeight()),
        "letter-spacing": `${this.resolvedLetterSpacing()}px`,
        padding: bodyPadding,
      },
      "body p, body li, body blockquote, body div": {
        "margin-bottom": `${this.resolvedParagraphSpacing()}px`,
      },
      // EPUB 内嵌样式常在子元素上写死 color/font，仅设置 body 无法覆盖
      "body *": {
        color: `${textColor} !important`,
        "font-family": `${fontFamily} !important`,
      },
      "body a[href], body a[href] *": {
        color: `${linkColor} !important`,
      },
      "*": {
        "-webkit-user-select": "text !important",
        "user-select": "text !important",
        // 触屏（iOS WKWebView）：禁用长按链接/图片时弹出的原生 callout 与点击高亮，
        // 避免与自绘选区菜单/标注覆盖层双重呼出（issue #16 移动端适配）
        "-webkit-touch-callout": "none !important",
        "-webkit-tap-highlight-color": "transparent !important",
      },
      // 原生选区透明，高亮由 selection overlay 统一绘制
      // 注意：不要加 ::-moz-selection，Chromium 的 insertRule 会抛 SyntaxError（每次加载刷屏）
      "::selection": { background: "transparent", color: "inherit" },
    };
  }

  /** 覆盖 EPUB 内嵌 max-width / margin:auto，使正文尽量占满阅读区 */
  private appendFullWidthContentRules(
    blocks: string[],
    root: string,
    opts?: { preserveBodyWidth?: boolean }
  ): void {
    const wideBlocks =
      "p,div,section,article,main,blockquote,figure,header,footer,nav,aside,table,center";
    const bodyWidthRule = opts?.preserveBodyWidth ? "" : "width:100% !important;";
    blocks.push(
      `${root}{max-width:none !important;margin:0 !important;${bodyWidthRule}box-sizing:border-box !important}`,
      `${root} > *{max-width:none !important;margin-left:0 !important;margin-right:0 !important;width:100% !important;box-sizing:border-box !important}`,
      `${wideBlocks.split(",").map((tag) => `${root} ${tag}`).join(",")}{max-width:none !important;margin-left:0 !important;margin-right:0 !important;width:100% !important;box-sizing:border-box !important}`,
      `${root} [class]{max-width:none !important;margin-left:0 !important;margin-right:0 !important;width:100% !important;box-sizing:border-box !important}`,
      `${root} [style*="max-width"]{max-width:none !important}`,
      `${root} table{max-width:100% !important;width:100% !important}`,
      `${root} img,${root} svg,${root} video{max-width:100% !important;width:auto !important;height:auto !important}`,
      // 上面 [class] 的 width:100% 特异性 (0,2,2) 高于媒体自保规则 (0,1,3)，会把带
      // class 的 img/svg 拉满列宽，小图与装饰图被拉伸（issue #15）。追加同属性
      // 选择器 (0,2,3) 恢复固有尺寸；超大图仍由 max-width:100% 钳制到列宽。
      `${root} img[class],${root} svg[class],${root} video[class],${root} canvas[class]{max-width:100% !important;width:auto !important;height:auto !important}`
    );
  }

  /** 高优先级选择器，覆盖 EPUB 内嵌 stylesheet 中的 color/background 规则 */
  private buildInjectedThemeCss(
    background: string,
    textColor: string,
    linkColor: string,
    selectionBg: string,
    fontFamily: string,
    fontFaceCss = ""
  ): string {
    const root = `html[${READING_THEME_ATTR}] body`;
    const bodyPadding = this.getReadingBodyPadding();
    const sidePx = `${clampReadingSidePadding(this.settings.readingSidePadding)}px`;
    const lineHeight = this.resolvedLineHeight();
    const letterSpacing = this.resolvedLetterSpacing();
    const paragraphSpacing = this.resolvedParagraphSpacing();
    const blocks: string[] = [];
    if (fontFaceCss) blocks.push(fontFaceCss);
    blocks.push(
      `${root}{background:${background} !important;color:${textColor} !important;font-family:${fontFamily} !important;line-height:${lineHeight};letter-spacing:${letterSpacing}px;padding:${bodyPadding};padding-left:${sidePx} !important;padding-right:${sidePx} !important;box-sizing:border-box}`,
      `${root} *{color:${textColor} !important;font-family:${fontFamily} !important;-webkit-user-select:text !important;user-select:text !important}`,
      `${root} p,${root} li,${root} blockquote{margin-bottom:${paragraphSpacing}px !important}`,
      // 仅真实链接（带 href）使用链接色；无 href 的命名锚点不应染色
      `${root} a[href],${root} a[href] *{color:${linkColor} !important}`,
      // 原生选区透明：拖选与菜单态统一走 epub-selection-overlay，避免颜色跳变
      `${root} ::selection{background:transparent !important;color:inherit !important}`,
      `${root} ::-moz-selection{background:transparent !important;color:inherit !important}`,
    );
    this.appendFullWidthContentRules(blocks, root, {
      preserveBodyWidth: this.flow === "paginated",
    });
    if (this.flow === "scrolled") {
      blocks.push(
        `html[${READING_THEME_ATTR}]{max-width:none !important;margin:0 !important;width:100% !important}`,
        `html[${READING_THEME_ATTR}],html[${READING_THEME_ATTR}] body{min-height:0 !important;height:auto !important}`,
        `${root}{margin-bottom:0 !important}`
      );
    } else {
      // 分页模式：横向手势交给翻页逻辑，避免触屏横向拖动原生滚动整章
      blocks.push(`html[${READING_THEME_ATTR}]{touch-action:pan-y pinch-zoom}`);
    }
    return blocks.join("\n");
  }

  private injectReadingThemeIntoDocument(
    doc: Document | null | undefined,
    fontFaceCss = ""
  ): void {
    if (!doc?.documentElement || !doc.head) return;

    try {
      const fontFamily = this.resolveReadingFontCss();
      const { background, textColor, linkColor, selectionBg } = this.resolveThemeColors();

      doc.documentElement.setAttribute(READING_THEME_ATTR, this.readingTheme);

      // epub.js 分页模式 columns() 会写带 !important 的内联 padding，需用同级 inline 覆盖
      if (doc.body) {
        this.applyReadingBodyPaddingInline(doc.body);
      }

      let styleEl = doc.getElementById(READING_THEME_STYLE_ID) as HTMLStyleElement | null;
      const css = this.buildInjectedThemeCss(
        background,
        textColor,
        linkColor,
        selectionBg,
        fontFamily,
        fontFaceCss
      );
      if (!styleEl) {
        styleEl = doc.createElement("style");
        styleEl.id = READING_THEME_STYLE_ID;
        styleEl.textContent = css;
        doc.head.appendChild(styleEl);
      } else if (styleEl.textContent !== css) {
        // 就地更新，避免 remove 后短暂无样式造成空白闪烁
        styleEl.textContent = css;
      }
    } catch (err) {
      console.warn("ob-epub: inject reading theme failed", err);
    }
  }

  private async applyThemeToAllContents(): Promise<void> {
    if (!this.rendition) return;
    try {
      const fontId = normalizeReadingFont(this.settings.readingFont, this.settings.customFonts);
      // 先同步注入缓存，再异步刷新，避免换章后主题刷新时闪一下
      const cached = this.readingFontManager.getFontFaceCssSync(fontId);
      const contents = this.rendition.getContents() as Array<{
        document?: Document;
        window?: Window;
      }>;
      if (!Array.isArray(contents)) return;
      for (const content of contents) {
        this.injectReadingThemeIntoDocument(content?.document, cached);
      }
      const fontFaceCss = await this.readingFontManager.buildFontFaceCss(fontId);
      if (fontFaceCss !== cached) {
        for (const content of contents) {
          this.injectReadingThemeIntoDocument(content?.document, fontFaceCss);
        }
      }
      for (const content of contents) {
        await this.readingFontManager.applyCustomFontToDocument(
          content?.document,
          content?.window ?? content?.document?.defaultView
        );
      }
      if (!isCustomReadingFontId(fontId)) {
        for (const content of contents) {
          content?.document?.getElementById("ob-epub-custom-font-face")?.remove();
        }
      }
      this.scheduleScrolledContentHeightSync();
    } catch (err) {
      console.warn("ob-epub: apply theme to contents failed", err);
    }
  }

  private applyThemeSafe(): void {
    try {
      this.applyTheme();
    } catch (err) {
      console.warn("ob-epub: applyTheme failed", err);
      if (this.readerEl) {
        const { background } = this.resolveThemeColors();
        this.readerEl.style.background = background;
      }
      this.applyThemeToAllContents();
    }
  }

  private registerAllThemes(fontFamily: string) {
    if (!this.rendition) return;
    if (this.themesRegistered && this.lastRegisteredFontFamily === fontFamily) return;

    const isDark = document.body.hasClass("theme-dark");
    const obsidianColors = {
      background: this.cssVar("--background-primary", isDark ? "#1e1e1e" : "#ffffff"),
      textColor: this.cssVar("--text-normal", isDark ? "#dcddde" : "#1a1a1a"),
      linkColor: this.cssVar("--link-color", "#5b8def"),
      selectionBg: this.cssVar(
        "--text-selection",
        isDark ? "rgba(123,104,238,0.4)" : "rgba(123,104,238,0.25)"
      ),
    };

    this.rendition.themes.register(
      "obsidian",
      this.buildThemeRules(
        obsidianColors.background,
        obsidianColors.textColor,
        obsidianColors.linkColor,
        obsidianColors.selectionBg,
        fontFamily
      )
    );

    for (const theme of getReadingThemes()) {
      if (theme.id === "obsidian") continue;
      this.rendition.themes.register(
        theme.id,
        this.buildThemeRules(theme.background, theme.text, theme.link, theme.selection, fontFamily)
      );
    }

    this.themesRegistered = true;
    this.lastRegisteredFontFamily = fontFamily;
  }

  private applyTheme() {
    if (!this.rendition) return;

    const fontFamily = this.resolveReadingFontCss();

    this.registerAllThemes(fontFamily);

    const { background, textColor, linkColor, selectionBg, accent } = this.resolveThemeColors();

    if (this.readingTheme === "obsidian") {
      this.rendition.themes.register(
        "obsidian",
        this.buildThemeRules(background, textColor, linkColor, selectionBg, fontFamily)
      );
    }

    try {
      this.rendition.themes.select(this.readingTheme);
      this.rendition.themes.fontSize(`${this.fontSize}px`);
    } catch (err) {
      console.warn("ob-epub: epub.js theme select failed", err);
    }
    this.accentColor = accent;

    this.applyThemeToAllContents();

    if (this.readerEl) {
      this.readerEl.style.background = background;
    }
  }

  /** Honor publication rendition metadata on first open; toolbar toggle preserves user choice. */
  private applyPublicationReadingHints(): void {
    if (!this.book) return;

    const meta = this.book.package?.metadata;
    const pubFlow = meta?.flow;
    if (pubFlow === "scrolled-doc" || pubFlow === "scrolled-continuous") {
      this.flow = "scrolled";
    } else if (pubFlow === "paginated") {
      this.flow = "paginated";
    } else {
      this.flow = this.settings.defaultFlow;
    }

    const flowBtn = this.toolbarEl?.querySelector("#epub-flow-btn") as HTMLElement | null;
    if (flowBtn) {
      flowBtn.textContent = this.flowButtonText();
    }

    if (meta?.layout === "pre-paginated") {
      this.isFixedLayout = true;
      this.flow = "paginated";
      this.contentEl.addClass("epub-fixed-layout");
      new Notice(t("notice.fixedLayoutWarning"));
    } else {
      this.isFixedLayout = false;
      this.contentEl.removeClass("epub-fixed-layout");
    }

    this.syncFlowLayoutClass();
  }

  private applyFixedLayoutStyles(doc: Document | null | undefined): void {
    if (!this.isFixedLayout || !doc?.head) return;
    const styleId = "ob-epub-fixed-layout";
    let styleEl = doc.getElementById(styleId) as HTMLStyleElement | null;
    if (!styleEl) {
      styleEl = doc.createElement("style");
      styleEl.id = styleId;
      doc.head.appendChild(styleEl);
    }
    styleEl.textContent = [
      "html,body{margin:0 !important;padding:0 !important;overflow:hidden !important;}",
      "body{display:flex !important;justify-content:center !important;align-items:center !important;}",
      "img,svg,canvas{max-width:100% !important;max-height:100vh !important;object-fit:contain !important;}",
    ].join("\n");
  }

  private async loadTocData() {
    if (!this.book) return;

    const nav = await this.book.loaded.navigation;
    this.tocItems = nav.toc;
    this.tocSpineEntries = buildTocSpineIndex(this.book, this.tocItems);
  }

  private renderToc() {
    if (!this.tocEl) return;

    const tocList = this.tocEl.querySelector(".epub-toc-list") ?? this.tocEl.createEl("ul", { cls: "epub-toc-list" });
    tocList.empty();

    this.tocHighlightedChapter = "";
    this.renderTocItems(this.tocItems, tocList as HTMLElement, 0);
    this.updateTocActiveState();
  }

  private syncChapterFromLocation(location?: any) {
    const spineIndex = spineIndexFromLocation(location, this.currentCfi, this.book);
    if (spineIndex == null || this.tocSpineEntries.length === 0) return;

    const resolved = resolveChapterLabel(this.tocSpineEntries, spineIndex);
    if (resolved) {
      this.currentChapter = resolved;
      this.notesChapterCollapsed.delete(normalizeChapterName(resolved));
      for (const ancestor of tocPathAncestorKeys(resolved)) {
        this.notesChapterCollapsed.delete(normalizeChapterName(ancestor));
      }
      this.updateTocActiveState();
      this.syncStatusBarChrome();
    }
  }

  private updateTocActiveState() {
    if (!this.tocEl) return;

    const current = normalizeChapterName(this.currentChapter);
    if (current === this.tocHighlightedChapter) return;
    this.tocHighlightedChapter = current;

    const items = this.tocEl.querySelectorAll<HTMLElement>(".epub-toc-item");
    let activeEl: HTMLElement | null = null;

    for (const li of items) {
      const tocKey = li.dataset.tocKey ?? li.dataset.tocLabel ?? "";
      const isCurrent = normalizeChapterName(tocKey) === current;
      li.toggleClass("is-current", isCurrent);
      if (isCurrent) activeEl = li;
    }

    if (activeEl) {
      this.expandTocAncestors(activeEl);
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }

  private expandTocAncestors(item: HTMLElement) {
    let parent = item.parentElement;
    while (parent) {
      if (parent.hasClass("epub-toc-sublist") && parent.hasClass("is-collapsed")) {
        parent.removeClass("is-collapsed");
        const parentLi = parent.parentElement;
        const toggle = parentLi?.querySelector(".epub-toc-toggle");
        if (toggle) toggle.textContent = "▼";
      }
      parent = parent.parentElement;
    }
  }

  private renderTocItems(
    items: NavItem[],
    container: HTMLElement,
    depth: number,
    parentLabels: string[] = []
  ) {
    for (const item of items) {
      const itemLabel = item.label.trim();
      const pathParts = itemLabel ? [...parentLabels, itemLabel] : [...parentLabels];
      const path = joinTocPath(pathParts);
      const entry = findTocEntryForNavItem(
        this.tocSpineEntries,
        item.href,
        itemLabel,
        path
      );
      const tocKey = entry?.key ?? path;

      const li = container.createEl("li", { cls: "epub-toc-item" });
      li.setAttr("data-toc-label", itemLabel);
      li.setAttr("data-toc-key", tocKey);
      li.setCssProps({ paddingLeft: `${depth * 12}px` });

      const label = li.createEl("span", { cls: "epub-toc-label", text: itemLabel });
      label.addEventListener("click", () => {
        this.cancelEdgeTapTurn();
        this.rememberLocationBeforeJump();
        this.blockProgressSave = false;
        this.isBookInitializing = false;
        this.currentChapter = tocKey;
        this.updateTocActiveState();
        this.syncStatusBarChrome();
        this.rendition?.display(item.href);
      });

      if (item.subitems && item.subitems.length > 0) {
        const toggle = li.createEl("span", { cls: "epub-toc-toggle", text: "▶" });
        const subList = li.createEl("ul", { cls: "epub-toc-sublist is-collapsed" });

        toggle.addEventListener("click", (e) => {
          e.stopPropagation();
          const expanded = !subList.hasClass("is-collapsed");
          subList.toggleClass("is-collapsed", expanded);
          toggle.textContent = expanded ? "▶" : "▼";
        });

        this.renderTocItems(item.subitems, subList, depth + 1, pathParts);
      }
    }
  }

  private extractPercentFromLocation(location: any): number {
    const bookPct = location?.start?.percentage;
    if (typeof bookPct === "number" && bookPct > 0) {
      return normalizePercent(bookPct);
    }

    const displayed = location?.start?.displayed;
    const sectionIndex = Number(location?.start?.index);
    const spineLength = this.book?.spine?.length ?? 0;
    if (spineLength > 0 && Number.isFinite(sectionIndex) && displayed?.total > 0) {
      const sectionPct = Math.max(0, (displayed.page - 1) / displayed.total);
      return normalizePercent((sectionIndex + sectionPct) / spineLength);
    }
    return 0;
  }

  /** locations 未就绪时 epub.js 会返回 0，勿覆盖已恢复的有效进度。 */
  private shouldApplyLocationProgress(percent: number): boolean {
    if (percent > 0) return true;
    if (this.isBookInitializing || this.blockProgressSave) return false;
    if (this.currentPercent > 0 && !this.locationsReady) return false;
    return true;
  }

  private applyProgressFromLocation(location: any): void {
    const percentage = this.extractPercentFromLocation(location);
    if (!this.shouldApplyLocationProgress(percentage)) return;
    this.updateProgressBar(percentage);
    this.scheduleProgressSave(percentage);
  }

  private async applyProgressFromCurrentLocation(): Promise<void> {
    const loc = await Promise.resolve(this.rendition?.currentLocation?.());
    if (!loc) return;
    this.applyProgressFromLocation(loc);
  }

  private scheduleProgressSave(percent: number) {
    if (this.blockProgressSave || this.isBookInitializing || !this.file || !this.currentCfi) return;
    if (this.progressSaveTimer) clearTimeout(this.progressSaveTimer);
    this.progressSaveTimer = setTimeout(() => {
      this.progressSaveTimer = null;
      if (this.blockProgressSave || this.isBookInitializing || !this.file || !this.currentCfi) return;
      void this.progressStore.saveProgress(
        this.file.path,
        this.currentCfi,
        this.currentChapter,
        percent
      ).catch((err) => {
        const path = this.file
          ? this.progressStore.getProgressFilePath(this.file.path)
          : this.progressStore.getProgressFilePath();
        console.error("ob-epub: progress save failed", path, err);
        new Notice(t("notice.progressSaveFailed", { path }));
      });
    }, 800);
  }

  /** 画线/标注后立即按当前位置写进度（不依赖 relocated） */
  private persistProgressFromCurrentPosition(): void {
    if (this.blockProgressSave || this.isBookInitializing || !this.file) return;
    if (!this.currentCfi && !this.selectedCfi) return;
    const cfi = this.currentCfi || normalizeCfi(this.selectedCfi);
    if (!cfi) return;
    const chapter =
      this.currentChapter ||
      (this.selectedCfi ? this.resolveChapterForCfi(this.selectedCfi) : "") ||
      "";
    const percent = this.currentPercent > 0 ? this.currentPercent : 0;
    void this.progressStore
      .saveProgress(this.file.path, cfi, chapter, percent)
      .catch((err) => {
        console.error("ob-epub: progress save after annotation failed", err);
      });
  }

  private initReadingTimeFromProgress(file: TFile) {
    const progress = this.progressStore.getProgress(file.path);
    this.persistedReadingSeconds = progress?.readingTimeSeconds ?? 0;
    this.unsavedReadingSeconds = 0;
    this.readingSessionStart = null;
  }

  private canTrackReadingTime(): boolean {
    return (
      !this.isClosing &&
      !this.isBookInitializing &&
      !!this.file &&
      document.visibilityState === "visible" &&
      document.hasFocus()
    );
  }

  private startReadingTimer() {
    if (!this.canTrackReadingTime()) return;
    if (this.readingSessionStart != null) return;
    this.readingSessionStart = Date.now();
  }

  private pauseReadingTimer() {
    if (this.readingSessionStart == null) return;
    const elapsed = Math.floor((Date.now() - this.readingSessionStart) / 1000);
    if (elapsed > 0) {
      this.unsavedReadingSeconds += elapsed;
    }
    this.readingSessionStart = null;
  }

  private async flushReadingTime(resumeAfter = false) {
    if (this.isClosing && resumeAfter) return;
    if (!this.file) return;
    const wasTracking = this.readingSessionStart != null;
    this.pauseReadingTimer();
    if (this.unsavedReadingSeconds <= 0) {
      if (resumeAfter && wasTracking && this.canTrackReadingTime()) {
        this.startReadingTimer();
      }
      return;
    }

    const total = this.persistedReadingSeconds + this.unsavedReadingSeconds;
    const unsaved = this.unsavedReadingSeconds;
    this.unsavedReadingSeconds = 0;

    try {
      await this.progressStore.saveReadingTime(
        this.file.path,
        total,
        this.currentCfi
          ? {
              cfi: this.currentCfi,
              chapter: this.currentChapter,
              percent: this.currentPercent,
            }
          : undefined
      );
      this.persistedReadingSeconds = total;
    } catch (err) {
      this.unsavedReadingSeconds = unsaved;
      console.error("ob-epub: reading time flush failed", err);
    }

    if (resumeAfter && this.canTrackReadingTime()) {
      this.startReadingTimer();
    }
  }

  private beginReadingTimeTracking(file: TFile) {
    this.initReadingTimeFromProgress(file);
    this.setupReadingTimeTracking();
    this.startReadingTimer();
  }

  private setupReadingTimeTracking() {
    if (this.readingTimeTrackingActive) return;
    this.readingTimeTrackingActive = true;

    this.onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        void this.flushReadingTime(false);
      } else if (this.canTrackReadingTime()) {
        this.startReadingTimer();
      }
    };
    this.onWindowBlur = () => {
      void this.flushReadingTime(false);
    };
    this.onWindowFocus = () => {
      if (this.canTrackReadingTime()) {
        this.startReadingTimer();
      }
    };

    document.addEventListener("visibilitychange", this.onVisibilityChange);
    window.addEventListener("blur", this.onWindowBlur);
    window.addEventListener("focus", this.onWindowFocus);

    this.readingTimePeriodicTimer = setInterval(() => {
      void this.flushReadingTime(true);
    }, 60_000);
  }

  private teardownReadingTimeTracking() {
    if (this.readingTimePeriodicTimer) {
      clearInterval(this.readingTimePeriodicTimer);
      this.readingTimePeriodicTimer = null;
    }
    if (this.onVisibilityChange) {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
      this.onVisibilityChange = null;
    }
    if (this.onWindowBlur) {
      window.removeEventListener("blur", this.onWindowBlur);
      this.onWindowBlur = null;
    }
    if (this.onWindowFocus) {
      window.removeEventListener("focus", this.onWindowFocus);
      this.onWindowFocus = null;
    }
    this.readingTimeTrackingActive = false;
    this.readingSessionStart = null;
    this.unsavedReadingSeconds = 0;
    this.persistedReadingSeconds = 0;
  }

  private cfiRoughlyMatches(target: string, actual: string): boolean {
    return cfiProgressMatches(target, actual);
  }

  private waitForResumeCfi(targetCfi: string, timeoutMs: number): Promise<boolean> {
    const normalized = normalizeCfi(targetCfi);
    if (!normalized || !this.rendition) return Promise.resolve(false);
    if (this.cfiRoughlyMatches(normalized, this.currentCfi)) return Promise.resolve(true);

    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.rendition?.off("relocated", onRelocated);
        resolve(this.cfiRoughlyMatches(normalized, this.currentCfi));
      }, timeoutMs);

      const onRelocated = (location: any) => {
        const current = normalizeCfi(location?.start?.cfi);
        if (this.cfiRoughlyMatches(normalized, current)) {
          clearTimeout(timer);
          this.rendition?.off("relocated", onRelocated);
          resolve(true);
        }
      };

      this.rendition.on("relocated", onRelocated);
    });
  }

  private updateProgressBar(percent: number) {
    this.currentPercent = normalizePercent(percent);
    const root = this.progressEl ?? this.containerEl;
    const fill = root.querySelector("#epub-progress-fill") as HTMLElement | null;
    const text = root.querySelector("#epub-progress-text") as HTMLElement | null;
    const pct = Math.round(this.currentPercent * 100);
    if (fill) fill.setCssProps({ width: `${pct}%` });
    if (text) text.textContent = `${pct}%`;
    this.syncStatusBarChrome();
  }

  private showContextMenu(contents: any) {
    this.dismissContextMenu();
    this.dismissReadingSettingsPopover();

    const menu = document.createElement("div");
    menu.className = "epub-context-menu";
    menu.addEventListener("mousedown", (e) => e.stopPropagation());

    const annotationsOn = this.annotationsEnabled();

    const copyBtn = menu.createEl("button", { cls: "epub-ctx-btn", text: `📋 ${t("reader.contextMenu.copy")}` });
    copyBtn.title = t("reader.contextMenu.copyTitle");
    copyBtn.addEventListener("click", () => {
      this.dismissContextMenu();
      void this.copySelectionAsExcerpt();
    });

    menu.createDiv({ cls: "epub-ctx-divider" });

    const colorRow = menu.createDiv({ cls: "epub-ctx-colors" });
    for (const c of getHighlightColors()) {
      const dot = colorRow.createDiv({ cls: "epub-color-dot" });
      dot.setAttribute("data-color", c.id);
      dot.title = annotationsOn
        ? t("reader.contextMenu.highlightDot", { color: c.label })
        : t("reader.contextMenu.copyDot", { color: c.label });
      dot.addEventListener("click", async () => {
        this.dismissContextMenu();
        if (annotationsOn) {
          // 方式二菜单闭环：会话期间色点 = 整组画线落库（一个批注多段同色）
          await this.addUnderline(c.id);
          this.resetMergeSession();
        } else {
          await this.copySelectionAsExcerpt(c.id);
        }
      });
    }

    if (annotationsOn) {
      menu.createDiv({ cls: "epub-ctx-divider" });

      // 方式二菜单闭环（#18 功能建议）：「继续画线」把当前段累积进会话
      // 并画默认色临时高亮；会话期间点 📝 / 色点时整组归为一个批注
      const sessionCount = this.mergeSessionSegments.length;
      const mergeLabel = sessionCount
        ? t("reader.contextMenu.continueDraw", { count: sessionCount + 1 })
        : t("reader.contextMenu.continueDrawNew");
      const mergeBtn = menu.createEl("button", {
        cls: "epub-ctx-btn",
        text: `🧩 ${mergeLabel}`,
      });
      mergeBtn.title = t("reader.contextMenu.continueDrawTitle");
      mergeBtn.addEventListener("click", () => {
        this.addSelectionToMergeSession(this.selectedCfi, this.selectedText);
      });

      const noteLabel = sessionCount
        ? t("reader.contextMenu.annotateMerged", { count: sessionCount + 1 })
        : t("reader.contextMenu.annotate");
      const noteBtn = menu.createEl("button", { cls: "epub-ctx-btn", text: `📝 ${noteLabel}` });
      noteBtn.title = t("reader.contextMenu.annotateTitle");
      noteBtn.addEventListener("click", () => {
        this.dismissContextMenu();
        this.openNoteModal();
      });

      // 会话进行中提供「取消画线」：撤销未落库的画线会话，
      // 清掉全部临时高亮，回到普通单段批注状态
      if (sessionCount > 0) {
        const cancelBtn = menu.createEl("button", {
          cls: "epub-ctx-btn",
          text: `✖ ${t("reader.contextMenu.cancelDraw", { count: sessionCount })}`,
        });
        cancelBtn.title = t("reader.contextMenu.cancelDrawTitle");
        cancelBtn.addEventListener("click", () => {
          this.dismissContextMenu();
          this.resetMergeSession();
          new Notice(t("notice.mergeSessionCancelled", { count: sessionCount }));
        });
      }
    }

    document.body.appendChild(menu);
    this.contextMenu = menu;
    this.paintSelectionOverlay(contents);
    this.positionMenu(menu, contents);
    this.bindContextMenuDismiss(true, contents?.document);
  }

  /** 选中/标注高亮混合模式：只染色背景感，避免盖住字形 */
  private highlightBlendMode(): "multiply" | "screen" {
    if (this.readingTheme === "dark") return "screen";
    if (this.readingTheme === "obsidian" && document.body.hasClass("theme-dark")) {
      return "screen";
    }
    return "multiply";
  }

  /** 选中高亮色：半透明强调色，透明度跟随设置，配合 mix-blend-mode 不挡字 */
  private resolveSelectionHighlightColor(): string {
    const alpha = clampHighlightOpacity(this.settings.epubHighlightOpacity);
    const { accent, selectionBg } = this.resolveThemeColors();
    const fromAccent = colorToRgba(accent || this.accentColor, alpha);
    if (fromAccent) return fromAccent;
    const boosted = boostRgbaAlpha(selectionBg, alpha);
    return boosted ?? `rgba(70, 130, 230, ${alpha})`;
  }

  /** 在父文档画饱满强调色覆盖层（拖选过程与菜单态共用） */
  private paintSelectionOverlay(contents: {
    window?: Window;
    document?: Document;
  } | null) {
    const iframe = this.readerEl?.querySelector("iframe") as HTMLIFrameElement | null;
    const win = contents?.window;
    const contentDoc = contents?.document;
    const sel = win?.getSelection?.();
    if (!iframe || !win || !contentDoc || !sel || sel.rangeCount === 0) {
      if (!this.contextMenu) this.clearSelectionOverlay();
      return;
    }

    const range = sel.getRangeAt(0);
    if (range.collapsed) {
      if (!this.contextMenu) this.clearSelectionOverlay();
      return;
    }

    const iframeRect = iframe.getBoundingClientRect();
    const fill = this.resolveSelectionHighlightColor();
    const blend = this.highlightBlendMode();

    let host = this.selectionOverlayHost;
    if (!host || !host.isConnected) {
      host = document.createElement("div");
      host.className = "epub-selection-overlay";
      host.setAttribute("aria-hidden", "true");
      document.body.appendChild(host);
      this.selectionOverlayHost = host;
    } else {
      while (host.firstChild) host.removeChild(host.firstChild);
    }

    const rects = Array.from(range.getClientRects());
    // 图片的选区 rect 只有一行文字高（视觉上是一条长条），改由整图外框覆盖
    const imageRects = this.selectionImageRects(contentDoc, range);
    for (const r of rects) {
      if (r.width <= 0 || r.height <= 0) continue;
      if (rectInsideImage(r, imageRects)) continue;
      // 选中 rect 常为整行高，fit 到与标注相同的行高占比，避免行间重叠
      const boxRect = fitHighlightRect(r, range);
      const box = document.createElement("div");
      box.className = "epub-selection-overlay-box";
      box.setCssProps({
        left: `${iframeRect.left + boxRect.left}px`,
        top: `${iframeRect.top + boxRect.top}px`,
        width: `${boxRect.width}px`,
        height: `${boxRect.height}px`,
        background: fill,
        mixBlendMode: blend,
      });
      host.appendChild(box);
    }

    for (const imageRect of imageRects) {
      const box = document.createElement("div");
      box.className = "epub-selection-overlay-box";
      box.setCssProps({
        left: `${iframeRect.left + imageRect.left}px`,
        top: `${iframeRect.top + imageRect.top}px`,
        width: `${imageRect.width}px`,
        height: `${imageRect.height}px`,
        background: fill,
        mixBlendMode: blend,
      });
      host.appendChild(box);
    }

    if (!host.childElementCount) {
      if (!this.contextMenu) this.clearSelectionOverlay();
      return;
    }

    contentDoc.documentElement.classList.add("epub-has-selection-overlay");
    this.selectionOverlayDoc = contentDoc;
  }

  /** 与选区相关的图片的完整外框（iframe 视口坐标） */
  private selectionImageRects(doc: Document, range: Range): Array<{
    left: number;
    top: number;
    width: number;
    height: number;
  }> {
    const rects: Array<{ left: number; top: number; width: number; height: number }> = [];
    for (const img of relatedSelectionImages(doc, range)) {
      const rect = img.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      rects.push({ left: rect.left, top: rect.top, width: rect.width, height: rect.height });
    }
    return rects;
  }

  private clearSelectionOverlay() {
    if (this.selectionPaintRaf != null) {
      window.cancelAnimationFrame(this.selectionPaintRaf);
      this.selectionPaintRaf = null;
    }
    if (this.selectionOverlayHost) {
      this.selectionOverlayHost.remove();
      this.selectionOverlayHost = null;
    }
    if (this.selectionOverlayDoc?.documentElement) {
      this.selectionOverlayDoc.documentElement.classList.remove(
        "epub-has-selection-overlay"
      );
    }
    this.selectionOverlayDoc = null;
  }

  private positionMenu(menu: HTMLElement, contents: any) {
    const iframe = this.readerEl?.querySelector("iframe") as HTMLIFrameElement | null;
    const sel = contents?.window?.getSelection?.();
    const menuRect = menu.getBoundingClientRect();

    // 移动端：iOS 系统长按菜单（拷贝/查询等）固定出现在选区旁，自绘菜单
    // 贴着选区弹出必然与其重叠（issue #16）。统一钉到屏幕底部居中、
    // 悬浮底栏上方，与原生菜单物理错开。
    if (Platform.isMobile) {
      menu.removeClass("is-centered");
      const left = Math.max(8, (window.innerWidth - menuRect.width) / 2);
      const top = Math.max(8, window.innerHeight - menuRect.height - 52);
      menu.setCssProps({
        top: `${top}px`,
        left: `${left}px`,
        transform: "",
      });
      return;
    }

    if (sel && sel.rangeCount > 0 && iframe) {
      menu.removeClass("is-centered");
      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      const iframeRect = iframe.getBoundingClientRect();
      let top = iframeRect.top + rect.bottom + 6;
      let left = iframeRect.left + rect.left;
      const maxLeft = window.innerWidth - menuRect.width - 8;
      if (left > maxLeft) left = Math.max(8, maxLeft);
      const maxTop = window.innerHeight - menuRect.height - 8;
      if (top > maxTop) top = iframeRect.top + rect.top - menuRect.height - 6;
      menu.setCssProps({
        top: `${Math.max(8, top)}px`,
        left: `${Math.max(8, left)}px`,
        transform: "",
      });
    } else {
      menu.addClass("is-centered");
      menu.setCssProps({ top: "", left: "", transform: "" });
    }
  }

  private bindContextMenuDismiss(clearSelection: boolean, contentDoc?: Document) {
    this.unbindContextMenuDismiss();

    const handler = (e: MouseEvent) => {
      const target = e.target as Node;
      if (this.contextMenu?.contains(target)) return;
      this.dismissContextMenu(clearSelection);
    };

    this.contextMenuDismissTimer = setTimeout(() => {
      this.contextMenuDismissTimer = null;
      this.contextMenuDismissHandler = handler;
      document.addEventListener("mousedown", handler, { capture: true });
      if (contentDoc) {
        this.contextMenuContentDoc = contentDoc;
        contentDoc.addEventListener("mousedown", handler, { capture: true });
      }
    }, 100);
  }

  private unbindContextMenuDismiss() {
    if (this.contextMenuDismissTimer) {
      clearTimeout(this.contextMenuDismissTimer);
      this.contextMenuDismissTimer = null;
    }
    if (this.contextMenuDismissHandler) {
      document.removeEventListener("mousedown", this.contextMenuDismissHandler, { capture: true });
      this.contextMenuContentDoc?.removeEventListener(
        "mousedown",
        this.contextMenuDismissHandler,
        { capture: true }
      );
      this.contextMenuDismissHandler = null;
      this.contextMenuContentDoc = null;
    }
  }

  private dismissContextMenu(clearSelection = false) {
    this.unbindContextMenuDismiss();
    this.clearSelectionOverlay();
    if (this.contextMenu) {
      this.contextMenu.remove();
      this.contextMenu = null;
    }
    if (clearSelection) {
      this.clearSelection();
    }
  }

  // ---------- Annotations: draw / refresh / manage ----------

  private getViewList(): any[] {
    if (!this.rendition) return [];
    const views = this.rendition.views();
    return Array.isArray(views)
      ? views
      : (views as { all?: () => any[] }).all?.() ?? [];
  }

  private getDisplayedViews(): any[] {
    return this.getViewList().filter((view) => view?.displayed);
  }

  private purgeAllViewHighlights(view: any) {
    if (!view?.highlights) return;
    for (const cfi of Object.keys(view.highlights)) {
      try {
        view.unhighlight(cfi);
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * Clear orphan SVG marks and re-attach store annotations once per view.
   * epub.js inject re-attaches on every render without removing old marks,
   * which causes misaligned duplicate highlights.
   */
  private syncViewHighlights(view: any) {
    if (!this.rendition?.annotations || !view) return;
    const store = this.rendition.annotations as any;
    const sectionIndex = view.index;
    const hashes: string[] = store._annotationsBySectionIndex?.[sectionIndex] ?? [];

    if (hashes.length > 0) {
      this.purgeAllViewHighlights(view);

      const seen = new Set<string>();
      for (const hash of hashes) {
        if (seen.has(hash)) continue;
        seen.add(hash);
        const annotation = store._annotations?.[hash];
        if (!annotation) continue;
        annotation.mark = undefined;
        try {
          annotation.attach(view);
        } catch (e) {
          console.warn("syncViewHighlights: attach failed", hash, e);
        }
      }
    }
  }

  private syncAllDisplayedHighlights() {
    for (const view of this.getDisplayedViews()) {
      this.syncViewHighlights(view);
      this.paintImageHighlightsForView(view);
    }
    requestAnimationFrame(() => {
      this.syncAllNoteIcons();
    });
  }

  /**
   * 保存后的标注：epub.js 只按选区矩形绘制，图片处仅一条线高。
   * 这里按图片完整外框在正文文档内补一层覆盖块（随正文滚动/翻页自然对齐）。
   */
  private paintImageHighlightsForView(view: any) {
    const contents = view?.contents;
    const doc: Document | undefined = contents?.document;
    if (!doc?.body) return;

    doc.querySelectorAll(`[data-${IMAGE_HIGHLIGHT_MARK}]`).forEach((el) => el.remove());
    if (!this.annotationsEnabled()) return;

    const opacity = clampHighlightOpacity(this.settings.epubHighlightOpacity);
    const blend = this.highlightBlendMode();
    const scrollX = contents?.window?.scrollX ?? 0;
    const scrollY = contents?.window?.scrollY ?? 0;

    for (const ann of this.cachedHighlights) {
      let range: Range | null = null;
      try {
        range = contents.range?.(ann.cfiRange) ?? null;
      } catch {
        range = null;
      }
      if (!range) continue;

      const color = colorHex(ann.color);
      for (const rect of this.selectionImageRects(doc, range)) {
        const box = doc.createElement("div");
        box.setAttribute(`data-${IMAGE_HIGHLIGHT_MARK}`, ann.cfiRange);
        box.setCssProps({
          position: "absolute",
          left: `${rect.left + scrollX}px`,
          top: `${rect.top + scrollY}px`,
          width: `${rect.width}px`,
          height: `${rect.height}px`,
          backgroundColor: color,
          opacity: `${opacity}`,
          mixBlendMode: blend,
          borderRadius: "3px",
          pointerEvents: "none",
          zIndex: "1",
        });
        doc.body.appendChild(box);
      }
    }
  }

  private scheduleHighlightSync() {
    if (this.highlightSyncTimer) clearTimeout(this.highlightSyncTimer);
    this.highlightSyncTimer = setTimeout(() => {
      this.highlightSyncTimer = null;
      this.syncAllDisplayedHighlights();
    }, 80);
  }

  private purgeAllNoteIcons() {
    this.readerEl?.querySelectorAll(`.${NOTE_ICON_CLASS}`).forEach((el) => el.remove());
  }

  private removeNoteIcon(cfiRange: string) {
    this.readerEl?.querySelectorAll(`.${NOTE_ICON_CLASS}`).forEach((el) => {
      if (el.getAttribute("data-cfi") === cfiRange) el.remove();
    });
  }

  private placeNoteIconAtClientRect(annotation: Annotation, rect: DOMRect) {
    if (!this.readerEl) return;

    const readerRect = this.readerEl.getBoundingClientRect();
    const iconSize = clampNoteIconSize(this.settings.noteIconSize);
    const offsetX = clampNoteIconOffsetX(this.settings.noteIconOffsetX);
    const offsetY = clampNoteIconOffsetY(this.settings.noteIconOffsetY);
    const left = rect.right - readerRect.left - iconSize + offsetX;
    const top =
      rect.top -
      readerRect.top +
      Math.max(0, (rect.height - iconSize) / 2) +
      offsetY;

    const btn = document.createElement("button");
    btn.className = NOTE_ICON_CLASS;
    btn.type = "button";
    btn.title = t("reader.contextMenu.viewEditThought", {
      type: noteTypeLabel(annotation.noteType, this.resolvedNoteTypes),
    });
    btn.setAttribute("data-cfi", annotation.cfiRange);
    btn.setAttribute("data-id", annotation.id);
    btn.setAttribute("data-color", annotation.color);
    const glyph = btn.createSpan({ cls: "epub-note-icon-glyph" });
    glyph.textContent = noteTypeIcon(annotation.noteType, this.resolvedNoteTypes);
    btn.setCssProps({
      width: `${iconSize}px`,
      height: `${iconSize}px`,
      "--epub-note-glyph-size": `${noteIconGlyphSize(iconSize)}px`,
      top: `${top}px`,
      left: `${left}px`,
    });

    btn.addEventListener("mousedown", (e) => e.stopPropagation());
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const ann =
        this.cachedHighlights.find((a) => a.id === annotation.id) ?? annotation;
      this.openNoteEditor(ann);
    });

    this.readerEl.appendChild(btn);
  }

  private getHighlightClientRect(cfiRange: string): DOMRect | null {
    for (const view of this.getViewList()) {
      const hl = view.highlights?.[cfiRange];
      const el = hl?.element as Element | undefined;
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) return rect;
    }

    if (!this.readerEl) return null;
    for (const el of this.readerEl.querySelectorAll(`[ref="${HIGHLIGHT_CLASS}"]`)) {
      const mark = el as HTMLElement;
      if (mark.dataset.epubcfi === cfiRange) {
        const rect = mark.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0) return rect;
      }
    }
    return null;
  }

  private placeNoteIconAtRange(annotation: Annotation, range: Range) {
    const rects = range.getClientRects();
    if (rects.length === 0) return;
    this.placeNoteIconAtClientRect(annotation, rects[rects.length - 1]);
  }

  private resolveAnnotationRange(cfiRange: string): Range | null {
    if (!this.rendition) return null;
    try {
      const range = (this.rendition as any).getRange?.(cfiRange);
      if (range) return range;
    } catch {
      /* fall through */
    }
    for (const view of this.getDisplayedViews()) {
      try {
        const range = view.contents?.range?.(cfiRange);
        if (range) return range;
      } catch {
        /* try next view */
      }
    }
    return null;
  }

  private syncAllNoteIcons() {
    if (!this.readerEl || !this.rendition) return;
    this.purgeAllNoteIcons();

    for (const ann of this.cachedHighlights) {
      if (!ann.note) continue;
      const hlRect = this.getHighlightClientRect(ann.cfiRange);
      if (hlRect) {
        this.placeNoteIconAtClientRect(ann, hlRect);
        continue;
      }
      const range = this.resolveAnnotationRange(ann.cfiRange);
      if (range) this.placeNoteIconAtRange(ann, range);
    }
  }

  private openNoteEditor(
    ann: Annotation,
    title = t("reader.modal.editAnnotation"),
    noticeOnSave = true
  ) {
    if (!this.file) return;
    const filePath = this.file.path;
    // 编辑模式同样画 PENDING 临时高亮并传入实时锚点：浮球跟随划线位置
    // 依赖这两者，编辑路径此前漏传导致浮球不跟随划线（用户反馈）
    this.paintPendingNoteHighlight(ann.cfiRange);
    // 多段画线（#18 方式二）：编辑已有批注时引文按全部段回显
    this.resetMergeSession();
    this.mergeSessionSegments = ann.segments?.length
      ? ann.segments.map((s) => ({ ...s }))
      : [{ cfiRange: ann.cfiRange, text: ann.text }];
    const modal = new NoteInputModal(
      this.app,
      ann.text,
      this.resolvedNoteTypes,
      {
        note: ann.note,
        color: ann.color,
        noteType: ann.noteType,
        draftKey: ann.id,
        anchorPoint: this.getSelectionAnchorPoint(),
        getAnchorPoint: () => this.getSelectionAnchorPoint(),
        // 多段画线（#18 方式二菜单闭环）：批注框引文展示整组段
        mergeTarget: {
          getSegments: () => this.activeMergeSegments(),
          onSegmentAppended: () => this.activeNoteModal?.refreshQuote(),
        },
        onDismiss: () => {
          if (this.activeNoteModal) this.activeNoteModal = null;
          this.clearPendingNoteHighlight();
          this.resetMergeSession();
        },
      },
      async ({ note, color, noteType }) => {
        await this.annotationVaultStore.update(filePath, ann.id, {
          note: note || undefined,
          noteType: note ? noteType : undefined,
          color,
        });
        const updated = await this.annotationVaultStore.getById(filePath, ann.id);
        if (updated) {
          this.upsertCachedHighlight(updated);
          this.redrawLine(updated);
          if (!updated.note) {
            this.removeNoteIcon(updated.cfiRange);
          }
        }
        if (this.sidebarMode === "notes") {
          this.renderNotesPanel();
          // 保存后把刚编辑的标注滚回可视区：列表整表重建后 scrollTop 恢复
          // 可能因章节展开/内容高度变化而失准，直接定位更可靠（issue #17 反馈）
          this.scrollNotesItemIntoView(ann.id);
        }
        if (noticeOnSave) new Notice(t("notice.updated"));
      },
      title
    );
    modal.open();
    this.activeNoteModal = modal;
  }

  /** 标注列表重建后，把指定标注条目滚回可视区（找不到时保持原样） */
  private scrollNotesItemIntoView(annotationId: string) {
    window.setTimeout(() => {
      const item = this.notesListEl?.querySelector<HTMLElement>(
        `.epub-note-item[data-ann-id="${CSS.escape(annotationId)}"]`
      );
      item?.scrollIntoView({ block: "nearest" });
    }, 60);
  }

  private drawLine(annotation: Annotation) {
    if (!this.rendition) return;
    // 多段画线批注（#18 功能建议）：逐段移除再逐段重画
    // （epub.js 每段独立 hash，data.id 共享批注 id）
    const cfiRanges = annotation.segments?.length
      ? annotation.segments.map((s) => s.cfiRange)
      : [annotation.cfiRange];
    for (const cfi of cfiRanges) {
      this.removeDrawnLine(cfi);
      this.purgeViewHighlight(cfi);
    }
    const hex = colorHex(annotation.color);
    for (const cfi of cfiRanges) {
      this.rendition.annotations.add(
        ANNOTATION_TYPE,
        cfi,
        { id: annotation.id },
        undefined,
        HIGHLIGHT_CLASS,
        {
          fill: hex,
          "fill-opacity": String(clampHighlightOpacity(this.settings.epubHighlightOpacity)),
          // multiply/screen：高亮只染色，不盖住正文笔画
          "mix-blend-mode": this.highlightBlendMode(),
        }
      );
    }
    // 想法图标恒在第 1 段（主 cfiRange）
    if (!annotation.note) {
      this.removeNoteIcon(annotation.cfiRange);
    } else {
      this.scheduleHighlightSync();
    }
  }

  private async handleHighlightMarkClick(annId: string, cfiRange: string) {
    if (!this.annotationsEnabled()) return;
    if (!this.file) return;
    const ann = await this.resolveAnnotationForMark(annId, cfiRange);
    if (ann) this.showAnnotationMenu(ann);
  }

  private async resolveAnnotationForMark(
    annId: string,
    cfiRange: string
  ): Promise<Annotation | null> {
    if (!this.file) return null;

    if (annId) {
      const cached = this.cachedHighlights.find((a) => a.id === annId);
      if (cached) return cached;
      const byId = await this.annotationVaultStore.getById(this.file.path, annId);
      if (byId) return byId;
    }

    return this.annotationVaultStore.getByCfi(this.file.path, cfiRange);
  }

  private removeDrawnLine(cfiRange: string) {
    if (!this.rendition) return;
    try {
      this.rendition.annotations.remove(cfiRange, ANNOTATION_TYPE);
    } catch {
      /* ignore */
    }
    // Legacy underline annotations from older plugin versions
    try {
      this.rendition.annotations.remove(cfiRange, "underline");
    } catch {
      /* ignore */
    }
    this.scheduleHighlightSync();
  }

  /** Clear orphaned marks-pane SVG layers not tracked in epub.js store. */
  private purgeViewHighlight(cfiRange: string) {
    if (!this.rendition) return;
    for (const view of this.getViewList()) {
      try {
        view.unhighlight?.(cfiRange);
      } catch {
        /* ignore */
      }
    }
  }

  private redrawLine(annotation: Annotation) {
    if (!this.rendition) return;
    this.drawLine(annotation);
    this.scheduleHighlightSync();
  }

  private upsertCachedHighlight(annotation: Annotation) {
    const idx = this.cachedHighlights.findIndex((a) => a.id === annotation.id);
    if (idx >= 0) {
      this.cachedHighlights[idx] = annotation;
    } else {
      this.cachedHighlights.push(annotation);
    }
  }

  /**
   * Full refresh: parse the vault md file → clear existing annotations →
   * re-draw every highlight. Called on book open and on file-watcher trigger.
   */
  private async refreshHighlightsAfterMutation(): Promise<void> {
    await this.refreshHighlights();
  }

  private async refreshHighlights() {
    if (!this.file || !this.rendition || this.isRefreshingHighlights) return;
    if (!this.annotationsEnabled()) {
      for (const ann of this.cachedHighlights) {
        this.removeDrawnLine(ann.cfiRange);
      }
      this.cachedHighlights = [];
      return;
    }
    this.isRefreshingHighlights = true;
    try {
      let list = await this.annotationVaultStore.getByFile(this.file.path);
      list = await this.resyncAmbiguousAnnotationChapters(list);
      this.cachedHighlights = list;

      for (const ann of list) {
        this.removeDrawnLine(ann.cfiRange);
      }
      for (const ann of list) {
        try { this.drawLine(ann); } catch (e) {
          console.warn("refreshHighlights: drawLine failed for", ann.id, e);
        }
      }
      this.scheduleHighlightSync();

      if (this.sidebarMode === "notes") this.renderNotesPanel();
    } finally {
      this.isRefreshingHighlights = false;
    }
  }

  /**
   * Upgrade legacy leaf chapter titles to full TOC path keys, and repair
   * path keys whose parent was wrong — only among TOC entries with the same leaf.
   */
  private async resyncAmbiguousAnnotationChapters(
    list: Annotation[]
  ): Promise<Annotation[]> {
    if (!this.file || !this.book || this.tocSpineEntries.length === 0) return list;

    const next = [...list];
    let changed = false;

    for (let i = 0; i < next.length; i++) {
      const ann = next[i];
      const spineIndex = spineIndexFromLocation(null, ann.cfiRange, this.book);
      if (spineIndex == null) continue;

      const newKey = resolveChapterKeyForMigration(
        this.tocSpineEntries,
        spineIndex,
        ann.chapter
      );
      if (!shouldMigrateAnnotationChapter(ann.chapter, newKey)) {
        continue;
      }

      await this.annotationVaultStore.update(this.file.path, ann.id, { chapter: newKey });
      next[i] = { ...ann, chapter: newKey };
      changed = true;
    }

    return changed ? next : list;
  }

  private async copyAnnotationAsExcerpt(
    ann: Annotation
  ): Promise<{ copied: boolean; insert?: ExcerptInsertResult }> {
    if (!this.file) return { copied: false };

    const markdown =
      this.settings.sourceLinkFormat === "plain-text"
        ? ann.text
        : buildExcerptBlock(
            ann,
            this.file.path,
            this.settings.sourceLinkFormat,
            () => ""
          );

    try {
      await navigator.clipboard.writeText(markdown);
      const insert = this.settings.autoPasteExcerpt !== false
        ? await this.excerptPasteTarget.insertExcerptMarkdown(markdown)
        : undefined;
      return { copied: true, insert };
    } catch (err) {
      console.error("ob-epub: copy excerpt failed", err);
      new Notice(t("notice.copyFailed"));
      return { copied: false };
    }
  }

  /** Resolve chapter key from selection CFI (TOC path); falls back to progress chapter. */
  private resolveChapterForCfi(cfi: string): string {
    if (cfi && this.book && this.tocSpineEntries.length > 0) {
      const spineIndex = spineIndexFromLocation(null, cfi, this.book);
      if (spineIndex != null) {
        return resolveChapterLabel(this.tocSpineEntries, spineIndex);
      }
    }
    return this.currentChapter || unknownChapterLabel();
  }

  private async copySelectionAsExcerpt(color: HighlightColor = "yellow") {
    if (!this.selectedCfi || !this.selectedText) return;

    const images = await this.saveSelectionImagesToVault(this.selectedImages);
    const ann: Annotation = {
      id: "copy-preview",
      cfiRange: this.selectedCfi,
      text: this.selectedText,
      color,
      images: images.length > 0 ? images : undefined,
      chapter: this.resolveChapterForCfi(this.selectedCfi),
      created: new Date().toISOString(),
    };

    const result = await this.copyAnnotationAsExcerpt(ann);
    if (result.copied) {
      noticeExcerptCopy(result.insert);
    }

    this.clearSelection();
  }

  private async addUnderline(color: HighlightColor) {
    if (!this.annotationsEnabled()) return;
    if (!this.file || !this.selectedCfi || !this.selectedText) return;
    // 方式二菜单闭环：会话段（累积 + 当前划选）整组归为一个批注；
    // 单段（无会话）时 collectMergeSegments 就是当前划选，行为不变。
    // 落库后正式色画线覆盖临时高亮（clearPending 由调用方 resetMergeSession 触发）
    const segments = this.collectMergeSegments();
    const primary = segments[0];
    const existing = await this.annotationVaultStore.getByCfi(this.file.path, primary.cfiRange);
    let annToCopy: Annotation | null = null;
    if (existing) {
      // 已有批注（单段主 CFI 命中）：会话段并入该批注后换色
      const merged = segments.length > 1 ? segments : null;
      await this.annotationVaultStore.update(this.file.path, existing.id, {
        color,
        ...(merged ? { segments: merged, text: merged.map((s) => s.text).join("\n\n") } : {}),
      });
      annToCopy = { ...existing, color };
      await this.refreshHighlightsAfterMutation();
    } else {
      const images = await this.saveSelectionImagesToVault(this.selectedImages);
      const ann: Annotation = {
        id: `ann-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`,
        cfiRange: primary.cfiRange,
        text: segments.map((s) => s.text).join("\n\n"),
        color,
        images: images.length > 0 ? images : undefined,
        chapter: this.resolveChapterForCfi(primary.cfiRange),
        created: new Date().toISOString(),
      };
      if (segments.length > 1) {
        ann.segments = segments.map((s) => ({ ...s }));
      }
      await this.annotationVaultStore.add(this.file.path, ann);
      annToCopy = ann;
      await this.refreshHighlightsAfterMutation();
    }
    this.persistProgressFromCurrentPosition();
    if (annToCopy) {
      const copyResult = await this.copyAnnotationAsExcerpt(annToCopy);
      if (copyResult.insert?.inserted && copyResult.insert.fileDisplayName) {
        new Notice(
          t("notice.highlightedAndInserted", { name: copyResult.insert.fileDisplayName })
        );
      } else {
        new Notice(t("notice.highlighted"));
      }
    } else {
      new Notice(t("notice.highlighted"));
    }
    this.clearSelection();
    if (this.sidebarMode === "notes") this.renderNotesPanel();
  }

  private openNoteModal() {
    if (!this.annotationsEnabled()) return;
    if (!this.file || !this.selectedCfi || !this.selectedText) return;
    const filePath = this.file.path;
    const cfiRange = this.selectedCfi;
    const text = this.selectedText;
    const chapter = this.resolveChapterForCfi(cfiRange);
    const capturedImages = [...this.selectedImages];
    // 方式二菜单闭环：会话段快照必须在 reset 前取（累积段 + 当前划选）；
    // 单段（无会话）时快照就是当前划选 → 长度 1 → 落库不带 segments。
    // 快照捕获为局部变量：modal 保存时 close()→onClose→onDismiss 会先
    // resetMergeSession 清空会话态，提交闭包必须用局部快照而非会话态
    // （此前提交闭包读 mergeSessionSegments 已被 onDismiss 清空 →
    // 只落主段=最后一段，前面的画线全丢——回归修复）
    const mergeSnapshot = this.collectMergeSegments();
    const mergedSegments = mergeSnapshot.length > 1 ? mergeSnapshot : null;
    this.resetMergeSession();
    this.mergeSessionSegments = mergeSnapshot;
    this.paintPendingNoteHighlights(mergeSnapshot.map((s) => s.cfiRange));

    const modal = new NoteInputModal(
      this.app,
      text,
      this.resolvedNoteTypes,
      {
        color: "yellow",
        draftKey: cfiRange,
        anchorPoint: this.getSelectionAnchorPoint(),
        getAnchorPoint: () => this.getSelectionAnchorPoint(),
        // 多段画线（#18 方式二菜单闭环）：批注框引文展示整组段
        mergeTarget: {
          getSegments: () => this.activeMergeSegments(),
          onSegmentAppended: () => this.activeNoteModal?.refreshQuote(),
        },
        onDismiss: () => {
          if (this.activeNoteModal) this.activeNoteModal = null;
          this.clearPendingNoteHighlight();
          this.resetMergeSession();
        },
      },
      async ({ note, color, noteType }) => {
        const images = await this.saveSelectionImagesToVault(capturedImages);
        const ann: Annotation = {
          id: `ann-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`,
          cfiRange,
          text,
          color,
          note: note || undefined,
          noteType: note ? noteType : undefined,
          images: images.length > 0 ? images : undefined,
          chapter,
          created: new Date().toISOString(),
        };
        // 多段画线（#18 方式二菜单闭环）：并入的段随批注一起落库。
        // 用局部快照 mergedSegments（会话态已被 onDismiss 清空）
        if (mergedSegments) {
          ann.segments = mergedSegments.map((s) => ({ ...s }));
          ann.text = mergedSegments.map((s) => s.text).join("\n\n");
        }
        this.resetMergeSession();
        await this.annotationVaultStore.add(filePath, ann);
        await this.refreshHighlightsAfterMutation();
        this.clearSelection();
        if (this.sidebarMode === "notes") this.renderNotesPanel();
        new Notice(note ? t("notice.annotationSaved") : t("notice.highlighted"));
      }
    );
    modal.open();
    this.activeNoteModal = modal;
    this.clearSelection();
  }

  /** 多段画线会话（#18 方式二菜单闭环）：会话态读累积段（批注框引文展示） */
  private activeMergeSegments(): Array<{ cfiRange: string; text: string }> {
    return this.mergeSessionSegments.map((s) => ({ ...s }));
  }

  /** 选区在窗口中的位置，作为批注浮球的初始锚点；取不到时返回 null（吸附右缘） */
  private getSelectionAnchorPoint(): { x: number; y: number } | null {
    try {
      // 优先取临时高亮元素的位置（批注期间始终存在，且随窗口变化自动重排）
      const hlRect = this.getHighlightClientRect(this.pendingNoteCfis[0]);
      if (hlRect) {
        return { x: hlRect.left + hlRect.width / 2, y: hlRect.top };
      }
      const iframe = this.readerEl?.querySelector("iframe") as HTMLIFrameElement | null;
      const sel = iframe?.contentWindow?.getSelection?.();
      if (sel && sel.rangeCount > 0) {
        const rect = sel.getRangeAt(0).getBoundingClientRect();
        if (rect && (rect.width > 0 || rect.height > 0) && iframe) {
          const frameRect = iframe.getBoundingClientRect();
          return { x: frameRect.left + rect.left + rect.width / 2, y: frameRect.top + rect.top };
        }
      }
    } catch (e) {
      /* 跨域或选区失效时忽略 */
    }
    return null;
  }

  private pendingNoteCfi: string = "";
  /** 当前存活的批注框（新建或编辑）：翻页前用它触发自动保存 */
  private activeNoteModal: NoteInputModal | null = null;

  /**
   * 翻页前的批注自动保存：批注框/浮球存在且有未提交内容时，
   * 按用户当前输入提交（相当于点了「保存」），随后正常翻页。
   */
  private commitPendingNoteBeforePageTurn(): void {
    const modal = this.activeNoteModal;
    this.activeNoteModal = null;
    modal?.submitIfPending();
  }

  /** 批注/画线会话期间的临时高亮段（默认色，落库后换正式色） */
  private pendingNoteCfis: string[] = [];
  /**
   * 多段画线会话（#18 功能建议，菜单闭环式）：点「继续画线」开始，
   * 各段累积在 mergeSessionSegments；点想法/色点时整组归为一个批注落库。
   * 会话期间菜单按钮显示「继续画线（N段）/想法（N段合并）」。
   */
  private mergeSessionSegments: Array<{ cfiRange: string; text: string }> = [];

  /** 并入会话进行中（已有累积段） */
  private isMergeSessionActive(): boolean {
    return this.mergeSessionSegments.length > 0;
  }

  /**
   * 「继续画线」：把当前划选段累积进会话并画默认色临时高亮
   * （视觉确认已画段），无上限；段重复（同 CFI）时忽略。
   * 会话由点想法 / 点色点落库结束，翻页放弃。
   */
  private addSelectionToMergeSession(cfiRange: string, text: string) {
    this.dismissContextMenu();
    if (!this.mergeSessionSegments.some((s) => s.cfiRange === cfiRange)) {
      this.mergeSessionSegments.push({ cfiRange, text });
      this.paintPendingNoteHighlight(cfiRange);
      new Notice(
        t("notice.mergeSegmentAdded", { count: this.mergeSessionSegments.length })
      );
    }
    this.clearSelection();
  }

  /** 多段画线会话结束（落库或放弃）：清空会话状态与临时高亮 */
  private resetMergeSession() {
    this.mergeSessionSegments = [];
    this.clearPendingNoteHighlight();
  }

  /**
   * 会话各段 + 当前划选合并为段列表（落库前调用）：
   * 无会话 = 单段（当前划选）；有会话 = 累积段 + 当前划选（若尚不在组内）。
   */
  private collectMergeSegments(): Array<{ cfiRange: string; text: string }> {
    const segments = this.mergeSessionSegments.map((s) => ({ ...s }));
    if (
      this.selectedCfi &&
      this.selectedText &&
      !segments.some((s) => s.cfiRange === this.selectedCfi)
    ) {
      segments.push({ cfiRange: this.selectedCfi, text: this.selectedText });
    }
    return segments;
  }

  /** 批注编辑期间在划线处画默认色临时高亮（标示正在批注的位置） */
  private paintPendingNoteHighlight(cfiRange: string) {
    if (!this.rendition) return;
    if (this.pendingNoteCfis.includes(cfiRange)) return;
    this.pendingNoteCfis.push(cfiRange);
    try {
      this.rendition.annotations.add(
        ANNOTATION_TYPE,
        cfiRange,
        { id: PENDING_NOTE_ID },
        undefined,
        HIGHLIGHT_CLASS,
        {
          fill: colorHex("yellow"),
          "fill-opacity": String(clampHighlightOpacity(this.settings.epubHighlightOpacity)),
          "mix-blend-mode": this.highlightBlendMode(),
        }
      );
    } catch (e) {
      /* 画临时高亮失败不影响批注流程 */
    }
  }

  /** 批量给画线会话段画默认色临时高亮 */
  private paintPendingNoteHighlights(cfiRanges: string[]) {
    for (const cfi of cfiRanges) this.paintPendingNoteHighlight(cfi);
  }

  /** 移除全部临时高亮（落库后由正式画线覆盖，放弃时直接移除） */
  private clearPendingNoteHighlight() {
    if (this.pendingNoteCfis.length === 0) return;
    const cfis = this.pendingNoteCfis;
    this.pendingNoteCfis = [];
    if (!this.rendition) return;
    for (const cfi of cfis) {
      try {
        this.rendition.annotations.remove(cfi, ANNOTATION_TYPE);
      } catch (e) {
        /* ignore */
      }
      this.purgeViewHighlight(cfi);
      // 该位置若已有正式标注（临时高亮与其同 CFI，会被一并移除），恢复其画线
      const existing =
        this.cachedHighlights.find((a) => a.cfiRange === cfi) ??
        this.cachedHighlights.find((a) => a.segments?.some((s) => s.cfiRange === cfi));
      if (existing) this.drawLine(existing);
    }
  }

  private clearSelection() {
    try {
      const iframe = this.readerEl?.querySelector("iframe") as HTMLIFrameElement | null;
      iframe?.contentWindow?.getSelection?.()?.removeAllRanges();
    } catch (e) {
      /* ignore */
    }
    this.selectedText = "";
    this.selectedCfi = "";
    this.selectedImages = [];
  }

  /** 选区相关的图片（采集与覆盖层共用同一套判定） */
  private collectSelectionImages(contents: {
    window?: Window;
    document?: Document;
  } | null): Array<{ src: string; alt: string }> {
    const win = contents?.window;
    const doc = contents?.document;
    if (!win || !doc) return [];
    const sel = win.getSelection?.();
    if (!sel || sel.rangeCount === 0) return [];
    const range = sel.getRangeAt(0);
    if (range.collapsed) return [];

    const images: Array<{ src: string; alt: string }> = [];
    const seen = new Set<string>();
    for (const img of relatedSelectionImages(doc, range)) {
      const src = img.currentSrc || img.src;
      if (!src || seen.has(src)) continue;
      seen.add(src);
      images.push({ src, alt: img.getAttribute("alt") ?? "" });
    }
    return images;
  }

  /**
   * 把选区图片写入 `{摘录文件夹}/images/{书名}/`，返回库内相对路径（供 `![[...]]`）。
   * 文件名取内容哈希，同一图片重复摘录不会重复落盘。
   */
  private async saveSelectionImagesToVault(
    images: Array<{ src: string; alt: string }>
  ): Promise<string[]> {
    if (!this.file || images.length === 0) return [];
    const folder = resolveExcerptFolder(this.settings.excerptFolder, this.file.path);
    const basename = this.file.path.split("/").pop() ?? "";
    const bookTitle = sanitizePathSegment(basename.replace(/\.epub$/i, "").trim()) || "book";
    const dir = normalizePath(`${folder}/images/${bookTitle}`);

    const saved: string[] = [];
    for (const image of images) {
      try {
        const response = await fetch(image.src);
        const blob = await response.blob();
        if (!blob.size) continue;
        const buffer = await blob.arrayBuffer();
        const ext = excerptImageExtension(blob.type, image.src);
        const name = `img-${await shortContentHash(buffer)}.${ext}`;
        const path = normalizePath(`${dir}/${name}`);
        if (!this.app.vault.getAbstractFileByPath(path)) {
          await this.ensureFolder(dir);
          await this.app.vault.createBinary(path, buffer);
        }
        if (!saved.includes(path)) saved.push(path);
      } catch (err) {
        console.warn("ob-epub: 保存摘录图片失败", err);
      }
    }
    return saved;
  }

  /** 逐级创建目录（vault.createFolder 不保证递归） */
  private async ensureFolder(folder: string): Promise<void> {
    const segments = normalizePath(folder).split("/").filter(Boolean);
    let current = "";
    for (const segment of segments) {
      current = current ? `${current}/${segment}` : segment;
      if (this.app.vault.getAbstractFileByPath(current)) continue;
      try {
        await this.app.vault.createFolder(current);
      } catch {
        /* 并发创建或已存在，忽略 */
      }
    }
  }

  private showAnnotationMenu(ann: Annotation) {
    if (!this.annotationsEnabled()) return;
    this.dismissContextMenu();
    if (!this.file) return;
    const filePath = this.file.path;

    const menu = document.createElement("div");
    menu.className = "epub-context-menu epub-ann-menu";
    menu.addEventListener("mousedown", (e) => e.stopPropagation());

    const copyBtn = menu.createEl("button", { cls: "epub-ctx-btn", text: `📋 ${t("reader.contextMenu.copy")}` });
    copyBtn.title = t("reader.contextMenu.copyTitle");
    copyBtn.addEventListener("click", () => {
      this.dismissContextMenu();
      void this.copyAnnotationAsExcerpt(ann).then((result) => {
        if (result.copied) noticeExcerptCopy(result.insert);
      });
    });

    menu.createDiv({ cls: "epub-ctx-divider" });

    // Recolor row
    const colorRow = menu.createDiv({ cls: "epub-ctx-colors" });
    for (const c of getHighlightColors()) {
      const dot = colorRow.createDiv({ cls: "epub-color-dot" });
      dot.setAttribute("data-color", c.id);
      if (c.id === ann.color) dot.addClass("is-active");
      dot.title = t("reader.contextMenu.changeColor", { color: c.label });
      dot.addEventListener("click", async () => {
        this.dismissContextMenu();
        await this.annotationVaultStore.update(filePath, ann.id, { color: c.id });
        const updated = await this.annotationVaultStore.getById(filePath, ann.id);
        if (updated) {
          this.upsertCachedHighlight(updated);
          this.redrawLine(updated);
          await this.copyAnnotationAsExcerpt(updated);
        }
        if (this.sidebarMode === "notes") this.renderNotesPanel();
      });
    }

    menu.createDiv({ cls: "epub-ctx-divider" });

    const editBtn = menu.createEl("button", {
      cls: "epub-ctx-btn",
      text: ann.note
        ? `📝 ${t("reader.contextMenu.editThought")}`
        : `📝 ${t("reader.contextMenu.addThought")}`,
    });
    editBtn.addEventListener("click", () => {
      this.dismissContextMenu();
      this.openNoteEditor(ann);
    });

    const delBtn = menu.createEl("button", { cls: "epub-ctx-btn is-danger", text: `🗑 ${t("reader.contextMenu.delete")}` });
    delBtn.addEventListener("click", () => {
      this.dismissContextMenu();
      this.confirmDeleteAnnotation(ann);
    });

    document.body.appendChild(menu);
    this.contextMenu = menu;

    const contents = (this.rendition as any)?.getContents?.()?.[0];
    this.positionMenu(menu, contents);
    this.bindContextMenuDismiss(false, contents?.document);
  }

  private async removeAnnotation(id: string, cfiRange: string) {
    if (!this.file) return;
    // 多段画线批注：清除全部段（主 cfiRange + 其余段）
    const ann = this.cachedHighlights.find((a) => a.id === id);
    for (const cfi of ann?.segments?.map((s) => s.cfiRange) ?? []) {
      this.removeNoteIcon(cfi);
      this.removeDrawnLine(cfi);
    }
    this.removeNoteIcon(cfiRange);
    this.removeDrawnLine(cfiRange);
    this.cachedHighlights = this.cachedHighlights.filter((a) => a.id !== id);
    await this.annotationVaultStore.remove(this.file.path, id);
    if (this.sidebarMode === "notes") this.renderNotesPanel();
    new Notice(t("notice.annotationDeleted"));
  }

  private resetNotesFilters() {
    this.notesSearchQuery = "";
    this.notesColorFilter = new Set();
    this.notesTypeFilter = null;
    this.notesChapterCollapsed.clear();
    this.notesListEl = null;
    this.notesCountEl = null;
    this.notesSearchInputEl = null;
    this.notesCollapseAllBtn = null;
  }

  private confirmDeleteAnnotation(ann: Annotation) {
    if (this.settings.skipDeleteAnnotationConfirm) {
      void this.removeAnnotation(ann.id, ann.cfiRange);
      return;
    }
    const preview =
      ann.text.length > 60 ? ann.text.slice(0, 60) + "…" : ann.text;
    new ConfirmModal(
      this.app,
      t("reader.modal.deleteAnnotation"),
      t("reader.modal.deleteConfirm", { preview }),
      (dontAskAgain) => {
        if (dontAskAgain) {
          this.settings.skipDeleteAnnotationConfirm = true;
          void this.onSkipDeleteAnnotationConfirmChange?.(true);
        }
        void this.removeAnnotation(ann.id, ann.cfiRange);
      },
      { dontAskAgainLabel: t("modal.common.dontAskAgain") }
    ).open();
  }

  private appendHighlightedQuery(
    el: HTMLElement,
    text: string,
    query: string
  ): void {
    const trimmed = query.trim();
    if (!trimmed) {
      el.appendText(text);
      return;
    }

    const lower = text.toLowerCase();
    const qLower = trimmed.toLowerCase();
    let lastIndex = 0;
    let idx = lower.indexOf(qLower);
    while (idx !== -1) {
      if (idx > lastIndex) {
        el.appendText(text.slice(lastIndex, idx));
      }
      el.createEl("mark", {
        cls: "epub-notes-highlight",
        text: text.slice(idx, idx + qLower.length),
      });
      lastIndex = idx + qLower.length;
      idx = lower.indexOf(qLower, lastIndex);
    }
    if (lastIndex < text.length) {
      el.appendText(text.slice(lastIndex));
    }
  }

  private isNotesFilterActive(): boolean {
    return (
      this.notesSearchQuery.trim().length > 0 ||
      this.notesColorFilter.size > 0 ||
      this.notesTypeFilter !== null
    );
  }

  private filterNotesList(list: Annotation[]): Annotation[] {
    const query = this.notesSearchQuery.trim().toLowerCase();
    return list.filter((ann) => {
      if (this.notesColorFilter.size > 0 && !this.notesColorFilter.has(ann.color)) {
        return false;
      }
      if (this.notesTypeFilter === "highlight-only" && ann.note) return false;
      if (
        this.notesTypeFilter &&
        this.notesTypeFilter !== "highlight-only"
      ) {
        if (!ann.note || ann.noteType !== this.notesTypeFilter) return false;
      }
      if (query) {
        const hay = `${ann.text} ${ann.note ?? ""} ${ann.chapter}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });
  }

  private updateNotesCount(total: number, filtered: number) {
    if (!this.notesCountEl) return;
    if (this.isNotesFilterActive() && filtered !== total) {
      this.notesCountEl.setText(t("reader.notes.countFilteredOf", { filtered, total }));
    } else {
      this.notesCountEl.setText(t("reader.notes.countFiltered", { filtered }));
    }
  }

  private refreshNotesListView(allList: Annotation[]) {
    const filtered = this.filterNotesList(allList);
    this.updateNotesCount(allList.length, filtered.length);
    this.syncNotesCollapseAllButton(allList);
    this.renderNotesList(allList, filtered);
  }

  private getVisibleNotesTree(list: Annotation[]): NotesTreeNode[] {
    const filtered = this.filterNotesList(list);
    return buildNotesChapterTree(this.tocItems, this.tocSpineEntries, filtered);
  }

  private getVisibleNoteChapters(list: Annotation[]): string[] {
    return flattenNotesTreeKeys(this.getVisibleNotesTree(list));
  }

  private areAllNoteChaptersCollapsed(list: Annotation[]): boolean {
    const chapters = this.getVisibleNoteChapters(list);
    if (chapters.length === 0) return false;
    return chapters.every((chapter) => this.notesChapterCollapsed.has(chapter));
  }

  private toggleAllNotesChaptersCollapse(list: Annotation[]) {
    const chapters = this.getVisibleNoteChapters(list);
    const collapse = !this.areAllNoteChaptersCollapsed(list);
    for (const chapter of chapters) {
      if (collapse) {
        this.notesChapterCollapsed.add(chapter);
      } else {
        this.notesChapterCollapsed.delete(chapter);
      }
    }
    this.refreshNotesListView(list);
  }

  private syncNotesCollapseAllButton(list: Annotation[]) {
    if (!this.notesCollapseAllBtn) return;
    const chapters = this.getVisibleNoteChapters(list);
    const show = chapters.length > 1;
    this.notesCollapseAllBtn.toggleVisibility(show);
    if (!show) return;
    const allCollapsed = this.areAllNoteChaptersCollapsed(list);
    this.notesCollapseAllBtn.setText(
      allCollapsed ? `▶ ${t("reader.notes.expandAll")}` : `▼ ${t("reader.notes.collapseAll")}`
    );
    this.notesCollapseAllBtn.title = allCollapsed
      ? t("reader.notes.expandAllTitle")
      : t("reader.notes.collapseAllTitle");
  }

  private buildNotesToolbar(parent: HTMLElement) {
    const toolbar = parent.createDiv({ cls: "epub-notes-toolbar" });

    const head = toolbar.createDiv({ cls: "epub-notes-toolbar-head" });
    this.notesCollapseAllBtn = head.createEl("button", {
      cls: "epub-notes-collapse-all",
      text: `▼ ${t("reader.notes.collapseAll")}`,
    });
    this.notesCollapseAllBtn.title = t("reader.notes.collapseAllTitle");
    this.notesCollapseAllBtn.addEventListener("click", () => {
      this.toggleAllNotesChaptersCollapse(this.cachedHighlights);
    });

    const search = toolbar.createEl("input", {
      cls: "epub-notes-search",
      type: "search",
      attr: { placeholder: t("reader.notes.searchPlaceholder") },
    });
    search.value = this.notesSearchQuery;
    this.notesSearchInputEl = search;
    search.addEventListener("input", () => {
      const caret = search.selectionStart ?? search.value.length;
      this.notesSearchQuery = search.value;
      this.refreshNotesListView(this.cachedHighlights);
      search.focus();
      search.setSelectionRange(caret, caret);
    });

    const colorRow = toolbar.createDiv({ cls: "epub-notes-filter-row" });
    const allColorBtn = colorRow.createEl("button", {
      cls: "epub-notes-filter-all",
      text: t("reader.notes.filterAll"),
    });
    allColorBtn.title = t("reader.notes.filterAllTitle");
    allColorBtn.toggleClass(
      "is-active",
      this.notesColorFilter.size === 0 && this.notesTypeFilter === null
    );
    allColorBtn.addEventListener("click", () => {
      this.notesColorFilter.clear();
      this.notesTypeFilter = null;
      this.syncNotesToolbarState(toolbar);
      this.refreshNotesListView(this.cachedHighlights);
    });

    const dots = colorRow.createDiv({ cls: "epub-color-dots" });
    for (const c of getHighlightColors()) {
      const dot = dots.createDiv({ cls: "epub-color-dot" });
      dot.setAttribute("data-color", c.id);
      dot.title = c.label;
      if (this.notesColorFilter.has(c.id)) dot.addClass("is-active");
      dot.addEventListener("click", () => {
        if (this.notesColorFilter.has(c.id)) {
          this.notesColorFilter.delete(c.id);
        } else {
          this.notesColorFilter.add(c.id);
        }
        this.syncNotesToolbarState(toolbar);
        this.refreshNotesListView(this.cachedHighlights);
      });
    }

    const typeRow = toolbar.createDiv({ cls: "epub-notes-type-row" });
    const allTypeChip = typeRow.createEl("button", {
      cls: "epub-note-type-chip",
      text: t("reader.notes.filterAll"),
    });
    if (this.notesTypeFilter === null) allTypeChip.addClass("is-active");
    allTypeChip.addEventListener("click", () => {
      this.notesTypeFilter = null;
      this.syncNotesToolbarState(toolbar);
      this.refreshNotesListView(this.cachedHighlights);
    });

    const highlightChip = typeRow.createEl("button", {
      cls: "epub-note-type-chip",
      text: t("reader.notes.filterHighlightOnly"),
    });
    if (this.notesTypeFilter === "highlight-only") highlightChip.addClass("is-active");
    highlightChip.addEventListener("click", () => {
      this.notesTypeFilter =
        this.notesTypeFilter === "highlight-only" ? null : "highlight-only";
      this.syncNotesToolbarState(toolbar);
      this.refreshNotesListView(this.cachedHighlights);
    });

    for (const typeDef of this.resolvedNoteTypes) {
      const chip = typeRow.createEl("button", {
        cls: "epub-note-type-chip",
        text: `${typeDef.icon} ${typeDef.label}`,
      });
      if (this.notesTypeFilter === typeDef.id) chip.addClass("is-active");
      chip.addEventListener("click", () => {
        this.notesTypeFilter = this.notesTypeFilter === typeDef.id ? null : typeDef.id;
        this.syncNotesToolbarState(toolbar);
        this.refreshNotesListView(this.cachedHighlights);
      });
    }

    this.notesCountEl = head.createDiv({ cls: "epub-notes-count" });
    this.syncNotesCollapseAllButton(this.cachedHighlights);
    this.notesListEl = parent.createDiv({ cls: "epub-notes-list-wrap" });
  }

  private syncNotesToolbarState(toolbar: HTMLElement) {
    const allColorBtn = toolbar.querySelector(".epub-notes-filter-all");
    allColorBtn?.toggleClass(
      "is-active",
      this.notesColorFilter.size === 0 && this.notesTypeFilter === null
    );

    toolbar.querySelectorAll(".epub-color-dots .epub-color-dot").forEach((dot) => {
      const color = dot.getAttribute("data-color") as HighlightColor;
      dot.toggleClass("is-active", this.notesColorFilter.has(color));
    });

    const chips = toolbar.querySelectorAll(".epub-notes-type-row .epub-note-type-chip");
    chips.forEach((chip, i) => {
      if (i === 0) {
        chip.toggleClass("is-active", this.notesTypeFilter === null);
      } else if (i === 1) {
        chip.toggleClass("is-active", this.notesTypeFilter === "highlight-only");
      } else {
        const typeDef = this.resolvedNoteTypes[i - 2];
        chip.toggleClass("is-active", this.notesTypeFilter === typeDef?.id);
      }
    });
  }

  private renderNoteItem(parent: HTMLElement, ann: Annotation, query: string) {
    const li = parent.createEl("li", { cls: "epub-note-item is-clickable" });
    li.setAttr("data-ann-id", ann.id);
    const jump = () => void this.navigateToCfi(ann.cfiRange);
    // 点击批注文字 → 侧栏内联编辑（不弹窗）；点「编辑」按钮才走弹窗
    //（可改颜色/想法类型）；点击章节行/原文 → 跳转正文位置
    const edit = () => this.openNoteEditor(ann, t("reader.modal.editAnnotation"), false);

    const head = li.createDiv({ cls: "epub-note-item-head" });
    head.addEventListener("click", jump);
    const dot = head.createDiv({ cls: "epub-color-dot is-static" });
    dot.setAttribute("data-color", ann.color);
    head.createSpan({ cls: "epub-note-item-chapter", text: ann.chapter });
    if (ann.note) {
      head.createSpan({
        cls: "epub-note-item-type",
        text: noteTypeLabel(ann.noteType, this.resolvedNoteTypes),
      });
    }

    const quoteText =
      ann.text.length > 90 ? ann.text.slice(0, 90) + "…" : ann.text;
    const quote = li.createDiv({ cls: "epub-note-item-text" });
    quote.addEventListener("click", jump);
    this.appendHighlightedQuery(quote, quoteText, query);

    if (this.inlineNoteEditId === ann.id) {
      this.renderInlineNoteEditor(li, ann);
    } else if (ann.note) {
      const note = li.createDiv({ cls: "epub-note-item-note" });
      note.addEventListener("click", () => {
        this.startInlineNoteEdit(ann.id);
      });
      this.appendHighlightedQuery(note, ann.note, query);
    }

    const actions = li.createDiv({ cls: "epub-note-item-actions" });
    const jumpBtn = actions.createEl("button", { cls: "epub-note-action", text: t("reader.notes.jump") });
    jumpBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.navigateToCfi(ann.cfiRange);
    });
    const editBtn = actions.createEl("button", { cls: "epub-note-action", text: t("reader.notes.edit") });
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      edit();
    });
    const delBtn = actions.createEl("button", {
      cls: "epub-note-action is-danger",
      text: t("reader.notes.delete"),
    });
    delBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.confirmDeleteAnnotation(ann);
    });
  }

  /** 进入侧栏内联编辑批注文字（同一时刻只允许一条） */
  private startInlineNoteEdit(annotationId: string) {
    this.inlineNoteEditId = annotationId;
    this.refreshNotesListView(this.cachedHighlights);
  }

  private cancelInlineNoteEdit() {
    if (!this.inlineNoteEditId) return;
    this.inlineNoteEditId = null;
    this.refreshNotesListView(this.cachedHighlights);
  }

  private async saveInlineNoteEdit(ann: Annotation, text: string) {
    if (!this.file) return;
    const filePath = this.file.path;
    const note = text.trim();
    if (note === (ann.note ?? "").trim()) {
      this.cancelInlineNoteEdit();
      return;
    }
    await this.annotationVaultStore.update(filePath, ann.id, {
      note: note || undefined,
      noteType: note ? ann.noteType : undefined,
      color: ann.color,
    });
    const updated = await this.annotationVaultStore.getById(filePath, ann.id);
    if (updated) {
      this.upsertCachedHighlight(updated);
      this.redrawLine(updated);
      if (!updated.note) this.removeNoteIcon(updated.cfiRange);
    }
    this.inlineNoteEditId = null;
    void this.renderNotesPanel();
    this.scrollNotesItemIntoView(ann.id);
  }

  /** 侧栏内联编辑器：textarea + 保存/取消，Esc 取消、Ctrl/Cmd+Enter 保存 */
  private renderInlineNoteEditor(li: HTMLElement, ann: Annotation) {
    const box = li.createDiv({ cls: "epub-note-inline-edit" });
    const ta = box.createEl("textarea");
    ta.value = ann.note ?? "";
    ta.placeholder = t("reader.notes.inlineEditPlaceholder");
    const actions = box.createDiv({ cls: "epub-note-inline-edit-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "epub-note-inline-btn",
      text: t("modal.common.cancel"),
    });
    cancelBtn.addEventListener("click", () => this.cancelInlineNoteEdit());
    const saveBtn = actions.createEl("button", {
      cls: "epub-note-inline-btn is-primary",
      text: t("modal.common.save"),
    });
    saveBtn.addEventListener("click", () => void this.saveInlineNoteEdit(ann, ta.value));

    ta.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.cancelInlineNoteEdit();
      } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        void this.saveInlineNoteEdit(ann, ta.value);
      }
      // 阻止按键冒泡到侧栏搜索等全局监听
      e.stopPropagation();
    });

    window.setTimeout(() => {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }, 30);
  }

  private renderNotesList(allList: Annotation[], filtered: Annotation[]) {
    if (!this.notesListEl) return;
    // 保存/折叠等操作会整表重建 DOM，先记住滚动位置，重建后恢复，
    // 避免编辑标注后列表跳回顶部、又要翻找刚才的位置（issue #17 反馈）
    const savedScrollTop = this.notesListEl.scrollTop;
    this.notesListEl.empty();

    if (allList.length === 0) {
      this.notesListEl.createDiv({
        cls: "epub-notes-empty",
        text: t("reader.notes.empty"),
      });
      return;
    }

    if (filtered.length === 0) {
      this.notesListEl.createDiv({
        cls: "epub-notes-empty",
        text: t("reader.notes.noMatch"),
      });
      return;
    }

    const ul = this.notesListEl.createEl("ul", { cls: "epub-notes-list" });
    const tree = buildNotesChapterTree(this.tocItems, this.tocSpineEntries, filtered);
    this.renderNotesTreeNodes(ul, tree, 0);
    this.notesListEl.scrollTop = savedScrollTop;
  }

  private renderNotesTreeNodes(container: HTMLElement, nodes: NotesTreeNode[], depth: number) {
    const query = this.notesSearchQuery;
    const currentChapter = normalizeChapterName(this.currentChapter);

    for (const node of nodes) {
      const collapsed = this.notesChapterCollapsed.has(node.key);
      const chapterLi = container.createEl("li", { cls: "epub-notes-chapter" });
      chapterLi.setAttr("data-depth", String(depth));
      if (normalizeChapterName(node.key) === currentChapter) {
        chapterLi.addClass("is-current");
      }

      const chapterHead = chapterLi.createDiv({ cls: "epub-notes-chapter-head" });
      chapterHead.setCssProps({ paddingLeft: `${Math.max(0, depth) * 10}px` });
      chapterHead.createSpan({
        cls: "epub-notes-chapter-toggle",
        text: collapsed ? "▶" : "▼",
      });
      chapterHead.createSpan({ cls: "epub-notes-chapter-label", text: node.label });
      chapterHead.createSpan({
        cls: "epub-notes-chapter-count",
        text: String(node.totalCount),
      });

      const body = chapterLi.createDiv({ cls: "epub-notes-chapter-body" });
      if (collapsed) body.addClass("is-collapsed");

      chapterHead.addEventListener("click", () => {
        if (this.notesChapterCollapsed.has(node.key)) {
          this.notesChapterCollapsed.delete(node.key);
        } else {
          this.notesChapterCollapsed.add(node.key);
        }
        this.refreshNotesListView(this.cachedHighlights);
      });

      if (node.annotations.length > 0) {
        const itemsUl = body.createEl("ul", { cls: "epub-notes-chapter-items" });
        for (const ann of node.annotations) {
          this.renderNoteItem(itemsUl, ann, query);
        }
      }

      if (node.children.length > 0) {
        const childUl = body.createEl("ul", { cls: "epub-notes-tree-children" });
        this.renderNotesTreeNodes(childUl, node.children, depth + 1);
      }
    }
  }

  private async renderNotesPanel() {
    if (!this.notesEl) return;
    const gen = ++this.notesPanelRenderGen;
    this.notesEl.empty();
    this.notesListEl = null;
    this.notesCountEl = null;
    this.notesSearchInputEl = null;
    this.notesCollapseAllBtn = null;

    let list = this.cachedHighlights;
    if (list.length === 0 && this.file) {
      try {
        list = await this.annotationVaultStore.getByFile(this.file.path);
        this.cachedHighlights = list;
      } catch (err) {
        console.warn("ob-epub: renderNotesPanel failed", err);
        if (gen !== this.notesPanelRenderGen) return;
        this.notesEl.createDiv({
          cls: "epub-notes-empty",
          text: t("reader.notes.loadFailed"),
        });
        return;
      }
    }
    if (gen !== this.notesPanelRenderGen) return;

    this.buildNotesToolbar(this.notesEl);
    this.refreshNotesListView(list);
  }

  // Called when settings change
  updateSettings(settings: EpubPluginSettings) {
    const prevAnnotationsOn = this.annotationsEnabled();
    const prevToolbarPlacement = this.settings.toolbarPlacement;
    const prevSidePadding = this.settings.readingSidePadding;
    const prevFont = this.settings.readingFont;
    const prevCustomFonts = this.settings.customFonts;
    const prevLineHeight = this.settings.lineHeight;
    const prevParagraphSpacing = this.settings.paragraphSpacing;
    const prevLetterSpacing = this.settings.letterSpacing;
    this.settings = settings;
    const annotationsChanged = prevAnnotationsOn !== this.annotationsEnabled();
    const toolbarPlacementChanged = prevToolbarPlacement !== settings.toolbarPlacement;
    const sidePaddingChanged =
      clampReadingSidePadding(prevSidePadding) !==
      clampReadingSidePadding(settings.readingSidePadding);
    if (annotationsChanged && this.toolbarEl) {
      this.buildToolbar(this.toolbarEl);
    }
    this.readingSettingsPopover.sync();
    this.applyAnnotationsFeatureState();
    this.fontSize = settings.fontSize;
    if (toolbarPlacementChanged) {
      this.contentEl.toggleClass("is-toolbar-bottom", this.isToolbarBottom());
      this.syncStatusBarChrome();
      requestAnimationFrame(() => {
        this.refreshReadingSidePadding();
        this.resizeRendition();
      });
    } else if (sidePaddingChanged) {
      this.refreshReadingSidePadding();
    }
    const nextTheme = normalizeReadingTheme(settings.readingTheme);
    const themeChanged = nextTheme !== this.readingTheme;
    if (themeChanged) {
      this.readingTheme = nextTheme;
    }
    const fontChanged =
      normalizeReadingFont(settings.readingFont, settings.customFonts) !==
      normalizeReadingFont(prevFont, prevCustomFonts);
    const typographyChanged =
      clampLineHeight(prevLineHeight) !== clampLineHeight(settings.lineHeight) ||
      clampParagraphSpacing(prevParagraphSpacing) !==
        clampParagraphSpacing(settings.paragraphSpacing) ||
      clampLetterSpacing(prevLetterSpacing) !== clampLetterSpacing(settings.letterSpacing);
    if (this.rendition) {
      if (themeChanged || fontChanged || typographyChanged) {
        if (fontChanged) {
          void this.applyReadingFont(normalizeReadingFont(settings.readingFont, settings.customFonts), false);
        } else {
          this.applyThemeSafe();
          this.readingSettingsPopover.sync();
        }
      } else {
        this.rendition.themes.fontSize(`${this.fontSize}px`);
      }
      void this.refreshHighlights();
    }
    if (this.sidebarMode === "notes") void this.renderNotesPanel();
    if (this.sidebarMode === "search") this.renderSearchPanel();
    if (this.sidebarMode === "bookmarks") void this.renderBookmarksPanel();
  }

  /** Refresh user-visible labels after plugin locale change (no epub.js reload). */
  refreshLocaleUi(): void {
    this.tocTabEl?.setText(t("reader.sidebar.toc"));
    this.searchTabEl?.setText(t("reader.sidebar.search"));
    this.notesTabEl?.setText(t("reader.sidebar.annotations"));
    this.bookmarksTabEl?.setText(t("reader.sidebar.bookmarks"));
    if (this.toolbarEl) {
      this.buildToolbar(this.toolbarEl);
    }
    if (this.sidebarMode === "notes") void this.renderNotesPanel();
    if (this.sidebarMode === "search") this.renderSearchPanel();
    if (this.sidebarMode === "bookmarks") void this.renderBookmarksPanel();
  }
}
