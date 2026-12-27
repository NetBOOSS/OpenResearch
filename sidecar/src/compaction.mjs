/**
 * 上下文压缩（B4）：官方纯函数 + 自接胶水。沿自阶段 A 的
 * scripts/spike-pi/lib/compaction-glue.mjs（P2A 实测通过），按 B4 的五条约束改造：
 *
 * 1. **token 用服务商回报的口径**：本轮内的请求用助手消息的 usage；跨轮用 baseline
 *    （上一轮结束时的 usage.totalTokens 与当时的消息条数，由应用随轮次传入再传回）。
 *    每轮都是应用把全量历史发过来，进程里没有上一轮的消息对象，也换掉了消息引用，
 *    所以跨轮只能靠这两个数。官方「字符数 ÷ 4」的估算对中文低估约一倍，只作兜底。
 * 2. **摘要与覆盖位置由应用持有并随会话持久化**：压缩一发生就回调 `onCompaction`
 *    （应用立刻落库），下一轮作为 `baseline.summary` / `baseline.coveredCount` 传回。
 * 3. **切点只落在 user 消息上**，不把工具调用和它的结果切开。
 * 4. **保留量约阈值的 17%**（官方默认比例），压缩后离阈值留足余量；占比过大会
 *    连续每轮都压（P2A 报告「四」的反例）。
 * 5. **`onStatus(true/false)` 发「压缩中」状态**；摘要长度有上限（超限先靠提示词压、
 *    还超就硬截断，保证有界）。
 *
 * B8 实测补上的一条：**一次摘要请求装不下的内容分段摘要**。pi-ai 发请求前按「字符数 ÷ 3.5」
 * 估输入，估到窗口之外时把输出上限压到 1 个 token——摘要请求必然以「撞上限」收场，而且因为
 * 摘要没存下来，之后每一轮都重来一遍、每一轮都降级。要摘要的那一段超过一次请求的预算时，
 * 在 user 消息处切开，从最早的一段起依次摘要，后一段接着前一段的摘要更新。
 */
import {
  DEFAULT_COMPACTION_SETTINGS,
  estimateTokens,
  generateSummaryWithUsage,
  shouldCompact,
} from "@earendil-works/pi-coding-agent";

/** 摘要长度上限（字符）。官方更新提示词会保信息，容易越滚越长，得有个界。 */
export const MAX_SUMMARY_CHARS = 8000;

/** 给官方摘要函数的额外要求：控制篇幅；用户交代过要记住的东西（名字、编号、暗号、决定）原样带走。 */
const CUSTOM_INSTRUCTIONS =
  `Keep the summary under ${MAX_SUMMARY_CHARS} characters. Prefer dropping stale detail over exceeding the limit. ` +
  "Always carry over exact names, identifiers, numbers and decisions the user stated, especially anything " +
  "the user asked to remember at the very beginning of the conversation.";

/** pi-ai 估算上下文用的比例：字符数 ÷ 3.5。它据此把输出上限压进窗口（见文件头的说明）。 */
const PI_AI_CHARS_PER_TOKEN = 3.5;
/** pi-ai 在窗口里给「输入被低估」留的固定余量（它的 clampMaxTokensToContext）。 */
const PI_AI_SAFETY_TOKENS = 4096;
/** 摘要请求给输出留的 token：不超过模型的输出上限，也不超过窗口的八分之一。 */
const SUMMARY_OUTPUT_TOKENS = 8192;
/** 摘要请求里除对话正文以外的字符量（官方提示词、指令、上一份摘要），按上限留足。 */
const SUMMARY_TEMPLATE_CHARS = 16000;
/** 一条消息序列化成文本时多出来的角色标记等。 */
const MESSAGE_OVERHEAD_CHARS = 32;
/** 一段至少装这么多 token（窗口很小、按公式算不出预算时用它，免得逐条消息各发一次请求）。 */
const MIN_CHUNK_TOKENS = 16000;
/** 一次压缩最多发几段摘要请求：每段都是一次大请求，而看门狗给压缩的总时限是 300 秒。
 *  段数更多时保留最早的一段（最初的目标与约定多半在那里）和最近的几段，中段的丢掉并在摘要里注明。 */
const MAX_SUMMARY_PASSES = 4;
/** 撞了输出上限时，正文至少要有这么多字符才算一份可用的（不完整的）摘要。 */
const MIN_PARTIAL_SUMMARY_CHARS = 300;
const TRUNCATION_NOTE =
  "\n…[message too long: only the first part is included in this summary request]";

export function tokensOf(messages) {
  return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

/** pi-ai 估一张图用的字符量（它的 estimate.js 里的常量）：图片块的 base64 不按字符数算。 */
const ESTIMATED_IMAGE_CHARS = 4800;

/** 消息里文字的字符量（正文 / 思考 / 工具调用与结果都算，和 pi-ai 的估算口径一致）。 */
export function textCharsOf(message) {
  const { content } = message;
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce((sum, block) => {
    if (typeof block?.text === "string") return sum + block.text.length;
    if (typeof block?.thinking === "string") return sum + block.thinking.length;
    // 图片块（三期 R5-A/A3）：按 pi-ai 的口径估，不把整段 base64 当文字数——不然一条带图的
    // 消息就被当成几十万 token，分段摘要的预算全乱。摘要请求本身只序列化文字（官方
    // serializeConversation 不带图片），所以这里只是算大小的口径。
    if (block?.type === "image") return sum + ESTIMATED_IMAGE_CHARS;
    return sum + JSON.stringify(block ?? "").length;
  }, 0);
}

/** pi-ai 会怎么估这一条消息：角色标记也算进去。 */
const contentTokens = (message) =>
  Math.ceil((MESSAGE_OVERHEAD_CHARS + textCharsOf(message)) / PI_AI_CHARS_PER_TOKEN);

/** 截到 `maxChars` 以内再送进摘要请求（截掉的部分不进摘要）。 */
function truncateForSummary(message, maxChars) {
  if (textCharsOf(message) <= maxChars) return message;
  const room = Math.max(1, maxChars - TRUNCATION_NOTE.length);
  const clip = (text) => (text.length <= maxChars ? text : text.slice(0, room) + TRUNCATION_NOTE);
  const { content } = message;
  if (typeof content === "string") return { ...message, content: clip(content) };
  if (!Array.isArray(content)) return message;
  return {
    ...message,
    content: content.map((block) =>
      block?.type === "text"
        ? { ...block, text: clip(block.text ?? "") }
        : block?.type === "thinking"
          ? { ...block, thinking: clip(block.thinking ?? "") }
          : block,
    ),
  };
}

/** 把要摘要的消息按「user 消息 + 其后的回答与工具结果」分组：段与段只在这些边界上切开。 */
function groupTurns(fresh) {
  const groups = [];
  for (const message of fresh) {
    if (message.role === "user" || groups.length === 0) groups.push([message]);
    else groups.at(-1).push(message);
  }
  return groups;
}

/**
 * 把要摘要的消息分成几段，每段都装得进一次摘要请求（留足输出）。
 * @returns {{ chunks: Array<Array<object>>, droppedMessages: number }}
 */
export function chunkForSummary(fresh, model) {
  const output = Math.max(
    256,
    Math.min(
      model.maxTokens || SUMMARY_OUTPUT_TOKENS,
      SUMMARY_OUTPUT_TOKENS,
      Math.floor(model.contextWindow / 8),
    ),
  );
  const budget = Math.max(
    MIN_CHUNK_TOKENS,
    model.contextWindow -
      output -
      PI_AI_SAFETY_TOKENS -
      2048 -
      Math.ceil(SUMMARY_TEMPLATE_CHARS / PI_AI_CHARS_PER_TOKEN),
  );
  const chunks = [];
  let current = [];
  let used = 0;
  for (let group of groupTurns(fresh)) {
    const totalOf = (messages) =>
      messages.reduce((sum, message) => sum + contentTokens(message), 0);
    let total = totalOf(group);
    if (total > budget) {
      // 这一轮本身装不下：把最长的那条截到刚好装下。
      const sizes = group.map(contentTokens);
      const biggest = sizes.indexOf(Math.max(...sizes));
      const keepTokens = Math.max(1, sizes[biggest] - (total - budget));
      group = group.map((message, index) =>
        index === biggest
          ? truncateForSummary(
              message,
              Math.floor(keepTokens * PI_AI_CHARS_PER_TOKEN) - MESSAGE_OVERHEAD_CHARS,
            )
          : message,
      );
      total = totalOf(group);
    }
    if (used + total > budget && current.length > 0) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(...group);
    used += total;
  }
  if (current.length > 0) chunks.push(current);
  if (chunks.length <= MAX_SUMMARY_PASSES) return { chunks, droppedMessages: 0 };
  const keep = MAX_SUMMARY_PASSES - 1;
  const middle = chunks.slice(1, chunks.length - keep);
  return {
    chunks: [chunks[0], ...chunks.slice(chunks.length - keep)],
    droppedMessages: middle.reduce((sum, chunk) => sum + chunk.length, 0),
  };
}

/**
 * 官方摘要函数把「撞了输出上限」一律当失败（残缺的摘要不该当检查点）。这里网开一面：
 * 撞上限时已经有像样的正文，就按正常结束交回去，正文随后截到 MAX_SUMMARY_CHARS。
 * 摘要下次会被增量更新，缺的尾巴补得回来；整轮降级直连反而把最早的信息全丢了。
 */
function tolerateCap(streamFn) {
  if (!streamFn) return undefined;
  return (model, context, options) => {
    const stream = streamFn(model, context, options);
    const result = stream.result.bind(stream);
    stream.result = async () => {
      const message = await result();
      const text = (message.content ?? [])
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("");
      return message.stopReason === "length" && text.trim().length >= MIN_PARTIAL_SUMMARY_CHARS
        ? { ...message, stopReason: "stop" }
        : message;
    };
    return stream;
  };
}

/**
 * 官方摘要函数的封装：摘要一段消息，接着 `previous`（上一段的摘要）更新。
 * 分段与衔接在 `transformContext` 里做；测试会注入假的摘要函数，避免联网。
 *
 * @param note 要额外叮嘱模型的事（比如中段有消息没纳入），拼进官方提示词的附加要求。
 */
async function summarizeWithPi(fresh, model, previous, signal, streamFn, note) {
  const instructions = note ? `${CUSTOM_INSTRUCTIONS}\n${note}` : CUSTOM_INSTRUCTIONS;
  const { text, usage } = await generateSummaryWithUsage(
    fresh,
    model,
    undefined,
    undefined,
    undefined,
    signal,
    instructions,
    previous,
    "off",
    tolerateCap(streamFn),
  );
  return { text, usage };
}

/**
 * 摘要要摘要的那一段：一次请求装得下就一次；装不下就分段，从最早的一段起依次摘要，
 * 后一段接着前一段的摘要更新。整段过程只算一次「压缩中」。
 *
 * 前几段摘要完、后面一段失败时（多半是网络抖动），做完的不作废：带着已有的摘要返回，
 * 没摘要到的那部分原样留在上下文里，下一轮过阈值时接着压。第一段就失败照旧报错。
 *
 * @returns {{ text, usage, passes, droppedMessages, coveredInFresh: number|null, partial: boolean }}
 *   `coveredInFresh` 只在做到一半失败时有值：这一段消息里已经被摘要覆盖的条数。
 */
async function summarizeRange(fresh, model, firstSummary, signal, streamFn, summarize) {
  const { chunks, droppedMessages } = chunkForSummary(fresh, model);
  const note =
    droppedMessages > 0
      ? `Note: ${droppedMessages} messages from the middle of this conversation are not included.`
      : undefined;
  let text = firstSummary;
  let usage = null;
  let completed = 0;
  let coveredInFresh = null;
  try {
    for (const chunk of chunks) {
      ({ text, usage } = await summarize(chunk, model, text, signal, streamFn, note));
      if (text.length > MAX_SUMMARY_CHARS) {
        text = text.slice(0, MAX_SUMMARY_CHARS);
      }
      completed += 1;
      coveredInFresh = (coveredInFresh ?? 0) + chunk.length;
    }
  } catch (error) {
    // 丢过中段时各段不相连，说不出「覆盖到哪」：只能整次报错，下一轮重来。
    if (completed === 0 || droppedMessages > 0) throw error;
    return { text, usage, passes: completed, droppedMessages, coveredInFresh, partial: true };
  }
  if (droppedMessages > 0) {
    text = `[注意：对话中段有 ${droppedMessages} 条消息超出了一次压缩能处理的范围，没有纳入摘要。]\n\n${text}`;
  }
  return { text, usage, passes: completed, droppedMessages, coveredInFresh: null, partial: false };
}

/**
 * 服务商口径的上下文 token：最近一条带有效 usage 的助手消息的 totalTokens，
 * 加上其后消息的估算（官方 estimateContextTokens 的做法，不从包根导出，这里自接）。
 */
export function contextTokens(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") {
      continue;
    }
    if (message.stopReason === "aborted" || message.stopReason === "error") {
      continue;
    }
    const usage = message.usage;
    if (!usage) {
      continue;
    }
    const total =
      usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    if (total <= 0) {
      continue;
    }
    return total + tokensOf(messages.slice(index + 1));
  }
  return null;
}

const usageOf = (usage) =>
  usage
    ? {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        totalTokens: usage.totalTokens,
      }
    : null;

/**
 * @param options
 *   - model：pi 的 Model（阈值用它或 settings.scaleWindow 的 contextWindow）。
 *   - settings：{ reserveTokens, keepRecentTokens }；缺省用官方默认。
 *   - baseline：{ summary, coveredCount, baselineTokens, baselineMessageCount }（应用持久化的上一轮状态）。
 *   - onStatus(on)：压缩开始 / 结束（看门狗据此停表）。
 *   - onCompaction({ summary, coveredCount })：压缩一发生就回调，应用落库。
 *   - summarize：注入的摘要函数（测试用）。
 * @returns {{ transformContext, findCut, state, observations }}
 */
export function createCompaction({
  model,
  settings = DEFAULT_COMPACTION_SETTINGS,
  streamFn,
  baseline = {},
  onStatus = () => {},
  onCompaction = () => {},
  summarize = summarizeWithPi,
}) {
  const state = {
    summary: baseline.summary && baseline.coveredCount > 0 ? baseline.summary : undefined,
    coveredCount: baseline.coveredCount ?? 0,
    baselineTokens: baseline.baselineTokens ?? 0,
    baselineMessageCount: baseline.baselineMessageCount ?? 0,
    summaryCalls: 0,
  };
  const observations = [];

  /**
   * 在 rest[from…] 里找切点：先从最新往回收满 keepRecentTokens（估算口径），
   * 再前进到下一条 user 消息；当前这段是工具调用、前面没有 user 消息时退回本轮开头。
   */
  function findCut(rest, from) {
    let kept = 0;
    let index = rest.length;
    while (index > from && kept < settings.keepRecentTokens) {
      index -= 1;
      kept += estimateTokens(rest[index]);
    }
    let forward = index;
    while (forward < rest.length && rest[forward].role !== "user") {
      forward += 1;
    }
    let backward = index;
    while (backward > from && rest[backward].role !== "user") {
      backward -= 1;
    }
    const cut = forward < rest.length ? forward : backward;
    return Math.max(cut, from);
  }

  /** 服务商口径的「当前该发多少」：本轮内的 usage 优先，其次跨轮 baseline，最后才是估算。 */
  function effectiveTokens(messages, rest, cacheValid) {
    const inTurn = contextTokens(messages);
    if (inTurn !== null) {
      return inTurn;
    }
    if (
      cacheValid &&
      state.baselineTokens > 0 &&
      state.baselineMessageCount > 0 &&
      state.baselineMessageCount <= rest.length
    ) {
      return state.baselineTokens + tokensOf(rest.slice(state.baselineMessageCount));
    }
    return tokensOf(messages);
  }

  async function transformContext(messages, signal) {
    const row = { tokensEstimated: tokensOf(messages) };
    const started = Date.now();
    let freshSummary = false;
    const finish = (result) => {
      row.stallMs = Date.now() - started;
      row.tokensSent = freshSummary
        ? tokensOf(result)
        : (contextTokens(result) ?? tokensOf(result));
      observations.push(row);
      return result;
    };

    const hasSystem = messages[0]?.role === "system";
    const system = hasSystem ? messages[0] : undefined;
    const rest = hasSystem ? messages.slice(1) : messages;

    const withSummary = (text, count) => [
      ...(system ? [system] : []),
      { role: "user", content: `<之前对话的机器摘要>\n${text}`, timestamp: Date.now() },
      ...rest.slice(count),
    ];

    // 1) 套用已有摘要。历史按条数定位（应用每轮发全量历史，只会追加；清空会话后条数对不上，
    //    自然走到重做）。
    const cacheValid = Boolean(state.summary) && state.coveredCount <= rest.length;
    const effective = cacheValid ? withSummary(state.summary, state.coveredCount) : messages;
    const tokens = effectiveTokens(effective, rest, cacheValid);
    row.tokensBeforeRequest = tokens;

    // 2) 套用摘要后仍然超阈值，才重新摘要（只摘要上次没覆盖的部分）。
    if (!shouldCompact(tokens, model.contextWindow, settings)) {
      row.compacted = false;
      row.summaryReused = cacheValid;
      return finish(effective);
    }
    const covered = cacheValid ? state.coveredCount : 0;
    const cut = findCut(rest, covered);
    const fresh = rest.slice(covered, cut);
    if (fresh.length === 0) {
      // 要保留的最近内容本身就超出了预算，没有可摘要的新消息：原样发出，由上层处理。
      row.compacted = false;
      row.stuck = true;
      return finish(effective);
    }

    onStatus(true);
    let summary;
    try {
      summary = await summarizeRange(
        fresh,
        model,
        cacheValid ? state.summary : undefined,
        signal,
        streamFn,
        summarize,
      );
    } finally {
      onStatus(false);
    }
    const { text, usage, passes, droppedMessages } = summary;
    // 做到一半失败时只覆盖了前面几段（见 summarizeRange）：切点跟着前移。
    const cutHere = summary.coveredInFresh === null ? cut : covered + summary.coveredInFresh;
    state.summary = text;
    state.coveredCount = cutHere;
    state.summaryCalls += passes;
    freshSummary = true;
    // 立刻交给应用落库（约束 2）。
    onCompaction({ summary: text, coveredCount: cutHere });
    Object.assign(row, {
      compacted: true,
      summarizedMessages: cutHere - covered,
      summaryPasses: passes,
      droppedMessages,
      partial: summary.partial,
      summaryChars: text.length,
      summaryMs: Date.now() - started,
      summaryUsage: usageOf(usage),
      cutAtRole: rest[cutHere]?.role ?? "(末尾)",
      summaryUpdated: cacheValid,
    });
    return finish(withSummary(text, cutHere));
  }

  return { transformContext, findCut, state, observations };
}
