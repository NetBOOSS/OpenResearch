/**
 * 跑一轮 pi 对话（B3）：把 pi-agent-core 的事件蒸馏成 wire 事件经 emit 发回主应用。
 *
 * 蒸馏规则对应 P2A 报告「三」的映射表：
 * - 文本 / 思考增量只发 inner + delta 字符串（pi 原始事件的 message_update 带整条
 *   partial 消息，每个增量都全量发，管道上吃不消）；
 * - 「回答中」的切换靠 text_start（thinking_end 在流结束时才发，不能当切换信号）；
 * - usage / 模型名 / stopReason 从 message_end 与 turn_end 透传，去重由主应用侧做；
 * - 其余事件（message_start、toolcall_* 等）不透传，B 阶段用不到。
 */
import { Agent } from "@earendil-works/pi-agent-core";
import { DEFAULT_COMPACTION_SETTINGS } from "@earendil-works/pi-coding-agent";
import { createCompaction } from "./compaction.mjs";
import { openAICompatible, streamFnOf } from "./provider.mjs";
import { blockUnknownTool, bridgeTools } from "./tools.mjs";

/** 订阅 Agent 事件并蒸馏成 wire 的 pi 事件。 */
function emitPi(agent, emit) {
  agent.subscribe((event) => {
    if (event.type === "message_update") {
      const inner = event.assistantMessageEvent;
      if (inner.type === "text_delta" || inner.type === "thinking_delta") {
        emit({
          type: "pi",
          event: { type: "message_update", inner: inner.type, delta: inner.delta },
        });
      } else if (inner.type === "text_start") {
        emit({ type: "pi", event: { type: "message_update", inner: "text_start" } });
      }
      return Promise.resolve();
    }
    if (event.type === "message_end" || event.type === "turn_end") {
      const message = event.message;
      if (message?.role === "assistant") {
        emit({
          type: "pi",
          event: {
            type: event.type,
            stopReason: message.stopReason ?? null,
            // 出错时的原因（pi-ai 把服务商的报错放在这里）；主应用按文案归类并转给界面。
            errorMessage: message.errorMessage ?? null,
            model: message.model ?? null,
            usage: message.usage
              ? {
                  input: message.usage.input,
                  output: message.usage.output,
                  cacheRead: message.usage.cacheRead,
                  cacheWrite: message.usage.cacheWrite,
                  totalTokens: message.usage.totalTokens,
                }
              : null,
            toolCalls: (message.content ?? [])
              .filter((block) => block.type === "toolCall")
              .map((block) => block.name),
          },
        });
      }
      return Promise.resolve();
    }
    if (event.type === "tool_execution_start") {
      emit({
        type: "pi",
        event: {
          type: "tool_execution_start",
          toolCallId: event.toolCallId ?? null,
          toolName: event.toolName,
          args: event.args ?? {},
        },
      });
      return Promise.resolve();
    }
    if (event.type === "tool_execution_end") {
      emit({
        type: "pi",
        event: {
          type: "tool_execution_end",
          toolCallId: event.toolCallId ?? null,
          toolName: event.toolName,
          isError: event.isError === true,
          durationMs: event.durationMs ?? null,
          // 结果的首行（界面上「检索了 3 篇」这类卡片的标题）：模型看到的文本的第一行。
          headline: headlineOf(event.result),
          // 结果的开头一段（界面上卡片展开后看的摘要）。
          excerpt: excerptOf(event.result),
        },
      });
      return Promise.resolve();
    }
    if (event.type === "agent_start" || event.type === "turn_start") {
      emit({ type: "pi", event: { type: event.type } });
    } else if (event.type === "agent_end") {
      emit({ type: "pi", event: { type: "agent_end", messageCount: event.messages.length } });
    }
    // 其余事件类型不透传（B2 的未知事件容忍在主应用侧实现）。
    return Promise.resolve();
  });
}

/** 工具结果里给模型看的文本（各文本块用换行拼起来）。出错的结果就是错误文本。 */
function resultText(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

/** 结果的开头一段（≤600 字），截断处补省略号：界面上卡片展开后看的摘要。 */
const EXCERPT_CHARS = 600;
function excerptOf(result) {
  const chars = Array.from(resultText(result));
  if (chars.length === 0) {
    return null;
  }
  return chars.length > EXCERPT_CHARS
    ? `${chars.slice(0, EXCERPT_CHARS).join("")}…`
    : chars.join("");
}

/** 工具结果的首行（≤80 字）：卡片标题。出错的结果取错误文本。 */
function headlineOf(result) {
  const text = resultText(result);
  if (text === "") {
    return null;
  }
  const line = text.split("\n").find((piece) => piece.trim() !== "") ?? "";
  const trimmed = line.trim();
  return trimmed.length > 80 ? `${trimmed.slice(0, 80)}…` : trimmed;
}

const textOf = (message, type) =>
  (message?.content ?? [])
    .filter((block) => block.type === type)
    .map((block) => (type === "thinking" ? block.thinking : block.text))
    .join("");

/** 历史里的回答没有服务商用量：给一份全零的（与 pi-agent-core 的空用量同形）。 */
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * 应用发来的图片（{mimeType, data}，data 是不带前缀的 base64）→ pi 的图片块。形状不对的丢掉：
 * 一条坏数据不该让整轮请求失败。三期 R5-A/A3。
 */
export function imageBlocksOf(images) {
  if (!Array.isArray(images)) {
    return [];
  }
  return images
    .filter(
      (image) =>
        image &&
        typeof image.data === "string" &&
        image.data !== "" &&
        typeof image.mimeType === "string" &&
        image.mimeType.startsWith("image/"),
    )
    .map((image) => ({ type: "image", data: image.data, mimeType: image.mimeType }));
}

/**
 * 应用发来的历史是 `{role, content}`（content 是字符串；带图的提问另有 images）；换成 pi 自己的
 * 消息形态。
 *
 * 助手消息必须带 `usage` 和分块后的 `content`：pi-ai 发请求前会扫历史，直接读最近一条助手
 * 消息的 `usage.totalTokens`（没有这个字段就抛 TypeError，第二轮起整轮报错——B 阶段实测踩到）。
 * 全零的用量被它当成「没有有效数据」跳过，不会冒充服务商口径。
 *
 * 带图片的提问（三期 R5-A/A3）：content 是分块数组——文字在前、图片在后。pi-ai 的
 * openai-completions 把它编成 OpenAI 兼容的 content 数组（text 块 + image_url 的 data URL），
 * 模型在后面的轮次里还看得到这几张图。
 */
export function toPiMessage(message, model) {
  const text = typeof message.content === "string" ? message.content : "";
  if (message.role === "assistant") {
    return {
      role: "assistant",
      content: text === "" ? [] : [{ type: "text", text }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { ...ZERO_USAGE, cost: { ...ZERO_USAGE.cost } },
      stopReason: "stop",
      timestamp: 0,
    };
  }
  const images = imageBlocksOf(message.images);
  if (images.length === 0) {
    return { role: "user", content: text, timestamp: 0 };
  }
  return { role: "user", content: [{ type: "text", text }, ...images], timestamp: 0 };
}

/**
 * @param turn 协议里的 turn 消息（provider / systemPrompt / messages / compaction / text）
 * @param emit wire 事件回调（compacting / compaction / pi）
 * @param controller { attach(agent) } —— cancel 用
 * @returns turn_done 的载荷（stop / content / reasoning / model / contextTokens / baselineMessageCount / error）
 */
export async function runTurn(turn, emit, controller) {
  const { models, model } = openAICompatible(turn.provider ?? {});
  const streamFn = streamFnOf(models);
  const compaction = createCompaction({
    model,
    settings: turn.compactionSettings ?? DEFAULT_COMPACTION_SETTINGS,
    streamFn,
    baseline: turn.compaction ?? {},
    onStatus: (on) => emit({ type: "compacting", on }),
    onCompaction: (state) => emit({ type: "compaction", ...state }),
  });

  const history = (turn.messages ?? []).map((message) => toPiMessage(message, model));
  // 工具（二期 D4）：turn 消息带了工具桥运行时文件的路径才有工具；调用经桥进主应用。
  const tools = turn.bridgeRuntime
    ? bridgeTools(
        turn.bridgeRuntime,
        `pi:${turn.sessionRef || "session"}`,
        Number(turn.sessionRef) > 0 ? Number(turn.sessionRef) : null,
        { skillRoot: turn.skillRoot },
      )
    : [];
  // 白名单兜底（设计 5.1）：8 个只读工具之外的名字一律拦（模型臆造的名字、
  // 将来悄悄加的写工具都不该从这里过）。写工具要走 PermissionRequest，留待后面的阶段。
  // 不带 thinkingLevel：Agent 默认就是 "off"，即不请求任何推理参数——思考模型照常输出
  // 思考流，非思考模型不会被强加参数。（R0/F3 之前还有一期的「快速回答」经直连关思考；
  // 现在对话一律保留思考。）
  const agent = new Agent({
    initialState: {
      model,
      systemPrompt: turn.systemPrompt ?? "",
      messages: history,
      tools,
    },
    streamFn,
    transformContext: compaction.transformContext,
    // 白名单兜底（设计 5.1）：8 个只读工具之外的名字一律拦（模型臆造的名字、
    // 将来悄悄加的写工具都不该从这里过）。写工具要走 PermissionRequest，留待后面的阶段。
    beforeToolCall: blockUnknownTool,
  });
  controller?.attach(agent);
  emitPi(agent, emit);
  // 本轮附的图片（三期 R5-A/A3）：pi 把它和文字一起放进本轮的 user 消息（文字在前、图在后）。
  const images = imageBlocksOf(turn.images);
  if (images.length > 0) {
    await agent.prompt(turn.text, images);
  } else {
    await agent.prompt(turn.text);
  }

  const final = agent.state.messages.filter((message) => message.role === "assistant").at(-1);
  return {
    stop: final?.stopReason ?? "error",
    content: textOf(final, "text"),
    reasoning: textOf(final, "thinking"),
    model: final?.model ?? model.id,
    // 模型层出错时带上 pi-ai 给的原因（没有它主应用只能说「轮次失败」）。
    error: final?.stopReason === "error" ? (final.errorMessage ?? "模型请求失败") : undefined,
    contextTokens: final?.usage?.totalTokens ?? null,
    // 下一轮 baseline 的消息条数：history + 本轮 user + 本轮 assistant。
    // 中间多出来的消息（工具轮次）不计——应用只把 user / assistant 两条落库。
    baselineMessageCount: history.length + 2,
  };
}
