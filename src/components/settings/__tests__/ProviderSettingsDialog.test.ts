import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import ProviderSettingsDialog from "../ProviderSettingsDialog.vue";
import {
  type ConnectionTestResult,
  type LlmErrorKind,
  type ModelProvider,
  type ProviderInput,
  maskKeyForDisplay,
} from "../../../api/providers";

/**
 * 后端的内存替身：只暴露打码串，完整 Key 留在「后端」。
 * 测试据此断言界面从头到尾没有出现过完整 Key。
 */
const backend = vi.hoisted(() => ({
  rows: [] as ModelProvider[],
  keys: {} as Record<number, string>,
  nextId: 1,
}));

const mocks = vi.hoisted(() => ({
  listModelProviders: vi.fn(),
  saveModelProvider: vi.fn(),
  setActiveModelProvider: vi.fn(),
  deleteModelProvider: vi.fn(),
  defaultProviderBaseUrl: vi.fn(),
  listRemoteModels: vi.fn(),
  testProviderConnection: vi.fn(),
}));

vi.mock("../../../api/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/providers")>();
  return { ...actual, ...mocks };
});

/** Claude CLI 一节（二期 C5）读写的几样；这里只给最小的一份。 */
const claudeMocks = vi.hoisted(() => ({
  agentBackendStatus: vi.fn(),
  claudeCliRedetect: vi.fn(),
  getClaudeCliPath: vi.fn(),
  setClaudeCliPath: vi.fn(),
}));

vi.mock("../../../api/agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/agent")>();
  return { ...actual, ...claudeMocks };
});

/** 仅存在于测试代码与「后端」里的完整 Key；界面任何时候都不该出现它。 */
const SECRET = "sk-test-SECRET-0000-wxyz";
const SECRET_MASKED = "sk-t****wxyz";

const DEFAULT_URLS: Record<string, string> = {
  deepseek: "https://api.deepseek.com",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  tokenplus: "https://api.tokenplus.cn/v1",
  ollama: "http://localhost:11434/v1",
  splash: "http://127.0.0.1:18000/v1",
  custom: "",
};

function row(id: number, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: `配置${id}`,
    providerType: "deepseek",
    baseUrl: "https://api.deepseek.com",
    apiKeyMasked: SECRET_MASKED,
    model: "deepseek-chat",
    contextWindow: null,
    maxOutputTokens: null,
    isActive: false,
    ...overrides,
  };
}

/** 往「后端」放一条配置；有 key 时记下完整值、对外只给打码串。 */
function seed(id: number, overrides: Partial<ModelProvider> = {}, key = SECRET): ModelProvider {
  const stored = row(id, { ...overrides, apiKeyMasked: key === "" ? "" : SECRET_MASKED });
  if (key !== "") {
    backend.keys[id] = key;
  }
  backend.rows.push(stored);
  return stored;
}

function installBackend() {
  mocks.defaultProviderBaseUrl.mockImplementation(async (type: string) => DEFAULT_URLS[type] ?? "");
  mocks.listModelProviders.mockImplementation(async () => backend.rows.map((r) => ({ ...r })));
  mocks.setActiveModelProvider.mockImplementation(async (id: number) => {
    if (!backend.rows.some((r) => r.id === id)) {
      throw new Error(`配置不存在：id=${id}`);
    }
    for (const r of backend.rows) {
      r.isActive = r.id === id;
    }
  });
  mocks.deleteModelProvider.mockImplementation(async (id: number) => {
    const target = backend.rows.find((r) => r.id === id);
    if (!target) {
      throw new Error(`配置不存在：id=${id}`);
    }
    if (target.isActive) {
      throw new Error("使用中的配置不可删除，请先切换到其他配置");
    }
    backend.rows = backend.rows.filter((r) => r.id !== id);
  });
  mocks.saveModelProvider.mockImplementation(async (id: number | null, input: ProviderInput) => {
    if (input.apiKey !== null && input.apiKey !== "" && input.apiKey.includes("bad")) {
      throw new Error("Key 格式不正确");
    }
    let target: ModelProvider;
    if (id === null) {
      target = row(backend.nextId++);
      backend.rows.push(target);
    } else {
      const found = backend.rows.find((r) => r.id === id);
      if (!found) {
        throw new Error(`配置不存在：id=${id}`);
      }
      target = found;
    }
    target.name = input.name;
    target.providerType = input.providerType;
    target.baseUrl = input.baseUrl;
    target.model = input.model;
    target.contextWindow = input.contextWindow;
    target.maxOutputTokens = input.maxOutputTokens;
    if (input.apiKey !== null) {
      backend.keys[target.id] = input.apiKey;
      target.apiKeyMasked = maskKeyForDisplay(input.apiKey);
    }
    return { ...target };
  });
}

async function openDialog() {
  const wrapper = mount(ProviderSettingsDialog, { props: { open: true } });
  await flushPromises();
  return wrapper;
}

function inputValue(wrapper: ReturnType<typeof mount>, selector: string): string {
  return (wrapper.find(selector).element as HTMLInputElement).value;
}

beforeEach(() => {
  claudeMocks.getClaudeCliPath.mockResolvedValue("");
  claudeMocks.setClaudeCliPath.mockResolvedValue(undefined);
  claudeMocks.agentBackendStatus.mockResolvedValue({
    state: "stopped",
    failures: 0,
    pid: null,
    logPath: "",
    claude: {
      state: "stopped",
      path: "/tools/claude",
      source: "fixed",
      version: "2.1.351 (Claude Code)",
      pid: null,
      detail: null,
    },
  });
  vi.clearAllMocks();
  backend.rows = [];
  backend.keys = {};
  backend.nextId = 1;
  installBackend();
  // 默认拉不到任何模型：预设切换时的自动拉取静默无事发生，不影响其它用例。
  mocks.listRemoteModels.mockResolvedValue([]);
});

const MODEL_PLACEHOLDER = "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M";
const okResult = (model: string, latencyMs = 123): ConnectionTestResult => ({
  ok: true,
  model,
  latencyMs,
  error: null,
});
const failedResult = (
  kind: LlmErrorKind,
  message: string,
  status: number | null = null,
): ConnectionTestResult => ({
  ok: false,
  model: null,
  latencyMs: 0,
  error: { kind, message, status },
});

/** 打开对话框并进入新建表单（默认选中 DeepSeek 预设）。 */
async function openCreateForm() {
  const wrapper = await openDialog();
  await wrapper.find('[data-testid="provider-new"]').trigger("click");
  await flushPromises();
  return wrapper;
}

describe("ProviderSettingsDialog 列表与打码", () => {
  it("打开时加载配置列表，Key 只显示打码串并标出使用中的配置", async () => {
    seed(1, { name: "DeepSeek 主力", isActive: true });
    seed(2, { name: "本地 Splash", providerType: "splash", model: "" }, "");

    const wrapper = await openDialog();
    const html = wrapper.html();

    const active = wrapper.find('[data-testid="provider-item-1"]');
    expect(active.text()).toContain("DeepSeek 主力");
    expect(active.text()).toContain("deepseek-chat");
    expect(active.text()).toContain(`Key：${SECRET_MASKED}`);
    expect(active.find('[data-testid="active-badge"]').exists()).toBe(true);

    const local = wrapper.find('[data-testid="provider-item-2"]');
    expect(local.text()).toContain("Splash");
    expect(local.text()).toContain("Key：未设置");
    expect(local.find('[data-testid="active-badge"]').exists()).toBe(false);

    expect(html).not.toContain(SECRET);
    expect(mocks.listModelProviders).toHaveBeenCalledTimes(1);
  });

  it("列表为空时显示提示", async () => {
    const wrapper = await openDialog();
    expect(wrapper.text()).toContain("还没有配置");
  });

  it("加载失败时显示错误而不是抛出", async () => {
    mocks.listModelProviders.mockRejectedValueOnce("db locked");
    const wrapper = await openDialog();
    expect(wrapper.find('[data-testid="provider-list-error"]').text()).toContain("加载配置失败");
  });
});

describe("ProviderSettingsDialog 新建", () => {
  it("默认选中 DeepSeek 并预填 BaseURL；切到 Splash 换默认值并说明两种端口", async () => {
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-new"]').trigger("click");
    await flushPromises();

    expect(inputValue(wrapper, '[data-testid="provider-name"]')).toBe("DeepSeek");
    expect(inputValue(wrapper, '[data-testid="provider-base-url"]')).toBe(DEFAULT_URLS.deepseek);

    await wrapper.find('[data-testid="preset-splash"]').trigger("click");
    await flushPromises();

    expect(inputValue(wrapper, '[data-testid="provider-base-url"]')).toBe(DEFAULT_URLS.splash);
    expect(inputValue(wrapper, '[data-testid="provider-name"]')).toBe("Splash");
    const hint = wrapper.find('[data-testid="preset-hint"]').text();
    expect(hint).toContain("18000");
    expect(hint).toContain("8000");
  });

  it("保存：提交表单、刷新列表，界面只出现打码后的 Key", async () => {
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-new"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="provider-api-key"]').setValue(SECRET);
    await wrapper.find('[data-testid="provider-model"]').setValue("deepseek-reasoner");

    // 输入时的预览也是打码的。
    expect(wrapper.find('[data-testid="provider-key-state"]').text()).toBe(
      `将保存：${SECRET_MASKED}`,
    );

    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();

    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(1);
    const [id, input] = mocks.saveModelProvider.mock.calls[0] as [number | null, ProviderInput];
    expect(id).toBeNull();
    expect(input).toEqual({
      name: "DeepSeek",
      providerType: "deepseek",
      baseUrl: DEFAULT_URLS.deepseek,
      apiKey: SECRET,
      model: "deepseek-reasoner",
      contextWindow: null,
      maxOutputTokens: null,
    });

    // 列表里有了新配置，Key 是打码串；完整 Key 不在任何 DOM 里。
    const item = wrapper.find('[data-testid="provider-item-1"]');
    expect(item.text()).toContain("deepseek-reasoner");
    expect(item.text()).toContain(SECRET_MASKED);
    expect(wrapper.html()).not.toContain(SECRET);
    // 保存后输入框被清空。
    expect(inputValue(wrapper, '[data-testid="provider-api-key"]')).toBe("");
  });

  it("第一份带模型名的配置保存后自动启用", async () => {
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-new"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="provider-model"]').setValue("deepseek-chat");
    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();

    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(1);
    expect(
      wrapper.find('[data-testid="provider-item-1"] [data-testid="active-badge"]').exists(),
    ).toBe(true);
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("模型名留空可以保存，但不会自动启用，启用按钮也不可用", async () => {
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-new"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();

    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(1);
    expect(mocks.setActiveModelProvider).not.toHaveBeenCalled();
    const item = wrapper.find('[data-testid="provider-item-1"]');
    expect(item.text()).toContain("未设置模型");
    expect(
      (wrapper.find('[data-testid="provider-activate-1"]').element as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("自定义预设不预填 BaseURL：校验名称与 URL 格式，不合法时禁用保存", async () => {
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-new"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="preset-custom"]').trigger("click");
    await flushPromises();

    expect(inputValue(wrapper, '[data-testid="provider-base-url"]')).toBe("");
    expect(wrapper.find('[data-testid="provider-base-url-error"]').text()).toContain("不能为空");

    await wrapper.find('[data-testid="provider-base-url"]').setValue("ftp://example.com/v1");
    expect(wrapper.find('[data-testid="provider-base-url-error"]').text()).toContain("http");

    const save = wrapper.find('[data-testid="provider-save"]');
    expect((save.element as HTMLButtonElement).disabled).toBe(true);
    await save.trigger("submit");
    expect(mocks.saveModelProvider).not.toHaveBeenCalled();

    await wrapper.find('[data-testid="provider-base-url"]').setValue("https://example.com/v1");
    await wrapper.find('[data-testid="provider-name"]').setValue("   ");
    expect(wrapper.find('[data-testid="provider-name-error"]').text()).toContain("不能为空");
    await wrapper.find('[data-testid="provider-name"]').setValue("我的中转");
    expect(
      (wrapper.find('[data-testid="provider-save"]').element as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("后端拒绝保存时显示原因并保留表单", async () => {
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-new"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="provider-api-key"]').setValue("sk-bad-key-value-0000");
    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();

    expect(wrapper.find('[data-testid="provider-form-error"]').text()).toContain("Key 格式不正确");
    expect(wrapper.find('[data-testid="provider-form"]').exists()).toBe(true);
    expect(wrapper.emitted("changed")).toBeUndefined();
  });
});

describe("ProviderSettingsDialog 编辑", () => {
  it("打开编辑：字段预填，Key 输入框为空并提示保持不变", async () => {
    seed(1, { name: "DeepSeek 主力", model: "deepseek-chat" });
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-edit-1"]').trigger("click");

    expect(inputValue(wrapper, '[data-testid="provider-name"]')).toBe("DeepSeek 主力");
    expect(inputValue(wrapper, '[data-testid="provider-model"]')).toBe("deepseek-chat");
    expect(inputValue(wrapper, '[data-testid="provider-api-key"]')).toBe("");
    expect(wrapper.find('[data-testid="provider-api-key"]').attributes("placeholder")).toBe(
      "留空保持不变",
    );
    expect(wrapper.find('[data-testid="provider-key-state"]').text()).toBe(
      `已保存：${SECRET_MASKED}`,
    );
    expect(wrapper.html()).not.toContain(SECRET);
  });

  it("Key 留空保存：apiKey 传 null，已保存的 Key 不变", async () => {
    seed(1);
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-edit-1"]').trigger("click");
    await wrapper.find('[data-testid="provider-model"]').setValue("deepseek-reasoner");
    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();

    const [id, input] = mocks.saveModelProvider.mock.calls[0] as [number, ProviderInput];
    expect(id).toBe(1);
    expect(input.apiKey).toBeNull();
    expect(input.model).toBe("deepseek-reasoner");
    expect(backend.keys[1]).toBe(SECRET);
  });

  it("输入新 Key 保存：提交新值；勾选清除：提交空串", async () => {
    seed(1);
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-edit-1"]').trigger("click");

    const replacement = "sk-test-REPLACEMENT-1111-abcd";
    await wrapper.find('[data-testid="provider-api-key"]').setValue(replacement);
    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();
    expect((mocks.saveModelProvider.mock.calls[0] as [number, ProviderInput])[1].apiKey).toBe(
      replacement,
    );
    expect(backend.keys[1]).toBe(replacement);

    await wrapper.find('[data-testid="provider-key-clear"]').trigger("click");
    expect(wrapper.find('[data-testid="provider-key-state"]').text()).toContain("清除");
    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();
    expect((mocks.saveModelProvider.mock.calls[1] as [number, ProviderInput])[1].apiKey).toBe("");
    expect(wrapper.find('[data-testid="provider-item-1"]').text()).toContain("Key：未设置");
  });
});

describe("ProviderSettingsDialog 启用切换", () => {
  it("点启用后该配置变为使用中，原来那份退出，并通知父组件", async () => {
    seed(1, { name: "A", isActive: true });
    seed(2, { name: "B" });
    const wrapper = await openDialog();

    await wrapper.find('[data-testid="provider-activate-2"]').trigger("click");
    await flushPromises();

    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(2);
    expect(
      wrapper.find('[data-testid="provider-item-2"] [data-testid="active-badge"]').exists(),
    ).toBe(true);
    expect(
      wrapper.find('[data-testid="provider-item-1"] [data-testid="active-badge"]').exists(),
    ).toBe(false);
    expect(wrapper.find('[data-testid="provider-activate-2"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="provider-activate-1"]').exists()).toBe(true);
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("启用失败时显示原因", async () => {
    seed(1);
    mocks.setActiveModelProvider.mockRejectedValueOnce("该配置还没有模型名");
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-activate-1"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-list-error"]').text()).toContain("模型名");
  });
});

describe("ProviderSettingsDialog 删除保护", () => {
  it("使用中的配置删除按钮不可用", async () => {
    seed(1, { isActive: true });
    const wrapper = await openDialog();
    const remove = wrapper.find('[data-testid="provider-delete-1"]');
    expect((remove.element as HTMLButtonElement).disabled).toBe(true);
    expect(remove.attributes("title")).toContain("使用中的配置不可删除");
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);
  });

  it("删除其他配置需要二次确认，确认后才调用后端", async () => {
    seed(1, { isActive: true });
    seed(2, { name: "待删除" });
    const wrapper = await openDialog();

    await wrapper.find('[data-testid="provider-delete-2"]').trigger("click");
    const confirm = wrapper.find('[data-testid="confirm-dialog"]');
    expect(confirm.exists()).toBe(true);
    expect(confirm.text()).toContain("待删除");
    expect(mocks.deleteModelProvider).not.toHaveBeenCalled();

    await wrapper.find('[data-testid="confirm-cancel"]').trigger("click");
    expect(mocks.deleteModelProvider).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="confirm-dialog"]').exists()).toBe(false);

    await wrapper.find('[data-testid="provider-delete-2"]').trigger("click");
    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();

    expect(mocks.deleteModelProvider).toHaveBeenCalledWith(2);
    expect(wrapper.find('[data-testid="provider-item-2"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="provider-item-1"]').exists()).toBe(true);
  });

  it("后端拒绝删除（竞态下配置变成使用中）时显示原因", async () => {
    seed(1);
    mocks.deleteModelProvider.mockRejectedValueOnce("使用中的配置不可删除，请先切换到其他配置");
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-delete-1"]').trigger("click");
    await wrapper.find('[data-testid="confirm-ok"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="provider-list-error"]').text()).toContain(
      "使用中的配置不可删除",
    );
    expect(wrapper.find('[data-testid="provider-item-1"]').exists()).toBe(true);
  });
});

describe("ProviderSettingsDialog 关闭", () => {
  it("关闭对话框会清掉尚未保存的 Key 输入", async () => {
    const wrapper = mount(ProviderSettingsDialog, { props: { open: true } });
    await flushPromises();
    await wrapper.find('[data-testid="provider-new"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="provider-api-key"]').setValue(SECRET);
    await wrapper.find('[data-testid="provider-name"]').setValue("没保存的名字");

    await wrapper.setProps({ open: false });
    expect(wrapper.find('[data-testid="provider-settings-dialog"]').exists()).toBe(false);

    await wrapper.setProps({ open: true });
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-form"]').exists()).toBe(false);
    expect(wrapper.html()).not.toContain(SECRET);
    expect(wrapper.html()).not.toContain("没保存的名字");
  });

  it("点关闭按钮和取消按钮发出 close / 回到空态", async () => {
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-new"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="provider-cancel"]').trigger("click");
    expect(wrapper.find('[data-testid="provider-form"]').exists()).toBe(false);

    await wrapper.find('[data-testid="provider-settings-close"]').trigger("click");
    expect(wrapper.emitted("close")).toHaveLength(1);
  });
});

describe("ProviderSettingsDialog 测试连接", () => {
  it("成功：显示模型与延迟，且不会保存任何东西", async () => {
    mocks.testProviderConnection.mockResolvedValue(okResult("deepseek-chat", 123));
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-api-key"]').setValue(SECRET);
    await wrapper.find('[data-testid="provider-model"]').setValue("deepseek-chat");

    await wrapper.find('[data-testid="provider-test"]').trigger("click");
    await flushPromises();

    expect(mocks.testProviderConnection).toHaveBeenCalledTimes(1);
    const [input, providerId] = mocks.testProviderConnection.mock.calls[0] as [
      ProviderInput,
      number | null,
    ];
    expect(providerId).toBeNull();
    expect(input).toEqual({
      name: "DeepSeek",
      providerType: "deepseek",
      baseUrl: DEFAULT_URLS.deepseek,
      apiKey: SECRET,
      model: "deepseek-chat",
      contextWindow: null,
      maxOutputTokens: null,
    });

    const result = wrapper.find('[data-testid="provider-test-result"]');
    expect(result.text()).toContain("连接成功");
    expect(result.text()).toContain("deepseek-chat");
    expect(result.text()).toContain("123 ms");
    expect(result.classes()).toContain("ok");
    expect(mocks.saveModelProvider).not.toHaveBeenCalled();
    expect(wrapper.html()).not.toContain(SECRET);
  });

  it("鉴权失败：显示类别与服务端原因", async () => {
    mocks.testProviderConnection.mockResolvedValue(
      failedResult("auth", "鉴权失败，API Key 无效、无权限或与该服务商不匹配。", 401),
    );
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-test"]').trigger("click");
    await flushPromises();

    const result = wrapper.find('[data-testid="provider-test-result"]');
    expect(result.text()).toContain("鉴权失败");
    expect(result.text()).toContain("API Key 无效");
    expect(result.classes()).toContain("failed");
    expect(result.attributes("data-kind")).toBe("auth");
  });

  it.each([
    ["timeout", "请求超时"],
    ["network", "网络错误"],
    ["rateLimited", "请求受限"],
    ["api", "接口错误"],
  ] as const)("类别 %s 显示为「%s」", async (kind, label) => {
    mocks.testProviderConnection.mockResolvedValue(failedResult(kind, "原因说明"));
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-test"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-test-result"]').text()).toContain(
      `连接失败 · ${label}：原因说明`,
    );
  });

  it("请求进行中禁用按钮，重新测试会替换上一次的结果", async () => {
    let resolveFirst: (value: ConnectionTestResult) => void = () => {};
    mocks.testProviderConnection.mockImplementationOnce(
      () => new Promise<ConnectionTestResult>((resolve) => (resolveFirst = resolve)),
    );
    const wrapper = await openCreateForm();
    const button = wrapper.find('[data-testid="provider-test"]');
    await button.trigger("click");
    await flushPromises();

    expect((button.element as HTMLButtonElement).disabled).toBe(true);
    expect(button.text()).toContain("测试中");
    expect(wrapper.find('[data-testid="provider-test-result"]').exists()).toBe(false);

    resolveFirst(okResult("deepseek-chat"));
    await flushPromises();
    expect((button.element as HTMLButtonElement).disabled).toBe(false);
    expect(wrapper.find('[data-testid="provider-test-result"]').text()).toContain("连接成功");

    mocks.testProviderConnection.mockResolvedValue(failedResult("timeout", "等待超时"));
    await button.trigger("click");
    await flushPromises();
    const result = wrapper.find('[data-testid="provider-test-result"]');
    expect(result.text()).toContain("请求超时");
    expect(result.text()).not.toContain("连接成功");
  });

  it("模型名留空：测试成功后把服务端选用的模型填回表单", async () => {
    mocks.testProviderConnection.mockResolvedValue(
      okResult("unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M", 181),
    );
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="preset-splash"]').trigger("click");
    await flushPromises();

    await wrapper.find('[data-testid="provider-test"]').trigger("click");
    await flushPromises();

    expect((mocks.testProviderConnection.mock.calls[0] as [ProviderInput])[0].model).toBe("");
    expect(inputValue(wrapper, '[data-testid="provider-model"]')).toBe(
      "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M",
    );
    // 回填模型名是这次测试的产物，结果不能被它自己清掉。
    expect(wrapper.find('[data-testid="provider-test-result"]').text()).toContain("连接成功");
  });

  it("表单值改了以后，上一次的测试结果不再可信，会清掉", async () => {
    mocks.testProviderConnection.mockResolvedValue(okResult("deepseek-chat"));
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-test"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-test-result"]').exists()).toBe(true);

    // 改 BaseURL / Key / 模型名都会清掉。
    for (const [selector, value] of [
      ["provider-base-url", "https://api.deepseek.com/v1"],
      ["provider-api-key", "another-key-value-0000"],
      ["provider-model", "deepseek-reasoner"],
    ] as const) {
      await wrapper.find(`[data-testid="${selector}"]`).setValue(value);
      expect(wrapper.find('[data-testid="provider-test-result"]').exists()).toBe(false);
      await wrapper.find('[data-testid="provider-test"]').trigger("click");
      await flushPromises();
      expect(wrapper.find('[data-testid="provider-test-result"]').exists()).toBe(true);
    }
  });

  it("改了 BaseURL 以后，按旧地址拉到的模型列表与错误提示会清掉", async () => {
    mocks.listRemoteModels.mockRejectedValue({ kind: "network", message: "连不上", status: null });
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-models-fetch"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-models-error"]').text()).toContain("连不上");

    await wrapper.find('[data-testid="provider-base-url"]').setValue("http://127.0.0.1:18000/v1");
    expect(wrapper.find('[data-testid="provider-models-error"]').exists()).toBe(false);

    mocks.listRemoteModels.mockResolvedValue([MODEL_PLACEHOLDER]);
    await wrapper.find('[data-testid="provider-models-fetch"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-model-select"]').exists()).toBe(true);
    await wrapper.find('[data-testid="provider-base-url"]').setValue("http://127.0.0.1:9999/v1");
    expect(wrapper.find('[data-testid="provider-model-select"]').exists()).toBe(false);
  });

  it("模型名已填时不被测试结果覆盖", async () => {
    mocks.testProviderConnection.mockResolvedValue(okResult("server-side-alias"));
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-model"]').setValue("deepseek-chat");
    await wrapper.find('[data-testid="provider-test"]').trigger("click");
    await flushPromises();
    expect(inputValue(wrapper, '[data-testid="provider-model"]')).toBe("deepseek-chat");
  });

  it("BaseURL 不合法时不能测试", async () => {
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-base-url"]').setValue("ftp://x");
    const button = wrapper.find('[data-testid="provider-test"]');
    expect((button.element as HTMLButtonElement).disabled).toBe(true);
    await button.trigger("click");
    expect(mocks.testProviderConnection).not.toHaveBeenCalled();
  });

  it("编辑态：Key 留空时 apiKey 传 null、带上配置 id，由后端沿用已保存的 Key", async () => {
    seed(1, { name: "DeepSeek 主力" });
    mocks.testProviderConnection.mockResolvedValue(okResult("deepseek-chat"));
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-edit-1"]').trigger("click");
    await wrapper.find('[data-testid="provider-test"]').trigger("click");
    await flushPromises();

    expect(mocks.testProviderConnection).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: null, baseUrl: DEFAULT_URLS.deepseek }),
      1,
    );
    expect(wrapper.html()).not.toContain(SECRET);
  });

  it("编辑态：输入了新 Key 就用新 Key 测试（不保存）", async () => {
    seed(1);
    mocks.testProviderConnection.mockResolvedValue(okResult("deepseek-chat"));
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-edit-1"]').trigger("click");
    const replacement = "sk-test-REPLACEMENT-1111-abcd";
    await wrapper.find('[data-testid="provider-api-key"]').setValue(replacement);
    await wrapper.find('[data-testid="provider-test"]').trigger("click");
    await flushPromises();

    expect((mocks.testProviderConnection.mock.calls[0] as [ProviderInput])[0].apiKey).toBe(
      replacement,
    );
    expect(mocks.saveModelProvider).not.toHaveBeenCalled();
    expect(backend.keys[1]).toBe(SECRET);
    expect(wrapper.html()).not.toContain(replacement);
  });

  it("列表项的「测试」用已保存的配置，结果内联显示且不改配置", async () => {
    seed(1, { name: "本地 Splash", providerType: "splash" });
    mocks.testProviderConnection.mockResolvedValue(okResult("local-model", 95));
    const wrapper = await openDialog();

    await wrapper.find('[data-testid="provider-test-1"]').trigger("click");
    await flushPromises();

    expect(mocks.testProviderConnection).toHaveBeenCalledWith(
      {
        name: "本地 Splash",
        providerType: "splash",
        baseUrl: DEFAULT_URLS.deepseek,
        apiKey: null,
        model: "deepseek-chat",
        contextWindow: null,
        maxOutputTokens: null,
      },
      1,
    );
    const result = wrapper.find('[data-testid="provider-test-result-1"]');
    expect(result.text()).toContain("连接成功");
    expect(result.text()).toContain("95 ms");
    expect(mocks.saveModelProvider).not.toHaveBeenCalled();
  });

  it("命令意外 reject 时也显示原因，不留空", async () => {
    mocks.testProviderConnection.mockRejectedValue("command failed");
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-test"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-test-result"]').text()).toContain("command failed");
  });
});

describe("ProviderSettingsDialog 模型列表", () => {
  const MODEL = "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M";

  it("点「获取」：用表单的 BaseURL 与 Key 拉取，模型名为空时自动选第一个", async () => {
    mocks.listRemoteModels.mockResolvedValue(["b-model", MODEL]);
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-base-url"]').setValue(DEFAULT_URLS.splash);

    await wrapper.find('[data-testid="provider-models-fetch"]').trigger("click");
    await flushPromises();

    expect(mocks.listRemoteModels).toHaveBeenCalledWith(DEFAULT_URLS.splash, "", null);
    const select = wrapper.find('[data-testid="provider-model-select"]');
    expect(select.exists()).toBe(true);
    // 自动选中第一个之后，下拉的提示项变成「切换模型…」。
    expect(select.findAll("option").map((o) => o.text())).toEqual(["切换模型…", "b-model", MODEL]);
    expect(inputValue(wrapper, '[data-testid="provider-model"]')).toBe("b-model");
  });

  it("模型名已有值时不被覆盖，可从下拉切换", async () => {
    mocks.listRemoteModels.mockResolvedValue(["b-model", MODEL]);
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-model"]').setValue("手填的模型");
    await wrapper.find('[data-testid="provider-models-fetch"]').trigger("click");
    await flushPromises();
    expect(inputValue(wrapper, '[data-testid="provider-model"]')).toBe("手填的模型");

    await wrapper.find('[data-testid="provider-model-select"]').setValue(MODEL);
    expect(inputValue(wrapper, '[data-testid="provider-model"]')).toBe(MODEL);
  });

  it("编辑态：Key 留空时 apiKey 传 null，由后端沿用已保存的 Key", async () => {
    seed(1, { model: "" });
    mocks.listRemoteModels.mockResolvedValue([MODEL]);
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-edit-1"]').trigger("click");
    await wrapper.find('[data-testid="provider-models-fetch"]').trigger("click");
    await flushPromises();

    expect(mocks.listRemoteModels).toHaveBeenCalledWith(DEFAULT_URLS.deepseek, null, 1);
    expect(inputValue(wrapper, '[data-testid="provider-model"]')).toBe(MODEL);
  });

  it("获取失败：显示类别与原因，不替用户猜", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接到 http://127.0.0.1:18000/v1（Connection refused）。",
      status: null,
    });
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="preset-splash"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="provider-models-fetch"]').trigger("click");
    await flushPromises();

    const error = wrapper.find('[data-testid="provider-models-error"]');
    expect(error.text()).toContain("获取模型列表失败");
    expect(error.text()).toContain("网络错误");
    expect(error.text()).toContain("Connection refused");
    expect(wrapper.find('[data-testid="provider-model-select"]').exists()).toBe(false);
  });

  it("服务在线但没有模型：提示，而不是留空让人猜", async () => {
    mocks.listRemoteModels.mockResolvedValue([]);
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-models-fetch"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-models-error"]').text()).toContain(
      "没有返回任何模型",
    );
  });

  it("Splash 预设：连得上时自动拉取并填上模型，保存后即可直接启用", async () => {
    mocks.listRemoteModels.mockResolvedValue([MODEL]);
    const wrapper = await openCreateForm();

    await wrapper.find('[data-testid="preset-splash"]').trigger("click");
    await flushPromises();

    expect(mocks.listRemoteModels).toHaveBeenCalledWith(DEFAULT_URLS.splash, "", null);
    expect(inputValue(wrapper, '[data-testid="provider-model"]')).toBe(MODEL);
    expect(wrapper.find('[data-testid="provider-model-hint"]').exists()).toBe(false);

    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();
    const [, savedInput] = mocks.saveModelProvider.mock.calls[0] as [number | null, ProviderInput];
    expect(savedInput.model).toBe(MODEL);
    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(1);
  });

  it("Splash 预设：服务没启动时自动拉取静默失败，界面不报错", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接",
      status: null,
    });
    const wrapper = await openCreateForm();

    await wrapper.find('[data-testid="preset-splash"]').trigger("click");
    await flushPromises();

    expect(wrapper.find('[data-testid="provider-models-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="provider-model-select"]').exists()).toBe(false);
    expect(inputValue(wrapper, '[data-testid="provider-model"]')).toBe("");
    expect(
      (wrapper.find('[data-testid="provider-models-fetch"]').element as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("云端预设不会自动拉取（没有 Key 时必然失败，没有意义）", async () => {
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="preset-zhipu"]').trigger("click");
    await flushPromises();
    await wrapper.find('[data-testid="preset-custom"]').trigger("click");
    await flushPromises();
    expect(mocks.listRemoteModels).not.toHaveBeenCalled();
  });

  it("切换预设会清掉上一个预设拉到的模型列表", async () => {
    mocks.listRemoteModels.mockResolvedValue([MODEL]);
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="preset-splash"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-model-select"]').exists()).toBe(true);

    await wrapper.find('[data-testid="preset-deepseek"]').trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-testid="provider-model-select"]').exists()).toBe(false);
  });

  it("拉取进行中禁用「获取」按钮并显示进行中", async () => {
    let finish: (value: string[]) => void = () => {};
    mocks.listRemoteModels.mockImplementationOnce(
      () => new Promise<string[]>((resolve) => (finish = resolve)),
    );
    const wrapper = await openCreateForm();
    const button = wrapper.find('[data-testid="provider-models-fetch"]');
    await button.trigger("click");
    await flushPromises();

    expect((button.element as HTMLButtonElement).disabled).toBe(true);
    expect(button.text()).toContain("获取中");
    finish([MODEL]);
    await flushPromises();
    expect((button.element as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("ProviderSettingsDialog 里的 Claude CLI 一节（二期 C5）", () => {
  it("底部有一行收起的摘要；点开后能改路径，保存进设置项", async () => {
    const wrapper = await openDialog();
    expect(wrapper.find('[data-testid="claude-cli-summary"]').text()).toBe(
      "已找到 · /tools/claude · 2.1.351 (Claude Code)",
    );
    expect(wrapper.find('[data-testid="claude-cli-form"]').exists()).toBe(false);

    await wrapper.find('[data-testid="claude-cli-toggle"]').trigger("click");
    await wrapper.find('[data-testid="claude-cli-input"]').setValue("/opt/claude");
    await wrapper.find('[data-testid="claude-cli-form"]').trigger("submit");
    await flushPromises();
    expect(claudeMocks.setClaudeCliPath).toHaveBeenCalledWith("/opt/claude");
    // 上面的模型服务表单不受影响（两节各管各的）。
    expect(wrapper.find('[data-testid="provider-form"]').exists()).toBe(false);
  });
});

describe("ProviderSettingsDialog 上下文窗口与最大输出（二期 C6）", () => {
  it("留空提交 null；填了提交数字；坏值报错且不能保存", async () => {
    const wrapper = await openCreateForm();
    const save = wrapper.find('[data-testid="provider-save"]');
    // 两个框都空着：可以保存，提交的是 null。
    expect(inputValue(wrapper, '[data-testid="provider-context-window"]')).toBe("");
    expect(inputValue(wrapper, '[data-testid="provider-max-output"]')).toBe("");
    expect((save.element as HTMLButtonElement).disabled).toBe(false);

    await wrapper.find('[data-testid="provider-context-window"]').setValue("1023");
    expect(wrapper.find('[data-testid="provider-context-window-error"]').text()).toContain(
      "1024 以上",
    );
    await wrapper.find('[data-testid="provider-max-output"]').setValue("abc");
    expect(wrapper.find('[data-testid="provider-max-output-error"]').text()).toContain("正整数");
    expect((save.element as HTMLButtonElement).disabled).toBe(true);
    // 0 也不是合法的最大输出。
    await wrapper.find('[data-testid="provider-max-output"]').setValue("0");
    expect(wrapper.find('[data-testid="provider-max-output-error"]').exists()).toBe(true);

    await wrapper.find('[data-testid="provider-context-window"]').setValue("262144");
    await wrapper.find('[data-testid="provider-max-output"]').setValue("512");
    expect(wrapper.find('[data-testid="provider-context-window-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="provider-max-output-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="provider-context-window-hint"]').text()).toContain("压缩");
    expect((save.element as HTMLButtonElement).disabled).toBe(false);
    await save.trigger("submit");
    await flushPromises();

    const input = (mocks.saveModelProvider.mock.calls[0] as [number | null, ProviderInput])[1];
    expect(input.contextWindow).toBe(262144);
    expect(input.maxOutputTokens).toBe(512);
    // 保存后回到编辑态，回填的还是刚存进去的值。
    expect(inputValue(wrapper, '[data-testid="provider-context-window"]')).toBe("262144");
    expect(inputValue(wrapper, '[data-testid="provider-max-output"]')).toBe("512");
  });

  it("新建时两个框留空保存：提交的是 null", async () => {
    const wrapper = await openCreateForm();
    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();
    const input = (mocks.saveModelProvider.mock.calls[0] as [number | null, ProviderInput])[1];
    expect(input.contextWindow).toBeNull();
    expect(input.maxOutputTokens).toBeNull();
  });

  it("编辑时回填已保存的值；清掉再保存就回到缺省", async () => {
    seed(1, { contextWindow: 262144, maxOutputTokens: 4096 });
    const wrapper = await openDialog();
    await wrapper.find('[data-testid="provider-edit-1"]').trigger("click");
    expect(inputValue(wrapper, '[data-testid="provider-context-window"]')).toBe("262144");
    expect(inputValue(wrapper, '[data-testid="provider-max-output"]')).toBe("4096");

    await wrapper.find('[data-testid="provider-context-window"]').setValue("");
    await wrapper.find('[data-testid="provider-max-output"]').setValue("");
    await wrapper.find('[data-testid="provider-save"]').trigger("submit");
    await flushPromises();

    const input = (mocks.saveModelProvider.mock.calls[0] as [number, ProviderInput])[1];
    expect(input.contextWindow).toBeNull();
    expect(input.maxOutputTokens).toBeNull();
    expect(backend.rows[0]?.contextWindow).toBeNull();
  });
});
