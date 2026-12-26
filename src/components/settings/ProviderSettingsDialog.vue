<script setup lang="ts">
/**
 * 模型服务设置对话框（T5.1 设置页，T5.2 测试连接与模型列表拉取）。
 *
 * - 左：已保存的配置列表（Key 只显示打码串），启用 / 测试 / 编辑 / 删除（使用中不可删）。
 * - 右：新建或编辑表单。预设只负责预填 BaseURL，任何字段都可手改（自定义即全手填）；
 *   「获取」从服务的 /models 拉模型名，本地引擎（Splash / Ollama）连得上时自动拉一次；
 *   「测试连接」发一个最小请求，成功显示模型与延迟，失败显示类别与原因。
 * - 安全：完整 Key 只在「提交」那一刻经过这里；关闭表单即清空输入框，
 *   编辑时输入框留空表示保持原 Key，前端从头到尾拿不到已保存的完整 Key。
 */
import { computed, reactive, ref, watch } from "vue";
import {
  PROVIDER_PRESETS,
  type ConnectionTestResult,
  type ModelProvider,
  type ProviderInput,
  type ProviderType,
  connectionTestText,
  defaultProviderBaseUrl,
  deleteModelProvider,
  describeLlmError,
  listModelProviders,
  listRemoteModels,
  maskKeyForDisplay,
  presetOf,
  saveModelProvider,
  setActiveModelProvider,
  testProviderConnection,
} from "../../api/providers";
import ClaudeCliSettings from "./ClaudeCliSettings.vue";
import ExternalAgentSettings from "./ExternalAgentSettings.vue";
import PageCacheSettings from "./PageCacheSettings.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";

const props = defineProps<{
  /** 是否显示 */
  open: boolean;
}>();

const emit = defineEmits<{
  close: [];
  /** 配置增删改或切换了使用中的配置 */
  changed: [];
}>();

const providers = ref<ModelProvider[]>([]);
const listError = ref("");

/** idle = 表单空态；create = 新建；edit = 编辑某份配置 */
type Mode = "idle" | "create" | "edit";
const mode = ref<Mode>("idle");
const editingId = ref<number | null>(null);
/** 编辑对象已保存的打码 Key（输入框留空 = 保持不变） */
const savedKeyMasked = ref("");
/** 编辑时勾选了「清除已保存的 Key」 */
const keyWillClear = ref(false);

const form = reactive({
  name: "",
  providerType: "custom" as ProviderType,
  baseUrl: "",
  apiKey: "",
  model: "",
  /** 上下文窗口、最大输出（token 数）：输入框里是文本，空串 = 不设 */
  contextWindow: "",
  maxOutputTokens: "",
});
const formError = ref("");
const saving = ref(false);

/** 「获取」到的模型名（属于拉取那一刻的 BaseURL）；空数组 = 没有可选列表 */
const modelOptions = ref<string[]>([]);
const modelsLoading = ref(false);
const modelsError = ref("");

/** 表单里「测试连接」的结果 */
const testing = ref(false);
const testResult = ref<ConnectionTestResult | null>(null);

/** 列表项「测试」的结果，按配置 id 存 */
const itemTestingId = ref<number | null>(null);
const itemTestResults = ref<Record<number, ConnectionTestResult>>({});

/** 删除确认的目标 */
const deleteTarget = ref<ModelProvider | null>(null);

const currentPreset = computed(() => presetOf(form.providerType));
const isEdit = computed(() => mode.value === "edit");

const nameError = computed(() => (form.name.trim() === "" ? "配置名称不能为空" : ""));
const baseUrlError = computed(() => {
  const url = form.baseUrl.trim();
  if (url === "") {
    return "BaseURL 不能为空";
  }
  if (!/^https?:\/\//.test(url)) {
    return "BaseURL 必须以 http:// 或 https:// 开头";
  }
  return "";
});
/** token 数输入框的值：空串 = 不设（null）；不是整数返回 undefined。 */
function tokenCount(raw: string): number | null | undefined {
  const text = raw.trim();
  if (text === "") {
    return null;
  }
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    return undefined;
  }
  return Number(text);
}
const contextWindowError = computed(() => {
  const value = tokenCount(form.contextWindow);
  // 下限与后端一致（provider::MIN_CONTEXT_WINDOW）：再小的话压缩阈值算出来是负数。
  return value === undefined || (value !== null && value < 1024)
    ? "上下文窗口要填 1024 以上的整数（token 数），留空用缺省"
    : "";
});
const maxOutputError = computed(() => {
  const value = tokenCount(form.maxOutputTokens);
  return value === undefined || value === 0 ? "最大输出要填正整数（token 数），留空用缺省" : "";
});
const canSave = computed(
  () =>
    nameError.value === "" &&
    baseUrlError.value === "" &&
    contextWindowError.value === "" &&
    maxOutputError.value === "" &&
    !saving.value,
);
const modelMissing = computed(() => form.model.trim() === "");
/** 下拉框当前选中的值：模型名不在列表里时为空（显示提示项） */
const selectedModelOption = computed(() =>
  modelOptions.value.includes(form.model) ? form.model : "",
);

const keyPlaceholder = computed(() => {
  if (isEdit.value && savedKeyMasked.value !== "" && !keyWillClear.value) {
    return "留空保持不变";
  }
  return currentPreset.value.keyRequired ? "粘贴 API Key" : "可选";
});

/** Key 输入框下方的状态说明（只出现打码串） */
const keyStateText = computed(() => {
  const typed = form.apiKey.trim();
  if (typed !== "") {
    return `将保存：${maskKeyForDisplay(typed)}`;
  }
  if (isEdit.value) {
    if (keyWillClear.value) {
      return "保存后将清除已保存的 Key";
    }
    return savedKeyMasked.value === "" ? "未设置（可留空）" : `已保存：${savedKeyMasked.value}`;
  }
  return currentPreset.value.keyRequired ? "必填：从服务商控制台获取" : "可留空";
});

/** 预设切换的序号：连点两个预设时，只让最后一次点击的结果生效。 */
// 必须声明在下面的 watch 之前：watch 是 immediate 的，首次回调会同步跑到 clearForm。
let presetRequest = 0;

watch(
  () => props.open,
  (open) => {
    if (open) {
      void load();
    } else {
      clearForm();
    }
  },
  { immediate: true },
);

/**
 * 程序自己回填字段时置真：这不是用户在改，不该把刚得到的结果清掉。
 */
let autofilling = false;

/** 表单值一变，上一次的测试结果就不再可信，清掉。 */
watch(
  () => [form.baseUrl, form.apiKey, form.model, keyWillClear.value],
  () => {
    if (!autofilling) {
      testResult.value = null;
    }
  },
  { flush: "sync" },
);

/** 地址一变，按旧地址拉到的模型列表和它的错误提示都不再成立。 */
watch(
  () => form.baseUrl,
  () => {
    if (!autofilling) {
      modelOptions.value = [];
      modelsError.value = "";
    }
  },
  { flush: "sync" },
);

async function load() {
  try {
    providers.value = await listModelProviders();
    listError.value = "";
  } catch (e) {
    listError.value = `加载配置失败：${String(e)}`;
  }
}

/** 表单此刻对应的保存/测试输入。 */
function formInput(): ProviderInput {
  return {
    name: form.name.trim(),
    providerType: form.providerType,
    baseUrl: form.baseUrl.trim(),
    apiKey: currentApiKey(),
    model: form.model.trim(),
    contextWindow: tokenCount(form.contextWindow) ?? null,
    maxOutputTokens: tokenCount(form.maxOutputTokens) ?? null,
  };
}

/** Key 的提交语义：勾了清除 = 清空（""）；编辑时留空 = 保持原 Key（null）；其余 = 新值。 */
function currentApiKey(): string | null {
  const typed = form.apiKey.trim();
  return keyWillClear.value ? "" : typed === "" && isEdit.value ? null : typed;
}

/** 正在测试/编辑的那份配置 id（新建时为 null）：用来沿用已保存的 Key。 */
function currentProviderId(): number | null {
  return isEdit.value ? editingId.value : null;
}

function resetTransientState() {
  modelOptions.value = [];
  modelsError.value = "";
  testResult.value = null;
}

async function startCreate() {
  mode.value = "create";
  editingId.value = null;
  savedKeyMasked.value = "";
  keyWillClear.value = false;
  resetTransientState();
  formError.value = "";
  form.name = "";
  form.apiKey = "";
  form.model = "";
  form.contextWindow = "";
  form.maxOutputTokens = "";
  await applyPreset("deepseek");
}

/** 选中预设：只预填 BaseURL（和还没被用户改过的名称），其余字段保留。 */
async function applyPreset(type: ProviderType) {
  const request = ++presetRequest;
  const previous = currentPreset.value;
  form.providerType = type;
  if (mode.value === "create" && (form.name.trim() === "" || form.name.trim() === previous.label)) {
    form.name = presetOf(type).label;
  }
  try {
    const url = await defaultProviderBaseUrl(type);
    if (request === presetRequest) {
      form.baseUrl = url;
    }
  } catch {
    // 拿不到默认值就让用户手填。
  }
  if (request !== presetRequest) {
    return;
  }
  // 本地引擎上有哪些模型取决于用户加载了什么：连得上就自动拉一次，拉不到（比如还没启动）不打扰。
  if (type === "splash" || type === "ollama") {
    void loadModels(true);
  }
}

function startEdit(provider: ModelProvider) {
  presetRequest++;
  mode.value = "edit";
  editingId.value = provider.id;
  savedKeyMasked.value = provider.apiKeyMasked;
  keyWillClear.value = false;
  resetTransientState();
  formError.value = "";
  form.name = provider.name;
  form.providerType = provider.providerType;
  form.baseUrl = provider.baseUrl;
  form.apiKey = "";
  form.model = provider.model;
  form.contextWindow = provider.contextWindow === null ? "" : String(provider.contextWindow);
  form.maxOutputTokens = provider.maxOutputTokens === null ? "" : String(provider.maxOutputTokens);
}

function clearForm() {
  presetRequest++;
  mode.value = "idle";
  editingId.value = null;
  savedKeyMasked.value = "";
  keyWillClear.value = false;
  resetTransientState();
  formError.value = "";
  form.name = "";
  form.apiKey = "";
  form.model = "";
  form.baseUrl = "";
  form.contextWindow = "";
  form.maxOutputTokens = "";
}

async function submit() {
  if (!canSave.value) {
    return;
  }
  const input = formInput();
  saving.value = true;
  formError.value = "";
  try {
    const saved = await saveModelProvider(isEdit.value ? editingId.value : null, input);
    await load();
    // 还没有任何配置在使用时，第一份带模型名的配置直接启用，省一步操作。
    if (!providers.value.some((p) => p.isActive) && saved.model !== "") {
      await setActiveModelProvider(saved.id);
      await load();
    }
    emit("changed");
    // 回到该配置的编辑态：输入框清空，Key 显示为后端返回的打码串。
    startEdit(saved);
  } catch (e) {
    formError.value = `保存失败：${String(e)}`;
  } finally {
    saving.value = false;
  }
}

/** 从当前 BaseURL 拉模型名。`silent` 为 true 时失败不提示（自动拉取用）。 */
async function loadModels(silent: boolean) {
  if (baseUrlError.value !== "" || modelsLoading.value) {
    return;
  }
  modelsLoading.value = true;
  if (!silent) {
    modelsError.value = "";
  }
  try {
    const models = await listRemoteModels(
      form.baseUrl.trim(),
      currentApiKey(),
      currentProviderId(),
    );
    modelOptions.value = models;
    if (models.length === 0) {
      if (!silent) {
        modelsError.value = "该服务没有返回任何模型";
      }
      return;
    }
    // 模型名还空着就直接用第一个（本地引擎通常只加载一个模型）。
    if (form.model.trim() === "") {
      autofill(() => {
        form.model = models[0] ?? "";
      });
    }
  } catch (e) {
    modelOptions.value = [];
    if (!silent) {
      modelsError.value = `获取模型列表失败：${describeLlmError(e)}`;
    }
  } finally {
    modelsLoading.value = false;
  }
}

function pickModel(event: Event) {
  form.model = (event.target as HTMLSelectElement).value;
}

/** 测试连接用的是表单此刻的值，不会保存任何东西。 */
async function runTest() {
  if (testing.value || baseUrlError.value !== "") {
    return;
  }
  testing.value = true;
  testResult.value = null;
  const input = formInput();
  const providerId = currentProviderId();
  try {
    testResult.value = await testProviderConnection(input, providerId);
  } catch (e) {
    // 命令本身约定不失败；万一失败了也照常展示原因，不吞掉。
    testResult.value = {
      ok: false,
      model: null,
      latencyMs: 0,
      error: { kind: "api", message: describeLlmError(e), status: null },
    };
  } finally {
    testing.value = false;
  }
  // 模型名留空时服务端替我们选了一个：填回表单，保存后即可直接启用。
  const result = testResult.value;
  if (result?.ok && input.model === "" && result.model !== null) {
    autofill(() => {
      form.model = result.model ?? "";
    });
  }
}

/** 程序回填表单字段（不算用户修改）。 */
function autofill(assign: () => void) {
  autofilling = true;
  try {
    assign();
  } finally {
    autofilling = false;
  }
}

/** 用已保存的配置测试连接（结果只显示，不改配置）。 */
async function testItem(provider: ModelProvider) {
  if (itemTestingId.value !== null) {
    return;
  }
  itemTestingId.value = provider.id;
  try {
    const result = await testProviderConnection(
      {
        name: provider.name,
        providerType: provider.providerType,
        baseUrl: provider.baseUrl,
        // 已保存的 Key 由后端自己取，前端只说「保持原样」。
        apiKey: null,
        model: provider.model,
        contextWindow: provider.contextWindow,
        maxOutputTokens: provider.maxOutputTokens,
      },
      provider.id,
    );
    itemTestResults.value = { ...itemTestResults.value, [provider.id]: result };
  } catch (e) {
    itemTestResults.value = {
      ...itemTestResults.value,
      [provider.id]: {
        ok: false,
        model: null,
        latencyMs: 0,
        error: { kind: "api", message: describeLlmError(e), status: null },
      },
    };
  } finally {
    itemTestingId.value = null;
  }
}

async function activate(provider: ModelProvider) {
  listError.value = "";
  try {
    await setActiveModelProvider(provider.id);
    await load();
    emit("changed");
  } catch (e) {
    listError.value = `启用失败：${String(e)}`;
  }
}

async function confirmDelete() {
  const target = deleteTarget.value;
  if (!target) {
    return;
  }
  deleteTarget.value = null;
  try {
    await deleteModelProvider(target.id);
    if (editingId.value === target.id) {
      void startCreate();
    }
    await load();
    emit("changed");
  } catch (e) {
    listError.value = `删除失败：${String(e)}`;
  }
}
</script>

<template>
  <div v-if="open" class="dialog-backdrop" data-testid="provider-settings-dialog">
    <div class="dialog" role="dialog" aria-modal="true" aria-label="模型服务设置">
      <header class="dialog-header">
        <h3>模型服务设置</h3>
        <button
          type="button"
          class="pane-toggle"
          data-testid="provider-settings-close"
          title="关闭"
          aria-label="关闭"
          @click="emit('close')"
        >
          ✕
        </button>
      </header>

      <p v-if="listError !== ''" class="error-text" data-testid="provider-list-error">
        {{ listError }}
      </p>

      <div class="content">
        <section class="list-pane">
          <div class="list-header">
            <span>已保存的配置</span>
            <button
              type="button"
              class="small-button"
              data-testid="provider-new"
              @click="startCreate"
            >
              + 新建
            </button>
          </div>
          <ul v-if="providers.length > 0" class="provider-list">
            <li
              v-for="p in providers"
              :key="p.id"
              class="provider-item"
              :class="{ selected: p.id === editingId }"
              :data-testid="`provider-item-${p.id}`"
            >
              <div class="provider-main">
                <div class="provider-title">
                  <span class="provider-name">{{ p.name }}</span>
                  <span class="type-tag">{{ presetOf(p.providerType).label }}</span>
                  <span v-if="p.isActive" class="badge" data-testid="active-badge">使用中</span>
                </div>
                <div class="provider-meta" data-testid="provider-model-text">
                  {{ p.model === "" ? "未设置模型" : p.model }}
                </div>
                <div class="provider-meta" data-testid="provider-key-text">
                  Key：{{ p.apiKeyMasked === "" ? "未设置" : p.apiKeyMasked }}
                </div>
                <p
                  v-if="itemTestResults[p.id]"
                  class="test-result"
                  :class="itemTestResults[p.id]?.ok ? 'ok' : 'failed'"
                  :data-testid="`provider-test-result-${p.id}`"
                >
                  {{ connectionTestText(itemTestResults[p.id]!) }}
                </p>
              </div>
              <div class="provider-actions">
                <button
                  type="button"
                  class="small-button"
                  :data-testid="`provider-test-${p.id}`"
                  :disabled="itemTestingId !== null"
                  @click="testItem(p)"
                >
                  {{ itemTestingId === p.id ? "测试中…" : "测试" }}
                </button>
                <button
                  v-if="!p.isActive"
                  type="button"
                  class="small-button"
                  :data-testid="`provider-activate-${p.id}`"
                  :disabled="p.model === ''"
                  :title="p.model === '' ? '还没有模型名，请先编辑补上' : '设为使用中'"
                  @click="activate(p)"
                >
                  启用
                </button>
                <button
                  type="button"
                  class="small-button"
                  :data-testid="`provider-edit-${p.id}`"
                  @click="startEdit(p)"
                >
                  编辑
                </button>
                <button
                  type="button"
                  class="small-button"
                  :data-testid="`provider-delete-${p.id}`"
                  :disabled="p.isActive"
                  :title="p.isActive ? '使用中的配置不可删除，请先启用其他配置' : '删除'"
                  @click="deleteTarget = p"
                >
                  删除
                </button>
              </div>
            </li>
          </ul>
          <p v-else class="placeholder-hint">还没有配置，点「+ 新建」添加</p>
        </section>

        <section class="form-pane">
          <div v-if="mode === 'idle'" class="form-empty">
            <p class="placeholder-hint">新建一份配置，或从左侧选一份进行编辑。</p>
            <button
              type="button"
              class="small-button"
              data-testid="provider-new-empty"
              @click="startCreate"
            >
              + 新建配置
            </button>
          </div>

          <form v-else class="provider-form" data-testid="provider-form" @submit.prevent="submit">
            <div class="field">
              <span class="field-label">预设</span>
              <div class="preset-grid" role="radiogroup" aria-label="服务商预设">
                <button
                  v-for="preset in PROVIDER_PRESETS"
                  :key="preset.type"
                  type="button"
                  class="preset-option"
                  :class="{ selected: form.providerType === preset.type }"
                  role="radio"
                  :aria-checked="form.providerType === preset.type"
                  :data-testid="`preset-${preset.type}`"
                  @click="applyPreset(preset.type)"
                >
                  {{ preset.label }}
                </button>
              </div>
              <span class="field-hint" data-testid="preset-hint">{{ currentPreset.hint }}</span>
            </div>

            <label class="field">
              <span class="field-label">名称 *</span>
              <input v-model="form.name" type="text" data-testid="provider-name" />
              <span v-if="nameError !== ''" class="field-error" data-testid="provider-name-error">
                {{ nameError }}
              </span>
            </label>

            <label class="field">
              <span class="field-label">BaseURL *</span>
              <input
                v-model="form.baseUrl"
                type="text"
                spellcheck="false"
                data-testid="provider-base-url"
              />
              <span
                v-if="baseUrlError !== ''"
                class="field-error"
                data-testid="provider-base-url-error"
              >
                {{ baseUrlError }}
              </span>
            </label>

            <div class="field">
              <label class="field-label" for="provider-api-key-input">API Key</label>
              <input
                id="provider-api-key-input"
                v-model="form.apiKey"
                type="password"
                autocomplete="off"
                spellcheck="false"
                :placeholder="keyPlaceholder"
                data-testid="provider-api-key"
              />
              <div class="key-row">
                <span class="field-hint" data-testid="provider-key-state">
                  {{ keyStateText }}
                </span>
                <button
                  v-if="isEdit && savedKeyMasked !== ''"
                  type="button"
                  class="link-button"
                  data-testid="provider-key-clear"
                  @click="keyWillClear = !keyWillClear"
                >
                  {{ keyWillClear ? "取消清除" : "清除已保存的 Key" }}
                </button>
              </div>
            </div>

            <div class="field">
              <label class="field-label" for="provider-model-input">模型</label>
              <div class="inline-row">
                <input
                  id="provider-model-input"
                  v-model="form.model"
                  type="text"
                  spellcheck="false"
                  :placeholder="currentPreset.modelPlaceholder"
                  data-testid="provider-model"
                />
                <button
                  type="button"
                  class="small-button"
                  data-testid="provider-models-fetch"
                  title="从服务的 /models 接口获取模型名列表"
                  :disabled="modelsLoading || baseUrlError !== ''"
                  @click="loadModels(false)"
                >
                  {{ modelsLoading ? "获取中…" : "获取" }}
                </button>
              </div>
              <select
                v-if="modelOptions.length > 0"
                class="model-select"
                data-testid="provider-model-select"
                aria-label="已获取的模型"
                :value="selectedModelOption"
                @change="pickModel"
              >
                <option value="" disabled>
                  {{ selectedModelOption === "" ? "从已获取的模型中选择…" : "切换模型…" }}
                </option>
                <option v-for="m in modelOptions" :key="m" :value="m">{{ m }}</option>
              </select>
              <span
                v-if="modelsError !== ''"
                class="field-error"
                data-testid="provider-models-error"
              >
                {{ modelsError }}
              </span>
              <span v-if="modelMissing" class="field-hint" data-testid="provider-model-hint">
                可先留空；启用前需要填写模型名
              </span>
            </div>

            <div class="limits-row">
              <label class="field">
                <span class="field-label" for="provider-context-window-input">
                  上下文窗口（token）
                </span>
                <input
                  id="provider-context-window-input"
                  v-model="form.contextWindow"
                  type="text"
                  inputmode="numeric"
                  spellcheck="false"
                  placeholder="留空 131072"
                  data-testid="provider-context-window"
                />
                <span
                  v-if="contextWindowError !== ''"
                  class="field-error"
                  data-testid="provider-context-window-error"
                >
                  {{ contextWindowError }}
                </span>
                <span v-else class="field-hint" data-testid="provider-context-window-hint">
                  模型能装下的 token 数。填准了，科研助手压缩对话的时机才对
                </span>
              </label>
              <label class="field">
                <span class="field-label" for="provider-max-output-input">最大输出（token）</span>
                <input
                  id="provider-max-output-input"
                  v-model="form.maxOutputTokens"
                  type="text"
                  inputmode="numeric"
                  spellcheck="false"
                  placeholder="留空按默认"
                  data-testid="provider-max-output"
                />
                <span
                  v-if="maxOutputError !== ''"
                  class="field-error"
                  data-testid="provider-max-output-error"
                >
                  {{ maxOutputError }}
                </span>
                <span v-else class="field-hint" data-testid="provider-max-output-hint">
                  一次回答最多生成多少 token。留空时直连请求不带这个上限，科研助手按 8192
                </span>
              </label>
            </div>

            <p v-if="formError !== ''" class="error-text" data-testid="provider-form-error">
              {{ formError }}
            </p>

            <div class="actions">
              <button
                type="button"
                data-testid="provider-test"
                title="用上面填写的值发一个最小请求，不会保存"
                :disabled="testing || baseUrlError !== ''"
                @click="runTest"
              >
                {{ testing ? "测试中…" : "测试连接" }}
              </button>
              <span class="spacer"></span>
              <button type="button" data-testid="provider-cancel" @click="clearForm">取消</button>
              <button
                type="submit"
                class="primary"
                data-testid="provider-save"
                :disabled="!canSave"
              >
                {{ saving ? "保存中…" : "保存" }}
              </button>
            </div>

            <p
              v-if="testResult !== null"
              class="test-result"
              :class="testResult.ok ? 'ok' : 'failed'"
              :data-kind="testResult.ok ? undefined : testResult.error?.kind"
              data-testid="provider-test-result"
            >
              {{ connectionTestText(testResult) }}
            </p>

            <p class="privacy-note">
              Key 只保存在本机数据库，界面仅显示头尾各 4
              位；除调用你所选服务商的接口外，不会发送到任何地方。
            </p>
          </form>
        </section>
      </div>

      <!-- 可选外接的 Claude CLI（二期 C5）：收起时一行，展开后能手填路径、重新探测。 -->
      <ClaudeCliSettings />
      <!-- 正文缓存补齐（二期 E0）：后台把从未打开过的文献一篇一篇补上页文本。 -->
      <PageCacheSettings />
      <!-- 外部 Agent 接入（二期 E7）：终端里的 claude / codex 注册 8 个只读工具。 -->
      <ExternalAgentSettings />
    </div>
  </div>

  <ConfirmDialog
    :open="deleteTarget !== null"
    title="删除配置"
    :message="`确定删除配置「${deleteTarget?.name ?? ''}」吗？保存在其中的 Key 会一并删除。`"
    confirm-text="删除"
    danger
    @confirm="confirmDelete"
    @cancel="deleteTarget = null"
  />
</template>

<style scoped>
.dialog-backdrop {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
  z-index: 50;
}

.dialog {
  width: 760px;
  max-width: calc(100vw - 48px);
  max-height: calc(100vh - 48px);
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.25);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px 10px 20px;
  border-bottom: 1px solid var(--color-border);
  flex: 0 0 auto;
}

h3 {
  margin: 0;
  font-size: 15px;
}

.content {
  display: grid;
  grid-template-columns: 290px minmax(0, 1fr);
  min-height: 0;
  overflow: auto;
}

@media (max-width: 640px) {
  .content {
    grid-template-columns: minmax(0, 1fr);
  }
}

.list-pane {
  border-right: 1px solid var(--color-border);
  padding: 12px;
  min-width: 0;
  overflow: auto;
}

.list-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--color-text-secondary);
  margin-bottom: 8px;
}

.provider-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.provider-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
}

.provider-item:hover {
  background-color: var(--color-surface-hover);
}

.provider-item.selected {
  border-color: color-mix(in srgb, var(--color-accent) 55%, transparent);
}

.provider-title {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.provider-name {
  font-size: 13px;
  font-weight: 600;
  word-break: break-all;
}

.type-tag,
.badge {
  font-size: 11px;
  line-height: 1.5;
  padding: 0 6px;
  border-radius: 999px;
  white-space: nowrap;
}

.type-tag {
  color: var(--color-text-secondary);
  border: 1px solid var(--color-border);
}

.badge {
  color: #fff;
  background-color: var(--color-accent);
}

.provider-meta {
  font-size: 12px;
  color: var(--color-text-secondary);
  word-break: break-all;
}

.provider-actions {
  display: flex;
  gap: 6px;
}

.form-pane {
  padding: 12px 16px;
  min-width: 0;
}

.form-empty {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
  padding: 24px 8px;
}

.provider-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-label {
  font-size: 12px;
  color: var(--color-text-secondary);
}

.field input {
  width: 100%;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 13px;
  font-family: inherit;
  color: var(--color-text);
  background-color: var(--color-bg);
}

.field input:focus {
  outline: 1px solid var(--color-accent);
}

.preset-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.preset-option {
  border: 1px solid var(--color-border);
  border-radius: 6px;
  padding: 4px 10px;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-text);
  background-color: transparent;
  cursor: pointer;
}

.preset-option:hover {
  background-color: var(--color-surface-hover);
}

.preset-option.selected {
  border-color: var(--color-accent);
  color: var(--color-accent);
  background-color: color-mix(in srgb, var(--color-accent) 14%, transparent);
}

.limits-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

@media (max-width: 520px) {
  .limits-row {
    grid-template-columns: minmax(0, 1fr);
  }
}

.field-hint {
  font-size: 12px;
  color: var(--color-text-secondary);
  word-break: break-all;
}

.field-error,
.error-text {
  font-size: 12px;
  color: #d04545;
  /* 错误原因里常带很长的 URL：优先在词边界断行，实在放不下才从中间断开。 */
  overflow-wrap: anywhere;
}

.error-text {
  margin: 0;
  padding: 6px 16px;
  border-bottom: 1px solid var(--color-border);
  word-break: break-all;
}

.key-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.link-button {
  border: none;
  background: transparent;
  padding: 0;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-accent);
  cursor: pointer;
  white-space: nowrap;
}

.small-button {
  border: 1px solid var(--color-border);
  background-color: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 3px 10px;
  font-size: 12px;
  font-family: inherit;
  cursor: pointer;
}

.small-button:hover:not(:disabled) {
  background-color: var(--color-surface-hover);
}

.small-button:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.actions button {
  border: 1px solid var(--color-border);
  background-color: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 6px 14px;
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
}

.actions button.primary {
  background-color: var(--color-accent);
  border-color: var(--color-accent);
  color: #fff;
}

.actions button.primary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.privacy-note {
  margin: 0;
  font-size: 12px;
  color: var(--color-text-secondary);
}

.inline-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.inline-row input {
  flex: 1 1 auto;
  min-width: 0;
}

.inline-row .small-button {
  flex: 0 0 auto;
  white-space: nowrap;
}

.model-select {
  width: 100%;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 12px;
  font-family: inherit;
  color: var(--color-text);
  background-color: var(--color-bg);
}

.spacer {
  flex: 1 1 auto;
}

.test-result {
  margin: 0;
  font-size: 12px;
  overflow-wrap: anywhere;
}

.test-result.ok {
  color: #2f9e5f;
}

.test-result.failed {
  color: #d04545;
}
</style>
