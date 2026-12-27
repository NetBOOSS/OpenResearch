import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import PermissionDefaultSettings from "../PermissionDefaultSettings.vue";
import { PERMISSION_LEVELS, permissionDefault } from "../../../ai/permissionLevels";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
}));

vi.mock("../../../api/settings", () => ({
  getSetting: mocks.getSetting,
  setSetting: mocks.setSetting,
}));

const LABELS = ["请求批准", "接受编辑", "替我批准", "完全访问"];

function current(wrapper: ReturnType<typeof mount>) {
  return wrapper.find('[data-testid="permission-default-current"]').text();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSetting.mockResolvedValue(null);
  mocks.setSetting.mockResolvedValue(undefined);
  permissionDefault.level = "ask";
});

afterEach(() => {
  permissionDefault.level = "ask";
});

describe("PermissionDefaultSettings：设置页里的新会话权限（三期 R5-A/A4，owner 验收意见 18）", () => {
  it("四枚选项（次序与名字和对话里的权限菜单一样），当前档亮着；说明句写这一档的规矩", () => {
    const wrapper = mount(PermissionDefaultSettings);
    const options = wrapper.findAll('[data-testid^="permission-default-option-"]');
    expect(options.map((option) => option.attributes("data-testid"))).toStrictEqual(
      PERMISSION_LEVELS.map((level) => `permission-default-option-${level}`),
    );
    expect(options.map((option) => option.text())).toStrictEqual(LABELS);
    expect(options[0]?.classes()).toContain("is-active");
    expect(options[0]?.attributes("aria-checked")).toBe("true");
    expect(options[1]?.attributes("aria-checked")).toBe("false");
    expect(current(wrapper)).toBe("请求批准");
    expect(wrapper.find('[data-testid="permission-default-detail"]').text()).toContain(
      "存笔记、入库、联网检索，每一步都先问你。",
    );
    expect(wrapper.find('[role="radiogroup"]').attributes("aria-label")).toBe("新会话的权限");
  });

  it("点「替我批准」：默认档立刻换、库写 agent_permission = approve_for_me，说明句跟着换", async () => {
    const wrapper = mount(PermissionDefaultSettings);
    await wrapper.find('[data-testid="permission-default-option-approve_for_me"]').trigger("click");
    await flushPromises();

    expect(permissionDefault.level).toBe("approve_for_me");
    expect(mocks.setSetting).toHaveBeenCalledTimes(1);
    expect(mocks.setSetting).toHaveBeenCalledWith("agent_permission", "approve_for_me");
    expect(
      wrapper.find('[data-testid="permission-default-option-approve_for_me"]').classes(),
    ).toContain("is-active");
    expect(wrapper.find('[data-testid="permission-default-option-ask"]').classes()).not.toContain(
      "is-active",
    );
    expect(current(wrapper)).toBe("替我批准");
    expect(wrapper.find('[data-testid="permission-default-detail"]').text()).toContain(
      "存笔记、入库都不用确认；联网检索仍先问你。",
    );
  });

  it("别处改了默认档（右栏提示条上的「收回」）：这里的亮灯跟着换", async () => {
    permissionDefault.level = "full_access";
    const wrapper = mount(PermissionDefaultSettings);
    expect(current(wrapper)).toBe("完全访问");
    expect(
      wrapper.find('[data-testid="permission-default-option-full_access"]').classes(),
    ).toContain("is-active");

    permissionDefault.level = "ask";
    await flushPromises();
    expect(current(wrapper)).toBe("请求批准");
    expect(wrapper.find('[data-testid="permission-default-option-ask"]').classes()).toContain(
      "is-active",
    );
  });

  it("不在应用里跑（库写不进）：这一次照样能选，不抛错", async () => {
    mocks.setSetting.mockRejectedValue("没有 Tauri IPC");
    const wrapper = mount(PermissionDefaultSettings);
    await wrapper.find('[data-testid="permission-default-option-accept_edits"]').trigger("click");
    await flushPromises();
    expect(permissionDefault.level).toBe("accept_edits");
    expect(current(wrapper)).toBe("接受编辑");
  });
});
