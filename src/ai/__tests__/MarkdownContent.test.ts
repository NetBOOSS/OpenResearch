import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import MarkdownContent from "../MarkdownContent.vue";

const mocks = vi.hoisted(() => ({ openUrl: vi.fn() }));

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: mocks.openUrl }));

enableAutoUnmount(afterEach);

async function mountContent(source: string) {
  const wrapper = mount(MarkdownContent, { props: { source }, attachTo: document.body });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openUrl.mockResolvedValue(undefined);
});

describe("MarkdownContent：模型输出的展示", () => {
  it("渲染 Markdown，并在挂载后展开公式、高亮代码", async () => {
    const wrapper = await mountContent("结论：$E = mc^2$\n\n```rust\nfn main() {}\n```\n");
    const root = wrapper.find(".md");
    expect(root.text()).toContain("结论：");
    expect(root.find(".katex").exists()).toBe(true);
    expect(root.find("pre code.hljs.language-rust").exists()).toBe(true);
    expect(root.find(".hljs-keyword").exists()).toBe(true);
  });

  it("源文本追加（流式）后重新渲染，新出现的公式全部展开", async () => {
    const wrapper = await mountContent("先看 $a^2$");
    expect(wrapper.findAll(".math[data-rendered]")).toHaveLength(1);

    await wrapper.setProps({ source: "先看 $a^2$，再看 $b^2$\n\n$$\nc = \\sqrt{a^2 + b^2}\n$$\n" });
    await flushPromises();

    expect(wrapper.findAll(".math")).toHaveLength(3);
    expect(wrapper.findAll(".math[data-rendered]")).toHaveLength(3);
    expect(wrapper.findAll(".katex-display")).toHaveLength(1);
    expect(wrapper.text()).not.toContain("$");
  });

  it("流式中间态（未写完的公式、未闭合的代码块）不抛错", async () => {
    const wrapper = await mountContent("公式 $\\frac{a}{");
    expect(wrapper.text()).toContain("公式");

    await wrapper.setProps({ source: "公式 $\\frac{a}{b}$\n\n```python\nprint(" });
    await flushPromises();
    expect(wrapper.find(".katex").exists()).toBe(true);
    expect(wrapper.find("pre code").text()).toContain("print(");
  });

  it("模型夹带的脚本与外部图片进不了页面", async () => {
    const wrapper = await mountContent(
      '回答\n\n<img src="https://tracker.example/p.png" onerror="alert(1)">\n\n<script>alert(1)</script>',
    );
    expect(wrapper.find("img").exists()).toBe(false);
    expect(wrapper.find("script").exists()).toBe(false);
    expect(document.querySelector("img")).toBeNull();
  });
});

describe("MarkdownContent：链接", () => {
  async function mountWithLinks() {
    return mountContent(
      "[论文主页](https://arxiv.org/abs/1706.03762) [内部地址](tauri://localhost/etc/passwd) [邮件](mailto:a@b.c) [恶意](javascript:alert(1))",
    );
  }

  it("http(s) 链接交给系统浏览器打开，不在应用窗口里跳转", async () => {
    const wrapper = await mountWithLinks();
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    wrapper.findAll("a")[0]?.element.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(mocks.openUrl).toHaveBeenCalledTimes(1);
    expect(mocks.openUrl).toHaveBeenCalledWith("https://arxiv.org/abs/1706.03762");
  });

  it("mailto 同样交给系统；应用内部地址（tauri://）不打开", async () => {
    const wrapper = await mountWithLinks();
    const links = wrapper.findAll("a");

    links[1]?.element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(mocks.openUrl).not.toHaveBeenCalled();

    links[2]?.element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(mocks.openUrl).toHaveBeenCalledWith("mailto:a@b.c");
  });

  it("javascript: 链接点不出任何东西", async () => {
    const wrapper = await mountWithLinks();
    const evil = wrapper.findAll("a").find((a) => a.text() === "恶意");

    expect(evil?.attributes("href")).toBeUndefined();
    evil?.element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(mocks.openUrl).not.toHaveBeenCalled();
  });

  it("打开失败（没有 Tauri 环境）不抛错", async () => {
    mocks.openUrl.mockRejectedValue(new Error("no tauri"));
    const wrapper = await mountContent("[链接](https://example.com)");
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    wrapper.find("a").element.dispatchEvent(event);
    await flushPromises();

    expect(event.defaultPrevented).toBe(true);
  });
});

describe("MarkdownContent：引用芯片（二期 E1）", () => {
  it("ref:12#p5 渲染成芯片，点击发应用内跳转而不是打开浏览器", async () => {
    const refs = await import("../refs");
    refs.openRequest.value = null;
    const wrapper = await mountContent("结论见 ref:12#p5。");
    const chip = wrapper.find("a.ref-chip");
    expect(chip.exists()).toBe(true);
    expect(chip.attributes("data-ref-paper")).toBe("12");
    expect(chip.attributes("data-ref-page")).toBe("5");

    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    chip.element.dispatchEvent(event);
    await flushPromises();
    expect(event.defaultPrevented).toBe(true);
    expect(mocks.openUrl).not.toHaveBeenCalled();
    expect(refs.openRequest.value).toEqual({ paperId: 12, page: 5, nonce: 1 });
  });
});
