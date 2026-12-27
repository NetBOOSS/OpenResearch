import { afterEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";
import SearchBar from "../SearchBar.vue";

// 三期 R4/T6：文档内搜索的查找栏（原型 page-1 的 .search-bar）。
enableAutoUnmount(afterEach);
afterEach(() => {
  document.body.innerHTML = "";
});

function mountBar(props: Record<string, unknown> = {}) {
  return mount(SearchBar, {
    props: {
      query: "rgcn",
      countText: "2/5",
      indexing: false,
      highlightAll: true,
      focusNonce: 1,
      ...props,
    },
    attachTo: document.body,
  });
}

describe("SearchBar：查找栏", () => {
  it("搜索图标 + 输入框（带着查询）+ mono 计数 + 上一个 / 下一个 + 「高亮全部」；一挂载焦点在输入框里", async () => {
    const wrapper = mountBar();
    // 焦点是挂载后的下一拍才交过来的。
    await flushPromises();
    expect(wrapper.find('[data-testid="search-input"]').attributes("placeholder")).toBe(
      "在文档内搜索…",
    );
    expect((wrapper.find('[data-testid="search-input"]').element as HTMLInputElement).value).toBe(
      "rgcn",
    );
    expect(wrapper.find('[data-testid="search-count"]').text()).toBe("2/5");
    expect(wrapper.find(".search-count").classes()).toContain("search-count");
    expect(wrapper.find('[data-testid="search-all"]').text()).toBe("高亮全部");
    expect(wrapper.find('[data-testid="search-all"]').attributes("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(wrapper.find('[data-testid="search-input"]').element);
  });

  it("输入往上发；Enter 下一条、Shift+Enter 上一条；Esc 关掉（不往上传）", async () => {
    const wrapper = mountBar();
    const input = wrapper.find('[data-testid="search-input"]');
    await input.setValue("attention");
    expect(wrapper.emitted("update:query")?.slice(-1)[0]).toEqual(["attention"]);

    await input.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("next")).toHaveLength(1);
    await input.trigger("keydown", { key: "Enter", shiftKey: true });
    expect(wrapper.emitted("prev")).toHaveLength(1);
    // 输入法组字中的回车是上屏。
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    expect(wrapper.emitted("next")).toHaveLength(1);

    const escaped = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    const reachedWindow = vi.fn();
    window.addEventListener("keydown", reachedWindow);
    input.element.dispatchEvent(escaped);
    window.removeEventListener("keydown", reachedWindow);
    expect(wrapper.emitted("close")).toHaveLength(1);
    expect(reachedWindow).not.toHaveBeenCalled();

    await wrapper.find('[data-testid="search-next"]').trigger("click");
    expect(wrapper.emitted("next")).toHaveLength(2);
    await wrapper.find('[data-testid="search-prev"]').trigger("click");
    expect(wrapper.emitted("prev")).toHaveLength(2);
    await wrapper.find('[data-testid="search-all"]').trigger("click");
    expect(wrapper.emitted("toggle-all")).toHaveLength(1);
  });

  it("「高亮全部」关着时不亮（aria-pressed false）；建索引期间计数处写「索引中…」", () => {
    const wrapper = mountBar({ highlightAll: false, indexing: true });
    expect(wrapper.find('[data-testid="search-all"]').classes()).not.toContain("is-active");
    expect(wrapper.find('[data-testid="search-all"]').attributes("aria-pressed")).toBe("false");
    expect(wrapper.find('[data-testid="search-count"]').text()).toBe("索引中…");
  });

  it("focusNonce 变了（查找栏被再次打开）：焦点再交回输入框", async () => {
    const wrapper = mountBar();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).not.toBe(wrapper.find('[data-testid="search-input"]').element);
    await wrapper.setProps({ focusNonce: 2 });
    await nextTick();
    expect(document.activeElement).toBe(wrapper.find('[data-testid="search-input"]').element);
  });
});
