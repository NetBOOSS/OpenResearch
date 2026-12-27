import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { nextTick } from "vue";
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
    images: [],
    imagesSeen: true,
  };
}

/** 一条带图的提问（三期 R5-A/A3）：`seen` = 模型有没有看到这些图。 */
function userWithImages(text: string, count: number, seen = true): ChatMessage {
  return {
    id: 1,
    role: "user",
    content: text,
    reasoning: "",
    streaming: false,
    backend: null,
    model: "",
    cut: null,
    cutReason: "",
    toolCalls: [],
    images: Array.from({ length: count }, (_, index) => ({
      mimeType: "image/png",
      data: `IMG${index}`,
    })),
    imagesSeen: seen,
  };
}

/** Teleport 关掉（大图预览留在组件里，好找）；没有预览时返回的包装器照常可查。 */
const mountBubble = (message: ChatMessage) =>
  mount(MessageBubble, {
    props: { message },
    global: { stubs: { Teleport: true, MarkdownContent: true } },
  });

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

describe("MessageBubble：提问附的图片（三期 R5-A/A3）", () => {
  it("带图的提问：缩略图按张数排出来（data URL），文字照常显示", () => {
    const wrapper = mountBubble(userWithImages("这张图说明了什么", 3));
    const images = wrapper.findAll('[data-testid="message-image"] img');
    expect(images).toHaveLength(3);
    expect(images[0]?.attributes("src")).toBe("data:image/png;base64,IMG0");
    expect(images[2]?.attributes("src")).toBe("data:image/png;base64,IMG2");
    expect(wrapper.find(".user-text").text()).toBe("这张图说明了什么");
    // 模型看得到：没有「没看到」的说明。
    expect(wrapper.find('[data-testid="message-images-unseen"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="message-images"]').classes()).not.toContain("unseen");
    // 还没点开：没有大图预览。
    expect(wrapper.find('[data-testid="image-lightbox"]').exists()).toBe(false);
  });

  it("点缩略图开大图；点暗处、点 ✕、按 Esc 都关得掉", async () => {
    const wrapper = mountBubble(userWithImages("看图", 2));
    await wrapper.findAll('[data-testid="message-image"]')[1]?.trigger("click");
    const lightbox = wrapper.find('[data-testid="image-lightbox"]');
    expect(lightbox.exists()).toBe(true);
    expect(lightbox.find("img").attributes("src")).toBe("data:image/png;base64,IMG1");

    await lightbox.trigger("click");
    expect(wrapper.find('[data-testid="image-lightbox"]').exists()).toBe(false);

    await wrapper.findAll('[data-testid="message-image"]')[0]?.trigger("click");
    expect(wrapper.find('[data-testid="image-lightbox"]').exists()).toBe(true);
    await wrapper.find('[data-testid="image-lightbox-close"]').trigger("click");
    expect(wrapper.find('[data-testid="image-lightbox"]').exists()).toBe(false);

    await wrapper.findAll('[data-testid="message-image"]')[0]?.trigger("click");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await nextTick();
    expect(wrapper.find('[data-testid="image-lightbox"]').exists()).toBe(false);
    // 预览关掉之后不再听 Esc（监听随预览开关增删）。
    const remove = vi.spyOn(document, "removeEventListener");
    wrapper.unmount();
    expect(remove.mock.calls.some(([type]) => type === "keydown")).toBe(true);
    remove.mockRestore();
  });

  it("模型没看到的图片：照常显示但压暗，下面标一行说明；只发图片没写字时不留空的文字块", () => {
    const wrapper = mountBubble(userWithImages("", 1, false));
    expect(wrapper.findAll('[data-testid="message-image"]')).toHaveLength(1);
    expect(wrapper.find(".user-text").exists()).toBe(false);
    expect(wrapper.find('[data-testid="message-images"]').classes()).toContain("unseen");
    expect(wrapper.find('[data-testid="message-images-unseen"]').text()).toBe(
      "模型没有看到这些图片（当前模型或通道不支持图片）",
    );
  });

  it("不带图的提问与回答：没有图片区", () => {
    expect(
      mountBubble(userWithImages("问", 0)).find('[data-testid="message-images"]').exists(),
    ).toBe(false);
    const assistant = mountBubble({
      ...assistantWithTools([]),
      images: [{ mimeType: "image/png", data: "IMG" }],
    });
    expect(assistant.find('[data-testid="message-images"]').exists()).toBe(false);
  });
});
