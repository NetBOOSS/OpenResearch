import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import AiPanel from "../AiPanel.vue";
import ProviderSettingsDialog from "../../settings/ProviderSettingsDialog.vue";
import type { ModelProvider } from "../../../api/providers";

const mocks = vi.hoisted(() => ({
  listModelProviders: vi.fn(),
  saveModelProvider: vi.fn(),
  setActiveModelProvider: vi.fn(),
  deleteModelProvider: vi.fn(),
  defaultProviderBaseUrl: vi.fn(),
}));

vi.mock("../../../api/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/providers")>();
  return { ...actual, ...mocks };
});

function provider(id: number, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: `配置${id}`,
    providerType: "deepseek",
    baseUrl: "https://api.deepseek.com",
    apiKeyMasked: "sk-t****wxyz",
    model: "deepseek-chat",
    isActive: false,
    ...overrides,
  };
}

async function mountPanel() {
  const wrapper = mount(AiPanel, { props: { open: true } });
  await flushPromises();
  return wrapper;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.defaultProviderBaseUrl.mockResolvedValue("https://api.deepseek.com");
});

describe("AiPanel 模型状态与设置入口", () => {
  it("没有启用任何配置时提示去配置，点击打开设置对话框", async () => {
    mocks.listModelProviders.mockResolvedValue([provider(1)]);
    const wrapper = await mountPanel();

    const status = wrapper.find('[data-testid="active-provider"]');
    expect(status.text()).toContain("尚未配置模型服务");
    expect(wrapper.find('[data-testid="provider-settings-dialog"]').exists()).toBe(false);

    await wrapper.find('[data-testid="provider-settings-open-empty"]').trigger("click");
    expect(wrapper.find('[data-testid="provider-settings-dialog"]').exists()).toBe(true);
  });

  it("显示使用中的配置名与模型，不显示未启用的配置", async () => {
    mocks.listModelProviders.mockResolvedValue([
      provider(1, { name: "闲置的那份", model: "old-model" }),
      provider(2, { name: "DeepSeek 主力", model: "deepseek-chat", isActive: true }),
    ]);
    const wrapper = await mountPanel();

    expect(wrapper.find('[data-testid="active-provider-name"]').text()).toBe("DeepSeek 主力");
    expect(wrapper.find('[data-testid="active-provider-model"]').text()).toBe("deepseek-chat");
    expect(wrapper.find('[data-testid="active-provider"]').text()).not.toContain("闲置的那份");
    // 状态区不展示 Key（连打码串也不需要）。
    expect(wrapper.find('[data-testid="active-provider"]').text()).not.toContain("sk-t");
  });

  it("读取失败（没有 Tauri IPC 的环境）时按未配置处理，不抛错", async () => {
    mocks.listModelProviders.mockRejectedValue(
      new Error("window.__TAURI_INTERNALS__ is undefined"),
    );
    const wrapper = await mountPanel();
    expect(wrapper.find('[data-testid="active-provider"]').text()).toContain("尚未配置");
  });

  it("点齿轮打开设置对话框，点关闭收回", async () => {
    mocks.listModelProviders.mockResolvedValue([]);
    const wrapper = await mountPanel();

    await wrapper.find('[data-testid="provider-settings-open"]').trigger("click");
    expect(wrapper.find('[data-testid="provider-settings-dialog"]').exists()).toBe(true);

    await wrapper.find('[data-testid="provider-settings-close"]').trigger("click");
    expect(wrapper.find('[data-testid="provider-settings-dialog"]').exists()).toBe(false);
  });

  it("设置变更后重新读取使用中的配置", async () => {
    mocks.listModelProviders.mockResolvedValue([provider(1)]);
    const wrapper = await mountPanel();
    expect(wrapper.find('[data-testid="active-provider"]').text()).toContain("尚未配置");

    mocks.listModelProviders.mockResolvedValue([
      provider(1, { name: "DeepSeek 主力", isActive: true }),
    ]);
    wrapper.findComponent(ProviderSettingsDialog).vm.$emit("changed");
    await flushPromises();

    expect(wrapper.find('[data-testid="active-provider-name"]').text()).toBe("DeepSeek 主力");
  });
});
