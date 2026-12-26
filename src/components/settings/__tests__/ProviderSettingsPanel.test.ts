import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import ProviderSettingsPanel from "../ProviderSettingsPanel.vue";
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

/** 仅存在于测试代码与「后端」里的完整 Key；界面任何时候都不该出现它。 */
const SECRET = "sk-test-SECRET-0000-wxyz";
const SECRET_MASKED = "sk-t****wxyz";

/** 后端给各类型的默认地址（与 src-tauri/src/provider/mod.rs 的 default_base_url 一致）。 */
const DEFAULT_URLS: Record<string, string> = {
  deepseek: "https://api.deepseek.com",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  tokenplus: "https://api.tokenplus.cn/v1",
  moonshot: "https://api.moonshot.cn/v1",
  qwen: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  siliconflow: "https://api.siliconflow.cn/v1",
  openrouter: "https://openrouter.ai/api/v1",
  ollama: "http://localhost:11434/v1",
  splash: "http://127.0.0.1:18000/v1",
  custom: "",
};

/** 七家云端预设：点一下之后表单里应当已经填好的（名称、地址、默认模型）。 */
const CLOUD_PRESETS = [
  ["deepseek", "DeepSeek", "https://api.deepseek.com", "deepseek-chat"],
  ["zhipu", "智谱", "https://open.bigmodel.cn/api/paas/v4", "glm-4-flash"],
  ["tokenplus", "TokenPlus", "https://api.tokenplus.cn/v1", "deepseek/deepseek-v4-flash"],
  ["moonshot", "Moonshot / Kimi", "https://api.moonshot.cn/v1", "kimi-k3.1-pro"],
  ["qwen", "阿里通义", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"],
  ["siliconflow", "SiliconFlow", "https://api.siliconflow.cn/v1", "deepseek-ai/DeepSeek-V4-Flash"],
  ["openrouter", "OpenRouter", "https://openrouter.ai/api/v1", "deepseek/deepseek-chat"],
] as const;

function row(id: number, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: `配置${id}`,
    providerType: "deepseek",
    baseUrl: DEFAULT_URLS.deepseek,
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
  // 之后新建的配置不要撞上手动放的 id。
  backend.nextId = Math.max(backend.nextId, id + 1);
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

type Wrapper = ReturnType<typeof mount>;

async function openPanel(): Promise<Wrapper> {
  const wrapper = mount(ProviderSettingsPanel);
  await flushPromises();
  return wrapper;
}

function find(wrapper: Wrapper, testId: string) {
  return wrapper.find(`[data-testid="${testId}"]`);
}

function inputValue(wrapper: Wrapper, testId: string): string {
  return (find(wrapper, testId).element as HTMLInputElement).value;
}

async function setValue(wrapper: Wrapper, testId: string, value: string) {
  await find(wrapper, testId).setValue(value);
}

/** 点左侧的预设（= 添加一个这种供应商），等表单预填完。 */
async function clickPreset(wrapper: Wrapper, type: string) {
  await find(wrapper, `preset-${type}`).trigger("click");
  await flushPromises();
}

/** 打开面板并点一个预设，进入添加表单（默认 DeepSeek）。 */
async function openCreateForm(type = "deepseek"): Promise<Wrapper> {
  const wrapper = await openPanel();
  await clickPreset(wrapper, type);
  return wrapper;
}

/**
 * 元素和它的祖先都没有被 display:none 藏起来。
 * 不用 `isVisible()`：组件没挂到文档上，这个环境里它对隐藏节点也返回 true（空转的断言）。
 */
function shown(wrapper: Wrapper, testId: string): boolean {
  let node: Element | null = find(wrapper, testId).element;
  while (node !== null && node !== wrapper.element) {
    if ((node as HTMLElement).style?.display === "none") {
      return false;
    }
    node = node.parentElement;
  }
  return true;
}

/** 「其他设置」此刻展不展开。收起时是 v-show（display:none），元素还在 DOM 里。 */
function advancedShown(wrapper: Wrapper): boolean {
  return shown(wrapper, "provider-advanced");
}

async function openAdvanced(wrapper: Wrapper) {
  await find(wrapper, "provider-advanced-toggle").trigger("click");
}

/** 列表里某条的「当前使用」单选框选没选中。 */
function radioChecked(wrapper: Wrapper, id: number): boolean {
  return (find(wrapper, `provider-active-${id}`).element as HTMLInputElement).checked;
}

beforeEach(() => {
  vi.clearAllMocks();
  backend.rows = [];
  backend.keys = {};
  backend.nextId = 1;
  installBackend();
  // 默认拉不到任何模型：点 Splash 预设时的自动拉取静默无事发生，不影响其它用例。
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

describe("ProviderSettingsPanel 列表与打码", () => {
  it("打开时加载供应商列表，Key 只显示打码串，使用中的那条标「当前使用」且单选框选中", async () => {
    seed(1, { name: "DeepSeek 主力", isActive: true });
    seed(2, { name: "本地 Splash", providerType: "splash", model: "" }, "");

    const wrapper = await openPanel();
    const html = wrapper.html();

    const active = find(wrapper, "provider-item-1");
    expect(active.text()).toContain("DeepSeek 主力");
    expect(active.text()).toContain("deepseek-chat");
    expect(active.text()).toContain(`Key：${SECRET_MASKED}`);
    expect(active.text()).toContain("当前使用");
    expect(radioChecked(wrapper, 1)).toBe(true);

    const local = find(wrapper, "provider-item-2");
    expect(local.text()).toContain("Splash");
    expect(local.text()).toContain("Key：未设置");
    expect(radioChecked(wrapper, 2)).toBe(false);

    expect(html).not.toContain(SECRET);
    expect(mocks.listModelProviders).toHaveBeenCalledTimes(1);
  });

  it("列表为空时提示点预设添加", async () => {
    const wrapper = await openPanel();
    expect(wrapper.text()).toContain("还没有供应商");
    expect(find(wrapper, "provider-form").exists()).toBe(false);
  });

  it("加载失败时显示错误而不是抛出", async () => {
    mocks.listModelProviders.mockRejectedValueOnce("db locked");
    const wrapper = await openPanel();
    expect(find(wrapper, "provider-list-error").text()).toContain("加载配置失败");
  });

  it("预设行是九个，没有 Ollama（R2 起不再是预设）", async () => {
    const wrapper = await openPanel();
    const labels = wrapper.findAll(".preset-option").map((button) => button.text());
    expect(labels).toEqual([
      "DeepSeek",
      "智谱",
      "TokenPlus",
      "Moonshot / Kimi",
      "阿里通义",
      "SiliconFlow",
      "OpenRouter",
      "Splash",
      "自定义",
    ]);
  });

  it("老库里的 Ollama 配置照常显示、能编辑，类型不会被改掉", async () => {
    seed(
      1,
      {
        name: "旧 Ollama",
        providerType: "ollama",
        baseUrl: "http://localhost:11434/v1",
        model: "qwen3:8b",
      },
      "",
    );
    const wrapper = await openPanel();
    expect(find(wrapper, "provider-item-1").text()).toContain("Ollama");
    expect(find(wrapper, "provider-active-1").attributes("title")).not.toContain("还没有模型名");

    await find(wrapper, "provider-edit-1").trigger("click");
    expect(inputValue(wrapper, "provider-name")).toBe("旧 Ollama");
    expect(inputValue(wrapper, "provider-base-url")).toBe("http://localhost:11434/v1");
    expect(inputValue(wrapper, "provider-model")).toBe("qwen3:8b");
    expect(find(wrapper, "provider-form-title").text()).toContain("Ollama");

    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();
    const [id, input] = mocks.saveModelProvider.mock.calls[0] as [number, ProviderInput];
    expect(id).toBe(1);
    expect(input.providerType).toBe("ollama");
  });
});

describe("ProviderSettingsPanel 点预设即添加", () => {
  it.each(CLOUD_PRESETS)(
    "点「%s」：名称、地址、默认模型都已填好，其他设置收起，表单里只需要填 Key",
    async (type, label, url, model) => {
      const wrapper = await openCreateForm(type);

      expect(find(wrapper, "provider-form").exists()).toBe(true);
      expect(find(wrapper, "provider-form-title").text()).toContain("添加供应商");
      expect(inputValue(wrapper, "provider-name")).toBe(label);
      expect(inputValue(wrapper, "provider-base-url")).toBe(url);
      expect(inputValue(wrapper, "provider-model")).toBe(model);
      expect(advancedShown(wrapper)).toBe(false);
      // 要填的 Key 在「其他设置」外面，收起时照样看得见。
      expect(shown(wrapper, "provider-api-key")).toBe(true);
      expect(
        find(wrapper, "provider-advanced").find('[data-testid="provider-api-key"]').exists(),
      ).toBe(false);
      expect(find(wrapper, "provider-key-state").text()).toContain("必填");
      // 云端预设不会自动拉模型列表（没有 Key 时必然失败，没有意义）。
      expect(mocks.listRemoteModels).not.toHaveBeenCalled();
    },
  );

  it("主流程：点预设 → 只粘贴 Key → 保存，它出现在列表里并成为「当前使用」", async () => {
    const wrapper = await openCreateForm("zhipu");
    await setValue(wrapper, "provider-api-key", SECRET);
    // 输入时的预览也是打码的。
    expect(find(wrapper, "provider-key-state").text()).toBe(`将保存：${SECRET_MASKED}`);

    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(1);
    const [id, input] = mocks.saveModelProvider.mock.calls[0] as [number | null, ProviderInput];
    expect(id).toBeNull();
    expect(input).toEqual({
      name: "智谱",
      providerType: "zhipu",
      baseUrl: DEFAULT_URLS.zhipu,
      apiKey: SECRET,
      model: "glm-4-flash",
      contextWindow: null,
      maxOutputTokens: null,
    });

    // 列表里有了新供应商，Key 是打码串，单选框选中；完整 Key 不在任何 DOM 里。
    const item = find(wrapper, "provider-item-1");
    expect(item.text()).toContain("glm-4-flash");
    expect(item.text()).toContain(SECRET_MASKED);
    expect(item.text()).toContain("当前使用");
    expect(radioChecked(wrapper, 1)).toBe(true);
    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(1);
    expect(wrapper.emitted("changed")).toHaveLength(1);
    // 保存后输入框被清空，显示的是后端返回的打码串。
    expect(inputValue(wrapper, "provider-api-key")).toBe("");
    expect(find(wrapper, "provider-key-state").text()).toBe(`已保存：${SECRET_MASKED}`);
    expect(wrapper.html()).not.toContain(SECRET);
  });

  it("已经有一份在用时，新加的不会抢走「当前使用」", async () => {
    seed(1, { name: "在用", isActive: true });
    const wrapper = await openCreateForm("deepseek");
    await setValue(wrapper, "provider-api-key", SECRET);
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    expect(mocks.setActiveModelProvider).not.toHaveBeenCalled();
    expect(radioChecked(wrapper, 1)).toBe(true);
    expect(radioChecked(wrapper, 2)).toBe(false);
    expect(find(wrapper, "provider-item-2").text()).not.toContain("当前使用");
  });

  it("添加时切到另一个预设：名称、地址、默认模型跟着换", async () => {
    const wrapper = await openCreateForm("deepseek");
    await clickPreset(wrapper, "qwen");

    expect(inputValue(wrapper, "provider-name")).toBe("阿里通义");
    expect(inputValue(wrapper, "provider-base-url")).toBe(DEFAULT_URLS.qwen);
    expect(inputValue(wrapper, "provider-model")).toBe("qwen-plus");
    // 类型标签跟着换，说明现在加的是哪家。
    expect(find(wrapper, "provider-form-title").text()).toContain("阿里通义");
  });

  it("用户自己改过的模型名不被预设切换覆盖；名称没人改过就跟着预设走", async () => {
    const wrapper = await openCreateForm("deepseek");
    await openAdvanced(wrapper);
    await setValue(wrapper, "provider-model", "deepseek-reasoner");

    await clickPreset(wrapper, "zhipu");
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-reasoner");
    expect(inputValue(wrapper, "provider-name")).toBe("智谱");

    await clickPreset(wrapper, "deepseek");
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-reasoner");
  });

  it("连点两个预设：以最后一次点的为准，先到的地址不会盖上来", async () => {
    let releaseDeepseek: (url: string) => void = () => {};
    mocks.defaultProviderBaseUrl.mockImplementation((type: string) =>
      type === "deepseek"
        ? new Promise<string>((resolve) => (releaseDeepseek = resolve))
        : Promise.resolve(DEFAULT_URLS[type] ?? ""),
    );
    const wrapper = await openPanel();
    await find(wrapper, "preset-deepseek").trigger("click");
    await find(wrapper, "preset-zhipu").trigger("click");
    await flushPromises();
    releaseDeepseek(DEFAULT_URLS.deepseek);
    await flushPromises();

    expect(inputValue(wrapper, "provider-base-url")).toBe(DEFAULT_URLS.zhipu);
    expect(inputValue(wrapper, "provider-name")).toBe("智谱");
    expect(inputValue(wrapper, "provider-model")).toBe("glm-4-flash");
  });

  it("本地引擎与自定义：Key 可留空，其他设置默认展开（要填的东西都在里面）", async () => {
    for (const type of ["splash", "custom"]) {
      const wrapper = await openCreateForm(type);
      expect(advancedShown(wrapper)).toBe(true);
      expect(find(wrapper, "provider-key-state").text()).toBe("可留空");
      wrapper.unmount();
    }
  });

  it("其他设置：点开展开名称、地址、模型与限额，再点收起", async () => {
    const wrapper = await openCreateForm("deepseek");
    const toggle = find(wrapper, "provider-advanced-toggle");
    expect(toggle.text()).toContain("其他设置");
    expect(advancedShown(wrapper)).toBe(false);

    for (const testId of [
      "provider-name",
      "provider-base-url",
      "provider-model",
      "provider-context-window",
      "provider-max-output",
    ] as const) {
      // 展开之前这几项都是藏着的（输入框在 DOM 里，只是看不见）。
      expect(shown(wrapper, testId), testId).toBe(false);
    }
    await toggle.trigger("click");
    for (const testId of [
      "provider-name",
      "provider-base-url",
      "provider-model",
      "provider-context-window",
      "provider-max-output",
    ] as const) {
      expect(shown(wrapper, testId), testId).toBe(true);
    }

    await toggle.trigger("click");
    expect(advancedShown(wrapper)).toBe(false);
    expect(shown(wrapper, "provider-name")).toBe(false);
  });

  it("其他设置里有错时收不起来：保存按钮点不动的原因得看得见", async () => {
    const wrapper = await openCreateForm("deepseek");
    await openAdvanced(wrapper);
    await setValue(wrapper, "provider-name", "   ");
    expect(find(wrapper, "provider-name-error").text()).toContain("不能为空");

    // 有错时怎么点都收不起来，按钮上写明有几项要改。
    // （只点一下：点两下会自己抵消，测不出「强制展开」这行逻辑。）
    await openAdvanced(wrapper);
    expect(advancedShown(wrapper)).toBe(true);
    expect(shown(wrapper, "provider-name-error")).toBe(true);
    expect(find(wrapper, "provider-advanced-toggle").text()).toContain("1 项要改");
    expect((find(wrapper, "provider-save").element as HTMLButtonElement).disabled).toBe(true);

    await setValue(wrapper, "provider-name", "DeepSeek");
    expect(find(wrapper, "provider-advanced-toggle").text()).not.toContain("项要改");
    // 错误一改掉，就按用户刚才点的意思收起；再点一下又展开。
    expect(advancedShown(wrapper)).toBe(false);
    await openAdvanced(wrapper);
    expect(advancedShown(wrapper)).toBe(true);
  });

  it("自定义预设不预填地址与模型：校验名称与 URL 格式，不合法时禁用保存", async () => {
    const wrapper = await openCreateForm("custom");

    expect(inputValue(wrapper, "provider-base-url")).toBe("");
    expect(find(wrapper, "provider-base-url-error").text()).toContain("不能为空");

    await setValue(wrapper, "provider-base-url", "ftp://example.com/v1");
    expect(find(wrapper, "provider-base-url-error").text()).toContain("http");

    const save = find(wrapper, "provider-save");
    expect((save.element as HTMLButtonElement).disabled).toBe(true);
    await save.trigger("submit");
    expect(mocks.saveModelProvider).not.toHaveBeenCalled();

    await setValue(wrapper, "provider-base-url", "https://example.com/v1");
    await setValue(wrapper, "provider-name", "   ");
    expect(find(wrapper, "provider-name-error").text()).toContain("不能为空");
    await setValue(wrapper, "provider-name", "我的中转");
    expect((save.element as HTMLButtonElement).disabled).toBe(false);
  });

  it("后端拒绝保存时显示原因并保留表单", async () => {
    const wrapper = await openCreateForm("deepseek");
    await setValue(wrapper, "provider-api-key", "sk-bad-key-value-0000");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    expect(find(wrapper, "provider-form-error").text()).toContain("Key 格式不正确");
    expect(find(wrapper, "provider-form").exists()).toBe(true);
    expect(wrapper.emitted("changed")).toBeUndefined();
  });

  it("模型名留空可以保存，但不会成为「当前使用」，单选框也不可用", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接",
      status: null,
    });
    const wrapper = await openCreateForm("splash");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(1);
    const [, input] = mocks.saveModelProvider.mock.calls[0] as [number | null, ProviderInput];
    expect(input.providerType).toBe("splash");
    expect(input.model).toBe("");
    expect(mocks.setActiveModelProvider).not.toHaveBeenCalled();
    const item = find(wrapper, "provider-item-1");
    expect(item.text()).toContain("未设置模型");
    expect((find(wrapper, "provider-active-1").element as HTMLInputElement).disabled).toBe(true);
    expect(find(wrapper, "provider-active-1").attributes("title")).toContain("还没有模型名");
  });
});

describe("ProviderSettingsPanel 编辑", () => {
  it("打开编辑：字段预填、其他设置展开，Key 输入框为空并提示保持不变", async () => {
    seed(1, { name: "DeepSeek 主力", model: "deepseek-chat" });
    const wrapper = await openPanel();
    await find(wrapper, "provider-edit-1").trigger("click");

    expect(find(wrapper, "provider-form-title").text()).toContain("编辑供应商");
    expect(inputValue(wrapper, "provider-name")).toBe("DeepSeek 主力");
    expect(inputValue(wrapper, "provider-base-url")).toBe(DEFAULT_URLS.deepseek);
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-chat");
    expect(advancedShown(wrapper)).toBe(true);
    expect(inputValue(wrapper, "provider-api-key")).toBe("");
    expect(find(wrapper, "provider-api-key").attributes("placeholder")).toBe("留空保持不变");
    expect(find(wrapper, "provider-key-state").text()).toBe(`已保存：${SECRET_MASKED}`);
    expect(wrapper.html()).not.toContain(SECRET);
    // 编辑态没有「换一家」这回事：表单里不出现预设行。
    expect(find(wrapper, "provider-form").find(".preset-option").exists()).toBe(false);
  });

  it("Key 留空保存：apiKey 传 null，已保存的 Key 不变", async () => {
    seed(1);
    const wrapper = await openPanel();
    await find(wrapper, "provider-edit-1").trigger("click");
    await setValue(wrapper, "provider-model", "deepseek-reasoner");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    const [id, input] = mocks.saveModelProvider.mock.calls[0] as [number, ProviderInput];
    expect(id).toBe(1);
    expect(input.apiKey).toBeNull();
    expect(input.model).toBe("deepseek-reasoner");
    expect(backend.keys[1]).toBe(SECRET);
  });

  it("输入新 Key 保存：提交新值；点清除：提交空串", async () => {
    seed(1);
    const wrapper = await openPanel();
    await find(wrapper, "provider-edit-1").trigger("click");

    const replacement = "sk-test-REPLACEMENT-1111-abcd";
    await setValue(wrapper, "provider-api-key", replacement);
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();
    expect((mocks.saveModelProvider.mock.calls[0] as [number, ProviderInput])[1].apiKey).toBe(
      replacement,
    );
    expect(backend.keys[1]).toBe(replacement);

    await find(wrapper, "provider-key-clear").trigger("click");
    expect(find(wrapper, "provider-key-state").text()).toContain("清除");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();
    expect((mocks.saveModelProvider.mock.calls[1] as [number, ProviderInput])[1].apiKey).toBe("");
    expect(find(wrapper, "provider-item-1").text()).toContain("Key：未设置");
  });
});

describe("ProviderSettingsPanel 当前使用（单选）", () => {
  it("点另一条的单选框：它成为当前使用，原来那份退出，并通知父组件", async () => {
    seed(1, { name: "A", isActive: true });
    seed(2, { name: "B" });
    const wrapper = await openPanel();

    await find(wrapper, "provider-active-2").trigger("click");
    await flushPromises();

    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(2);
    expect(radioChecked(wrapper, 2)).toBe(true);
    expect(radioChecked(wrapper, 1)).toBe(false);
    expect(find(wrapper, "provider-item-2").text()).toContain("当前使用");
    expect(find(wrapper, "provider-item-1").text()).not.toContain("当前使用");
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("切换失败时单选框留在原来那份上，并显示原因", async () => {
    seed(1, { isActive: true });
    seed(2);
    mocks.setActiveModelProvider.mockRejectedValueOnce("切换失败");
    const wrapper = await openPanel();

    await find(wrapper, "provider-active-2").trigger("click");
    await flushPromises();

    expect(radioChecked(wrapper, 1)).toBe(true);
    expect(radioChecked(wrapper, 2)).toBe(false);
    expect(find(wrapper, "provider-list-error").text()).toContain("切换失败");
    expect(wrapper.emitted("changed")).toBeUndefined();
  });

  it("没有模型名的那条单选框不可用，点了也不调后端", async () => {
    seed(1, { isActive: true });
    seed(2, { model: "" });
    const wrapper = await openPanel();

    const radio = find(wrapper, "provider-active-2");
    expect((radio.element as HTMLInputElement).disabled).toBe(true);
    expect(radio.attributes("title")).toContain("还没有模型名");
    await radio.trigger("click");
    expect(mocks.setActiveModelProvider).not.toHaveBeenCalled();
  });
});

describe("ProviderSettingsPanel 删除保护", () => {
  it("当前使用的那条删除按钮不可用", async () => {
    seed(1, { isActive: true });
    const wrapper = await openPanel();
    const remove = find(wrapper, "provider-delete-1");
    expect((remove.element as HTMLButtonElement).disabled).toBe(true);
    expect(remove.attributes("title")).toContain("当前使用的配置不可删除");
    expect(find(wrapper, "confirm-dialog").exists()).toBe(false);
  });

  it("删除其他配置需要二次确认，确认后才调用后端", async () => {
    seed(1, { isActive: true });
    seed(2, { name: "待删除" });
    const wrapper = await openPanel();

    await find(wrapper, "provider-delete-2").trigger("click");
    const confirm = find(wrapper, "confirm-dialog");
    expect(confirm.exists()).toBe(true);
    expect(confirm.text()).toContain("待删除");
    expect(mocks.deleteModelProvider).not.toHaveBeenCalled();

    await find(wrapper, "confirm-cancel").trigger("click");
    expect(mocks.deleteModelProvider).not.toHaveBeenCalled();
    expect(find(wrapper, "confirm-dialog").exists()).toBe(false);

    await find(wrapper, "provider-delete-2").trigger("click");
    await find(wrapper, "confirm-ok").trigger("click");
    await flushPromises();

    expect(mocks.deleteModelProvider).toHaveBeenCalledWith(2);
    expect(find(wrapper, "provider-item-2").exists()).toBe(false);
    expect(find(wrapper, "provider-item-1").exists()).toBe(true);
  });

  it("删掉正在编辑的那条后，表单回到空态", async () => {
    seed(1);
    const wrapper = await openPanel();
    await find(wrapper, "provider-edit-1").trigger("click");
    await setValue(wrapper, "provider-api-key", SECRET);
    expect(find(wrapper, "provider-form").exists()).toBe(true);

    await find(wrapper, "provider-delete-1").trigger("click");
    await find(wrapper, "confirm-ok").trigger("click");
    await flushPromises();

    expect(find(wrapper, "provider-form").exists()).toBe(false);
    expect(wrapper.html()).not.toContain(SECRET);
  });

  it("后端拒绝删除（竞态下配置变成当前使用）时显示原因", async () => {
    seed(1);
    mocks.deleteModelProvider.mockRejectedValueOnce("使用中的配置不可删除，请先切换到其他配置");
    const wrapper = await openPanel();
    await find(wrapper, "provider-delete-1").trigger("click");
    await find(wrapper, "confirm-ok").trigger("click");
    await flushPromises();

    expect(find(wrapper, "provider-list-error").text()).toContain("使用中的配置不可删除");
    expect(find(wrapper, "provider-item-1").exists()).toBe(true);
  });
});

describe("ProviderSettingsPanel 关闭与重挂", () => {
  it("离开设置页（卸载）再回来：未保存的输入清掉，回到空态", async () => {
    const wrapper = mount(ProviderSettingsPanel);
    await flushPromises();
    await clickPreset(wrapper, "deepseek");
    await setValue(wrapper, "provider-api-key", SECRET);
    await openAdvanced(wrapper);
    await setValue(wrapper, "provider-name", "没保存的名字");

    // 设置页是主区域视图：离开 = 卸载，回来 = 重新挂载。
    wrapper.unmount();
    const reopened = mount(ProviderSettingsPanel);
    await flushPromises();
    expect(find(reopened, "provider-form").exists()).toBe(false);
    expect(reopened.html()).not.toContain(SECRET);
    expect(reopened.html()).not.toContain("没保存的名字");
  });

  it("取消按钮回到空态，Key 不留在页面里", async () => {
    const wrapper = await openCreateForm();
    await setValue(wrapper, "provider-api-key", SECRET);
    await find(wrapper, "provider-cancel").trigger("click");
    expect(find(wrapper, "provider-form").exists()).toBe(false);
    expect(wrapper.html()).not.toContain(SECRET);
  });
});

describe("ProviderSettingsPanel 测试连接", () => {
  it("成功：显示模型与延迟，用预设填好的默认模型，且不会保存任何东西", async () => {
    mocks.testProviderConnection.mockResolvedValue(okResult("deepseek-chat", 123));
    const wrapper = await openCreateForm();
    await setValue(wrapper, "provider-api-key", SECRET);

    await find(wrapper, "provider-test").trigger("click");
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

    const result = find(wrapper, "provider-test-result");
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
    await find(wrapper, "provider-test").trigger("click");
    await flushPromises();

    const result = find(wrapper, "provider-test-result");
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
    await find(wrapper, "provider-test").trigger("click");
    await flushPromises();
    expect(find(wrapper, "provider-test-result").text()).toContain(`连接失败 · ${label}：原因说明`);
  });

  it("请求进行中禁用按钮，重新测试会替换上一次的结果", async () => {
    let resolveFirst: (value: ConnectionTestResult) => void = () => {};
    mocks.testProviderConnection.mockImplementationOnce(
      () => new Promise<ConnectionTestResult>((resolve) => (resolveFirst = resolve)),
    );
    const wrapper = await openCreateForm();
    const button = find(wrapper, "provider-test");
    await button.trigger("click");
    await flushPromises();

    expect((button.element as HTMLButtonElement).disabled).toBe(true);
    expect(button.text()).toContain("测试中");
    expect(find(wrapper, "provider-test-result").exists()).toBe(false);

    resolveFirst(okResult("deepseek-chat"));
    await flushPromises();
    expect((button.element as HTMLButtonElement).disabled).toBe(false);
    expect(find(wrapper, "provider-test-result").text()).toContain("连接成功");

    mocks.testProviderConnection.mockResolvedValue(failedResult("timeout", "等待超时"));
    await button.trigger("click");
    await flushPromises();
    const result = find(wrapper, "provider-test-result");
    expect(result.text()).toContain("请求超时");
    expect(result.text()).not.toContain("连接成功");
  });

  it("模型名留空（本地引擎没拉到模型）：测试成功后把服务端选用的模型填回表单", async () => {
    mocks.testProviderConnection.mockResolvedValue(
      okResult("unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M", 181),
    );
    const wrapper = await openCreateForm("splash");

    await find(wrapper, "provider-test").trigger("click");
    await flushPromises();

    expect((mocks.testProviderConnection.mock.calls[0] as [ProviderInput])[0].model).toBe("");
    expect(inputValue(wrapper, "provider-model")).toBe("unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M");
    // 回填模型名是这次测试的产物，结果不能被它自己清掉。
    expect(find(wrapper, "provider-test-result").text()).toContain("连接成功");
  });

  it("表单值改了以后，上一次的测试结果不再可信，会清掉", async () => {
    mocks.testProviderConnection.mockResolvedValue(okResult("deepseek-chat"));
    const wrapper = await openCreateForm();
    await find(wrapper, "provider-test").trigger("click");
    await flushPromises();
    expect(find(wrapper, "provider-test-result").exists()).toBe(true);

    // 改 BaseURL / Key / 模型名都会清掉（后两项在「其他设置」里）。
    for (const [testId, value] of [
      ["provider-base-url", "https://api.deepseek.com/v1"],
      ["provider-api-key", "another-key-value-0000"],
      ["provider-model", "deepseek-reasoner"],
    ] as const) {
      await setValue(wrapper, testId, value);
      expect(find(wrapper, "provider-test-result").exists()).toBe(false);
      await find(wrapper, "provider-test").trigger("click");
      await flushPromises();
      expect(find(wrapper, "provider-test-result").exists()).toBe(true);
    }
  });

  it("改了 BaseURL 以后，按旧地址拉到的模型列表与错误提示会清掉", async () => {
    mocks.listRemoteModels.mockRejectedValue({ kind: "network", message: "连不上", status: null });
    const wrapper = await openCreateForm("splash");
    await find(wrapper, "provider-models-fetch").trigger("click");
    await flushPromises();
    expect(find(wrapper, "provider-models-error").text()).toContain("连不上");

    await setValue(wrapper, "provider-base-url", "http://127.0.0.1:18001/v1");
    expect(find(wrapper, "provider-models-error").exists()).toBe(false);

    mocks.listRemoteModels.mockResolvedValue([MODEL_PLACEHOLDER]);
    await find(wrapper, "provider-models-fetch").trigger("click");
    await flushPromises();
    expect(find(wrapper, "provider-model-select").exists()).toBe(true);
    await setValue(wrapper, "provider-base-url", "http://127.0.0.1:9999/v1");
    expect(find(wrapper, "provider-model-select").exists()).toBe(false);
  });

  it("模型名已填时不被测试结果覆盖", async () => {
    mocks.testProviderConnection.mockResolvedValue(okResult("server-side-alias"));
    const wrapper = await openCreateForm();
    await find(wrapper, "provider-test").trigger("click");
    await flushPromises();
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-chat");
  });

  it("BaseURL 不合法时不能测试", async () => {
    const wrapper = await openCreateForm("custom");
    await setValue(wrapper, "provider-base-url", "ftp://x");
    const button = find(wrapper, "provider-test");
    expect((button.element as HTMLButtonElement).disabled).toBe(true);
    await button.trigger("click");
    expect(mocks.testProviderConnection).not.toHaveBeenCalled();
  });

  it("编辑态：Key 留空时 apiKey 传 null、带上配置 id，由后端沿用已保存的 Key", async () => {
    seed(1, { name: "DeepSeek 主力" });
    mocks.testProviderConnection.mockResolvedValue(okResult("deepseek-chat"));
    const wrapper = await openPanel();
    await find(wrapper, "provider-edit-1").trigger("click");
    await find(wrapper, "provider-test").trigger("click");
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
    const wrapper = await openPanel();
    await find(wrapper, "provider-edit-1").trigger("click");
    const replacement = "sk-test-REPLACEMENT-1111-abcd";
    await setValue(wrapper, "provider-api-key", replacement);
    await find(wrapper, "provider-test").trigger("click");
    await flushPromises();

    expect((mocks.testProviderConnection.mock.calls[0] as [ProviderInput])[0].apiKey).toBe(
      replacement,
    );
    expect(mocks.saveModelProvider).not.toHaveBeenCalled();
    expect(backend.keys[1]).toBe(SECRET);
    expect(wrapper.html()).not.toContain(replacement);
  });

  it("列表项的「测试」用已保存的配置，结果内联显示且不改配置", async () => {
    seed(1, { name: "本地 Splash", providerType: "splash", baseUrl: DEFAULT_URLS.splash }, "");
    mocks.testProviderConnection.mockResolvedValue(okResult("local-model", 95));
    const wrapper = await openPanel();

    await find(wrapper, "provider-test-1").trigger("click");
    await flushPromises();

    expect(mocks.testProviderConnection).toHaveBeenCalledWith(
      {
        name: "本地 Splash",
        providerType: "splash",
        baseUrl: DEFAULT_URLS.splash,
        apiKey: null,
        model: "deepseek-chat",
        contextWindow: null,
        maxOutputTokens: null,
      },
      1,
    );
    const result = find(wrapper, "provider-test-result-1");
    expect(result.text()).toContain("连接成功");
    expect(result.text()).toContain("95 ms");
    expect(mocks.saveModelProvider).not.toHaveBeenCalled();
  });

  it("命令意外 reject 时也显示原因，不留空", async () => {
    mocks.testProviderConnection.mockRejectedValue("command failed");
    const wrapper = await openCreateForm();
    await find(wrapper, "provider-test").trigger("click");
    await flushPromises();
    expect(find(wrapper, "provider-test-result").text()).toContain("command failed");
  });
});

describe("ProviderSettingsPanel 模型列表", () => {
  const MODEL = "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M";

  it("点「获取」：用表单的 BaseURL 与 Key 拉取，模型名为空时自动选第一个", async () => {
    // 打开 Splash 预设时的自动拉取什么都不返回：模型名留空。
    const wrapper = await openCreateForm("splash");
    expect(inputValue(wrapper, "provider-model")).toBe("");

    mocks.listRemoteModels.mockResolvedValue(["b-model", MODEL]);
    await find(wrapper, "provider-models-fetch").trigger("click");
    await flushPromises();

    expect(mocks.listRemoteModels).toHaveBeenLastCalledWith(DEFAULT_URLS.splash, "", null);
    const select = find(wrapper, "provider-model-select");
    expect(select.exists()).toBe(true);
    // 自动选中第一个之后，下拉的提示项变成「切换模型…」。
    expect(select.findAll("option").map((o) => o.text())).toEqual(["切换模型…", "b-model", MODEL]);
    expect(inputValue(wrapper, "provider-model")).toBe("b-model");
  });

  it("预填的默认模型已有值：拉取不覆盖它，可以从下拉切换", async () => {
    mocks.listRemoteModels.mockResolvedValue(["deepseek-chat", "deepseek-reasoner"]);
    const wrapper = await openCreateForm("deepseek");
    await openAdvanced(wrapper);
    await find(wrapper, "provider-models-fetch").trigger("click");
    await flushPromises();
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-chat");

    await find(wrapper, "provider-model-select").setValue("deepseek-reasoner");
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-reasoner");
  });

  it("手填的模型名不被拉取覆盖", async () => {
    mocks.listRemoteModels.mockResolvedValue(["b-model", MODEL]);
    const wrapper = await openCreateForm("splash");
    await setValue(wrapper, "provider-model", "手填的模型");
    await find(wrapper, "provider-models-fetch").trigger("click");
    await flushPromises();
    expect(inputValue(wrapper, "provider-model")).toBe("手填的模型");
  });

  it("编辑态：Key 留空时 apiKey 传 null，由后端沿用已保存的 Key", async () => {
    seed(1, { model: "" });
    mocks.listRemoteModels.mockResolvedValue([MODEL]);
    const wrapper = await openPanel();
    await find(wrapper, "provider-edit-1").trigger("click");
    await find(wrapper, "provider-models-fetch").trigger("click");
    await flushPromises();

    expect(mocks.listRemoteModels).toHaveBeenCalledWith(DEFAULT_URLS.deepseek, null, 1);
    expect(inputValue(wrapper, "provider-model")).toBe(MODEL);
  });

  it("获取失败：显示类别与原因，不替用户猜", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接到 http://127.0.0.1:18000/v1（Connection refused）。",
      status: null,
    });
    const wrapper = await openCreateForm("splash");
    await find(wrapper, "provider-models-fetch").trigger("click");
    await flushPromises();

    const error = find(wrapper, "provider-models-error");
    expect(error.text()).toContain("获取模型列表失败");
    expect(error.text()).toContain("网络错误");
    expect(error.text()).toContain("Connection refused");
    expect(find(wrapper, "provider-model-select").exists()).toBe(false);
  });

  it("服务在线但没有模型：提示，而不是留空让人猜", async () => {
    mocks.listRemoteModels.mockResolvedValue([]);
    const wrapper = await openCreateForm("deepseek");
    await find(wrapper, "provider-models-fetch").trigger("click");
    await flushPromises();
    expect(find(wrapper, "provider-models-error").text()).toContain("没有返回任何模型");
  });

  it("Splash 预设：连得上时自动拉取并填上模型，保存后直接成为「当前使用」", async () => {
    mocks.listRemoteModels.mockResolvedValue([MODEL]);
    const wrapper = await openPanel();

    await clickPreset(wrapper, "splash");

    expect(mocks.listRemoteModels).toHaveBeenCalledWith(DEFAULT_URLS.splash, "", null);
    expect(inputValue(wrapper, "provider-model")).toBe(MODEL);
    expect(find(wrapper, "provider-model-hint").exists()).toBe(false);

    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();
    const [, savedInput] = mocks.saveModelProvider.mock.calls[0] as [number | null, ProviderInput];
    expect(savedInput.model).toBe(MODEL);
    expect(savedInput.apiKey).toBe("");
    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(1);
    expect(radioChecked(wrapper, 1)).toBe(true);
  });

  it("Splash 预设：服务没启动时自动拉取静默失败，界面不报错", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接",
      status: null,
    });
    const wrapper = await openCreateForm("splash");

    expect(find(wrapper, "provider-models-error").exists()).toBe(false);
    expect(find(wrapper, "provider-model-select").exists()).toBe(false);
    expect(inputValue(wrapper, "provider-model")).toBe("");
    expect((find(wrapper, "provider-models-fetch").element as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("切到另一个预设会清掉上一个预设拉到的模型列表", async () => {
    mocks.listRemoteModels.mockResolvedValue([MODEL]);
    const wrapper = await openCreateForm("splash");
    expect(find(wrapper, "provider-model-select").exists()).toBe(true);

    await clickPreset(wrapper, "deepseek");
    expect(find(wrapper, "provider-model-select").exists()).toBe(false);
    // 默认模型回到这家预设的值，而不是留着本地引擎的模型名。
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-chat");
  });

  it("拉取进行中禁用「获取」按钮并显示进行中", async () => {
    let finish: (value: string[]) => void = () => {};
    mocks.listRemoteModels.mockImplementationOnce(
      () => new Promise<string[]>((resolve) => (finish = resolve)),
    );
    const wrapper = await openCreateForm("deepseek");
    const button = find(wrapper, "provider-models-fetch");
    await button.trigger("click");
    await flushPromises();

    expect((button.element as HTMLButtonElement).disabled).toBe(true);
    expect(button.text()).toContain("获取中");
    finish([MODEL]);
    await flushPromises();
    expect((button.element as HTMLButtonElement).disabled).toBe(false);
  });
});

// 页面缓存一节搬进了设置页（R1/T4），用例在 SettingsPage.test.ts。

describe("ProviderSettingsPanel 上下文窗口与最大输出（二期 C6）", () => {
  it("留空提交 null；填了提交数字；坏值报错且不能保存", async () => {
    const wrapper = await openCreateForm();
    await openAdvanced(wrapper);
    const save = find(wrapper, "provider-save");
    // 两个框都空着：可以保存，提交的是 null。
    expect(inputValue(wrapper, "provider-context-window")).toBe("");
    expect(inputValue(wrapper, "provider-max-output")).toBe("");
    expect((save.element as HTMLButtonElement).disabled).toBe(false);

    await setValue(wrapper, "provider-context-window", "1023");
    expect(find(wrapper, "provider-context-window-error").text()).toContain("1024 以上");
    await setValue(wrapper, "provider-max-output", "abc");
    expect(find(wrapper, "provider-max-output-error").text()).toContain("正整数");
    expect((save.element as HTMLButtonElement).disabled).toBe(true);
    // 0 也不是合法的最大输出。
    await setValue(wrapper, "provider-max-output", "0");
    expect(find(wrapper, "provider-max-output-error").exists()).toBe(true);

    await setValue(wrapper, "provider-context-window", "262144");
    await setValue(wrapper, "provider-max-output", "512");
    expect(find(wrapper, "provider-context-window-error").exists()).toBe(false);
    expect(find(wrapper, "provider-max-output-error").exists()).toBe(false);
    expect(find(wrapper, "provider-context-window-hint").text()).toContain("压缩");
    expect((save.element as HTMLButtonElement).disabled).toBe(false);
    await save.trigger("submit");
    await flushPromises();

    const input = (mocks.saveModelProvider.mock.calls[0] as [number | null, ProviderInput])[1];
    expect(input.contextWindow).toBe(262144);
    expect(input.maxOutputTokens).toBe(512);
    // 保存后回到编辑态，回填的还是刚存进去的值。
    expect(inputValue(wrapper, "provider-context-window")).toBe("262144");
    expect(inputValue(wrapper, "provider-max-output")).toBe("512");
  });

  it("新建时两个框留空保存：提交的是 null", async () => {
    const wrapper = await openCreateForm();
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();
    const input = (mocks.saveModelProvider.mock.calls[0] as [number | null, ProviderInput])[1];
    expect(input.contextWindow).toBeNull();
    expect(input.maxOutputTokens).toBeNull();
  });

  it("编辑时回填已保存的值；清掉再保存就回到缺省", async () => {
    seed(1, { contextWindow: 262144, maxOutputTokens: 4096 });
    const wrapper = await openPanel();
    await find(wrapper, "provider-edit-1").trigger("click");
    expect(inputValue(wrapper, "provider-context-window")).toBe("262144");
    expect(inputValue(wrapper, "provider-max-output")).toBe("4096");

    await setValue(wrapper, "provider-context-window", "");
    await setValue(wrapper, "provider-max-output", "");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    const input = (mocks.saveModelProvider.mock.calls[0] as [number, ProviderInput])[1];
    expect(input.contextWindow).toBeNull();
    expect(input.maxOutputTokens).toBeNull();
    expect(backend.rows[0]?.contextWindow).toBeNull();
  });
});
