/**
 * 划选翻译（T6.1；三期 R4/T7 升级成原型的翻译卡 + 对照栏）：划选一段文字，译文流式出现在
 * 贴着选区的翻译卡里（原文在上、译文在下）；卡片可以「固定」，固定后进右侧的对照栏，多条堆叠、
 * 单条可关。状态在模块级，翻译卡和对照栏只管摆放与显示。
 *
 * - 同一段文字译过就记着：这一篇文献内划选译过的，加上整篇翻译的段落缓存里原文一样的段。
 *   再划到直接给，不再调模型。
 * - 固定着的译文自己接着收流式增量：卡片关了、换了一段，对照栏里那一条照样长完。
 */
import { reactive } from "vue";
import { streamTranslation } from "../api/chat";
import { describeLlmError } from "../api/providers";
import { getPaperTranslation } from "../api/translation";
import { normalizeSelection } from "../reader/text";

export type SelectionTranslationStatus = "streaming" | "done" | "error";

/** 选区在视口里的位置（视口坐标）：翻译卡贴着它出现。 */
export interface SelectionTranslationAnchor {
  /** 选区左缘：卡片左缘对齐它 */
  left: number;
  top: number;
  bottom: number;
}

/** 划选翻译卡的状态。同一时间只有一张卡；开始新的会作废旧的。 */
export interface SelectionTranslation {
  open: boolean;
  source: string;
  /** 流式译文 */
  content: string;
  status: SelectionTranslationStatus;
  error: string;
  /** 锚点（视口坐标）：选区所在的位置 */
  left: number;
  top: number;
  bottom: number;
  /** 卡上这段译文固定在对照栏里的那一条；没固定为 null */
  pinnedId: number | null;
}

/** 这一段选区在文献里的落点：固定之后要在正文上画标记。 */
export interface SelectionWhere {
  paperId: number | null;
  pageNumber: number | null;
  /** 选区在页文本层里的范围；定位不到时为 null（正文上就不画标记） */
  start: number | null;
  end: number | null;
  /** 选区在文本层里的原文照抄（没规整过）：正文上画标记时按它找落点 */
  quote: string | null;
}

/** 固定进对照栏的一条划线译文。 */
export interface PinnedTranslation {
  id: number;
  source: string;
  content: string;
  status: SelectionTranslationStatus;
  error: string;
  pageNumber: number | null;
  start: number | null;
  end: number | null;
  quote: string | null;
}

export const selection: SelectionTranslation = reactive({
  open: false,
  source: "",
  content: "",
  status: "streaming",
  error: "",
  left: 0,
  top: 0,
  bottom: 0,
  pinnedId: null,
});

/** 对照栏里的几条划线译文，按文献记；换一篇就清空。 */
export const selectionPins = reactive<{ paperId: number | null; items: PinnedTranslation[] }>({
  paperId: null,
  items: [],
});

/** 流式增量先攒在这里，隔一段时间刷一次到界面上：不然每个增量都要整段重渲染。 */
const FLUSH_INTERVAL_MS = 80;

/** 每开始一路翻译加一：晚到的进度据此判断卡片是不是已经换了别的。 */
let cardToken = 0;
/** 还在路上的几路翻译（按号）。 */
const streams = new Map<number, TranslationStream>();

/** 一路划选翻译的流式进度。 */
class TranslationStream {
  content = "";
  status: SelectionTranslationStatus = "streaming";
  error = "";
  /** 固定到对照栏里的那一条；固定之后才有。 */
  pin: PinnedTranslation | null = null;
  private readonly token: number;
  private buffer = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private cancelled = false;

  constructor(token: number) {
    this.token = token;
  }

  push(delta: string): void {
    if (this.cancelled) {
      return;
    }
    this.buffer += delta;
    this.timer ??= setTimeout(() => this.flush(), FLUSH_INTERVAL_MS);
  }

  finish(content: string): void {
    if (this.cancelled) {
      return;
    }
    this.stop();
    this.content = content;
    this.status = "done";
    this.sync();
  }

  fail(error: string): void {
    if (this.cancelled) {
      return;
    }
    this.stop();
    this.status = "error";
    this.error = error;
    this.sync();
  }

  /** 卡片此刻显示的是不是这一路：正在译的这一路，或者重新打开的它固定的那一条。 */
  isOnCard(): boolean {
    return this.token === cardToken || (this.pin !== null && selection.pinnedId === this.pin.id);
  }

  /** 这一路到此为止，不再收增量。 */
  cancel(): void {
    this.cancelled = true;
    this.stop();
  }

  /** 译完了（或没人看了）：从在途的几路里拿掉。 */
  forget(): void {
    streams.delete(this.token);
  }

  private flush(): void {
    this.timer = null;
    const text = this.buffer;
    this.buffer = "";
    if (text === "") {
      return;
    }
    this.content += text;
    this.sync();
  }

  /** 进度落到卡片和对照栏的那一条上。 */
  private sync(): void {
    if (this.isOnCard()) {
      selection.content = this.content;
      selection.status = this.status;
      selection.error = this.error;
    }
    if (this.pin !== null) {
      this.pin.content = this.content;
      this.pin.status = this.status;
      this.pin.error = this.error;
    }
  }

  private stop(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/** 卡片当前这一路；重新打开一条已译完的固定译文时为 null。 */
let cardStream: TranslationStream | null = null;
let cardWhere: SelectionWhere = {
  paperId: null,
  pageNumber: null,
  start: null,
  end: null,
  quote: null,
};
let pinSeq = 0;

/** 这一篇文献里划选译过的译文（原文 → 译文）。 */
const translated = new Map<string, string>();
/** 整篇翻译的段落缓存里已译出的段（原文 → 译文）；读过一次就不再读。 */
const segmentCache = new Map<string, string>();
let segmentsLoaded = false;

/** 作废所有在途的翻译、清空对照栏和记着的译文。 */
function forgetTranslations(): void {
  for (const stream of streams.values()) {
    stream.cancel();
  }
  streams.clear();
  cardStream = null;
  cardToken += 1;
  translated.clear();
  segmentCache.clear();
  segmentsLoaded = false;
  pinSeq = 0;
  selectionPins.items.splice(0);
  selection.open = false;
  selection.pinnedId = null;
}

/** 换了一篇文献：对照栏、记着的译文都换成那一篇的。 */
export function useSelectionTranslations(paperId: number | null): void {
  if (selectionPins.paperId === paperId) {
    return;
  }
  forgetTranslations();
  selectionPins.paperId = paperId;
}

/** 整篇翻译的段落缓存里，原文和划选的文字一模一样（空白不计）的那一段的译文；没有就返回 null。 */
async function fromSegmentCache(source: string): Promise<string | null> {
  const paperId = selectionPins.paperId;
  if (paperId === null) {
    return null;
  }
  if (!segmentsLoaded) {
    segmentsLoaded = true;
    try {
      for (const segment of await getPaperTranslation(paperId)) {
        if (segment.status === "done" && segment.translatedText !== "") {
          segmentCache.set(normalizeSelection(segment.sourceText), segment.translatedText);
        }
      }
    } catch {
      // 读不到缓存（不在应用里跑、数据库忙）：照常调模型。
    }
  }
  return segmentCache.get(source) ?? null;
}

/** 作废卡片当前这一路（没固定的才作废；固定了的留给对照栏接着收）。 */
function dropCardStream(): void {
  const stream = cardStream;
  cardStream = null;
  if (stream !== null && stream.pin === null) {
    stream.cancel();
    stream.forget();
  }
}

/**
 * 划选后的「翻译」：译文流式显示在贴着选区的翻译卡里，不写会话。
 * where 是这段选区在文献里的落点：固定之后要在正文上画标记，整篇翻译的段落缓存也按文献查。
 */
export async function translateSelection(
  text: string,
  anchor: SelectionTranslationAnchor,
  where: Partial<SelectionWhere> = {},
): Promise<void> {
  const source = normalizeSelection(text);
  if (source === "") {
    return;
  }
  if (where.paperId !== undefined) {
    useSelectionTranslations(where.paperId);
  }
  // 同一段已经固定过：卡片直接打开那一条（还在译的接着长）。
  const pinned = selectionPins.items.find(
    (item) => item.source === source && item.status !== "error",
  );
  if (pinned) {
    openPinnedTranslation(pinned.id, anchor);
    return;
  }
  cardToken += 1;
  dropCardStream();
  const stream = new TranslationStream(cardToken);
  streams.set(cardToken, stream);
  cardStream = stream;
  cardWhere = {
    paperId: selectionPins.paperId,
    pageNumber: where.pageNumber ?? null,
    start: where.start ?? null,
    end: where.end ?? null,
    quote: where.quote ?? null,
  };
  Object.assign(selection, {
    open: true,
    source,
    content: "",
    status: "streaming",
    error: "",
    left: anchor.left,
    top: anchor.top,
    bottom: anchor.bottom,
    pinnedId: null,
  });
  // 缓存里已经有这段的译文：直接给，不再调模型。
  let cached = translated.get(source) ?? null;
  if (cached === null && selectionPins.paperId !== null) {
    cached = await fromSegmentCache(source);
  }
  if (!stream.isOnCard() && stream.pin === null) {
    // 等缓存的时候卡片已经换了别的，也没人固定它：这一路没人看了。
    stream.cancel();
    stream.forget();
    return;
  }
  if (cached !== null) {
    stream.finish(cached);
    stream.forget();
    return;
  }
  try {
    const outcome = await streamTranslation(source, {
      onDelta: (delta) => stream.push(delta),
      // 翻译只需要译文；思考过程不进卡片。
      onReasoning: () => undefined,
    });
    if (outcome.content !== "") {
      translated.set(source, outcome.content);
    }
    stream.finish(outcome.content);
  } catch (error) {
    stream.fail(describeLlmError(error));
  }
  if (stream.pin === null) {
    stream.forget();
  }
}

/** 关掉翻译卡。还在路上的译文：没固定的作废（还在等缓存的也不再发起），固定了的留给对照栏接着收。 */
export function closeSelectionTranslation(): void {
  cardToken += 1;
  dropCardStream();
  selection.open = false;
  selection.pinnedId = null;
}

/** 把卡片上的译文固定进对照栏；返回那一条的号（卡片没开着、或这一路译失败了返回 null）。 */
export function pinSelectionTranslation(): number | null {
  if (!selection.open || selection.status === "error") {
    return null;
  }
  if (selection.pinnedId !== null) {
    return selection.pinnedId;
  }
  pinSeq += 1;
  const pin: PinnedTranslation = reactive({
    id: pinSeq,
    source: selection.source,
    content: selection.content,
    status: selection.status,
    error: selection.error,
    pageNumber: cardWhere.pageNumber,
    start: cardWhere.start,
    end: cardWhere.end,
    quote: cardWhere.quote,
  });
  selectionPins.items.push(pin);
  selection.pinnedId = pin.id;
  if (cardStream !== null) {
    cardStream.pin = pin;
  }
  return pin.id;
}

/** 取消固定：卡片上的按钮和对照栏里单条的关闭都走这里。 */
export function unpinTranslation(id: number): void {
  const index = selectionPins.items.findIndex((item) => item.id === id);
  if (index >= 0) {
    selectionPins.items.splice(index, 1);
  }
  if (selection.pinnedId === id) {
    selection.pinnedId = null;
  }
  for (const [token, stream] of streams) {
    if (stream.pin === null || stream.pin.id !== id) {
      continue;
    }
    stream.pin = null;
    if (!stream.isOnCard()) {
      stream.cancel();
      streams.delete(token);
    }
  }
}

/** 点正文上的标记：对照栏里的那一条重新打开成卡片。 */
export function openPinnedTranslation(id: number, anchor: SelectionTranslationAnchor): void {
  const pin = selectionPins.items.find((item) => item.id === id);
  if (!pin) {
    return;
  }
  cardToken += 1;
  dropCardStream();
  cardStream = [...streams.values()].find((stream) => stream.pin === pin) ?? null;
  cardWhere = {
    paperId: selectionPins.paperId,
    pageNumber: pin.pageNumber,
    start: pin.start,
    end: pin.end,
    quote: pin.quote,
  };
  Object.assign(selection, {
    open: true,
    source: pin.source,
    content: pin.content,
    status: pin.status,
    error: pin.error,
    left: anchor.left,
    top: anchor.top,
    bottom: anchor.bottom,
    pinnedId: pin.id,
  });
}
