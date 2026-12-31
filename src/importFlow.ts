/**
 * 导入会话（v0.4.7 目录导入）：所有「导入文献」入口共用的前端编排。
 *
 * 硬约束：这里只调现有的 `importPdfs` 命令（`invoke("import_pdfs")`），不另起一套导入。
 * 逐文件调用（一次一个路径）把数据库锁从整批缩到单文件，界面每完成一个就能更新进度；
 * 中途「停止」只停剩余文件，已入库的不回滚。
 *
 * 进度与结果放在全局单例 `importSession` 里：文献列表、目录树、首页、阅读中浮动条
 * 看到的是同一份状态，不靠组件之间层层传 props。
 */
import { computed, reactive, ref } from "vue";
import { listCollections } from "./api/collections";
import { filterPdfPaths, importPdfs, movePaper, type ImportOutcome } from "./api/library";

/** 单个文件的处理结果；`outcome === null` 表示被「停止」跳过，没处理。 */
export interface ImportFileResult {
  path: string;
  name: string;
  outcome: ImportOutcome | null;
  /** 重复项点了「移动到本目录」并成功。 */
  moved?: boolean;
}

export interface ImportSession {
  phase: "running" | "done";
  /** 落点目录（null = 未分组）。 */
  targetCollectionId: number | null;
  /** 落点名称，汇总条用。 */
  targetLabel: string;
  total: number;
  done: number;
  /** 正在处理的文件名（运行中）。 */
  currentName: string | null;
  stopped: boolean;
  results: ImportFileResult[];
  /** 被前端过滤掉的非 PDF 文件名（只提示，不发起导入）。 */
  rejected: string[];
}

export const importSession = ref<ImportSession | null>(null);
export const importRunning = computed(() => importSession.value?.phase === "running");

/** 导入结束后加一：列表 / 目录树据此刷新（新增或重复项移动过才算）。 */
export const importChangedTick = ref(0);

let stopRequested = false;

function fileName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function isPdf(path: string): boolean {
  return path.toLowerCase().endsWith(".pdf");
}

let collectionNames: Map<number, string> | null = null;

async function targetLabelOf(collectionId: number | null): Promise<string> {
  if (collectionId === null) {
    return "未分组";
  }
  if (collectionNames === null) {
    try {
      const collections = await listCollections();
      collectionNames = new Map(collections.map((collection) => [collection.id, collection.name]));
    } catch {
      // 不在应用里跑 / 命令不可用：退回目录编号，不影响导入。
      collectionNames = new Map();
    }
  }
  return collectionNames.get(collectionId) ?? `目录 #${collectionId}`;
}

/**
 * 跑一轮导入。`paths` 可以混入非 PDF：前端先过滤，被拒的文件名列在 `rejected` 里；
 * 一个 PDF 都没有时直接给一条「全被过滤」的汇总，不发起任何导入。
 *
 * 运行中再次调用会被忽略（同一时刻只有一轮导入）。
 */
export async function runImport(
  paths: string[],
  targetCollectionId: number | null,
  options: { carryRejected?: string[] } = {},
): Promise<void> {
  if (importRunning.value) {
    return;
  }
  const pdfs = filterPdfPaths(paths);
  const rejected = [
    ...(options.carryRejected ?? []),
    ...paths.filter((path) => !isPdf(path)).map(fileName),
  ];
  const targetLabel = await targetLabelOf(targetCollectionId);

  if (paths.length > 0 && pdfs.length === 0) {
    importSession.value = {
      phase: "done",
      targetCollectionId,
      targetLabel,
      total: 0,
      done: 0,
      currentName: null,
      stopped: false,
      results: [],
      rejected,
    };
    return;
  }
  if (pdfs.length === 0) {
    return;
  }

  stopRequested = false;
  const session = reactive<ImportSession>({
    phase: "running",
    targetCollectionId,
    targetLabel,
    total: pdfs.length,
    done: 0,
    currentName: null,
    stopped: false,
    results: [],
    rejected,
  });
  importSession.value = session;

  for (const path of pdfs) {
    if (stopRequested) {
      break;
    }
    const name = fileName(path);
    session.currentName = name;
    let outcome: ImportOutcome;
    try {
      const outcomes = await importPdfs([path], targetCollectionId);
      outcome = outcomes[0] ?? { status: "failed", message: "导入命令没有返回结果" };
    } catch (error) {
      outcome = {
        status: "failed",
        message: error instanceof Error ? error.message : String(error),
      };
    }
    session.results.push({ path, name, outcome });
    session.done = session.results.length;
  }

  // 停止后剩下的原样记成「未处理」，汇总里能看出停在第几个。
  for (const path of pdfs.slice(session.results.length)) {
    session.results.push({ path, name: fileName(path), outcome: null });
  }
  session.currentName = null;
  session.stopped = stopRequested;
  session.phase = "done";

  if (session.results.some((result) => result.outcome?.status === "added")) {
    importChangedTick.value += 1;
  }
}

/** 只停剩余文件：当前这个文件处理完就收尾，已入库的不回滚。 */
export function stopImport(): void {
  if (importRunning.value) {
    stopRequested = true;
  }
}

/** 清掉汇总条。 */
export function clearImportSession(): void {
  if (!importRunning.value) {
    importSession.value = null;
  }
}

/**
 * 重试失败的文件。不传 `paths` 时重试本轮全部失败项；单篇重试传那一个路径。
 * 重试会起一轮新会话（沿用同一落点与被拒清单），所以界面上只看到重试这一轮的结果。
 */
export async function retryFailed(paths?: string[]): Promise<void> {
  const current = importSession.value;
  if (!current || current.phase !== "done") {
    return;
  }
  const failedPaths =
    paths ??
    current.results
      .filter((result) => result.outcome?.status === "failed")
      .map((result) => result.path);
  if (failedPaths.length === 0) {
    return;
  }
  await runImport(failedPaths, current.targetCollectionId, {
    carryRejected: current.rejected,
  });
}

/**
 * 重复项「移动到本目录」：只调现有的 `move_paper`，不复制文件、不新建记录。
 * 目标就是重复项所在目录（或两边都是未分组）时没有意义，调用方不应渲染按钮。
 */
export async function moveDuplicateToTarget(result: ImportFileResult): Promise<void> {
  const current = importSession.value;
  if (!current || result.outcome?.status !== "duplicate") {
    return;
  }
  await movePaper(result.outcome.existingId, current.targetCollectionId);
  result.moved = true;
  importChangedTick.value += 1;
}

/** 重复项所在目录是否就是本轮落点（是的话「移动到本目录」没有意义）。 */
export function duplicateIsInTarget(result: ImportFileResult): boolean {
  const current = importSession.value;
  if (!current || result.outcome?.status !== "duplicate") {
    return true;
  }
  const existing = result.outcome.collectionId ?? null;
  return existing === current.targetCollectionId;
}

/** 汇总计数：成功 / 重复 / 失败 / 未处理（被停止）。 */
export const importSummary = computed(() => {
  const session = importSession.value;
  if (!session) {
    return null;
  }
  let added = 0;
  let duplicates = 0;
  let failed = 0;
  let skipped = 0;
  for (const result of session.results) {
    if (result.outcome === null) {
      skipped += 1;
    } else if (result.outcome.status === "added") {
      added += 1;
    } else if (result.outcome.status === "duplicate") {
      duplicates += 1;
    } else {
      failed += 1;
    }
  }
  return { added, duplicates, failed, skipped, rejected: session.rejected };
});
