import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import ClaudeCliSettings from "../ClaudeCliSettings.vue";
import type { AgentBackendStatus, ClaudeCliStatus } from "../../../api/agent";

enableAutoUnmount(afterEach);

const mocks = vi.hoisted(() => ({
  agentBackendStatus: vi.fn(),
  claudeCliRedetect: vi.fn(),
  getClaudeCliPath: vi.fn(),
  setClaudeCliPath: vi.fn(),
}));

vi.mock("../../../api/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/agent")>();
  return { ...actual, ...mocks };
});

const cli = (overrides: Partial<ClaudeCliStatus> = {}): ClaudeCliStatus => ({
  state: "stopped",
  path: "/Users/u/.local/bin/claude",
  source: "fixed",
  version: "2.1.351 (Claude Code)",
  pid: null,
  detail: null,
  ...overrides,
});

const statusWith = (claude: ClaudeCliStatus): AgentBackendStatus => ({
  state: "ready",
  failures: 0,
  pid: null,
  logPath: "",
  claude,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getClaudeCliPath.mockResolvedValue("");
  mocks.setClaudeCliPath.mockResolvedValue(undefined);
  mocks.claudeCliRedetect.mockResolvedValue(cli());
  mocks.agentBackendStatus.mockResolvedValue(statusWith(cli()));
});

afterEach(() => {
  document.body.innerHTML = "";
});

async function mountSection() {
  const wrapper = mount(ClaudeCliSettings, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

/** 展开这一节。 */
async function expand(wrapper: Awaited<ReturnType<typeof mountSection>>) {
  await wrapper.find('[data-testid="claude-cli-toggle"]').trigger("click");
  await flushPromises();
}

const inputValue = (wrapper: Awaited<ReturnType<typeof mountSection>>) =>
  (wrapper.find('[data-testid="claude-cli-input"]').element as HTMLInputElement).value;

describe("ClaudeCliSettings（二期 C5）", () => {
  it("收起时只有一行：状态、生效路径、版本；点开才看到来路和表单", async () => {
    const wrapper = await mountSection();
    expect(wrapper.find('[data-testid="claude-cli-summary"]').text()).toBe(
      "已找到 · /Users/u/.local/bin/claude · 2.1.351 (Claude Code)",
    );
    expect(wrapper.find('[data-testid="claude-cli-form"]').exists()).toBe(false);

    await expand(wrapper);
    expect(wrapper.find('[data-testid="claude-cli-state"]').text()).toBe("已找到");
    expect(wrapper.find('[data-testid="claude-cli-source"]').text()).toBe("固定目录");
    expect(wrapper.find('[data-testid="claude-cli-path"]').text()).toBe(
      "/Users/u/.local/bin/claude",
    );
    expect(wrapper.find('[data-testid="claude-cli-version"]').text()).toBe("2.1.351 (Claude Code)");
    // 路径没改：保存是灰的。
    expect(wrapper.find('[data-testid="claude-cli-save"]').attributes("disabled")).toBeDefined();
  });

  it("没检测到：那一行标红；点开能看到原因。填了路径保存后，来路变成「设置页手填」", async () => {
    mocks.agentBackendStatus.mockResolvedValue(
      statusWith(
        cli({
          state: "missing",
          path: "",
          source: "",
          version: null,
          detail: "没找到 claude 命令。",
        }),
      ),
    );
    const wrapper = await mountSection();
    const summary = wrapper.find('[data-testid="claude-cli-summary"]');
    expect(summary.text()).toBe("未检测到");
    expect(summary.attributes("data-state")).toBe("missing");

    await expand(wrapper);
    expect(wrapper.find('[data-testid="claude-cli-detail"]').text()).toBe("没找到 claude 命令。");
    expect(wrapper.find('[data-testid="claude-cli-path"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="claude-cli-pin"]').attributes("disabled")).toBeDefined();

    mocks.agentBackendStatus.mockResolvedValue(statusWith(cli({ source: "setting" })));
    await wrapper.find('[data-testid="claude-cli-input"]').setValue("  /opt/claude ");
    expect(wrapper.find('[data-testid="claude-cli-save"]').attributes("disabled")).toBeUndefined();
    await wrapper.find('[data-testid="claude-cli-form"]').trigger("submit");
    await flushPromises();

    expect(mocks.setClaudeCliPath).toHaveBeenCalledWith("/opt/claude");
    expect(inputValue(wrapper)).toBe("/opt/claude");
    expect(wrapper.find('[data-testid="claude-cli-source"]').text()).toBe("设置页手填");
    // 保存后没有未保存的改动。
    expect(wrapper.find('[data-testid="claude-cli-save"]').attributes("disabled")).toBeDefined();
  });

  it("重新探测：调探测命令，显示回来的新状态；探测失败时给出原因", async () => {
    const wrapper = await mountSection();
    await expand(wrapper);

    mocks.claudeCliRedetect.mockResolvedValue(cli({ state: "ready", pid: 77, source: "shell" }));
    await wrapper.find('[data-testid="claude-cli-redetect"]').trigger("click");
    await flushPromises();
    expect(mocks.claudeCliRedetect).toHaveBeenCalledTimes(1);
    expect(wrapper.find('[data-testid="claude-cli-state"]').text()).toBe("常驻进程就绪");
    expect(wrapper.find('[data-testid="claude-cli-source"]').text()).toBe("登录 shell 探测");
    expect(wrapper.find('[data-testid="claude-cli-error"]').exists()).toBe(false);

    mocks.claudeCliRedetect.mockRejectedValue("数据库正忙");
    await wrapper.find('[data-testid="claude-cli-redetect"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="claude-cli-error"]').text()).toBe("探测失败：数据库正忙");
  });

  it("手填过的路径打开时就在输入框里；「填入当前路径」把生效的路径放进去", async () => {
    mocks.getClaudeCliPath.mockResolvedValue("/saved/claude");
    const wrapper = await mountSection();
    await expand(wrapper);
    expect(inputValue(wrapper)).toBe("/saved/claude");

    await wrapper.find('[data-testid="claude-cli-pin"]').trigger("click");
    expect(inputValue(wrapper)).toBe("/Users/u/.local/bin/claude");
    expect(wrapper.find('[data-testid="claude-cli-save"]').attributes("disabled")).toBeUndefined();
  });

  it("保存失败时给出原因，输入框里留着要保存的路径", async () => {
    mocks.setClaudeCliPath.mockRejectedValue("数据库正忙");
    const wrapper = await mountSection();
    await expand(wrapper);
    await wrapper.find('[data-testid="claude-cli-input"]').setValue("/opt/claude");
    await wrapper.find('[data-testid="claude-cli-form"]').trigger("submit");
    await flushPromises();

    expect(wrapper.find('[data-testid="claude-cli-error"]').text()).toBe("保存失败：数据库正忙");
    expect(inputValue(wrapper)).toBe("/opt/claude");
  });

  it("读不到设置（不在应用里跑）时点开能看到原因，不抛错", async () => {
    mocks.getClaudeCliPath.mockRejectedValue(new Error("window.__TAURI_INTERNALS__ is undefined"));
    const wrapper = await mountSection();
    expect(wrapper.find('[data-testid="claude-cli-summary"]').text()).toBe("还没读到状态");
    await expand(wrapper);
    expect(wrapper.find('[data-testid="claude-cli-error"]').text()).toContain(
      "读取 Claude CLI 设置失败",
    );
  });
});
