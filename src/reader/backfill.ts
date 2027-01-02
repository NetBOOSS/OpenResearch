/**
 * 页文本缓存的隐藏补齐（二期 E0）：把「从未打开过的文献」在后台一篇一篇地用 pdf.js
 * 抽出每页规整文本并存进缓存，让检索类工具（search_library 的正文扫描）对没打开过的
 * 文献也能工作。第一阶段优先走内置 MinerU basic ONNX；worker、模型或解析失败时回退
 * pdf.js。
 *
 * 与 Rust 侧的 `backfill_page_texts`（pdf-extract，导入识别同一条链路）不同：这里走
 * 前端 pdf.js，与打开文献时的 `cachePageTexts` 同一条管线，段落规整质量一致。
 *
 * 不阻塞界面：每页之间让出主线程一小段时间；可暂停续跑——暂停后正在抽的那篇不落库
 * （按篇原子），下次继续时它还会被挑到（它仍然一篇缓存都没有）。
 */
import { reactive } from "vue";
import {
  type PageTextInput,
  type PaperRecord,
  parsePaperWithMinerU,
  papersMissingPageTexts,
  readPaper,
  savePageTexts,
} from "../api/library";
import { loadPdf } from "./pdfjs";
import { itemsToText, type TextItem } from "./text";

/** 每页之间让出主线程的时间（毫秒）： getTextContent 在 pdf.js 的 worker 里跑，
 *  这里只控制节奏，别把主线程和渲染挤占成连成一片。 */
const PAGE_GAP_MS = 40;

/** 每篇之间再歇一会儿。 */
const PAPER_GAP_MS = 400;

/** 一次挑多少篇待补的（只是省查询；逐篇处理）。 */
const BATCH = 50;

export type PageCacheStatus = "idle" | "running" | "paused" | "done" | "unavailable";

/** 界面（设置里的「正文缓存」一节）读的状态。 */
export interface PageCacheState {
  status: PageCacheStatus;
  /** 本次启动循环以来补齐的篇数。 */
  filled: number;
  failed: number;
  /** 还有多少篇没处理（0 = 这一轮能试的都试过了）。补不了的记进 failed，不再算在这里。 */
  remaining: number;
  /** 正在抽的那篇的标题（空串 = 没在抽）。 */
  currentTitle: string;
  /** 最近一次错误（空串 = 没有出现在界面上的错误）。 */
  error: string;
  /** 暂停请求（内部用）：循环在当前页结束后停下。 */
  pausedFlag: boolean;
}

export const pageCache = reactive<PageCacheState>({
  status: "idle",
  filled: 0,
  failed: 0,
  remaining: 0,
  currentTitle: "",
  error: "",
  pausedFlag: false,
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 暂停补齐：正在抽的那篇不落库，循环在当前页结束后停下。 */
export function pausePageTextBackfill(): void {
  pageCache.pausedFlag = true;
}

/** 继续补齐（也用作手动「立即补齐」：还没起过循环时起一个）。 */
export function resumePageTextBackfill(): void {
  pageCache.pausedFlag = false;
  void runPageTextBackfill();
}

/** 只刷新「还剩多少篇」这个读数（设置页打开时读一次）。 */
export async function refreshPageCacheStatus(): Promise<void> {
  try {
    const pending = await papersMissingPageTexts();
    // 跑过一轮之后（补完了 / 暂停 / 不可用）不再改写「剩余」：补不了的文献没有缓存行，
    // 会一直留在这份待补列表里，照它写就成了「补完了」却还「剩余 1 篇」。之后新导入的
    // 文献等下一次启动（或点「立即补齐」）再补。
    if (pageCache.status !== "idle") {
      return;
    }
    pageCache.remaining = pending.length;
    if (pending.length === 0) {
      pageCache.status = "done";
    }
  } catch {
    // 不在 Tauri 环境里（测试 / 浏览器调试）：状态保持 idle，界面显示「不可用」由调用方判断。
  }
}

let loopRunning = false;

/**
 * 这一轮里补不了的文献（文件没了、不是 PDF、加密了）。它们没有缓存行，每次挑活都会
 * 再被挑到——不记下来跳过的话，循环会一直拿同一篇去试、永远停不下来（联调库里一篇
 * 32 字节的假 PDF 就让后台一直空转）。下次启动（或手动「立即补齐」）会再试一遍。
 */
let givenUp = new Set<number>();

/**
 * 补齐主循环（可重入：已在跑就只确保没有暂停）。挑「一篇缓存行都没有」的文献，
 * 优先用 MinerU basic ONNX 抽取，失败后回退 pdf.js；全部补完、只剩补不了的、或被暂停时结束。
 */
export async function runPageTextBackfill(): Promise<void> {
  if (loopRunning) {
    return;
  }
  loopRunning = true;
  givenUp = new Set();
  pageCache.filled = 0;
  pageCache.failed = 0;
  try {
    while (!pageCache.pausedFlag) {
      // 多挑 givenUp.size 篇：补不了的没有缓存行，会一直占着待补列表前面的位置，只挑
      // BATCH 篇的话它们凑满一批时后面的就永远挑不到。
      const batch = (await papersMissingPageTexts(BATCH + givenUp.size)).filter(
        (paper) => !givenUp.has(paper.id),
      );
      pageCache.remaining = batch.length;
      if (batch.length === 0) {
        pageCache.status = "done";
        pageCache.currentTitle = "";
        break;
      }
      let interrupted = false;
      for (const paper of batch) {
        if (pageCache.pausedFlag) {
          interrupted = true;
          break;
        }
        pageCache.status = "running";
        pageCache.currentTitle = paper.title === "" ? "（未命名）" : paper.title;
        try {
          await parsePaperWithMinerU(paper.id);
          pageCache.filled += 1;
          pageCache.remaining = Math.max(0, pageCache.remaining - 1);
        } catch (cause) {
          try {
            const pages = await extractPages(paper);
            if (pageCache.pausedFlag) {
              interrupted = true;
              break;
            }
            await savePageTexts(paper.id, pages);
            pageCache.filled += 1;
            pageCache.remaining = Math.max(0, pageCache.remaining - 1);
          } catch (fallbackCause) {
            givenUp.add(paper.id);
            pageCache.failed += 1;
            pageCache.remaining = Math.max(0, pageCache.remaining - 1);
            pageCache.error = `「${pageCache.currentTitle}」MinerU 与 pdf.js 补齐失败：${describe(
              fallbackCause,
            )}（MinerU：${describe(cause)}）`;
          }
        }
        await sleep(PAPER_GAP_MS);
      }
      if (interrupted) {
        break;
      }
    }
    if (pageCache.pausedFlag) {
      pageCache.status = "paused";
      pageCache.currentTitle = "";
    }
  } catch (cause) {
    // 命令不可用（不在应用里跑）或库读不了：标记不可用，别刷屏。
    pageCache.status = "unavailable";
    pageCache.error = describe(cause);
  } finally {
    loopRunning = false;
  }
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * 用 pdf.js 抽一篇文献的每页规整文本（MinerU 的兜底管线，与打开文献时 `cachePageTexts` 一致：
 * getTextContent → itemsToText）。不渲染页面，界面上看不到任何东西。
 */
async function extractPages(paper: PaperRecord): Promise<PageTextInput[]> {
  const bytes = await readPaper(paper.id);
  const { doc, destroy } = await loadPdf(bytes);
  try {
    const pages: PageTextInput[] = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      const [content, viewport] = await Promise.all([
        page.getTextContent(),
        Promise.resolve(page.getViewport({ scale: 1 })),
      ]);
      const viewBox = viewport.viewBox;
      const bounds = { top: viewBox[3], bottom: viewBox[1] };
      pages.push({
        pageNo: pageNumber,
        text: itemsToText(content.items as TextItem[], bounds),
      });
      page.cleanup();
      if (pageCache.pausedFlag) {
        break;
      }
      await sleep(PAGE_GAP_MS);
    }
    return pages;
  } finally {
    void destroy().catch(() => undefined);
  }
}
