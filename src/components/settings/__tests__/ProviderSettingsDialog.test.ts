import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import ProviderSettingsDialog from "../ProviderSettingsDialog.vue";
import { maskKeyForDisplay, type ModelProvider, type ProviderInput } from "../../../api/providers";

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
}));

vi.mock("../../../api/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/providers")>();
  return { ...actual, ...mocks };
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
  vi.clearAllMocks();
  backend.rows = [];
  backend.keys = {};
  backend.nextId = 1;
  installBackend();
});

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
