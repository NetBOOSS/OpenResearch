import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { toRaw } from "vue";
import type { ChatSession, PermissionLevel } from "../../../api/chat";
import { ICONS } from "../../common/icons";

const mocks = vi.hoisted(() => ({
  listChatSessions: vi.fn(),
  createChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  setChatSessionPermission: vi.fn(),
}));

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

enableAutoUnmount(afterEach);

/** store 与 permissionLevels 都是模块级单例：每个用例前取一份干净的实例。 */
async function fresh() {
  vi.resetModules();
  const store = await import("../../../ai/store");
  const levels = await import("../../../ai/permissionLevels");
  const { default: PermissionMenu } = await import("../PermissionMenu.vue");
  return { store, levels, PermissionMenu };
}

const session = (id: number, overrides: Partial<ChatSession> = {}): ChatSession => ({
  id,
  paperId: null,
  kind: "workspace",
  title: `会话${id}`,
  backend: "auto",
  agentSessionId: "",
  scope: "software",
  collectionId: null,
  createdAt: "2026-12-28 10:00:00",
  updatedAt: "2026-12-28 10:00:00",
  ...overrides,
});

/**
 * 挂一个权限菜单。sessions 是这个上下文的会话列表（空 = 还没有会话），
 * 列表第一个是正在看的。
 */
async function mountMenu(sessions: ChatSession[] = [session(1)]) {
  const { store, levels, PermissionMenu } = await fresh();
  mocks.listChatSessions.mockResolvedValue(sessions);
  await store.openConversation(null);
  const wrapper = mount(PermissionMenu, { attachTo: document.body });
  await flushPromises();
  return { wrapper, store, levels };
}

const LEVELS: PermissionLevel[] = ["ask", "accept_edits", "approve_for_me", "full_access"];
const LABELS = ["请求批准", "接受编辑", "替我批准", "完全访问"];

function options(wrapper: VueWrapper) {
  return wrapper.findAll('[data-testid^="permission-option-"]');
}

function currentLabel(wrapper: VueWrapper): string {
  return wrapper.find('[data-testid="permission-current"]').text();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.setChatSessionPermission.mockResolvedValue(undefined);
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("PermissionMenu：会话权限菜单（三期 R5-A/A4，owner 验收意见 18）", () => {
  it("还没有会话：按钮灰着、显示默认档的名字，悬停说明现在按的是默认档；点不开", async () => {
    const { wrapper } = await mountMenu([]);
    const toggle = wrapper.find('[data-testid="permission-menu-toggle"]');
    expect(toggle.attributes("disabled")).toBeDefined();
    expect(currentLabel(wrapper)).toBe("请求批准");
    expect(toggle.attributes("title")).toContain("现在按设置里的默认档「请求批准」");
    await toggle.trigger("click");
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(false);
    expect(mocks.setChatSessionPermission).not.toHaveBeenCalled();
  });

  it("点开是四项，次序与图标照 owner 的图；没单独选过时选中的是默认档，那一行带「默认」标", async () => {
    const { wrapper, levels } = await mountMenu();
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(false);
    expect(currentLabel(wrapper)).toBe("请求批准");

    await wrapper.find('[data-testid="permission-menu-toggle"]').trigger("click");
    const rows = options(wrapper);
    expect(rows.map((row) => row.attributes("data-testid"))).toStrictEqual(
      LEVELS.map((level) => `permission-option-${level}`),
    );
    expect(rows.map((row) => row.find(".permission-name").text())).toStrictEqual(LABELS);
    // 每行左起：圆点、图标、名字；图标就是 permissionLevels 里登记的那一个。
    for (const [index, level] of LEVELS.entries()) {
      expect(rows[index]?.find(".permission-dot").exists()).toBe(true);
      expect(rows[index]?.find("svg.od-icon").html()).toContain(
        ICONS[levels.PERMISSION_LEVEL_INFO[level].icon].slice(0, 24),
      );
    }
    expect(rows[0]?.classes()).toContain("selected");
    expect(rows[0]?.attributes("aria-checked")).toBe("true");
    expect(rows[1]?.attributes("aria-checked")).toBe("false");
    expect(wrapper.findAll('[data-testid="permission-default-tag"]')).toHaveLength(1);
    expect(rows[0]?.find('[data-testid="permission-default-tag"]').exists()).toBe(true);
    expect(wrapper.find('[data-testid="permission-caption"]').text()).toBe(
      "存笔记、入库、联网检索，每一步都先问你。",
    );
  });

  it("选「接受编辑」：记到这个会话上，按钮换成这一档，菜单收起", async () => {
    const { wrapper, store } = await mountMenu();
    await wrapper.find('[data-testid="permission-menu-toggle"]').trigger("click");
    await wrapper.find('[data-testid="permission-option-accept_edits"]').trigger("click");
    await flushPromises();

    expect(mocks.setChatSessionPermission).toHaveBeenCalledExactlyOnceWith(1, "accept_edits");
    expect(store.chat.session?.permission).toBe("accept_edits");
    expect(store.chat.sessions[0]?.permission).toBe("accept_edits");
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(false);
    expect(currentLabel(wrapper)).toBe("接受编辑");

    // 再点开：选中的换成了接受编辑，「默认」标还在请求批准那一行，底部写这一档的规矩。
    await wrapper.find('[data-testid="permission-menu-toggle"]').trigger("click");
    expect(
      wrapper.find('[data-testid="permission-option-accept_edits"]').attributes("aria-checked"),
    ).toBe("true");
    expect(
      wrapper.find('[data-testid="permission-option-ask"] .permission-default-tag').exists(),
    ).toBe(true);
    expect(wrapper.find('[data-testid="permission-caption"]').text()).toBe(
      "存笔记不用确认；入库和联网检索仍先问你。",
    );
  });

  it("选回默认档：记成「跟默认档」（接口收到 null），设置以后再改它跟着变", async () => {
    const { wrapper, store, levels } = await mountMenu([session(1, { permission: "full_access" })]);
    expect(currentLabel(wrapper)).toBe("完全访问");

    await wrapper.find('[data-testid="permission-menu-toggle"]').trigger("click");
    await wrapper.find('[data-testid="permission-option-ask"]').trigger("click");
    await flushPromises();

    expect(mocks.setChatSessionPermission).toHaveBeenCalledExactlyOnceWith(1, null);
    expect(store.chat.session?.permission).toBeNull();
    expect(store.chat.sessions[0]?.permission).toBeNull();
    expect(currentLabel(wrapper)).toBe("请求批准");

    levels.permissionDefault.level = "accept_edits";
    await flushPromises();
    expect(currentLabel(wrapper)).toBe("接受编辑");
  });

  it("设置里的默认档换了：没单独选过的会话按钮与「默认」标跟着挪；单独选过的不动", async () => {
    const { wrapper, levels } = await mountMenu([
      session(1),
      session(2, { permission: "accept_edits" }),
    ]);
    expect(currentLabel(wrapper)).toBe("请求批准");

    levels.permissionDefault.level = "approve_for_me";
    await flushPromises();
    expect(currentLabel(wrapper)).toBe("替我批准");
    expect(
      wrapper.find('[data-testid="permission-menu-toggle"]').attributes("title"),
    ).not.toContain("默认档");

    await wrapper.find('[data-testid="permission-menu-toggle"]').trigger("click");
    const rows = options(wrapper);
    expect(rows[2]?.find('[data-testid="permission-default-tag"]').exists()).toBe(true);
    expect(rows[2]?.attributes("aria-checked")).toBe("true");
    expect(wrapper.findAll('[data-testid="permission-default-tag"]')).toHaveLength(1);
    expect(mocks.setChatSessionPermission).not.toHaveBeenCalled();
  });

  it("点菜单外面收起；Esc 收起并把焦点还给按钮", async () => {
    const { wrapper } = await mountMenu();
    const toggle = wrapper.find('[data-testid="permission-menu-toggle"]');
    await toggle.trigger("click");
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(true);
    expect(toggle.attributes("aria-expanded")).toBe("true");

    // 点在菜单里面：不收。
    wrapper
      .find('[data-testid="permission-caption"]')
      .element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(true);

    // 点在按钮上也不算「外面」：交给按钮自己的点击去切换。
    toggle.element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(true);

    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(false);

    (toggle.element as HTMLButtonElement).focus();
    await toggle.trigger("click");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-menu"]').exists()).toBe(false);
    expect(document.activeElement).toBe(toggle.element);
    expect(toggle.attributes("aria-expanded")).toBe("false");
  });

  it("写库失败：给出原因，按钮还显示原来的档", async () => {
    mocks.setChatSessionPermission.mockRejectedValue("数据库正忙");
    const { wrapper, store } = await mountMenu();
    await wrapper.find('[data-testid="permission-menu-toggle"]').trigger("click");
    await wrapper.find('[data-testid="permission-option-full_access"]').trigger("click");
    await flushPromises();

    expect(store.chat.error).toBe("修改权限档失败：数据库正忙");
    expect(store.chat.session?.permission).toBeUndefined();
    expect(currentLabel(wrapper)).toBe("请求批准");
  });

  it("命令那头与这里共用会话对象、库写完字段已经变了（浏览器里的假后端就是这样）：按钮照样换", async () => {
    const { wrapper, store } = await mountMenu([session(1), session(2)]);
    // 不经响应式代理、直接在原始对象上改：之后 store 再往同一个字段写同一个值，靠「值变了」
    // 触发重画是触发不了的（R5-A/A4 在溢出护栏里踩到）——必须换成新对象。
    const raw = store.chat.sessions.map((item) => toRaw(item));
    mocks.setChatSessionPermission.mockImplementation(
      async (id: number, level: PermissionLevel | null) => {
        raw.find((item) => item.id === id)!.permission = level ?? null;
      },
    );

    await wrapper.find('[data-testid="permission-menu-toggle"]').trigger("click");
    await wrapper.find('[data-testid="permission-option-accept_edits"]').trigger("click");
    await flushPromises();

    expect(currentLabel(wrapper)).toBe("接受编辑");
    expect(store.chat.session?.permission).toBe("accept_edits");
    expect(store.chat.sessions[0]?.permission).toBe("accept_edits");
    expect(store.chat.sessions[1]?.permission).toBeUndefined();
  });
});
