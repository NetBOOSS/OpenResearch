import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enableAutoUnmount, mount } from "@vue/test-utils";
import TreePaperRow from "../TreePaperRow.vue";
import type { PaperRecord } from "../../../api/library";
import { clearToasts, toasts } from "../../../toast";

enableAutoUnmount(afterEach);

const paper = (overrides: Partial<PaperRecord> = {}): PaperRecord => ({
  id: 7,
  collectionId: 1,
  title: "Attention Is All You Need",
  authors: "",
  year: 2017,
  journal: "",
  remarks: "",
  filePath: "papers/1706.03762.pdf",
  currentPage: 1,
  totalPages: 9,
  progressPercent: 10,
  createdAt: "2026-12-30 12:00:00",
  ...overrides,
});

beforeEach(() => {
  clearToasts();
});

describe("TreePaperRow 原位重命名（v0.4.6 #5）", () => {
  it("双击 / F2 / 右键「重命名」开始；输入框在行内、没有叉号、年份让位", async () => {
    const wrapper = mount(TreePaperRow, { props: { paper: paper() }, attachTo: document.body });
    const row = wrapper.find('[data-testid="tree-paper-7"]');
    expect(wrapper.find('[data-testid="tree-paper-rename-input-7"]').exists()).toBe(false);

    await row.trigger("dblclick");
    const input = wrapper.find('[data-testid="tree-paper-rename-input-7"]');
    expect(input.exists()).toBe(true);
    expect(
      wrapper
        .find('[data-testid="tree-paper-7"] [data-testid="tree-paper-rename-input-7"]')
        .exists(),
    ).toBe(true);
    expect(wrapper.find('[data-testid="tree-paper-rename-input-7-cancel"]').exists()).toBe(false);
    // 编辑中不显示年份（名字那一块让给输入框）。
    expect(wrapper.find(".paper-year").exists()).toBe(false);
    // 预填旧标题并全选（标题没有扩展名 → 全选）。
    expect((input.element as HTMLInputElement).value).toBe("Attention Is All You Need");
    expect((input.element as HTMLInputElement).selectionEnd).toBe(
      "Attention Is All You Need".length,
    );
    await input.trigger("keydown", { key: "Escape" });
    expect(wrapper.find('[data-testid="tree-paper-rename-input-7"]').exists()).toBe(false);
    expect(wrapper.find(".paper-year").exists()).toBe(true);

    await row.trigger("keydown", { key: "F2" });
    expect(wrapper.find('[data-testid="tree-paper-rename-input-7"]').exists()).toBe(true);
    await wrapper.find('[data-testid="tree-paper-rename-input-7"]').trigger("keydown", {
      key: "Escape",
    });

    await row.trigger("contextmenu", { clientX: 90, clientY: 60 });
    expect(wrapper.find('[data-testid="tree-paper-menu-7"]').exists()).toBe(true);
    await wrapper.find('[data-testid="tree-paper-menu-7-rename"]').trigger("click");
    expect(wrapper.find('[data-testid="tree-paper-rename-input-7"]').exists()).toBe(true);
  });

  it("带扩展名的标题只选主名：paper.v2.pdf 选中 paper.v2", async () => {
    const wrapper = mount(TreePaperRow, {
      props: { paper: paper({ title: "paper.v2.pdf" }) },
      attachTo: document.body,
    });
    await wrapper.find('[data-testid="tree-paper-7"]').trigger("dblclick");
    const input = wrapper.find('[data-testid="tree-paper-rename-input-7"]')
      .element as HTMLInputElement;
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("paper.v2".length);
  });

  it("Enter / Tab / 失焦提交；Esc 还原；单击仍然是打开文献", async () => {
    const wrapper = mount(TreePaperRow, { props: { paper: paper() }, attachTo: document.body });
    const row = wrapper.find('[data-testid="tree-paper-7"]');
    await row.trigger("click");
    expect(wrapper.emitted("open-paper")?.[0]).toEqual([paper()]);

    await row.trigger("dblclick");
    await wrapper.find('[data-testid="tree-paper-rename-input-7"]').setValue("新标题");
    await wrapper
      .find('[data-testid="tree-paper-rename-input-7"]')
      .trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("rename")?.[0]).toEqual(["新标题"]);
    expect(wrapper.emitted("open-paper")).toHaveLength(1);

    await row.trigger("dblclick");
    const input2 = wrapper.find('[data-testid="tree-paper-rename-input-7"]');
    await input2.setValue("按 Esc 还原");
    await input2.trigger("keydown", { key: "Escape" });
    expect(wrapper.emitted("rename")).toHaveLength(1);

    await row.trigger("dblclick");
    const input3 = wrapper.find('[data-testid="tree-paper-rename-input-7"]');
    await input3.setValue("Tab 提交");
    await input3.trigger("keydown", { key: "Tab" });
    expect(wrapper.emitted("rename")?.[1]).toEqual(["Tab 提交"]);

    await row.trigger("dblclick");
    const input4 = wrapper.find('[data-testid="tree-paper-rename-input-7"]');
    await input4.setValue("失焦提交");
    await input4.trigger("blur");
    expect(wrapper.emitted("rename")?.[2]).toEqual(["失焦提交"]);
  });

  it("空名 / 同名 / 非法字符：toast + 还原；回车留着改，失焦关掉", async () => {
    const validate = (title: string) =>
      title === ""
        ? "标题不能为空"
        : title === "BERT"
          ? "同一目录下已有同名文献"
          : title.includes("\u0001")
            ? "标题不能包含控制字符"
            : "";
    const wrapper = mount(TreePaperRow, {
      props: { paper: paper(), validateRename: validate },
      attachTo: document.body,
    });
    const row = wrapper.find('[data-testid="tree-paper-7"]');
    await row.trigger("dblclick");
    const input = wrapper.find('[data-testid="tree-paper-rename-input-7"]');
    await input.setValue("   ");
    await input.trigger("keydown", { key: "Enter" });
    expect(input.attributes("aria-invalid")).toBe("true");
    expect((input.element as HTMLInputElement).value).toBe("Attention Is All You Need");
    expect(toasts.items.map((item) => item.message)).toContain("标题不能为空");
    expect(wrapper.emitted("rename")).toBeUndefined();

    await input.setValue("BERT");
    await input.trigger("keydown", { key: "Enter" });
    expect(toasts.items.map((item) => item.message)).toContain("同一目录下已有同名文献");

    await input.setValue("a\u0001b");
    await input.trigger("keydown", { key: "Enter" });
    expect(toasts.items.map((item) => item.message)).toContain("标题不能包含控制字符");

    await input.trigger("blur");
    expect(wrapper.find('[data-testid="tree-paper-rename-input-7"]').exists()).toBe(false);
    expect(wrapper.emitted("rename")).toBeUndefined();
  });

  it("中文输入法：composition 期间的 Enter 不提交，compositionend 之后的 Enter 才提交", async () => {
    const wrapper = mount(TreePaperRow, { props: { paper: paper() }, attachTo: document.body });
    await wrapper.find('[data-testid="tree-paper-7"]').trigger("dblclick");
    const input = wrapper.find('[data-testid="tree-paper-rename-input-7"]');
    await input.setValue("中文标题");
    await input.trigger("keydown", { key: "Enter", isComposing: true });
    await input.trigger("keydown", { key: "Enter", keyCode: 229 });
    expect(wrapper.emitted("rename")).toBeUndefined();
    await input.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("rename")?.[0]).toEqual(["中文标题"]);
  });
});
