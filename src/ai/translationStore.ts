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
  getTranslationIncludeTables,
  setTranslationConcurrency,
  setTranslationIncludeTables,
  translatePaper,
  translationNeedsResync,
  cancelTranslatePaper,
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
  /** 这一轮里正在译的段（收到过「开始」、还没收到结果） */
  running: Record<number, boolean>;
  /** 正在单独重译的段 */
  retrying: Record<number, boolean>;
  /** 读者点了「取消」：等后端把在飞的请求掐掉、这一轮收尾（已译的段保留） */
  cancelling: boolean;
}

/** 同时翻译的段数（全局设置，所有文献共用）。 */
export const concurrency = ref<number>(DEFAULT_CONCURRENCY);
/** 并发度读写失败的原因；空串表示没问题。 */
export const concurrencyError = ref("");
/** 表格也翻译吗（R5-B/B2 的「包含表格翻译」开关，全局设置；默认关）。 */
export const includeTables = ref(false);
/** 表格开关保存失败的原因；空串表示没问题。 */
export const includeTablesError = ref("");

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
    running: {},
    retrying: {},
    cancelling: false,
  };
}

/** 某篇文献的翻译状态（没有就建一个空的）。 */
export function jobOf(paperId: number): TranslationJob {
  if (!jobs[paperId]) {
    jobs[paperId] = newJob();
  }
  return jobs[paperId];
}

// ---------- 进度与文案（对照视图与排版保真的工具条共用同一套，见三期 R3/T1） ----------

export interface JobProgress {
  /** 要译的总段数（这一轮没开始时按缓存里的段数算）。 */
  total: number;
  done: number;
  percent: number;
  /** 一句话进度；空串表示没东西可显示。 */
  text: string;
}

export function jobProgress(job: TranslationJob): JobProgress {
  const total = job.total > 0 ? job.total : job.segments.length;
  const done =
    job.total > 0 ? job.done : job.segments.filter((segment) => segment.status === "done").length;
  const percent = total > 0 ? Math.round((done / total) * 100) : 0;
  const text = job.extracting
    ? "正在提取全文…"
    : job.translating && job.total > 0
      ? `已翻译 ${job.done} / ${job.total} 段`
      : total > 0
        ? `已译 ${done} / ${total} 段`
        : "";
  return { total, done, percent, text };
}

/**
 * 「翻译中43%·取消」那一颗按钮上的字（v0.4.6/#8）：进度是这一轮已完成的百分比，
 * 后缀提示这颗按钮现在点下去是取消。正在提取全文时还没有百分比，写成「翻译中…·取消」。
 */
export function jobProgressLabel(job: TranslationJob): string {
  if (job.extracting || job.total === 0) {
    return "翻译中…·取消";
  }
  return `翻译中${jobProgress(job).percent}%·取消`;
}

/** 可以开始：没有在跑、缓存已读完，并且要么还没段落（第一次翻译），要么还有没译完的段。 */
export function jobCanStart(job: TranslationJob): boolean {
  return (
    !job.translating &&
    !job.loading &&
    (job.segments.length === 0 || job.segments.some((segment) => segment.status !== "done"))
  );
}

export function jobStartLabel(job: TranslationJob): string {
  if (job.translating) {
    return "翻译中…";
  }
  if (job.segments.length === 0) {
    return "翻译全文";
  }
  const remaining = job.segments.filter((segment) => segment.status !== "done").length;
  return remaining > 0 ? `翻译剩余 ${remaining} 段` : "已全部译完";
}

/**
 * 把「正在译」落到段落上。缓存里不记这个状态（段落在后端开始译时数据库不动），
 * 所以它只存在于这一轮的界面状态里：列表重新读出来之后要按 `running` 补回去。
 */
function markRunning(job: TranslationJob, segmentIndex: number) {
  const segment = job.segments[segmentIndex];
  if (segment && segment.segmentIndex === segmentIndex && segment.status === "pending") {
    segment.status = "running";
  }
}

function applyProgress(job: TranslationJob, update: TranslationProgress) {
  const segment = job.segments[update.segmentIndex];
  if (!segment || segment.segmentIndex !== update.segmentIndex) {
    return;
  }
  delete job.running[update.segmentIndex];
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
  // 缓存里没有「正在译」这个状态：这一轮里已经在跑的段补回去。
  for (const index of Object.keys(job.running)) {
    markRunning(job, Number(index));
  }
}

function onProgress(paperId: number, update: TranslationProgress) {
  const job = jobOf(paperId);
  if (!job.translating) {
    // 这一轮已经结束（命令的返回值先到、最后一个进度事件后到）：段落以返回的那份为准。
    // 再记下来，下次读缓存时会把它补回去，顶掉之后重译的那一段。
    return;
  }
  job.done = update.done;
  job.total = update.total;
  if (update.segmentIndex < 0) {
    // 后端切好段、开始翻译前发来的「开场」事件：这时缓存里就是这一轮的段落（待译状态）。
    void loadSegments(paperId).catch(() => undefined);
    return;
  }
  if (update.started) {
    // 这一段派出去了。段落列表可能还没读出来（开场事件触发的读取还在路上）：先记着。
    job.running[update.segmentIndex] = true;
    markRunning(job, update.segmentIndex);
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
      includeTables.value = await getTranslationIncludeTables().catch(() => false);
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
  options: { overwrite?: boolean } = {},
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
    job.segments = await translatePaper(
      paperId,
      fullText,
      (update) => onProgress(paperId, update),
      { overwrite: options.overwrite ?? false },
    );
  } catch (error) {
    job.error = describeLlmError(error);
  } finally {
    job.extracting = false;
    job.translating = false;
    job.cancelling = false;
    // 这一轮结束：进度改由缓存里的段落状态说话。还没收到结果的段不再算「正在译」。
    job.done = 0;
    job.total = 0;
    for (const index of Object.keys(job.running)) {
      delete job.running[Number(index)];
      if (job.segments[Number(index)]?.status === "running") {
        job.segments[Number(index)]!.status = "pending";
      }
    }
    updates.delete(paperId);
  }
}

/**
 * 取消这一篇正在跑的整篇翻译（v0.4.6/#8）：已译完的段留在缓存里（后端逐段落库），
 * 后面排着的段不再发。取消失败只把原因给出来，这一轮照旧跑完。
 */
export async function cancelTranslation(paperId: number): Promise<void> {
  const job = jobOf(paperId);
  if (!job.translating || job.cancelling) {
    return;
  }
  job.cancelling = true;
  try {
    await cancelTranslatePaper(paperId);
  } catch (error) {
    job.cancelling = false;
    job.error = `取消翻译失败：${describeLlmError(error)}`;
  }
}

/**
 * 打开译文之后对账（P5B2/C1）：缓存里的段都译完了，但按现在的切段规则切出来对不上
 * （切段规则改了：被页界、公式切断的半句现在接成一段），就接着把差的那几段译掉。
 * 全译完的缓存不会自己走回整篇翻译的流程（见 [`jobCanStart`]），不补这一步旧缓存永远是断的。
 * 本来就有没译完的段时什么都不做——那是正常流程的事。对账失败也不打扰：照旧显示缓存。
 */
export async function resyncTranslation(
  paperId: number,
  getFullText: () => Promise<string>,
): Promise<void> {
  const job = jobOf(paperId);
  if (job.translating || job.loading || job.segments.length === 0 || jobCanStart(job)) {
    // 正在跑、正在读缓存、还没有缓存，或者本来就有没译完的段（那是正常流程的事）。
    return;
  }
  const stale = await getFullText()
    .then((fullText) => translationNeedsResync(paperId, fullText))
    .catch(() => false);
  if (stale && !job.translating && !job.loading) {
    await startTranslation(paperId, getFullText);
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

/** 保存「包含表格翻译」；失败原因放在 includeTablesError 里。 */
export async function saveIncludeTables(value: boolean): Promise<void> {
  includeTables.value = value;
  try {
    await setTranslationIncludeTables(value);
    includeTablesError.value = "";
  } catch (error) {
    includeTablesError.value = `保存表格翻译开关失败：${describeLlmError(error)}`;
  }
}
