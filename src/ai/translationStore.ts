/**
 * 整篇翻译的任务状态（T6.4）：按文献记着段落缓存、进度与失败原因。
 *
 * 一篇长文的翻译要跑好几分钟，读者会切回 PDF 接着读。状态放在模块级，
 * 对照视图关了再开进度照常显示，同一篇也不会被重复发起两次翻译。
 */
import { reactive, ref } from "vue";
import { describeLlmError } from "../api/providers";
import {
  DEFAULT_CONCURRENCY,
  type TranslationProgress,
  type TranslationSegment,
  getPaperTranslation,
  getTranslationConcurrency,
  retryTranslationSegment,
  setTranslationConcurrency,
  translatePaper,
} from "../api/translation";

export interface TranslationJob {
  /** 段落缓存状态（按段序） */
  segments: TranslationSegment[];
  /** 正在读缓存 */
  loading: boolean;
  /** 正在从 PDF 提取全文 */
  extracting: boolean;
  /** 整篇翻译进行中（含提取全文） */
  translating: boolean;
  /** 这一轮已完成 / 要译的段数；total 为 0 表示这一轮还没开始 */
  done: number;
  total: number;
  /** 出错时给用户看的原因 */
  error: string;
  /** 这一轮里各段的失败原因（缓存里只存状态，不存原因） */
  failures: Record<number, string>;
  /** 正在单独重译的段 */
  retrying: Record<number, boolean>;
}

/** 同时翻译的段数（全局设置，所有文献共用）。 */
export const concurrency = ref<number>(DEFAULT_CONCURRENCY);
/** 并发度读写失败的原因；空串表示没问题。 */
export const concurrencyError = ref("");

const jobs = reactive<Record<number, TranslationJob>>({});
/** 每篇文献这一轮里已经到达的进度事件：段落列表（重新）读出来后要补着落上去。 */
const updates = new Map<number, Map<number, TranslationProgress>>();
let concurrencyLoaded = false;

function newJob(): TranslationJob {
  return {
    segments: [],
    loading: false,
    extracting: false,
    translating: false,
    done: 0,
    total: 0,
    error: "",
    failures: {},
    retrying: {},
  };
}

/** 某篇文献的翻译状态（没有就建一个空的）。 */
export function jobOf(paperId: number): TranslationJob {
  if (!jobs[paperId]) {
    jobs[paperId] = newJob();
  }
  return jobs[paperId];
}

function applyProgress(job: TranslationJob, update: TranslationProgress) {
  const segment = job.segments[update.segmentIndex];
  if (!segment || segment.segmentIndex !== update.segmentIndex) {
    return;
  }
  if (update.ok && update.translated !== null) {
    segment.translatedText = update.translated;
    segment.status = "done";
    delete job.failures[update.segmentIndex];
  } else {
    segment.status = "failed";
    job.failures[update.segmentIndex] = update.error ?? "翻译失败";
  }
}

/** 读出段落缓存；这一轮已经到达的进度事件补着落上去。 */
async function loadSegments(paperId: number) {
  const job = jobOf(paperId);
  const list = await getPaperTranslation(paperId);
  job.segments = list;
  for (const update of updates.get(paperId)?.values() ?? []) {
    applyProgress(job, update);
  }
}

function onProgress(paperId: number, update: TranslationProgress) {
  const job = jobOf(paperId);
  job.done = update.done;
  job.total = update.total;
  if (update.segmentIndex < 0) {
    // 后端切好段、开始翻译前发来的「开场」事件：这时缓存里就是这一轮的段落（待译状态）。
    void loadSegments(paperId).catch(() => undefined);
    return;
  }
  let seen = updates.get(paperId);
  if (!seen) {
    seen = new Map();
    updates.set(paperId, seen);
  }
  seen.set(update.segmentIndex, update);
  applyProgress(job, update);
}

/** 打开对照视图时调用：读出缓存与并发度。已缓存的译文直接可看，不发起翻译。 */
export async function openTranslation(paperId: number): Promise<void> {
  const job = jobOf(paperId);
  job.loading = true;
  job.error = "";
  try {
    await loadSegments(paperId);
    if (!concurrencyLoaded) {
      concurrency.value = await getTranslationConcurrency().catch(() => DEFAULT_CONCURRENCY);
      concurrencyLoaded = true;
    }
  } catch (error) {
    job.error = `读取翻译缓存失败：${describeLlmError(error)}`;
  } finally {
    job.loading = false;
  }
}

/**
 * 开始（或继续）整篇翻译：后端只译缓存里没有的、原文变了的和上次失败的段。
 * 同一篇文献同一时间只会跑一轮。
 */
export async function startTranslation(
  paperId: number,
  getFullText: () => Promise<string>,
): Promise<void> {
  const job = jobOf(paperId);
  if (job.translating || job.loading) {
    return;
  }
  job.error = "";
  job.translating = true;
  job.extracting = true;
  job.done = 0;
  job.total = 0;
  try {
    const fullText = await getFullText();
    job.extracting = false;
    // 段落列表由后端的「开场」进度事件触发读取（见 onProgress），这里不抢跑：
    // 那时后端可能还没切分，读到的会是旧缓存。
    job.segments = await translatePaper(paperId, fullText, (update) => onProgress(paperId, update));
  } catch (error) {
    job.error = describeLlmError(error);
  } finally {
    job.extracting = false;
    job.translating = false;
    // 这一轮结束：进度改由缓存里的段落状态说话。
    job.done = 0;
    job.total = 0;
    updates.delete(paperId);
  }
}

/** 单段重译（失败段，或对译文不满意的段）。 */
export async function retrySegment(paperId: number, segmentIndex: number): Promise<void> {
  const job = jobOf(paperId);
  job.retrying[segmentIndex] = true;
  job.error = "";
  try {
    const updated = await retryTranslationSegment(paperId, segmentIndex);
    const index = job.segments.findIndex((segment) => segment.segmentIndex === segmentIndex);
    if (index >= 0) {
      job.segments[index] = updated;
    }
    delete job.failures[segmentIndex];
  } catch (error) {
    job.error = `第 ${segmentIndex + 1} 段重译失败：${describeLlmError(error)}`;
  } finally {
    delete job.retrying[segmentIndex];
  }
}

/** 保存并发度；失败原因放在 concurrencyError 里。 */
export async function saveConcurrency(value: number): Promise<void> {
  concurrency.value = value;
  try {
    await setTranslationConcurrency(value);
    concurrencyError.value = "";
  } catch (error) {
    concurrencyError.value = `保存并发度失败：${describeLlmError(error)}`;
  }
}
