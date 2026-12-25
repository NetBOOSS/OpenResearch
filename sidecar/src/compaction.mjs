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
 */
import {
  DEFAULT_COMPACTION_SETTINGS,
  estimateTokens,
  generateSummaryWithUsage,
  shouldCompact,
} from "@earendil-works/pi-coding-agent";

/** 摘要长度上限（字符）。官方更新提示词会保信息，容易越滚越长，得有个界。 */
export const MAX_SUMMARY_CHARS = 8000;

/** 给官方摘要函数的额外要求：控制篇幅。 */
const CUSTOM_INSTRUCTIONS = `Keep the summary under ${MAX_SUMMARY_CHARS} characters. Prefer dropping stale detail over exceeding the limit.`;

export function tokensOf(messages) {
  return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

/** 官方摘要函数的默认封装（测试会注入假的，避免联网）。 */
async function summarizeWithPi(fresh, model, previous, signal, streamFn) {
  const { text, usage } = await generateSummaryWithUsage(
    fresh,
    model,
    undefined,
    undefined,
    undefined,
    signal,
    CUSTOM_INSTRUCTIONS,
    previous,
    "off",
    streamFn,
  );
  return { text, usage };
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
    let text;
    let usage;
    try {
      ({ text, usage } = await summarize(
        fresh,
        model,
        cacheValid ? state.summary : undefined,
        signal,
        streamFn,
      ));
    } finally {
      onStatus(false);
    }
    if (text.length > MAX_SUMMARY_CHARS) {
      text = text.slice(0, MAX_SUMMARY_CHARS);
    }
    state.summary = text;
    state.coveredCount = cut;
    state.summaryCalls += 1;
    freshSummary = true;
    // 立刻交给应用落库（约束 2）。
    onCompaction({ summary: text, coveredCount: cut });
    Object.assign(row, {
      compacted: true,
      summarizedMessages: fresh.length,
      summaryChars: text.length,
      summaryMs: Date.now() - started,
      summaryUsage: usageOf(usage),
      cutAtRole: rest[cut]?.role ?? "(末尾)",
      summaryUpdated: cacheValid,
    });
    return finish(withSummary(text, cut));
  }

  return { transformContext, findCut, state, observations };
}
