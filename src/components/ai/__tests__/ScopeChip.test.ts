import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import ScopeChip from "../ScopeChip.vue";
import type { ScopeOption } from "../ScopeChip.vue";
import type { SessionScope } from "../../../api/chat";

const OPTIONS: ScopeOption[] = [
  { scope: "document", name: "文档级 · 本文件", desc: "上下文 = 当前文档 + 当前页" },
  { scope: "directory", name: "目录级 · 本目录", desc: "只能检索 / 读取当前目录下的文档" },
  { scope: "software", name: "软件级 · 全部文献", desc: "可检索整个文献库与全部笔记" },
];

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  document.body.innerHTML = "";
});

function mounted(current: SessionScope = "document", locked = false) {
  return mount(ScopeChip, {
    props: { options: OPTIONS, current, locked },
    attachTo: document.body,
  });
}

describe("ScopeChip 作用域芯片（三期 R4/T4）", () => {
  it("显示当前作用域；点开向上弹的三选一，每项带一行说明", async () => {
    const wrapper = mounted("document");
    expect(wrapper.find('[data-testid="scope-chip"]').text()).toContain("文档级 · 本文件");

    await wrapper.find('[data-testid="scope-chip"]').trigger("click");
    const options = wrapper.findAll(".scope-opt");
    expect(options).toHaveLength(3);
    expect(options[1].text()).toContain("目录级 · 本目录");
    expect(options[1].text()).toContain("只能检索 / 读取当前目录下的文档");
  });

  it("点一项发出 select、菜单收起；点当前项不发包", async () => {
    const wrapper = mounted("document");
    await wrapper.find('[data-testid="scope-chip"]').trigger("click");
    await wrapper.find('[data-testid="scope-opt-software"]').trigger("click");
    expect(wrapper.emitted("select")).toEqual([["software"]]);
    expect(wrapper.find(".scope-menu").exists()).toBe(false);

    await wrapper.find('[data-testid="scope-chip"]').trigger("click");
    await wrapper.find('[data-testid="scope-opt-document"]').trigger("click");
    expect(wrapper.emitted("select")).toHaveLength(1);
  });

  it("点外面 / Esc 收起；locked 时不弹菜单", async () => {
    const wrapper = mounted("document");
    await wrapper.find('[data-testid="scope-chip"]').trigger("click");
    expect(wrapper.find(".scope-menu").exists()).toBe(true);

    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(wrapper.find(".scope-menu").exists()).toBe(false);

    const locked = mounted("software", true);
    await locked.find('[data-testid="scope-chip"]').trigger("click");
    expect(locked.find(".scope-menu").exists()).toBe(false);
    expect(locked.find('[data-testid="scope-chip"]').text()).toContain("软件级 · 全部文献");
  });
});
