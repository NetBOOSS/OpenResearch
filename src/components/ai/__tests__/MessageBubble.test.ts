import { describe, expect, it } from "vitest";
import { mount } from "@vue/test-utils";
import MessageBubble from "../MessageBubble.vue";
import { type ChatMessage, type ToolCallRecord } from "../../../ai/store";

/** 造一条带工具卡片的助手消息（不经 store：组件只读它）。 */
function assistantWithTools(toolCalls: ToolCallRecord[]): ChatMessage {
  return {
    id: 2,
    role: "assistant",
    content: "有 3 篇。",
    reasoning: "",
    streaming: false,
    backend: "pi",
    model: "test-model",
    cut: null,
    cutReason: "",
    toolCalls,
  };
}

const card = (overrides: Partial<ToolCallRecord> = {}): ToolCallRecord => ({
  name: "search_library",
  summary: "query=注意力",
  ok: true,
  brief: "检索「注意力」命中 3 条：",
  detail: "",
  ...overrides,
});

describe("MessageBubble：工具调用卡片（二期 D5）", () => {
  it("标题是「动作 · 一句话结果」，点开能看到工具、参数、结果状态与结果摘要", async () => {
    const wrapper = mount(MessageBubble, {
      props: {
        message: assistantWithTools([
          card({
            detail:
              "检索「注意力」命中 3 条：\n1. 《Deep Residual Learning for Image Recognition》（id=2，第 5 页笔记）：残差连接和「注意力」的对比…",
          }),
        ]),
      },
    });
    const toggle = wrapper.find('[data-testid="tool-call-0"]');
    expect(toggle.text()).toContain("检索文献库");
    expect(toggle.text()).toContain("检索「注意力」命中 3 条");
    // 默认收起。
    expect(wrapper.find(".tool-call-detail").exists()).toBe(false);

    await toggle.trigger("click");
    const detail = wrapper.find(".tool-call-detail");
    expect(detail.exists()).toBe(true);
    expect(detail.text()).toContain("search_library");
    expect(detail.text()).toContain("query=注意力");
    expect(detail.text()).toContain("完成");
    // 结果摘要：工具返回文本的开头一段，换行保留（pre-wrap）。
    const excerpt = wrapper.find('[data-testid="tool-call-detail"]');
    expect(excerpt.exists()).toBe(true);
    expect(excerpt.text()).toBe(
      "检索「注意力」命中 3 条：\n1. 《Deep Residual Learning for Image Recognition》（id=2，第 5 页笔记）：残差连接和「注意力」的对比…",
    );
    expect(excerpt.classes()).toContain("tool-call-excerpt");

    await toggle.trigger("click");
    expect(wrapper.find(".tool-call-detail").exists()).toBe(false);
  });

  it("二期 E 新增的五个工具：卡片标题也用直白的说法，不露英文工具名", async () => {
    const newTools: [string, string][] = [
      ["search_academic", "检索学术源"],
      ["open_paper", "跳到文献"],
      ["ask_user", "问读者"],
      ["append_note", "存成笔记"],
      ["import_papers", "入库文献"],
    ];
    const wrapper = mount(MessageBubble, {
      props: {
        message: assistantWithTools(
          newTools.map(([name]) => card({ name, summary: `${name} 的参数`, brief: "" })),
        ),
      },
    });
    for (const index of newTools.keys()) {
      await wrapper.find(`[data-testid="tool-call-${index}"]`).trigger("click");
    }
    const cards = wrapper.findAll(".tool-call");
    for (const [index, [name, label]] of newTools.entries()) {
      const title = wrapper.find(`[data-testid="tool-call-${index}"]`).text();
      expect(title).toContain(label);
      expect(title).not.toContain(name);
      // 点开后「工具」一栏还是原名，排查问题时对得上审计记录。
      expect(cards[index].find(".tool-call-row").text()).toContain(name);
    }
  });

  it("老记录没有结果摘要：点开只有工具、参数和结果状态", async () => {
    const wrapper = mount(MessageBubble, {
      props: { message: assistantWithTools([card()]) },
    });
    await wrapper.find('[data-testid="tool-call-0"]').trigger("click");
    expect(wrapper.find(".tool-call-detail").exists()).toBe(true);
    expect(wrapper.find('[data-testid="tool-call-detail"]').exists()).toBe(false);
    expect(wrapper.find(".tool-call-detail").text()).not.toContain("摘要");
  });

  it("进行中的卡片带「…」，失败的标红；读者提问没有卡片", async () => {
    const pending = mount(MessageBubble, {
      props: {
        message: assistantWithTools([
          card({ ok: null, brief: "" }),
          card({
            name: "read_notes",
            ok: false,
            brief: "文献不存在：id=9。",
            detail: "文献不存在：id=9。",
          }),
        ]),
      },
    });
    const first = pending.find('[data-testid="tool-call-0"]');
    expect(first.text()).toContain("检索文献库…");
    const second = pending.find('[data-testid="tool-call-1"]');
    expect(second.text()).toContain("读取笔记");
    expect(second.text()).toContain("文献不存在");
    expect(second.classes()).toContain("error");
    // 失败的结果展开后摘要就是错误文本。
    await second.trigger("click");
    expect(pending.find('[data-testid="tool-call-detail"]').text()).toBe("文献不存在：id=9。");

    const user = mount(MessageBubble, {
      props: {
        message: {
          ...assistantWithTools([]),
          role: "user" as const,
          backend: null,
          model: "",
        },
      },
    });
    expect(user.find('[data-testid="tool-calls"]').exists()).toBe(false);
  });
});

describe("MessageBubble：回答来源的标注（R2/T1）", () => {
  const bubble = (backend: ChatMessage["backend"]) =>
    mount(MessageBubble, {
      props: { message: { ...assistantWithTools([]), backend } },
    });

  it("科研助手答的标「科研助手」", () => {
    expect(bubble("pi").find('[data-testid="chat-message-backend"]').text()).toBe("科研助手");
  });

  it("落库后端为 direct 的一律标「备用通道」，界面上不再出现「直连模型」", () => {
    const wrapper = bubble("direct");
    expect(wrapper.find('[data-testid="chat-message-backend"]').text()).toBe("备用通道");
    expect(wrapper.text()).not.toContain("直连");
  });

  it("旧会话里 Claude 答的照旧标「Claude」（只读兼容）；没有后端记录的老消息不标", () => {
    expect(bubble("claude").find('[data-testid="chat-message-backend"]').text()).toBe("Claude");
    expect(bubble(null).find('[data-testid="chat-message-backend"]').exists()).toBe(false);
  });
});
