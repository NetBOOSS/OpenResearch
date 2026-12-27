import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import type { ChatSession } from "../../../api/chat";
import { ICONS } from "../../common/icons";

const mocks = vi.hoisted(() => ({
  listChatSessions: vi.fn(),
  createChatSession: vi.fn(),
  renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(),
  listChatMessages: vi.fn(),
  setChatSessionPermission: vi.fn(),
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}));

vi.mock("../../../api/chat", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/chat")>();
  return { ...actual, ...mocks };
});

vi.mock("../../../api/settings", () => ({
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
}));

enableAutoUnmount(afterEach);

/** store 与 permissionLevels 都是模块级单例：每个用例前取一份干净的实例。 */
async function fresh() {
  vi.resetModules();
  const store = await import("../../../ai/store");
  const levels = await import("../../../ai/permissionLevels");
  const { default: PermissionBanner } = await import("../PermissionBanner.vue");
  return { store, levels, PermissionBanner };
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

/** sessions 为空 = 还没有会话（下一条消息发出去才建）。 */
async function mountBanner(sessions: ChatSession[] = [session(1)]) {
  const { store, levels, PermissionBanner } = await fresh();
  mocks.listChatSessions.mockResolvedValue(sessions);
  await store.openConversation(null);
  const wrapper = mount(PermissionBanner);
  await flushPromises();
  return { wrapper, store, levels };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listChatMessages.mockResolvedValue([]);
  mocks.setChatSessionPermission.mockResolvedValue(undefined);
  mocks.setSetting.mockResolvedValue(undefined);
});

describe("PermissionBanner：自动通过档的常驻提示条（三期 R5-A/A4，owner 验收意见 18）", () => {
  it("请求批准 / 接受编辑：没有提示条", async () => {
    // 有会话、没单独选过：请求批准。
    const { wrapper, store, levels } = await mountBanner();
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);

    const current = store.chat.session;
    if (current === null) {
      throw new Error("用例前提：openConversation 之后正在看会话 1");
    }
    current.permission = "accept_edits";
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);

    levels.permissionDefault.level = "accept_edits";
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);
  });

  it("替我批准：一直挂着，写明存笔记与入库不再确认、联网检索仍会问；图标是这一档的", async () => {
    const { wrapper } = await mountBanner([session(1, { permission: "approve_for_me" })]);
    const banner = wrapper.find('[data-testid="permission-banner"]');
    expect(banner.exists()).toBe(true);
    expect(wrapper.find('[data-testid="permission-banner-text"]').text()).toBe(
      "本会话是「替我批准」档：存笔记、入库不再逐次确认；联网检索仍会问你。",
    );
    expect(banner.find("svg.od-icon").html()).toContain(ICONS["shield-check"].slice(0, 24));
    expect(wrapper.find('[data-testid="permission-revoke"]').attributes("title")).toContain(
      "这个会话退回「请求批准」",
    );
  });

  it("完全访问：连联网检索也不问了", async () => {
    const { wrapper } = await mountBanner([session(1, { permission: "full_access" })]);
    expect(wrapper.find('[data-testid="permission-banner-text"]').text()).toBe(
      "本会话是「完全访问」档：存笔记、入库、联网检索都不再逐次确认。",
    );
    expect(wrapper.find("svg.od-icon").html()).toContain(ICONS["shield-alert"].slice(0, 24));
  });

  it("点「收回」：这个会话退回「请求批准」，提示条消失；之后设置里的默认档再宽也不回来", async () => {
    const { wrapper, store, levels } = await mountBanner([
      session(1, { permission: "full_access" }),
    ]);
    await wrapper.find('[data-testid="permission-revoke"]').trigger("click");
    await flushPromises();

    expect(mocks.setChatSessionPermission).toHaveBeenCalledTimes(1);
    expect(mocks.setChatSessionPermission).toHaveBeenCalledWith(1, "ask");
    expect(mocks.setSetting).not.toHaveBeenCalled();
    expect(store.chat.session?.permission).toBe("ask");
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);

    // 收回是记在会话上的显式档：默认档换成自动通过档，这个会话也不跟着宽回去。
    levels.permissionDefault.level = "approve_for_me";
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);
  });

  it("会话没单独选过、设置里的默认档是替我批准：也挂一条；收回只记到这个会话上", async () => {
    const { wrapper, store, levels } = await mountBanner();
    levels.permissionDefault.level = "approve_for_me";
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-banner-text"]').text()).toBe(
      "本会话是「替我批准」档：存笔记、入库不再逐次确认；联网检索仍会问你。",
    );

    await wrapper.find('[data-testid="permission-revoke"]').trigger("click");
    await flushPromises();
    expect(mocks.setChatSessionPermission).toHaveBeenCalledWith(1, "ask");
    expect(mocks.setSetting).not.toHaveBeenCalled();
    expect(store.chat.session?.permission).toBe("ask");
    expect(levels.permissionDefault.level).toBe("approve_for_me");
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);
  });

  it("还没有会话、默认档是替我批准：提醒新会话会按这一档；「收回」改的是设置里的默认档", async () => {
    const { wrapper, levels } = await mountBanner([]);
    levels.permissionDefault.level = "approve_for_me";
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-banner-text"]').text()).toBe(
      "新会话会按「替我批准」档：存笔记、入库不再逐次确认；联网检索仍会问你。（设置里的默认档）",
    );

    const revoke = wrapper.find('[data-testid="permission-revoke"]');
    expect(revoke.attributes("title")).toContain("设置里的新会话权限改回「请求批准」");
    await revoke.trigger("click");
    await flushPromises();

    expect(mocks.setSetting).toHaveBeenCalledWith("agent_permission", "ask");
    expect(mocks.setChatSessionPermission).not.toHaveBeenCalled();
    expect(levels.permissionDefault.level).toBe("ask");
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);
  });

  it("切到另一个会话：提示条跟着那个会话的档走", async () => {
    const { wrapper, store } = await mountBanner([
      session(1, { permission: "approve_for_me" }),
      session(2),
    ]);
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(true);

    await store.selectSession(2);
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(false);

    await store.selectSession(1);
    await flushPromises();
    expect(wrapper.find('[data-testid="permission-banner"]').exists()).toBe(true);
  });
});
