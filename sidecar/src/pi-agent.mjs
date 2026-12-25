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
        event: { type: "tool_execution_start", toolName: event.toolName, args: event.args ?? {} },
      });
      return Promise.resolve();
    }
    if (event.type === "tool_execution_end") {
      emit({
        type: "pi",
        event: {
          type: "tool_execution_end",
          toolName: event.toolName,
          isError: event.isError === true,
          durationMs: event.durationMs ?? null,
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

const textOf = (message, type) =>
  (message?.content ?? [])
    .filter((block) => block.type === type)
    .map((block) => (type === "thinking" ? block.thinking : block.text))
    .join("");

/**
 * @param turn 协议里的 turn 消息（provider / systemPrompt / messages / compaction / text / thinking）
 * @param emit wire 事件回调（compacting / compaction / pi）
 * @param controller { attach(agent) } —— cancel 用
 * @returns turn_done 的载荷（stop / content / reasoning / model / contextTokens / baselineMessageCount）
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

  const history = (turn.messages ?? []).map((message) => ({
    role: message.role,
    content: message.content,
    timestamp: 0,
  }));
  const agent = new Agent({
    initialState: {
      model,
      systemPrompt: turn.systemPrompt ?? "",
      messages: history,
      tools: [],
      thinkingLevel: turn.thinking === "off" ? "off" : undefined,
    },
    streamFn,
    transformContext: compaction.transformContext,
  });
  controller?.attach(agent);
  emitPi(agent, emit);
  await agent.prompt(turn.text);

  const final = agent.state.messages.filter((message) => message.role === "assistant").at(-1);
  return {
    stop: final?.stopReason ?? "error",
    content: textOf(final, "text"),
    reasoning: textOf(final, "thinking"),
    model: final?.model ?? model.id,
    contextTokens: final?.usage?.totalTokens ?? null,
    // 下一轮 baseline 的消息条数：history + 本轮 user + 本轮 assistant。
    // 中间多出来的消息（工具轮次）不计——应用只把 user / assistant 两条落库。
    baselineMessageCount: history.length + 2,
  };
}
