/**
 * 应用自持的上下文压缩（阶段 A 的 d 项：验证「官方压缩函数 + 一小段自接代码」这条路）。
 *
 * 复用 pi-coding-agent 从包根导出的官方纯函数：shouldCompact / estimateTokens /
 * generateSummaryWithUsage（官方摘要提示词、会话序列化、失败判定都在里面）。
 * 这里只写官方没导出的那段「胶水」：
 * - 摘要缓存：pi-agent-core 的 transformContext 只改「这一次发给模型的消息」，不回写
 *   agent.state.messages（见 pi-agent-core 的 dist/agent-loop.js：streamAssistantResponse）。
 *   不缓存的话，过了阈值每次请求都会重新摘要，而一次摘要就是一次大请求。
 * - 切点：只落在「一轮的开始」（user 消息）上，保留最近约 keepRecentTokens，
 *   不把工具调用和它的结果切开。
 * - 增量更新：已有摘要时只把「上次覆盖之后」的消息并进摘要（官方的 previousSummary）。
 * - token 口径：官方 estimateTokens 是「字符数 / 4」，对中文低估近一倍。阈值判断改用
 *   服务商回报的口径——上一条有效助手消息的 totalTokens + 其后消息的估算
 *   （官方 estimateContextTokens 的做法，但它不从包根导出）。
 *
 * 不是产品代码；B 阶段可以直接拿它当起点。
 */
import {
  estimateTokens,
  generateSummaryWithUsage,
  shouldCompact,
} from "@earendil-works/pi-coding-agent";

export function tokensOf(messages) {
  return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

/** 服务商口径的上下文 token：最近一条带有效 usage 的助手消息的 totalTokens，加上其后消息的估算。 */
export function contextTokens(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    if (message.stopReason === "aborted" || message.stopReason === "error") continue;
    const usage = message.usage;
    if (!usage) continue;
    const total =
      usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
    if (total <= 0) continue;
    return total + tokensOf(messages.slice(index + 1));
  }
  return tokensOf(messages);
}

const usageFields = (usage) =>
  usage
    ? {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        totalTokens: usage.totalTokens,
      }
    : null;

/** 证据里记用量：只留 token 各项，不带费用。 */
export const usageOf = usageFields;

/**
 * @param {{ model: object, settings: { reserveTokens: number, keepRecentTokens: number }, streamFn: Function }} options
 * @returns {{ transformContext: Function, findCut: Function, state: object, observations: object[] }}
 */
export function createCompaction({ model, settings, streamFn }) {
  const state = { summary: undefined, coveredCount: 0, coveredTail: undefined, summaryCalls: 0 };
  const observations = [];

  /**
   * 在 rest[from…] 里找切点：先从最新往回收满 keepRecentTokens（估算口径），
   * 再前进到下一条 user 消息（多保留一点）；当前这段是工具调用、前面没有 user 消息时，
   * 退回本轮开头（整轮原样保留）。返回值不会小于 from。
   */
  function findCut(rest, from) {
    let kept = 0;
    let index = rest.length;
    while (index > from && kept < settings.keepRecentTokens) {
      index -= 1;
      kept += estimateTokens(rest[index]);
    }
    let forward = index;
    while (forward < rest.length && rest[forward].role !== "user") forward += 1;
    let backward = index;
    while (backward > from && rest[backward].role !== "user") backward -= 1;
    const cut = forward < rest.length ? forward : backward;
    return Math.max(cut, from);
  }

  async function transformContext(messages, signal) {
    const row = { tokensEstimated: tokensOf(messages) };
    const started = Date.now();
    // 刚生成新摘要时，上一条 usage 量的是压缩前的旧上下文，发出量只能按估算记。
    let freshSummary = false;
    const finish = (result) => {
      row.stallMs = Date.now() - started;
      row.tokensSent = freshSummary ? tokensOf(result) : contextTokens(result);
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

    // 1) 套用已有摘要。历史只追加，所以按条数定位；定位不上（历史被改过）就丢掉摘要重做，
    // 这时上一条 usage 量的也是旧上下文，只能退回估算口径。
    const cacheValid =
      Boolean(state.summary) &&
      state.coveredCount <= rest.length &&
      rest[state.coveredCount - 1] === state.coveredTail;
    if (state.summary && !cacheValid) row.cacheDropped = true;
    const effective = cacheValid ? withSummary(state.summary, state.coveredCount) : messages;
    const tokens = state.summary && !cacheValid ? row.tokensEstimated : contextTokens(effective);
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

    const { text, usage } = await generateSummaryWithUsage(
      fresh,
      model,
      undefined,
      undefined,
      undefined,
      signal,
      undefined,
      cacheValid ? state.summary : undefined,
      "off",
      streamFn,
    );
    state.summary = text;
    state.coveredCount = cut;
    state.coveredTail = rest[cut - 1];
    state.summaryCalls += 1;
    freshSummary = true;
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
