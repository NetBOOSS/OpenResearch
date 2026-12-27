import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import ProviderSettingsPanel from "../ProviderSettingsPanel.vue";
import {
  type ConnectionTestResult,
  type LlmErrorKind,
  type ModelProvider,
  type ProviderInput,
  maskKeyForDisplay,
} from "../../../api/providers";

enableAutoUnmount(afterEach);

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

const PRESET_LABELS = [
  "DeepSeek",
  "智谱",
  "TokenPlus",
  "Moonshot / Kimi",
  "阿里通义",
  "SiliconFlow",
  "OpenRouter",
  "Splash",
  "自定义",
];

const MODEL_PLACEHOLDER = "unsloth/Qwen4-35B-A3B-GGUF:UD-Q4_K_M";

function row(id: number, overrides: Partial<ModelProvider> = {}): ModelProvider {
  return {
    id,
    name: `配置${id}`,
    providerType: "deepseek",
    baseUrl: DEFAULT_URLS.deepseek!,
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

/**
 * 挂到文档上（弹窗的聚焦、Esc、把焦点还给按钮都要真的在文档里才测得出）。
 * 弹窗 Teleport 到 body：这里换成原地渲染，wrapper.find 才找得到它。
 */
async function openPanel(): Promise<Wrapper> {
  const wrapper = mount(ProviderSettingsPanel, {
    attachTo: document.body,
    global: { stubs: { teleport: true } },
  });
  await flushPromises();
  return wrapper;
}

function find(wrapper: Wrapper, testId: string) {
  return wrapper.find(`[data-testid="${testId}"]`);
}

function text(wrapper: Wrapper, testId: string): string {
  return find(wrapper, testId).text();
}

function inputValue(wrapper: Wrapper, testId: string): string {
  return (find(wrapper, testId).element as HTMLInputElement).value;
}

function disabled(wrapper: Wrapper, testId: string): boolean {
  return (find(wrapper, testId).element as HTMLButtonElement).disabled;
}

async function setValue(wrapper: Wrapper, testId: string, value: string) {
  await find(wrapper, testId).setValue(value);
}

/** 点一下某个元素，等它带出来的异步事情做完。 */
async function click(wrapper: Wrapper, testId: string) {
  await find(wrapper, testId).trigger("click");
  await flushPromises();
}

/** 打开面板，点分区标题右边的「添加供应商」，进入添加弹窗（默认选中 DeepSeek）。 */
async function openAdd(): Promise<Wrapper> {
  const wrapper = await openPanel();
  await click(wrapper, "provider-add");
  return wrapper;
}

/** 添加弹窗里点某张预设卡。 */
async function clickPreset(wrapper: Wrapper, type: string) {
  await click(wrapper, `preset-${type}`);
}

/** 添加弹窗里粘贴 Key、点「添加并测试」。 */
async function addWithKey(wrapper: Wrapper, key = SECRET) {
  await setValue(wrapper, "provider-api-key", key);
  await find(wrapper, "provider-save").trigger("submit");
  await flushPromises();
}

/**
 * 元素和它的祖先都没有被 display:none 藏起来。
 * 不用 `isVisible()`：这个环境里它对隐藏节点也返回 true（空转的断言）。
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

/** 弹窗里按 Esc（焦点在名称输入框上，事件冒泡到弹窗）。 */
async function pressEscape(wrapper: Wrapper) {
  await find(wrapper, "provider-name").trigger("keydown", { key: "Escape" });
  await flushPromises();
}

beforeEach(() => {
  vi.clearAllMocks();
  backend.rows = [];
  backend.keys = {};
  backend.nextId = 1;
  installBackend();
  // 默认拉不到任何模型：点 Splash 预设时的自动拉取静默无事发生，不影响其它用例。
  mocks.listRemoteModels.mockResolvedValue([]);
  // 默认每次「添加并测试」都测不通（不触发「把模型名记进配置」那条支线）；要测通的用例自己设。
  mocks.testProviderConnection.mockResolvedValue(failedResult("network", "测试替身：没有网络"));
});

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

function savedCall(index: number): [number | null, ProviderInput] {
  return mocks.saveModelProvider.mock.calls[index] as [number | null, ProviderInput];
}

function testCall(index: number): [ProviderInput, number | null] {
  return mocks.testProviderConnection.mock.calls[index] as [ProviderInput, number | null];
}

describe("ProviderSettingsPanel 列表（一行一家）", () => {
  it("打开时加载供应商列表：地址与模型、打码的 Key 都在行上，在用的那条标「当前使用」，完整 Key 不出现", async () => {
    seed(1, { name: "DeepSeek 主力", isActive: true });
    seed(2, { name: "本地 Splash", providerType: "splash", baseUrl: DEFAULT_URLS.splash }, "");
    seed(3, { name: "智谱备用" });

    const wrapper = await openPanel();

    expect(text(wrapper, "provider-item-1")).toContain("DeepSeek 主力");
    expect(text(wrapper, "provider-url-1")).toBe(DEFAULT_URLS.deepseek);
    expect(text(wrapper, "provider-model-1")).toBe("deepseek-chat");
    expect(text(wrapper, "provider-key-1")).toBe(SECRET_MASKED);
    expect(text(wrapper, "active-badge")).toBe("当前使用");
    // 在用的那行没有「设为当前」。
    expect(find(wrapper, "provider-active-1").exists()).toBe(false);

    // 本地引擎没设 Key：写明本来就可以不填；没填模型的那一行见下面的用例。
    expect(text(wrapper, "provider-item-2")).toContain("Splash");
    expect(text(wrapper, "provider-key-2")).toBe("未设置（可选）");

    // 第三行没在用：标签的位置是一个「设为当前」。
    expect(text(wrapper, "provider-active-3")).toBe("设为当前");
    expect(text(wrapper, "provider-item-3")).not.toContain("当前使用");

    expect(wrapper.html()).not.toContain(SECRET);
    expect(find(wrapper, "provider-api-key").exists()).toBe(false);
    expect(mocks.listModelProviders).toHaveBeenCalledTimes(1);
  });

  it("名称、地址、模型放不下时截断，完整的写在悬停提示里", async () => {
    const longModel = "deepseek-ai/DeepSeek-V4-Flash-Thinking-very-long-suffix";
    seed(1, {
      name: "一个特别特别特别特别长的配置名称",
      baseUrl: "https://example.com/" + "a".repeat(80),
      model: longModel,
    });

    const wrapper = await openPanel();
    expect(find(wrapper, "provider-item-1").find(".pv-title").attributes("title")).toBe(
      "一个特别特别特别特别长的配置名称",
    );
    expect(find(wrapper, "provider-url-1").attributes("title")).toContain("a".repeat(80));
    expect(text(wrapper, "provider-model-1")).toBe(longModel);
  });

  it("列表为空时提示点「添加供应商」", async () => {
    const wrapper = await openPanel();
    expect(wrapper.text()).toContain("还没有供应商");
    expect(find(wrapper, "provider-form").exists()).toBe(false);
  });

  it("加载失败时显示错误而不是抛出", async () => {
    mocks.listModelProviders.mockRejectedValueOnce("db locked");
    const wrapper = await openPanel();
    expect(text(wrapper, "provider-list-error")).toContain("加载配置失败");
  });
});

describe("ProviderSettingsPanel 添加弹窗", () => {
  it("点「添加供应商」打开弹窗：九张预设卡（没有 Ollama），默认选中第一张，表单已经按它填好", async () => {
    const wrapper = await openAdd();

    expect(find(wrapper, "provider-form").exists()).toBe(true);
    expect(text(wrapper, "provider-form-title")).toContain("添加供应商");
    expect(text(wrapper, "provider-form-tag")).toBe("MODEL");

    const labels = wrapper.findAll(".preset2").map((card) => card.find(".pv-name").text());
    expect(labels).toEqual(PRESET_LABELS);
    // 卡上第二行是去掉协议头的默认地址；自定义还没有地址，提示填入。
    expect(find(wrapper, "preset-deepseek").find(".pv-url").text()).toBe("api.deepseek.com");
    expect(find(wrapper, "preset-qwen").find(".pv-url").text()).toBe(
      "dashscope.aliyuncs.com/compatible-mode/v1",
    );
    expect(find(wrapper, "preset-custom").find(".pv-url").text()).toBe("填入 BaseURL");

    expect(find(wrapper, "preset-deepseek").classes()).toContain("is-current");
    expect(find(wrapper, "preset-deepseek").attributes("aria-checked")).toBe("true");
    expect(find(wrapper, "preset-zhipu").classes()).not.toContain("is-current");

    expect(inputValue(wrapper, "provider-name")).toBe("DeepSeek");
    expect(inputValue(wrapper, "provider-base-url")).toBe(DEFAULT_URLS.deepseek);
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-chat");
    // 四个常用字段的顺序照原型：名称 / BaseURL / APIKEY / 默认模型名。
    const order = wrapper
      .findAll(".mfield label")
      .map((label) => label.text().replace(" *", "").replace("（可留空）", ""));
    expect(order).toEqual(["名称", "BaseURL", "APIKEY", "默认模型名"]);
    expect(text(wrapper, "provider-save")).toBe("添加并测试");
  });

  it("云端预设只差 Key：打开后光标直接落在 Key 输入框上，粘贴即可", async () => {
    const wrapper = await openAdd();
    expect(document.activeElement).toBe(find(wrapper, "provider-api-key").element);
  });

  it.each(CLOUD_PRESETS)(
    "点「%s」卡：描边跟过去，名称、地址、默认模型都已填好",
    async (type, label, url, model) => {
      const wrapper = await openAdd();
      await clickPreset(wrapper, type);

      expect(find(wrapper, `preset-${type}`).classes()).toContain("is-current");
      // 描边只跟着最后点的那一张走。
      const current = wrapper.findAll(".preset2.is-current");
      expect(current).toHaveLength(1);
      expect(current[0]?.attributes("data-testid")).toBe(`preset-${type}`);
      expect(inputValue(wrapper, "provider-name")).toBe(label);
      expect(inputValue(wrapper, "provider-base-url")).toBe(url);
      expect(inputValue(wrapper, "provider-model")).toBe(model);
      expect(find(wrapper, `preset-${type}`).find(".pv-url").text()).toBe(
        url.replace(/^https?:\/\//u, ""),
      );
      // 「其他设置」收着，四个常用字段都看得见；要填的 Key 必填。
      expect(advancedShown(wrapper)).toBe(false);
      for (const testId of [
        "provider-name",
        "provider-base-url",
        "provider-api-key",
        "provider-model",
      ] as const) {
        expect(shown(wrapper, testId), testId).toBe(true);
      }
      expect(text(wrapper, "provider-key-state")).toContain("必填");
      // 云端预设不会自动拉模型列表（没有 Key 时必然失败，没有意义）。
      expect(mocks.listRemoteModels).not.toHaveBeenCalled();
    },
  );

  it("本地引擎与自定义：Key 可留空，没有「必填」", async () => {
    for (const type of ["splash", "custom"]) {
      const wrapper = await openAdd();
      await clickPreset(wrapper, type);
      expect(text(wrapper, "provider-key-state")).toBe("可留空");
      expect(find(wrapper, "provider-api-key").attributes("placeholder")).toBe("可选");
      wrapper.unmount();
    }
  });

  it("主流程：点预设 → 只粘贴 Key →「添加并测试」：保存、关窗、成为「当前使用」，并自动测一次连接", async () => {
    mocks.testProviderConnection.mockResolvedValue(okResult("glm-4-flash", 181));
    const wrapper = await openAdd();
    await clickPreset(wrapper, "zhipu");
    await setValue(wrapper, "provider-api-key", SECRET);
    // 输入时的预览也是打码的。
    expect(text(wrapper, "provider-key-state")).toBe(`将保存：${SECRET_MASKED}`);

    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(1);
    const [id, input] = savedCall(0);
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

    // 弹窗关了：输入框里的 Key 不留在页面上。
    expect(find(wrapper, "provider-form").exists()).toBe(false);
    expect(wrapper.find('input[type="password"]').exists()).toBe(false);
    expect(wrapper.html()).not.toContain(SECRET);

    // 列表里有了新供应商，Key 是打码串，并且成为「当前使用」。
    expect(text(wrapper, "provider-item-1")).toContain("glm-4-flash");
    expect(text(wrapper, "provider-key-1")).toBe(SECRET_MASKED);
    expect(text(wrapper, "active-badge")).toBe("当前使用");
    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(1);
    expect(wrapper.emitted("changed")).toHaveLength(1);

    // 接着用存好的配置测了一次连接：Key 由后端沿用（前端传 null），结果落在这一行。
    expect(mocks.testProviderConnection).toHaveBeenCalledTimes(1);
    const [testInput, providerId] = testCall(0);
    expect(providerId).toBe(1);
    expect(testInput).toEqual({
      name: "智谱",
      providerType: "zhipu",
      baseUrl: DEFAULT_URLS.zhipu,
      apiKey: null,
      model: "glm-4-flash",
      contextWindow: null,
      maxOutputTokens: null,
    });
    expect(text(wrapper, "provider-test-result-1")).toBe("✓ 181 ms");
    expect(find(wrapper, "provider-test-result-1").classes()).toContain("is-ok");
    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(1);
  });

  it("已经有一份在用时，新加的不会抢走「当前使用」", async () => {
    seed(1, { name: "在用", isActive: true });
    const wrapper = await openAdd();
    await addWithKey(wrapper);

    expect(mocks.setActiveModelProvider).not.toHaveBeenCalled();
    expect(text(wrapper, "provider-item-2")).not.toContain("当前使用");
    expect(text(wrapper, "provider-active-2")).toBe("设为当前");
    expect(find(wrapper, "provider-item-1").find('[data-testid="active-badge"]').exists()).toBe(
      true,
    );
  });

  it("添加时切到另一个预设：名称、地址、默认模型跟着换", async () => {
    const wrapper = await openAdd();
    await clickPreset(wrapper, "qwen");

    expect(inputValue(wrapper, "provider-name")).toBe("阿里通义");
    expect(inputValue(wrapper, "provider-base-url")).toBe(DEFAULT_URLS.qwen);
    expect(inputValue(wrapper, "provider-model")).toBe("qwen-plus");
  });

  it("用户自己改过的模型名不被预设切换覆盖；名称没人改过就跟着预设走", async () => {
    const wrapper = await openAdd();
    await setValue(wrapper, "provider-model", "deepseek-reasoner");

    await clickPreset(wrapper, "zhipu");
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-reasoner");
    expect(inputValue(wrapper, "provider-name")).toBe("智谱");

    await clickPreset(wrapper, "deepseek");
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-reasoner");
    expect(inputValue(wrapper, "provider-name")).toBe("DeepSeek");
  });

  it("连点两个预设：以最后一次点的为准，先到的地址不会盖上来", async () => {
    let releaseDeepseek: (url: string) => void = () => {};
    mocks.defaultProviderBaseUrl.mockImplementation((type: string) =>
      type === "deepseek"
        ? new Promise<string>((resolve) => (releaseDeepseek = resolve))
        : Promise.resolve(DEFAULT_URLS[type] ?? ""),
    );
    const wrapper = await openPanel();
    await find(wrapper, "provider-add").trigger("click");
    await find(wrapper, "preset-deepseek").trigger("click");
    await find(wrapper, "preset-zhipu").trigger("click");
    await flushPromises();
    releaseDeepseek(DEFAULT_URLS.deepseek);
    await flushPromises();

    expect(inputValue(wrapper, "provider-base-url")).toBe(DEFAULT_URLS.zhipu);
    expect(inputValue(wrapper, "provider-name")).toBe("智谱");
    expect(inputValue(wrapper, "provider-model")).toBe("glm-4-flash");
  });

  it("自定义预设不预填地址与模型：校验名称与 URL 格式，不合法时报错并禁用保存", async () => {
    const wrapper = await openAdd();
    await clickPreset(wrapper, "custom");

    expect(inputValue(wrapper, "provider-base-url")).toBe("");
    expect(text(wrapper, "provider-base-url-error")).toContain("不能为空");

    await setValue(wrapper, "provider-base-url", "ftp://example.com/v1");
    expect(text(wrapper, "provider-base-url-error")).toContain("http");

    expect(disabled(wrapper, "provider-save")).toBe(true);
    await find(wrapper, "provider-save").trigger("submit");
    expect(mocks.saveModelProvider).not.toHaveBeenCalled();

    await setValue(wrapper, "provider-base-url", "https://example.com/v1");
    await setValue(wrapper, "provider-name", "   ");
    expect(text(wrapper, "provider-name-error")).toContain("不能为空");
    expect(disabled(wrapper, "provider-save")).toBe(true);
    await setValue(wrapper, "provider-name", "我的中转");
    expect(find(wrapper, "provider-name-error").exists()).toBe(false);
    expect(disabled(wrapper, "provider-save")).toBe(false);
  });

  it("后端拒绝保存时：弹窗留着、写明原因，填过的 Key 不清（改一下就能重试）", async () => {
    const wrapper = await openAdd();
    await addWithKey(wrapper, "sk-bad-key-value-0000");

    expect(text(wrapper, "provider-form-error")).toContain("Key 格式不正确");
    expect(find(wrapper, "provider-form").exists()).toBe(true);
    expect(inputValue(wrapper, "provider-api-key")).toBe("sk-bad-key-value-0000");
    expect(wrapper.emitted("changed")).toBeUndefined();
    expect(mocks.testProviderConnection).not.toHaveBeenCalled();
  });

  it("模型名留空可以保存，但不会成为「当前使用」：那一行标「未设模型」，也没有「设为当前」", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接",
      status: null,
    });
    mocks.testProviderConnection.mockResolvedValue(failedResult("network", "无法连接"));
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    expect(savedCall(0)[1]?.providerType).toBe("splash");
    expect(savedCall(0)[1]?.model).toBe("");
    expect(mocks.setActiveModelProvider).not.toHaveBeenCalled();
    expect(text(wrapper, "provider-model-1")).toBe("未设置模型");
    const tag = find(wrapper, "provider-active-1");
    expect(tag.text()).toBe("未设模型");
    // 不是按钮：点了也不调后端。
    expect(tag.element.tagName).toBe("SPAN");
    expect(tag.attributes("title")).toContain("还没有模型名");
    await tag.trigger("click");
    expect(mocks.setActiveModelProvider).not.toHaveBeenCalled();
  });
});

describe("ProviderSettingsPanel 其他设置（上下文窗口 / 最大输出）", () => {
  it("默认收着：点开展开上下文窗口与最大输出，再点收起", async () => {
    const wrapper = await openAdd();
    const toggle = find(wrapper, "provider-advanced-toggle");
    expect(toggle.text()).toContain("其他设置");
    expect(advancedShown(wrapper)).toBe(false);
    expect(shown(wrapper, "provider-context-window"), "context").toBe(false);
    expect(shown(wrapper, "provider-max-output"), "output").toBe(false);

    await openAdvanced(wrapper);
    expect(advancedShown(wrapper)).toBe(true);
    expect(shown(wrapper, "provider-context-window")).toBe(true);
    expect(shown(wrapper, "provider-max-output")).toBe(true);

    await openAdvanced(wrapper);
    expect(advancedShown(wrapper)).toBe(false);
  });

  it("里面有错时收不起来：保存按钮点不动的原因得看得见", async () => {
    const wrapper = await openAdd();
    await openAdvanced(wrapper);
    await setValue(wrapper, "provider-context-window", "1023");
    expect(text(wrapper, "provider-context-window-error")).toContain("1024 以上");

    // 有错时怎么点都收不起来，按钮上写明有几项要改。
    // （只点一下：点两下会自己抵消，测不出「强制展开」这行逻辑。）
    await openAdvanced(wrapper);
    expect(advancedShown(wrapper)).toBe(true);
    expect(text(wrapper, "provider-advanced-toggle")).toContain("1 项要改");
    expect(disabled(wrapper, "provider-save")).toBe(true);

    await setValue(wrapper, "provider-context-window", "131072");
    expect(text(wrapper, "provider-advanced-toggle")).not.toContain("项要改");
    // 错误一改掉，就按用户刚才点的意思收起。
    expect(advancedShown(wrapper)).toBe(false);
  });
});

describe("ProviderSettingsPanel 添加并测试：结果落在行上", () => {
  it("测试失败：配置照样留着，行上写类别，完整原因写在行下，可以在行上重试", async () => {
    const reason = "鉴权失败，API Key 无效、无权限或与该服务商不匹配。";
    mocks.testProviderConnection.mockResolvedValueOnce(failedResult("auth", reason, 401));
    const wrapper = await openAdd();
    await addWithKey(wrapper);

    // 失败也保留：配置在列表里。
    expect(backend.rows).toHaveLength(1);
    expect(find(wrapper, "provider-item-1").exists()).toBe(true);

    const result = find(wrapper, "provider-test-result-1");
    expect(result.text()).toBe("✗ 鉴权失败");
    expect(result.classes()).toContain("is-failed");
    expect(result.attributes("data-kind")).toBe("auth");
    expect(text(wrapper, "provider-test-detail-1")).toBe(`连接失败 · 鉴权失败：${reason}`);

    // 重试：点行上的「测试连接」，这次通了；原因一行撤掉。
    mocks.testProviderConnection.mockResolvedValueOnce(okResult("deepseek-chat", 95));
    await click(wrapper, "provider-test-1");
    expect(text(wrapper, "provider-test-result-1")).toBe("✓ 95 ms");
    expect(find(wrapper, "provider-test-detail-1").exists()).toBe(false);
    // 重试只是再测一次，不重复保存。
    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(1);
    expect(testCall(1)[1]).toBe(1);
  });

  it.each([
    ["timeout", "请求超时"],
    ["network", "网络错误"],
    ["rateLimited", "请求受限"],
    ["api", "接口错误"],
  ] as const)("失败类别 %s 显示为「%s」", async (kind, label) => {
    mocks.testProviderConnection.mockResolvedValue(failedResult(kind, "原因说明"));
    const wrapper = await openAdd();
    await addWithKey(wrapper);
    expect(text(wrapper, "provider-test-result-1")).toBe(`✗ ${label}`);
    expect(text(wrapper, "provider-test-detail-1")).toBe(`连接失败 · ${label}：原因说明`);
  });

  it("测试进行中：那一行写「测试中…」，它的「测试连接」和「编辑」点不动；别的行照常能测、各出各的结果", async () => {
    let finishSecond: (value: ConnectionTestResult) => void = () => {};
    mocks.testProviderConnection.mockImplementation((input: ProviderInput) =>
      input.name === "B"
        ? new Promise<ConnectionTestResult>((resolve) => (finishSecond = resolve))
        : Promise.resolve(okResult("deepseek-chat")),
    );
    seed(1, { name: "A", isActive: true });
    seed(2, { name: "B" });

    const wrapper = await openPanel();
    await find(wrapper, "provider-test-2").trigger("click");
    await flushPromises();

    expect(text(wrapper, "provider-test-2")).toBe("测试中…");
    expect(disabled(wrapper, "provider-test-2")).toBe(true);
    expect(disabled(wrapper, "provider-edit-2")).toBe(true);
    expect(find(wrapper, "provider-test-result-2").exists()).toBe(false);

    // 另一行不受影响：接着测，先出它的结果。
    await click(wrapper, "provider-test-1");
    expect(text(wrapper, "provider-test-1")).toBe("测试连接");
    expect(text(wrapper, "provider-test-result-1")).toBe("✓ 123 ms");
    expect(text(wrapper, "provider-test-2")).toBe("测试中…");

    finishSecond(failedResult("timeout", "等待超时"));
    await flushPromises();
    expect(text(wrapper, "provider-test-2")).toBe("测试连接");
    expect(disabled(wrapper, "provider-edit-2")).toBe(false);
    expect(text(wrapper, "provider-test-result-2")).toBe("✗ 请求超时");
    expect(text(wrapper, "provider-test-result-1")).toBe("✓ 123 ms");
  });

  it("别的行还在测的时候「添加并测试」：新加的那条照样测，不会被排队丢掉", async () => {
    let finishFirst: (value: ConnectionTestResult) => void = () => {};
    mocks.testProviderConnection.mockImplementation(
      (_input: ProviderInput, providerId: number | null) =>
        providerId === 1
          ? new Promise<ConnectionTestResult>((resolve) => (finishFirst = resolve))
          : Promise.resolve(okResult("deepseek-chat", 77)),
    );
    seed(1, { isActive: true });

    const wrapper = await openPanel();
    await find(wrapper, "provider-test-1").trigger("click");
    await flushPromises();
    expect(text(wrapper, "provider-test-1")).toBe("测试中…");

    await click(wrapper, "provider-add");
    await addWithKey(wrapper);

    expect(mocks.testProviderConnection).toHaveBeenCalledTimes(2);
    expect(text(wrapper, "provider-test-result-2")).toBe("✓ 77 ms");
    expect(text(wrapper, "provider-test-1")).toBe("测试中…");

    finishFirst(okResult("deepseek-chat"));
    await flushPromises();
    expect(text(wrapper, "provider-test-result-1")).toBe("✓ 123 ms");
  });

  it("模型名留空（本地引擎没拉到模型）：测试连上后把服务端选用的模型记进配置，并设为「当前使用」", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接",
      status: null,
    });
    mocks.testProviderConnection.mockResolvedValue(okResult(MODEL_PLACEHOLDER, 181));
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");
    expect(inputValue(wrapper, "provider-model")).toBe("");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    // 第一次保存时模型名是空的；测试也是带着空模型名发的。
    expect(savedCall(0)[1]?.model).toBe("");
    expect(testCall(0)[0]?.model).toBe("");
    // 连上以后：服务端选的模型记进配置（只改模型名，Key 不动），它成为「当前使用」。
    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(2);
    const [id, patch] = savedCall(1);
    expect(id).toBe(1);
    expect(patch.model).toBe(MODEL_PLACEHOLDER);
    expect(patch.apiKey).toBeNull();
    expect(text(wrapper, "provider-model-1")).toBe(MODEL_PLACEHOLDER);
    expect(text(wrapper, "active-badge")).toBe("当前使用");
    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(1);
    expect(wrapper.emitted("changed")).toHaveLength(2);
  });

  it("已经有在用的配置时，测试后补上的模型不会抢走「当前使用」", async () => {
    seed(1, { isActive: true });
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接",
      status: null,
    });
    mocks.testProviderConnection.mockResolvedValue(okResult(MODEL_PLACEHOLDER));
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    expect(text(wrapper, "provider-model-2")).toBe(MODEL_PLACEHOLDER);
    expect(mocks.setActiveModelProvider).not.toHaveBeenCalled();
    expect(text(wrapper, "provider-item-2")).not.toContain("当前使用");
  });

  it("模型名没空着时，测试结果不改配置", async () => {
    mocks.testProviderConnection.mockResolvedValue(okResult("deepseek-chat"));
    const wrapper = await openAdd();
    await addWithKey(wrapper);
    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(1);
  });

  it("把模型名记进配置失败：连接结果照常显示，原因写在列表上", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接",
      status: null,
    });
    mocks.testProviderConnection.mockResolvedValue(okResult(MODEL_PLACEHOLDER));
    // 第一次保存（添加）成功，第二次（记模型名）被后端拒绝。
    const impl = mocks.saveModelProvider.getMockImplementation()!;
    let calls = 0;
    mocks.saveModelProvider.mockImplementation(async (id: number | null, input: ProviderInput) => {
      calls += 1;
      if (calls === 2) {
        throw new Error("db locked");
      }
      return impl(id, input);
    });
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    expect(mocks.saveModelProvider).toHaveBeenCalledTimes(2);
    expect(text(wrapper, "provider-test-result-1")).toBe("✓ 123 ms");
    expect(text(wrapper, "provider-list-error")).toContain("模型名没能记进配置");
    expect(text(wrapper, "provider-list-error")).toContain("db locked");
    expect(mocks.setActiveModelProvider).not.toHaveBeenCalled();
  });

  it("测试命令意外 reject 时也显示原因，不留空", async () => {
    mocks.testProviderConnection.mockRejectedValue("command failed");
    const wrapper = await openAdd();
    await addWithKey(wrapper);
    expect(text(wrapper, "provider-test-result-1")).toBe("✗ 接口错误");
    expect(text(wrapper, "provider-test-detail-1")).toContain("command failed");
  });
});

describe("ProviderSettingsPanel Key 的前缀格", () => {
  it("输入的 Key 以 sk- 开头才出现；不带 sk- 的没有这一格（输入框里始终是完整的 Key）", async () => {
    const wrapper = await openAdd();
    expect(find(wrapper, "provider-key-prefix").exists()).toBe(false);
    await setValue(wrapper, "provider-api-key", SECRET);
    expect(text(wrapper, "provider-key-prefix")).toBe("sk-");
    expect(inputValue(wrapper, "provider-api-key")).toBe(SECRET);
    wrapper.unmount();

    const zhipu = await openAdd();
    await clickPreset(zhipu, "zhipu");
    const key = "0123456789abcdef.abcdefghijklmnopqrstuv";
    await setValue(zhipu, "provider-api-key", key);
    expect(find(zhipu, "provider-key-prefix").exists()).toBe(false);
    await find(zhipu, "provider-save").trigger("submit");
    await flushPromises();
    expect(savedCall(0)[1]?.apiKey).toBe(key);
  });

  it("编辑一份存着 sk- 开头 Key 的配置：输入框空着也显示前缀；点了清除就撤掉", async () => {
    seed(1);
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-1");

    expect(text(wrapper, "provider-key-prefix")).toBe("sk-");
    expect(inputValue(wrapper, "provider-api-key")).toBe("");

    await click(wrapper, "provider-key-clear");
    expect(find(wrapper, "provider-key-prefix").exists()).toBe(false);
  });
});

describe("ProviderSettingsPanel 编辑", () => {
  it("打开编辑：标题写「编辑供应商」，没有预设区；字段预填，其他设置收着，Key 输入框为空并提示保持不变", async () => {
    seed(1, { name: "DeepSeek 主力", model: "deepseek-chat" });
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-1");

    expect(text(wrapper, "provider-form-title")).toContain("编辑供应商");
    expect(text(wrapper, "provider-form-tag")).toBe("DeepSeek");
    expect(find(wrapper, "provider-form").find(".preset2").exists()).toBe(false);
    expect(inputValue(wrapper, "provider-name")).toBe("DeepSeek 主力");
    expect(inputValue(wrapper, "provider-base-url")).toBe(DEFAULT_URLS.deepseek);
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-chat");
    expect(advancedShown(wrapper)).toBe(false);
    expect(inputValue(wrapper, "provider-api-key")).toBe("");
    expect(find(wrapper, "provider-api-key").attributes("placeholder")).toBe("留空保持不变");
    expect(text(wrapper, "provider-key-state")).toBe(`已保存：${SECRET_MASKED}`);
    expect(text(wrapper, "provider-save")).toBe("保存并测试");
    expect(wrapper.html()).not.toContain(SECRET);
    // 光标落在名称上（编辑没有「只差 Key」这一说）。
    expect(document.activeElement).toBe(find(wrapper, "provider-name").element);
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
    expect(text(wrapper, "provider-item-1")).toContain("Ollama");
    expect(text(wrapper, "provider-key-1")).toBe("未设置（可选）");

    await click(wrapper, "provider-edit-1");
    expect(inputValue(wrapper, "provider-name")).toBe("旧 Ollama");
    expect(inputValue(wrapper, "provider-base-url")).toBe("http://localhost:11434/v1");
    expect(inputValue(wrapper, "provider-model")).toBe("qwen3:8b");
    expect(text(wrapper, "provider-form-tag")).toBe("Ollama");

    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();
    const [id, input] = savedCall(0);
    expect(id).toBe(1);
    expect(input.providerType).toBe("ollama");
    expect(input.apiKey).toBeNull();
  });

  it("Key 留空保存：apiKey 传 null，已保存的 Key 不变；随后用这份配置测连接", async () => {
    mocks.testProviderConnection.mockResolvedValue(okResult("deepseek-reasoner"));
    seed(1);
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-1");
    await setValue(wrapper, "provider-model", "deepseek-reasoner");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    const [id, input] = savedCall(0);
    expect(id).toBe(1);
    expect(input.apiKey).toBeNull();
    expect(input.model).toBe("deepseek-reasoner");
    expect(backend.keys[1]).toBe(SECRET);

    expect(mocks.testProviderConnection).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: null, baseUrl: DEFAULT_URLS.deepseek }),
      1,
    );
    expect(find(wrapper, "provider-form").exists()).toBe(false);
    expect(wrapper.html()).not.toContain(SECRET);
  });

  it("输入新 Key 保存：提交新值；再打开点清除：提交空串", async () => {
    seed(1);
    const replacement = "sk-test-REPLACEMENT-1111-abcd";
    const wrapper = await openPanel();

    await click(wrapper, "provider-edit-1");
    expect(text(wrapper, "provider-key-prefix")).toBe("sk-");
    await setValue(wrapper, "provider-api-key", replacement);
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();
    expect(savedCall(0)[1]?.apiKey).toBe(replacement);
    expect(backend.keys[1]).toBe(replacement);
    expect(wrapper.html()).not.toContain(replacement);

    await click(wrapper, "provider-edit-1");
    await click(wrapper, "provider-key-clear");
    expect(text(wrapper, "provider-key-state")).toContain("清除");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();
    expect(savedCall(1)[1]?.apiKey).toBe("");
    expect(text(wrapper, "provider-key-1")).toBe("未设置");
  });

  it("按 Esc 关窗，没保存的输入不留在页面上，焦点回到那一行的「编辑」上", async () => {
    seed(1);
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-1");
    await setValue(wrapper, "provider-api-key", SECRET);
    await setValue(wrapper, "provider-name", "没保存的名字");

    await pressEscape(wrapper);

    expect(find(wrapper, "provider-form").exists()).toBe(false);
    expect(wrapper.find('input[type="password"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain("没保存的名字");
    expect(document.activeElement).toBe(find(wrapper, "provider-edit-1").element);
  });

  it("保存进行中：Esc 和「取消」都不关窗（关了以后保存失败的原因就没地方显示了）", async () => {
    let finishSave: (value: ModelProvider) => void = () => {};
    const impl = mocks.saveModelProvider.getMockImplementation()!;
    mocks.saveModelProvider.mockImplementation((id: number | null, input: ProviderInput) => {
      if (id === null) {
        return new Promise<ModelProvider>((resolve) => (finishSave = resolve));
      }
      return impl(id, input);
    });
    const wrapper = await openAdd();
    await setValue(wrapper, "provider-api-key", SECRET);
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    expect(text(wrapper, "provider-save")).toBe("保存中…");
    expect(disabled(wrapper, "provider-cancel")).toBe(true);
    await pressEscape(wrapper);
    expect(find(wrapper, "provider-form").exists()).toBe(true);

    const saved = row(1, { name: "DeepSeek" });
    backend.rows.push(saved);
    finishSave(saved);
    await flushPromises();
    expect(find(wrapper, "provider-form").exists()).toBe(false);
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("「取消」关窗，Key 不留在页面里", async () => {
    const wrapper = await openAdd();
    await setValue(wrapper, "provider-api-key", SECRET);
    await click(wrapper, "provider-cancel");
    expect(find(wrapper, "provider-form").exists()).toBe(false);
    expect(wrapper.find('input[type="password"]').exists()).toBe(false);
  });

  it("离开设置页（卸载）再回来：未保存的输入清掉，回到没有弹窗的样子", async () => {
    const wrapper = await openAdd();
    await setValue(wrapper, "provider-api-key", SECRET);
    await setValue(wrapper, "provider-name", "没保存的名字");

    // 设置页是主区域视图：离开 = 卸载，回来 = 重新挂载。
    wrapper.unmount();
    const reopened = await openPanel();
    expect(find(reopened, "provider-form").exists()).toBe(false);
    expect(reopened.text()).not.toContain("没保存的名字");
  });
});

describe("ProviderSettingsPanel 当前使用", () => {
  it("点另一行的「设为当前」：它成为当前使用，原来那份退出，并通知父组件", async () => {
    seed(1, { name: "A", isActive: true });
    seed(2, { name: "B" });
    const wrapper = await openPanel();

    await click(wrapper, "provider-active-2");

    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(2);
    expect(text(wrapper, "provider-item-2")).toContain("当前使用");
    expect(text(wrapper, "provider-item-1")).not.toContain("当前使用");
    expect(text(wrapper, "provider-active-1")).toBe("设为当前");
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("切换失败时留在原来那份上，并显示原因", async () => {
    seed(1, { isActive: true });
    seed(2);
    mocks.setActiveModelProvider.mockRejectedValueOnce("切换失败");
    const wrapper = await openPanel();

    await click(wrapper, "provider-active-2");

    expect(text(wrapper, "provider-item-1")).toContain("当前使用");
    expect(text(wrapper, "provider-item-2")).not.toContain("当前使用");
    expect(text(wrapper, "provider-list-error")).toContain("切换失败");
    expect(wrapper.emitted("changed")).toBeUndefined();
  });

  it("切换进行中：「设为当前」暂时都点不动，不会连发两次", async () => {
    seed(1, { isActive: true });
    seed(2);
    seed(3);
    let release: () => void = () => {};
    mocks.setActiveModelProvider.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const wrapper = await openPanel();
    await find(wrapper, "provider-active-2").trigger("click");
    await flushPromises();
    expect(mocks.setActiveModelProvider).toHaveBeenCalledTimes(1);
    expect(disabled(wrapper, "provider-active-2")).toBe(true);
    expect(disabled(wrapper, "provider-active-3")).toBe(true);
    // 这时候再点另一行也不发第二次请求。
    await find(wrapper, "provider-active-3").trigger("click");
    expect(mocks.setActiveModelProvider).toHaveBeenCalledTimes(1);

    release();
    await flushPromises();
    expect(disabled(wrapper, "provider-active-3")).toBe(false);
  });
});

describe("ProviderSettingsPanel 删除（在「编辑」里）", () => {
  it("当前使用的那份：编辑弹窗里的「删除」点不动，说明原因", async () => {
    seed(1, { isActive: true });
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-1");

    expect(disabled(wrapper, "provider-delete")).toBe(true);
    expect(find(wrapper, "provider-delete").attributes("title")).toContain(
      "当前使用的配置不可删除",
    );
    expect(find(wrapper, "confirm-dialog").exists()).toBe(false);
  });

  it("删除其他配置要二次确认，确认后才调后端，弹窗一并关掉", async () => {
    seed(1, { isActive: true });
    seed(2, { name: "待删除" });
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-2");

    await click(wrapper, "provider-delete");
    const confirm = find(wrapper, "confirm-dialog");
    expect(confirm.exists()).toBe(true);
    expect(confirm.text()).toContain("待删除");
    expect(mocks.deleteModelProvider).not.toHaveBeenCalled();

    await click(wrapper, "confirm-cancel");
    expect(mocks.deleteModelProvider).not.toHaveBeenCalled();
    expect(find(wrapper, "confirm-dialog").exists()).toBe(false);
    // 取消了删除：编辑弹窗还在。
    expect(find(wrapper, "provider-form").exists()).toBe(true);

    await click(wrapper, "provider-delete");
    await click(wrapper, "confirm-ok");

    expect(mocks.deleteModelProvider).toHaveBeenCalledWith(2);
    expect(find(wrapper, "provider-item-2").exists()).toBe(false);
    expect(find(wrapper, "provider-item-1").exists()).toBe(true);
    expect(find(wrapper, "provider-form").exists()).toBe(false);
    expect(wrapper.emitted("changed")).toHaveLength(1);
  });

  it("删除确认框开着时按 Esc：只关确认框，编辑弹窗还在", async () => {
    seed(1);
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-1");
    await click(wrapper, "provider-delete");
    expect(find(wrapper, "confirm-dialog").exists()).toBe(true);

    await find(wrapper, "confirm-cancel").trigger("keydown", { key: "Escape" });

    expect(find(wrapper, "confirm-dialog").exists()).toBe(false);
    expect(find(wrapper, "provider-form").exists()).toBe(true);
  });

  it("后端拒绝删除（竞态下配置变成当前使用）时：弹窗留着，原因写在弹窗里", async () => {
    seed(1);
    mocks.deleteModelProvider.mockRejectedValueOnce("使用中的配置不可删除，请先切换到其他配置");
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-1");
    await click(wrapper, "provider-delete");
    await click(wrapper, "confirm-ok");

    expect(text(wrapper, "provider-form-error")).toContain("使用中的配置不可删除");
    expect(find(wrapper, "provider-item-1").exists()).toBe(true);
    expect(find(wrapper, "provider-form").exists()).toBe(true);
    expect(wrapper.emitted("changed")).toBeUndefined();
  });
});

describe("ProviderSettingsPanel 模型列表", () => {
  it("点「获取」：用表单的 BaseURL 与 Key 拉取，列表附在输入框下面（不再有第二个下拉框）", async () => {
    // 打开 Splash 预设时的自动拉取什么都不返回：模型名留空。
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");
    expect(inputValue(wrapper, "provider-model")).toBe("");

    mocks.listRemoteModels.mockResolvedValue(["b-model", MODEL_PLACEHOLDER]);
    await click(wrapper, "provider-models-fetch");

    expect(mocks.listRemoteModels).toHaveBeenLastCalledWith(DEFAULT_URLS.splash, "", null);
    // 内联列表直接列出拉到的名字；原来的 select 下拉没有了（R5/C5，owner 意见 21）。
    expect(find(wrapper, "provider-model-select").exists()).toBe(false);
    const options = wrapper.findAll('[data-testid="provider-model-option"]');
    expect(options.map((option) => option.text())).toEqual(["b-model", MODEL_PLACEHOLDER]);
    // 模型名还空着：自动填第一个，列表里它亮着。
    expect(inputValue(wrapper, "provider-model")).toBe("b-model");
    expect(options[0]?.classes()).toContain("is-current");
  });

  it("预填的默认模型已有值：拉取不覆盖它，点内联列表里的一项填进去", async () => {
    mocks.listRemoteModels.mockResolvedValue(["deepseek-chat", "deepseek-reasoner"]);
    const wrapper = await openAdd();
    await click(wrapper, "provider-models-fetch");
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-chat");
    expect(wrapper.findAll('[data-testid="provider-model-option"]')[0]?.classes()).toContain(
      "is-current",
    );

    await wrapper.findAll('[data-testid="provider-model-option"]')[1]!.trigger("click");
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-reasoner");
  });

  it("手填的模型名不被拉取覆盖", async () => {
    mocks.listRemoteModels.mockResolvedValue(["b-model", MODEL_PLACEHOLDER]);
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");
    await setValue(wrapper, "provider-model", "手填的模型");
    await click(wrapper, "provider-models-fetch");
    expect(inputValue(wrapper, "provider-model")).toBe("手填的模型");
  });

  it("编辑态：Key 留空时 apiKey 传 null，由后端沿用已保存的 Key", async () => {
    seed(1, { model: "" });
    mocks.listRemoteModels.mockResolvedValue([MODEL_PLACEHOLDER]);
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-1");
    await click(wrapper, "provider-models-fetch");

    expect(mocks.listRemoteModels).toHaveBeenCalledWith(DEFAULT_URLS.deepseek, null, 1);
    expect(inputValue(wrapper, "provider-model")).toBe(MODEL_PLACEHOLDER);
  });

  it("获取失败：显示类别与原因，不替用户猜", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接到 http://127.0.0.1:18000/v1（Connection refused）。",
      status: null,
    });
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");
    await click(wrapper, "provider-models-fetch");

    const error = text(wrapper, "provider-models-error");
    expect(error).toContain("获取模型列表失败");
    expect(error).toContain("网络错误");
    expect(error).toContain("Connection refused");
    expect(find(wrapper, "provider-model-options").exists()).toBe(false);
  });

  it("服务在线但没有模型：提示，而不是留空让人猜", async () => {
    mocks.listRemoteModels.mockResolvedValue([]);
    const wrapper = await openAdd();
    await click(wrapper, "provider-models-fetch");
    expect(text(wrapper, "provider-models-error")).toContain("没有返回任何模型");
  });

  it("Splash 预设：连得上时自动拉取并填上模型，添加后直接成为「当前使用」", async () => {
    mocks.listRemoteModels.mockResolvedValue([MODEL_PLACEHOLDER]);
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");

    expect(mocks.listRemoteModels).toHaveBeenCalledWith(DEFAULT_URLS.splash, "", null);
    expect(inputValue(wrapper, "provider-model")).toBe(MODEL_PLACEHOLDER);
    expect(find(wrapper, "provider-model-hint").exists()).toBe(false);

    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();
    expect(savedCall(0)[1]?.model).toBe(MODEL_PLACEHOLDER);
    expect(savedCall(0)[1]?.apiKey).toBe("");
    expect(mocks.setActiveModelProvider).toHaveBeenCalledWith(1);
    expect(text(wrapper, "active-badge")).toBe("当前使用");
  });

  it("Splash 预设：服务没启动时自动拉取静默失败，界面不报错", async () => {
    mocks.listRemoteModels.mockRejectedValue({
      kind: "network",
      message: "无法连接",
      status: null,
    });
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");

    expect(find(wrapper, "provider-models-error").exists()).toBe(false);
    expect(find(wrapper, "provider-model-options").exists()).toBe(false);
    expect(inputValue(wrapper, "provider-model")).toBe("");
    expect(disabled(wrapper, "provider-models-fetch")).toBe(false);
  });

  it("切到另一个预设会清掉上一个预设拉到的模型列表", async () => {
    mocks.listRemoteModels.mockResolvedValue([MODEL_PLACEHOLDER]);
    const wrapper = await openAdd();
    await clickPreset(wrapper, "splash");
    expect(find(wrapper, "provider-model-options").exists()).toBe(true);

    await clickPreset(wrapper, "deepseek");
    expect(find(wrapper, "provider-model-options").exists()).toBe(false);
    // 默认模型回到这家预设的值，而不是留着本地引擎的模型名。
    expect(inputValue(wrapper, "provider-model")).toBe("deepseek-chat");
  });

  it("拉取进行中禁用「获取」按钮并显示进行中", async () => {
    let finish: (value: string[]) => void = () => {};
    mocks.listRemoteModels.mockImplementationOnce(
      () => new Promise<string[]>((resolve) => (finish = resolve)),
    );
    const wrapper = await openAdd();
    await find(wrapper, "provider-models-fetch").trigger("click");
    await flushPromises();

    expect(disabled(wrapper, "provider-models-fetch")).toBe(true);
    expect(text(wrapper, "provider-models-fetch")).toContain("获取中");
    finish([MODEL_PLACEHOLDER]);
    await flushPromises();
    expect(disabled(wrapper, "provider-models-fetch")).toBe(false);
  });

  it("BaseURL 不合法时不能拉模型列表", async () => {
    const wrapper = await openAdd();
    await clickPreset(wrapper, "custom");
    await setValue(wrapper, "provider-base-url", "ftp://x");
    expect(disabled(wrapper, "provider-models-fetch")).toBe(true);
    await find(wrapper, "provider-models-fetch").trigger("click");
    expect(mocks.listRemoteModels).not.toHaveBeenCalled();
  });
});

describe("ProviderSettingsPanel 上下文窗口与最大输出（二期 C6）", () => {
  it("留空提交 null；填了提交数字；坏值报错且不能保存", async () => {
    const wrapper = await openAdd();
    await openAdvanced(wrapper);
    expect(inputValue(wrapper, "provider-context-window")).toBe("");
    expect(inputValue(wrapper, "provider-max-output")).toBe("");
    expect(disabled(wrapper, "provider-save")).toBe(false);

    await setValue(wrapper, "provider-context-window", "1023");
    expect(text(wrapper, "provider-context-window-error")).toContain("1024 以上");
    await setValue(wrapper, "provider-max-output", "abc");
    expect(text(wrapper, "provider-max-output-error")).toContain("正整数");
    expect(disabled(wrapper, "provider-save")).toBe(true);
    // 0 也不是合法的最大输出。
    await setValue(wrapper, "provider-max-output", "0");
    expect(find(wrapper, "provider-max-output-error").exists()).toBe(true);

    await setValue(wrapper, "provider-context-window", "262144");
    await setValue(wrapper, "provider-max-output", "512");
    expect(find(wrapper, "provider-context-window-error").exists()).toBe(false);
    expect(find(wrapper, "provider-max-output-error").exists()).toBe(false);
    expect(text(wrapper, "provider-context-window-hint")).toContain("压缩");
    expect(disabled(wrapper, "provider-save")).toBe(false);
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    const input = savedCall(0)[1];
    expect(input?.contextWindow).toBe(262144);
    expect(input?.maxOutputTokens).toBe(512);
    // 存进去的值在「编辑」里原样回填。
    await click(wrapper, "provider-edit-1");
    expect(inputValue(wrapper, "provider-context-window")).toBe("262144");
    expect(inputValue(wrapper, "provider-max-output")).toBe("512");
  });

  it("新建时两个框留空保存：提交的是 null", async () => {
    const wrapper = await openAdd();
    await addWithKey(wrapper);
    const input = savedCall(0)[1];
    expect(input?.contextWindow).toBeNull();
    expect(input?.maxOutputTokens).toBeNull();
  });

  it("编辑时回填已保存的值；清掉再保存就回到缺省", async () => {
    seed(1, { contextWindow: 262144, maxOutputTokens: 4096 });
    const wrapper = await openPanel();
    await click(wrapper, "provider-edit-1");
    expect(inputValue(wrapper, "provider-context-window")).toBe("262144");
    expect(inputValue(wrapper, "provider-max-output")).toBe("4096");

    await setValue(wrapper, "provider-context-window", "");
    await setValue(wrapper, "provider-max-output", "");
    await find(wrapper, "provider-save").trigger("submit");
    await flushPromises();

    const input = savedCall(0)[1];
    expect(input?.contextWindow).toBeNull();
    expect(input?.maxOutputTokens).toBeNull();
    expect(backend.rows[0]?.contextWindow).toBeNull();
  });
});
