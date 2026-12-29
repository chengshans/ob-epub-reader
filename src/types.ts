import { i18next, isI18nInitialized, t } from "./i18n/i18n";

export type ReadingThemeId = "obsidian" | "white" | "yellow" | "green" | "sepia" | "dark";

export interface ReadingThemeDef {
  id: ReadingThemeId;
  label: string;
  /** obsidian 模式下为空，运行时读 CSS 变量 */
  background: string;
  text: string;
  link: string;
  selection: string;
  /** 工具栏色块展示色 */
  swatch: string;
}

const READING_THEME_STYLES: Omit<ReadingThemeDef, "label">[] = [
  {
    id: "obsidian",
    background: "",
    text: "",
    link: "",
    selection: "",
    swatch: "linear-gradient(135deg, #ffffff 50%, #1e1e1e 50%)",
  },
  {
    id: "white",
    background: "#FFFFFF",
    text: "#333333",
    link: "#576B95",
    selection: "rgba(87, 107, 149, 0.45)",
    swatch: "#FFFFFF",
  },
  {
    id: "yellow",
    background: "#FAF9DE",
    text: "#333333",
    link: "#576B95",
    selection: "rgba(232, 179, 57, 0.5)",
    swatch: "#FAF9DE",
  },
  {
    id: "green",
    background: "#E3EDCD",
    text: "#333333",
    link: "#3A7D44",
    selection: "rgba(58, 166, 117, 0.48)",
    swatch: "#E3EDCD",
  },
  {
    id: "sepia",
    background: "#F4ECD8",
    text: "#5C4B37",
    link: "#8B6914",
    selection: "rgba(139, 105, 20, 0.45)",
    swatch: "#F4ECD8",
  },
  {
    id: "dark",
    background: "#1C1C1E",
    text: "#A8A8A8",
    link: "#7EB6FF",
    selection: "rgba(123, 104, 238, 0.55)",
    swatch: "#1C1C1E",
  },
];

const READING_THEME_IDS = new Set<string>(READING_THEME_STYLES.map((theme) => theme.id));

export function getReadingThemes(): ReadingThemeDef[] {
  return READING_THEME_STYLES.map((theme) => ({
    ...theme,
    label: isI18nInitialized() ? t(`defaults.readingThemes.${theme.id}`) : theme.id,
  }));
}

/** @deprecated Use getReadingThemes() after initializeI18n() */
export const READING_THEMES: ReadingThemeDef[] = READING_THEME_STYLES.map((theme) => ({
  ...theme,
  label: theme.id,
}));

export function getReadingTheme(id: ReadingThemeId): ReadingThemeDef {
  return getReadingThemes().find((theme) => theme.id === id) ?? getReadingThemes()[0];
}

export function normalizeReadingTheme(raw: string | undefined): ReadingThemeId {
  if (raw && READING_THEME_IDS.has(raw)) return raw as ReadingThemeId;
  return "obsidian";
}

// ---- Reading fonts（预设 + 可下载缓存 + 用户导入，不打包字体文件） ----

export type BuiltinReadingFontId =
  | "obsidian"
  | "systemSans"
  | "systemSerif"
  | "systemKai"
  | "systemFangSong"
  | "systemYuan"
  | "notoSans"
  | "notoSerif"
  | "lxgwWenKai"
  | "lxgwWenKaiScreen"
  | "literata"
  | "firaSans";

/** 内置 ID，或 `custom:${CustomReadingFont.id}` */
export type ReadingFontId = BuiltinReadingFontId | `custom:${string}`;

export interface CustomReadingFont {
  /** 稳定短 id（不含 custom: 前缀） */
  id: string;
  /** 显示名，默认取导入文件名去扩展名 */
  label: string;
  /** 相对 fonts/custom/ 的文件名 */
  fileName: string;
}

export interface ReadingFontDef {
  id: ReadingFontId;
  label: string;
  /** CSS font-family；obsidian 为空，运行时解析 */
  cssFamily: string;
}

/** 对齐微信读书常见分类：系统黑体/宋体/楷体/仿宋/圆体 + 思源 + 霞鹜 */
const READING_FONT_DEFS: Omit<ReadingFontDef, "label">[] = [
  { id: "obsidian", cssFamily: "" },
  {
    id: "systemSans",
    cssFamily:
      '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", system-ui, sans-serif',
  },
  {
    id: "systemSerif",
    cssFamily:
      '"Songti SC", "STSong", SimSun, "Noto Serif CJK SC", "Source Han Serif SC", serif',
  },
  {
    id: "systemKai",
    cssFamily: '"Kaiti SC", "STKaiti", KaiTi, "AR PL UKai CN", serif',
  },
  {
    id: "systemFangSong",
    cssFamily: '"FangSong SC", "STFangsong", FangSong, serif',
  },
  {
    id: "systemYuan",
    cssFamily:
      '"Yuanti SC", "STYuanti", "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  {
    id: "notoSans",
    cssFamily: '"Noto Sans SC", "Source Han Sans SC", sans-serif',
  },
  {
    id: "notoSerif",
    cssFamily: '"Noto Serif SC", "Source Han Serif SC", serif',
  },
  {
    id: "lxgwWenKai",
    cssFamily: '"LXGW WenKai", "霞鹜文楷", serif',
  },
  {
    id: "lxgwWenKaiScreen",
    cssFamily: '"LXGW WenKai Screen", "霞鹜文楷屏幕版", "LXGW WenKai", serif',
  },
  {
    id: "literata",
    cssFamily: '"Literata", "Noto Serif SC", serif',
  },
  {
    id: "firaSans",
    cssFamily: '"Fira Sans", "Noto Sans SC", sans-serif',
  },
];

const READING_FONT_IDS = new Set<string>(READING_FONT_DEFS.map((f) => f.id));

const OBSIDIAN_FONT_FALLBACK =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif';

const CUSTOM_FONT_ID_PREFIX = "custom:";

/** @font-face 与 font-family 共用的自定义字体族名 */
export function customReadingFontFamily(customId: string): string {
  return `ObEpubCustom-${customId}`;
}

export function toCustomReadingFontId(customId: string): ReadingFontId {
  return `${CUSTOM_FONT_ID_PREFIX}${customId}`;
}

export function parseCustomReadingFontId(raw: string): string | null {
  if (!raw.startsWith(CUSTOM_FONT_ID_PREFIX)) return null;
  const id = raw.slice(CUSTOM_FONT_ID_PREFIX.length).trim();
  return id || null;
}

export function isCustomReadingFontId(id: string): id is `custom:${string}` {
  return parseCustomReadingFontId(id) !== null;
}

export function normalizeCustomFonts(raw: unknown): CustomReadingFont[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomReadingFont[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    const fileName = typeof rec.fileName === "string" ? rec.fileName.trim() : "";
    if (!id || !fileName || seen.has(id)) continue;
    if (id.includes("/") || id.includes("\\") || id.includes("..")) continue;
    if (fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) continue;
    seen.add(id);
    out.push({
      id,
      label: label || id,
      fileName,
    });
  }
  return out;
}

export function getReadingFonts(
  settings?: Pick<EpubPluginSettings, "customFonts">
): ReadingFontDef[] {
  const builtins = READING_FONT_DEFS.map((font) => ({
    ...font,
    label: isI18nInitialized() ? t(`defaults.readingFonts.${font.id}`) : font.id,
  }));
  const customs = normalizeCustomFonts(settings?.customFonts).map((font) => ({
    id: toCustomReadingFontId(font.id),
    label: font.label,
    cssFamily: `"${customReadingFontFamily(font.id)}", sans-serif`,
  }));
  return [...builtins, ...customs];
}

export function normalizeReadingFont(
  raw: unknown,
  customFonts: CustomReadingFont[] = []
): ReadingFontId {
  if (typeof raw !== "string") return "obsidian";
  if (READING_FONT_IDS.has(raw)) {
    return raw as BuiltinReadingFontId;
  }
  const customId = parseCustomReadingFontId(raw);
  if (customId && normalizeCustomFonts(customFonts).some((f) => f.id === customId)) {
    return toCustomReadingFontId(customId);
  }
  // 旧版裸 "custom" 或已删除的自定义字体 → 回退
  return "obsidian";
}

/**
 * 解析阅读正文字体 CSS。
 * @param obsidianFallback 通常为 getComputedStyle 的 --font-text
 */
export function resolveReadingFontFamily(
  settings: Pick<EpubPluginSettings, "readingFont" | "customFonts">,
  obsidianFallback?: string
): string {
  const customs = normalizeCustomFonts(settings.customFonts);
  const id = normalizeReadingFont(settings.readingFont, customs);
  if (id === "obsidian") {
    return obsidianFallback?.trim() || OBSIDIAN_FONT_FALLBACK;
  }
  const customId = parseCustomReadingFontId(id);
  if (customId) {
    return `"${customReadingFontFamily(customId)}", sans-serif`;
  }
  const def = READING_FONT_DEFS.find((f) => f.id === id);
  return def?.cssFamily || obsidianFallback?.trim() || OBSIDIAN_FONT_FALLBACK;
}

// ---- Note types (想法类型) ----

export type NoteType = "note" | "inspiration" | "practice" | "revisit" | "question";

export interface NoteTypeDef {
  id: NoteType;
  label: string;
  icon: string;
}

const NOTE_TYPE_ICONS: Record<NoteType, string> = {
  note: "📝",
  inspiration: "💡",
  practice: "✅",
  revisit: "🔁",
  question: "❓",
};

const NOTE_TYPE_IDS: NoteType[] = ["note", "inspiration", "practice", "revisit", "question"];

export function getDefaultNoteTypes(): NoteTypeDef[] {
  return NOTE_TYPE_IDS.map((id) => ({
    id,
    icon: NOTE_TYPE_ICONS[id],
    label: isI18nInitialized() ? t(`defaults.noteTypes.${id}`) : id,
  }));
}

/** Static fallback before i18n init (icons only; labels are ids). */
export const DEFAULT_NOTE_TYPES: NoteTypeDef[] = NOTE_TYPE_IDS.map((id) => ({
  id,
  icon: NOTE_TYPE_ICONS[id],
  label: id,
}));

const NOTE_TYPE_LABEL_MAX = 20;
const NOTE_TYPE_ICON_MAX = 8;

function sanitizeNoteTypeDef(def: NoteTypeDef, fallback: NoteTypeDef): NoteTypeDef {
  const label = def.label?.trim().slice(0, NOTE_TYPE_LABEL_MAX);
  const icon = def.icon?.trim().slice(0, NOTE_TYPE_ICON_MAX);
  return {
    id: fallback.id,
    label: label || fallback.label,
    icon: icon || fallback.icon,
  };
}

/** Merge stored settings with defaults; always returns exactly five fixed ids. */
export function resolveNoteTypes(stored?: NoteTypeDef[]): NoteTypeDef[] {
  return getDefaultNoteTypes().map((fallback) => {
    const custom = stored?.find((entry) => entry.id === fallback.id);
    return sanitizeNoteTypeDef(custom ?? fallback, fallback);
  });
}

export function normalizeNoteType(raw: string | undefined, types: NoteTypeDef[]): NoteType {
  const ids = new Set(types.map((entry) => entry.id));
  if (raw && ids.has(raw)) return raw as NoteType;
  return "note";
}

export function noteTypeIcon(id: NoteType | undefined, types: NoteTypeDef[]): string {
  return types.find((entry) => entry.id === (id ?? "note"))?.icon ?? NOTE_TYPE_ICONS.note;
}

export function noteTypeLabel(id: NoteType | undefined, types: NoteTypeDef[]): string {
  return types.find((entry) => entry.id === (id ?? "note"))?.label ?? getDefaultNoteTypes()[0].label;
}

/** 摘录导出 / 跳转链接的写入格式（五种固定预设） */
export type SourceLinkFormat =
  | "callout-title"
  | "inline-suffix"
  | "inline-colored"
  | "wiki-text-alias"
  | "plain-text";

const SOURCE_LINK_FORMAT_IDS_LIST: SourceLinkFormat[] = [
  "callout-title",
  "inline-suffix",
  "inline-colored",
  "wiki-text-alias",
  "plain-text",
];

export function getSourceLinkFormats(): {
  id: SourceLinkFormat;
  label: string;
  desc: string;
  pros: string;
  cons: string;
}[] {
  return SOURCE_LINK_FORMAT_IDS_LIST.map((id) => ({
    id,
    label: t(`settings.formats.${id}.label`),
    desc: t(`settings.formats.${id}.desc`),
    pros: t(`settings.formats.${id}.pros`),
    cons: t(`settings.formats.${id}.cons`),
  }));
}

/** @deprecated Use getSourceLinkFormats() */
export const SOURCE_LINK_FORMATS = SOURCE_LINK_FORMAT_IDS_LIST.map((id) => ({ id, label: id, desc: "", pros: "", cons: "" }));

const SOURCE_LINK_FORMAT_IDS = new Set<string>(SOURCE_LINK_FORMAT_IDS_LIST);

export function normalizeSourceLinkFormat(value: unknown): SourceLinkFormat {
  if (value === "wiki-link") return "callout-title";
  if (typeof value === "string" && SOURCE_LINK_FORMAT_IDS.has(value)) {
    return value as SourceLinkFormat;
  }
  return "callout-title";
}

// ---- Feature groups (功能分组) ----

export interface FeatureGroupSettings {
  annotationsAndExcerpts: boolean;
  bookshelf: boolean;
  readerCollapsed?: boolean;
  annotationsCollapsed?: boolean;
  bookshelfCollapsed?: boolean;
}

export const DEFAULT_FEATURE_GROUPS: FeatureGroupSettings = {
  annotationsAndExcerpts: true,
  bookshelf: true,
  readerCollapsed: false,
  annotationsCollapsed: false,
  bookshelfCollapsed: false,
};

export function normalizeFeatureGroups(raw?: Partial<FeatureGroupSettings>): FeatureGroupSettings {
  return {
    annotationsAndExcerpts: raw?.annotationsAndExcerpts !== false,
    bookshelf: raw?.bookshelf !== false,
    readerCollapsed: raw?.readerCollapsed === true,
    annotationsCollapsed: raw?.annotationsCollapsed === true,
    bookshelfCollapsed: raw?.bookshelfCollapsed === true,
  };
}

export type FeatureGroupId = "reader" | "annotations" | "bookshelf";

export function isFeatureGroupCollapsed(
  groups: FeatureGroupSettings,
  groupId: FeatureGroupId
): boolean {
  if (groupId === "reader") return groups.readerCollapsed === true;
  if (groupId === "annotations") return groups.annotationsCollapsed === true;
  return groups.bookshelfCollapsed === true;
}

export function isAnnotationsAndExcerptsEnabled(settings: EpubPluginSettings): boolean {
  return settings.featureGroups.annotationsAndExcerpts;
}

export function isBookshelfEnabled(settings: EpubPluginSettings): boolean {
  return settings.featureGroups.bookshelf;
}

export type ToolbarPlacement = "top" | "bottom";

export type PluginUiLocale = "auto" | "en" | "zh" | "zh-TW" | "ja";

export function normalizeUiLocale(raw: unknown): PluginUiLocale {
  if (
    raw === "en" ||
    raw === "zh" ||
    raw === "zh-TW" ||
    raw === "ja" ||
    raw === "auto"
  ) {
    return raw;
  }
  return "auto";
}

export interface EpubBookmark {
  id: string;
  cfi: string;
  label: string;
  chapter: string;
  createdAt: string;
}

export interface DailyReadingSnapshot {
  date: string;
  seconds: number;
  percent: number;
}

export interface EpubPluginSettings {
  excerptFolder: string;
  excerptFilename: string;
  sourceLinkFormat: SourceLinkFormat;
  defaultExcerptHighlightColor: HighlightColor;
  defaultFlow: "paginated" | "scrolled";
  fontSize: number;
  readingFont: ReadingFontId;
  /** 用户导入的本地字体（文件在插件 fonts/custom/） */
  customFonts: CustomReadingFont[];
  readingSidePadding: number;
  /** 行高倍数 1.0–3.0 */
  lineHeight: number;
  /** 段落下间距 px 0–32 */
  paragraphSpacing: number;
  /** 字间距 px -2–8 */
  letterSpacing: number;
  readingTheme: ReadingThemeId;
  noteIconSize: number;
  noteIconOffsetX: number;
  noteIconOffsetY: number;
  epubHighlightOpacity: number;
  excerptCalloutOpacity: number;
  noteTypes: NoteTypeDef[];
  featureGroups: FeatureGroupSettings;
  autoPasteExcerpt: boolean;
  /** 删除标注时跳过确认弹窗（「不再显示」） */
  skipDeleteAnnotationConfirm: boolean;
  toolbarPlacement: ToolbarPlacement;
  uiLocale: PluginUiLocale;
}

export const LINE_HEIGHT_MIN = 1;
export const LINE_HEIGHT_MAX = 3;
export const LINE_HEIGHT_STEP = 0.1;
export const LINE_HEIGHT_DEFAULT = 1.8;

export const PARAGRAPH_SPACING_MIN = 0;
export const PARAGRAPH_SPACING_MAX = 32;
export const PARAGRAPH_SPACING_STEP = 2;
export const PARAGRAPH_SPACING_DEFAULT = 0;

export const LETTER_SPACING_MIN = -2;
export const LETTER_SPACING_MAX = 8;
export const LETTER_SPACING_STEP = 0.5;
export const LETTER_SPACING_DEFAULT = 0;

export function clampLineHeight(value: number): number {
  const stepped = Math.round(value / LINE_HEIGHT_STEP) * LINE_HEIGHT_STEP;
  const clamped = Math.min(LINE_HEIGHT_MAX, Math.max(LINE_HEIGHT_MIN, stepped));
  return Number(clamped.toFixed(1));
}

export function clampParagraphSpacing(value: number): number {
  const stepped = Math.round(value / PARAGRAPH_SPACING_STEP) * PARAGRAPH_SPACING_STEP;
  const clamped = Math.min(PARAGRAPH_SPACING_MAX, Math.max(PARAGRAPH_SPACING_MIN, stepped));
  return Math.round(clamped);
}

export function clampLetterSpacing(value: number): number {
  const stepped = Math.round(value / LETTER_SPACING_STEP) * LETTER_SPACING_STEP;
  const clamped = Math.min(LETTER_SPACING_MAX, Math.max(LETTER_SPACING_MIN, stepped));
  return Number(clamped.toFixed(1));
}

export function getDefaultSettings(): EpubPluginSettings {
  return {
    excerptFolder: "epub-books/anno",
    excerptFilename: isI18nInitialized() ? t("defaults.excerptFilename") : "{title} excerpts.md",
    sourceLinkFormat: "callout-title",
    defaultExcerptHighlightColor: "yellow",
    defaultFlow: "scrolled",
    fontSize: 16,
    readingFont: "obsidian",
    customFonts: [],
    readingSidePadding: 12,
    lineHeight: LINE_HEIGHT_DEFAULT,
    paragraphSpacing: PARAGRAPH_SPACING_DEFAULT,
    letterSpacing: LETTER_SPACING_DEFAULT,
    readingTheme: "obsidian",
    noteIconSize: 20,
    noteIconOffsetX: 14,
    noteIconOffsetY: 0,
    epubHighlightOpacity: 0.28,
    excerptCalloutOpacity: 0.2,
    noteTypes: getDefaultNoteTypes().map((entry) => ({ ...entry })),
    featureGroups: { ...DEFAULT_FEATURE_GROUPS },
    autoPasteExcerpt: true,
    skipDeleteAnnotationConfirm: false,
    toolbarPlacement: "bottom",
    uiLocale: "auto",
  };
}

/** @deprecated Use getDefaultSettings() after initializeI18n() */
export const DEFAULT_SETTINGS: EpubPluginSettings = getDefaultSettings();

export function normalizeToolbarPlacement(
  raw: unknown,
  legacyImmersiveDefault?: boolean
): ToolbarPlacement {
  if (raw === "top" || raw === "bottom") return raw;
  if (legacyImmersiveDefault === false) return "top";
  return getDefaultSettings().toolbarPlacement;
}

export interface BookProgress {
  cfi: string;
  chapter: string;
  percent: number;
  lastRead: string;
  readingTimeSeconds?: number;
  /** 已读完标记（进度跨过 100% 时自动设为 true，可手动切换） */
  finished?: boolean;
}

export function unknownChapterLabel(): string {
  return isI18nInitialized() ? t("defaults.unknownChapter") : "Unknown chapter";
}

function isChineseLocale(): boolean {
  return isI18nInitialized() && (i18next.language === "zh" || i18next.language.startsWith("zh"));
}

/** 将累计阅读秒数格式化为可读时长 */
export function formatReadingTime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (isChineseLocale()) {
    const parts: string[] = [];
    if (hours > 0) parts.push(t("time.hours", { n: hours }));
    if (minutes > 0 || hours > 0) parts.push(t("time.minutes", { n: minutes }));
    parts.push(t("time.seconds", { n: secs }));
    return parts.join("");
  }

  const parts: string[] = [];
  if (hours > 0) parts.push(t("time.hours", { n: hours }));
  if (minutes > 0 || hours > 0) parts.push(t("time.minutes", { n: minutes }));
  parts.push(t("time.seconds", { n: secs }));
  return parts.join(" ");
}

/** 解析时分秒字符串或纯秒数字符串，返回累计秒数 */
export function parseReadingTime(value: string): number {
  const trimmed = value.trim();
  if (!trimmed) return 0;

  if (/^\d+$/.test(trimmed)) return Math.floor(Number(trimmed));

  const hmsMatch = trimmed.match(/^(\d+):(\d{1,2}):(\d{1,2})$/);
  if (hmsMatch) {
    return Number(hmsMatch[1]) * 3600 + Number(hmsMatch[2]) * 60 + Number(hmsMatch[3]);
  }

  let seconds = 0;
  const hourMatch = trimmed.match(/(\d+)小时|(\d+)小時|(\d+)h\b/i);
  const minMatch = trimmed.match(/(\d+)分|(\d+)m\b/i);
  const secMatch = trimmed.match(/(\d+)秒|(\d+)s\b/i);
  if (hourMatch) seconds += Number(hourMatch[1] ?? hourMatch[2] ?? hourMatch[3]) * 3600;
  if (minMatch) seconds += Number(minMatch[1] ?? minMatch[2]) * 60;
  if (secMatch) seconds += Number(secMatch[1] ?? secMatch[2]);
  return seconds;
}

export interface ProgressData {
  progress: Record<string, BookProgress>;
}

// ---- Annotations (画线 / 标注) ----

export type HighlightColor = "yellow" | "red" | "green" | "blue" | "purple";

export interface HighlightColorDef {
  id: HighlightColor;
  label: string;
  hex: string;
}

const HIGHLIGHT_COLOR_HEX: Record<HighlightColor, string> = {
  yellow: "#e8b339",
  red: "#e0533d",
  green: "#3aa675",
  blue: "#3b82c4",
  purple: "#8b5cf6",
};

const HIGHLIGHT_COLOR_IDS_LIST: HighlightColor[] = ["yellow", "red", "green", "blue", "purple"];

export function getHighlightColors(): HighlightColorDef[] {
  return HIGHLIGHT_COLOR_IDS_LIST.map((id) => ({
    id,
    hex: HIGHLIGHT_COLOR_HEX[id],
    label: isI18nInitialized() ? t(`defaults.highlightColors.${id}`) : id,
  }));
}

/** @deprecated Use getHighlightColors() */
export const HIGHLIGHT_COLORS: HighlightColorDef[] = HIGHLIGHT_COLOR_IDS_LIST.map((id) => ({
  id,
  hex: HIGHLIGHT_COLOR_HEX[id],
  label: id,
}));

export function colorHex(id: HighlightColor): string {
  return HIGHLIGHT_COLOR_HEX[id] ?? HIGHLIGHT_COLOR_HEX.yellow;
}

const HIGHLIGHT_COLOR_IDS = new Set<string>(HIGHLIGHT_COLOR_IDS_LIST);

export function normalizeHighlightColor(value: unknown): HighlightColor {
  if (typeof value === "string" && HIGHLIGHT_COLOR_IDS.has(value)) {
    return value as HighlightColor;
  }
  return HIGHLIGHT_COLOR_IDS_LIST[0];
}

export const NOTE_ICON_SIZE_MIN = 14;
export const NOTE_ICON_SIZE_MAX = 100;
export const NOTE_ICON_OFFSET_X_MIN = -8;
export const NOTE_ICON_OFFSET_X_MAX = 100;
export const NOTE_ICON_OFFSET_Y_MIN = -20;
export const NOTE_ICON_OFFSET_Y_MAX = 20;

export const HIGHLIGHT_OPACITY_MIN = 0.12;
export const HIGHLIGHT_OPACITY_MAX = 0.5;

export const READING_SIDE_PADDING_MIN = 12;
export const READING_SIDE_PADDING_MAX = 120;
export const READING_SIDE_PADDING_STEP = 2;
export const READING_SIDE_PADDING_DEFAULT = 12;

export function clampReadingSidePadding(value: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return READING_SIDE_PADDING_DEFAULT;
  const clamped = Math.min(
    READING_SIDE_PADDING_MAX,
    Math.max(READING_SIDE_PADDING_MIN, Math.round(n))
  );
  const stepped =
    Math.round(clamped / READING_SIDE_PADDING_STEP) * READING_SIDE_PADDING_STEP;
  return Math.min(READING_SIDE_PADDING_MAX, Math.max(READING_SIDE_PADDING_MIN, stepped));
}

export function clampHighlightOpacity(value: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0.28;
  return Math.min(HIGHLIGHT_OPACITY_MAX, Math.max(HIGHLIGHT_OPACITY_MIN, n));
}

export function clampNoteIconSize(value: number): number {
  return Math.min(NOTE_ICON_SIZE_MAX, Math.max(NOTE_ICON_SIZE_MIN, Math.round(value)));
}

export function noteIconGlyphSize(iconSize: number): number {
  return Math.max(8, Math.round(clampNoteIconSize(iconSize) * 0.68));
}

export function clampNoteIconOffsetX(value: number): number {
  return Math.min(NOTE_ICON_OFFSET_X_MAX, Math.max(NOTE_ICON_OFFSET_X_MIN, Math.round(value)));
}

export function clampNoteIconOffsetY(value: number): number {
  return Math.min(NOTE_ICON_OFFSET_Y_MAX, Math.max(NOTE_ICON_OFFSET_Y_MIN, Math.round(value)));
}

/** 多段并入批注的段（#18 功能建议：非连续文本统一批注）。
 *  段按并入顺序排列；`Annotation.cfiRange`/`text` 恒等于第 1 段
 *  （保持主字段语义，旧数据与单段批注零迁移）。 */
export interface AnnotationSegment {
  cfiRange: string;
  text: string;
}

export interface Annotation {
  id: string;
  cfiRange: string;
  text: string;
  color: HighlightColor;
  note?: string;
  noteType?: NoteType;
  /** 摘录时随文保存到库内的图片路径（相对库根，用于 `![[...]]` 引用） */
  images?: string[];
  chapter: string;
  created: string;
  /** 并入的各段（单段批注为 undefined；长度 ≥2 时摘录块持久化 ob-epub-segments 注释） */
  segments?: AnnotationSegment[];
}

export interface EpubOpenBridge {
  consumePendingCfi(filePath: string): string;
  attachStatusBarChrome(
    toolbar: HTMLElement,
    progress: HTMLElement | null,
    container: HTMLElement
  ): void;
  detachStatusBarChrome(
    toolbar: HTMLElement,
    progress: HTMLElement | null,
    container: HTMLElement
  ): void;
  isStatusBarChromeAttached(): boolean;
}
