import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import ExternalAgentSettings from "../ExternalAgentSettings.vue";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

beforeEach(() => {
  vi.clearAllMocks();
});

describe("ExternalAgentSettings（二期 E7）", () => {
  it("收起时一行状态；展开后显示带真实路径的注册命令", async () => {
    mocks.invoke.mockResolvedValue({
      running: true,
      sidecarPath: "/Applications/paper_reader.app/Contents/MacOS/pi-agent",
      runtimePath: "/Users/me/Library/Application Support/com.paperreader.app/bridge.runtime",
    });
    const wrapper = mount(ExternalAgentSettings);
    await flushPromises();

    expect(wrapper.find('[data-testid="external-agent-body"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="external-agent-summary"]').text()).toContain(
      "应用运行中，可以注册",
    );

    await wrapper.find('[data-testid="external-agent-toggle"]').trigger("click");
    const command = wrapper.find('[data-testid="external-agent-command"]').text();
    expect(command).toContain("--mcp-serve");
    expect(command).toContain("--caller");
    expect(command).toContain("pi-agent");
    expect(command).toContain("bridge.runtime");
  });

  it("应用没在运行时如实说，命令位置给出提示", async () => {
    mocks.invoke.mockResolvedValue({
      running: false,
      sidecarPath: "/x/pi-agent",
      runtimePath: "",
    });
    const wrapper = mount(ExternalAgentSettings);
    await flushPromises();
    await wrapper.find('[data-testid="external-agent-toggle"]').trigger("click");

    expect(wrapper.find('[data-testid="external-agent-summary"]').text()).toContain("应用没在运行");
    expect(wrapper.find('[data-testid="external-agent-command"]').text()).toContain(
      "先打开文献阅读器",
    );
  });
});
