import { describe, expect, it } from "vitest";
import { TFile, type App } from "obsidian";
import { AnnotationVaultStore } from "../src/AnnotationVaultStore";
import { DEFAULT_SETTINGS, type Annotation } from "../src/types";

/**
 * 多段画线批注落库 round-trip（issue #18 方式二：菜单闭环画线）。
 * 症状回归：写完想法只有最后一段高亮 → 落库时 segments 丢失。
 * 这里模拟「段1🧩入组 + 段2🧩入组 + 划段3直接📝」的完整落库：
 * ann.cfiRange=段3（📝 时的当前划选）、ann.segments=[s1,s2,s3]，
 * 断言：写入 md 含 ob-epub-segments 注释，读回 segments 完整，
 * 且 segments[0] 恒为第 1 段（s1，画线起点）。
 */

const EPUB_SOURCE = "epub-books/demo.epub";
const MD_PATH = "epub-books/anno/《demo》摘录.md";

function mockTFile(path: string): TFile {
  return Object.assign(Object.create(TFile.prototype), { path }) as TFile;
}

function createMockVaultStore() {
  const files = new Map<string, string>();
  const app = {
    vault: {
      getAbstractFileByPath: (path: string) => (files.has(path) ? mockTFile(path) : null),
      getFileByPath: (path: string) => (files.has(path) ? mockTFile(path) : null),
      getMarkdownFiles: () => [],
      getFiles: () => [],
      createFolder: async () => undefined,
      create: async (path: string, content: string) => {
        files.set(path, content);
        return mockTFile(path);
      },
      read: async (file: TFile) => files.get(file.path) ?? "",
      modify: async (file: TFile, content: string) => {
        files.set(file.path, content);
      },
    },
  } as unknown as App;

  const store = new AnnotationVaultStore(app, { ...DEFAULT_SETTINGS });
  return { store, files };
}

const S1 = { cfiRange: "epubcfi(/6/4!/4/2/1:0,/1:10)", text: "第一段原文" };
const S2 = { cfiRange: "epubcfi(/6/4!/4/6/1:0,/1:20)", text: "第二段原文" };
const S3 = { cfiRange: "epubcfi(/6/4!/4/8/1:0,/1:30)", text: "第三段原文" };

describe("多段批注 round-trip（#18 方式二回归）", () => {
  it("落库 ann.cfiRange=段3 + segments=[s1,s2,s3]：注释写入、读回完整", async () => {
    const { store, files } = createMockVaultStore();

    const ann: Annotation = {
      id: "ann-merged",
      cfiRange: S3.cfiRange,
      text: S3.text,
      color: "green",
      note: "一条想法",
      chapter: "第1章",
      created: new Date().toISOString(),
      segments: [S1, S2, S3],
    };
    await store.add(EPUB_SOURCE, ann);

    const md = files.get(MD_PATH) ?? "";
    expect(md).toContain("ob-epub-segments");
    expect(md).toContain("第三段原文");

    const list = await store.getByFile(EPUB_SOURCE);
    expect(list).toHaveLength(1);
    const readBack = list[0];
    expect(readBack.segments).toEqual([S1, S2, S3]);
    expect(readBack.segments?.[0]?.cfiRange).toBe(S1.cfiRange);
    expect(readBack.text).toBe(S3.text);
  });

  it("单段批注（无 segments）行为不变：无注释、读回无 segments", async () => {
    const { store, files } = createMockVaultStore();
    const ann: Annotation = {
      id: "ann-single",
      cfiRange: S1.cfiRange,
      text: S1.text,
      color: "blue",
      chapter: "第1章",
      created: new Date().toISOString(),
    };
    await store.add(EPUB_SOURCE, ann);
    expect(files.get(MD_PATH) ?? "").not.toContain("ob-epub-segments");
    const list = await store.getByFile(EPUB_SOURCE);
    expect(list[0]?.segments).toBeUndefined();
  });

  it("既有单段批注 + 多段 update 换色：segments 注释正确更新", async () => {
    const { store } = createMockVaultStore();
    const ann: Annotation = {
      id: "ann-existing",
      cfiRange: S1.cfiRange,
      text: S1.text,
      color: "blue",
      chapter: "第1章",
      created: new Date().toISOString(),
    };
    await store.add(EPUB_SOURCE, ann);
    const added = (await store.getByFile(EPUB_SOURCE))[0];
    await store.update(EPUB_SOURCE, added.id, {
      color: "green",
      segments: [S1, S2],
      text: `${S1.text}\n\n${S2.text}`,
    });
    const list = await store.getByFile(EPUB_SOURCE);
    expect(list[0]?.segments).toEqual([S1, S2]);
    expect(list[0]?.color).toBe("green");
  });
});
