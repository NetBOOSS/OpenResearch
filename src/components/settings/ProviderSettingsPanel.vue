<script setup lang="ts">
/**
 * 模型服务设置面板（三期 R2/T2 重做，owner 意见 7：参考 CC-switch / magpie 的供应商配置）。
 *
 * - 左：供应商列表。每条前面一个「当前使用」单选——科研助手、翻译、备用通道都用选中的这一份；
 *   另有测试 / 编辑 / 删除（当前使用的那份不可删）。Key 只显示打码串。
 *   列表下面是预设：点一下就进入添加表单，名称、地址、默认模型都已按预设填好，通常只需要粘贴 API Key。
 * - 右：新建或编辑表单。API Key 单独一行在最上面；名称 / 地址 / 模型 / 限额收在「其他设置」里
 *   （云端预设默认收起，本地引擎、自定义、编辑时默认展开），任何字段都能手改。
 *   「获取」从服务的 /models 拉模型名，本地引擎（Splash）连得上时自动拉一次；
 *   「测试连接」发一个最小请求，成功显示模型与延迟，失败显示类别与原因。
 * - 安全：完整 Key 只在「提交」那一刻经过这里；关闭表单即清空输入框，
 *   编辑时输入框留空表示保持原 Key，前端从头到尾拿不到已保存的完整 Key。
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from "vue";
import {
  PROVIDER_PRESETS,
  type ConnectionTestResult,
  type ModelProvider,
  type ProviderInput,
  type ProviderPresetType,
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
import ConfirmDialog from "../common/ConfirmDialog.vue";

const emit = defineEmits<{
  /** 配置增删改或切换了当前使用的配置 */
  changed: [];
}>();

onMounted(() => {
  void load();
});

const providers = ref<ModelProvider[]>([]);
const listError = ref("");

/** idle = 表单空态；create = 新建；edit = 编辑某份配置 */
type Mode = "idle" | "create" | "edit";
const mode = ref<Mode>("idle");
const editingId = ref<number | null>(null);
/** 编辑对象已保存的打码 Key（输入框留空 = 保持不变） */
const savedKeyMasked = ref("");
/** 编辑时点了「清除已保存的 Key」 */
const keyWillClear = ref(false);
/** 「其他设置」（名称 / 地址 / 模型 / 限额）展不展开 */
const showAdvanced = ref(false);
/** 用户亲手改过模型名：之后换预设不再拿预设的默认值覆盖它 */
const modelTouched = ref(false);
const keyInput = ref<HTMLInputElement | null>(null);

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
/** 「其他设置」里出错的项数。 */
const advancedErrorCount = computed(
  () =>
    [nameError.value, baseUrlError.value, contextWindowError.value, maxOutputError.value].filter(
      (error) => error !== "",
    ).length,
);
/** 有错时不让收起：否则保存按钮点不动，原因却看不见。 */
const advancedVisible = computed(() => showAdvanced.value || advancedErrorCount.value > 0);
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

const formTitle = computed(() => (isEdit.value ? "编辑供应商" : "添加供应商"));
/** 表单标题下的一句说明。 */
const formHint = computed(() => {
  const preset = currentPreset.value;
  if (!isEdit.value && preset.keyRequired) {
    return `${preset.hint}。名称、地址和默认模型已按预设填好，通常只差 API Key；要改就展开「其他设置」。`;
  }
  return preset.hint;
});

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

/** 单选框放不下的说明，挪到悬停提示里。 */
function activeTitle(provider: ModelProvider): string {
  if (provider.model === "") {
    return "还没有模型名，请先编辑补上";
  }
  return provider.isActive ? "当前使用：科研助手、翻译、备用通道都用这一份" : "设为当前使用";
}

/** 预设切换的序号：连点两个预设时，只让最后一次点击的结果生效。 */
// 必须声明在下面的 watch 之前：watch 是 immediate 的，首次回调会同步跑到 clearForm。
let presetRequest = 0;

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

/** Key 的提交语义：点了清除 = 清空（""）；编辑时留空 = 保持原 Key（null）；其余 = 新值。 */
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

/** 点预设。添加表单里点 = 换一家（用户改过的字段保留）；其它时候点 = 新添一份。 */
async function onPresetClick(type: ProviderPresetType) {
  if (saving.value) {
    return;
  }
  if (mode.value === "create") {
    await applyPreset(type);
    return;
  }
  await startCreate(type);
  // 云端预设只差 Key：光标直接落在 Key 输入框上，粘贴即可。
  if (currentPreset.value.keyRequired) {
    void nextTick(() => keyInput.value?.focus());
  }
}

/** 新添一份指定预设的配置：表单清空后按预设预填。 */
async function startCreate(type: ProviderPresetType) {
  mode.value = "create";
  editingId.value = null;
  savedKeyMasked.value = "";
  keyWillClear.value = false;
  modelTouched.value = false;
  resetTransientState();
  formError.value = "";
  form.name = "";
  form.apiKey = "";
  form.model = "";
  form.contextWindow = "";
  form.maxOutputTokens = "";
  // 云端预设要填的只有 Key，其他收起；本地引擎与自定义要填的都在「其他设置」里，摊开。
  showAdvanced.value = !presetOf(type).keyRequired;
  await applyPreset(type);
}

/** 按预设预填：类型，以及还没被用户改过的名称和默认模型；地址取后端的默认值。 */
async function applyPreset(type: ProviderPresetType) {
  const request = ++presetRequest;
  const preset = presetOf(type);
  const previous = currentPreset.value;
  form.providerType = type;
  if (mode.value === "create") {
    if (form.name.trim() === "" || form.name.trim() === previous.label) {
      form.name = preset.label;
    }
    if (!modelTouched.value) {
      form.model = preset.defaultModel;
    }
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
  if (type === "splash") {
    void loadModels(true);
  }
}

function startEdit(provider: ModelProvider, expandAdvanced = true) {
  presetRequest++;
  mode.value = "edit";
  editingId.value = provider.id;
  savedKeyMasked.value = provider.apiKeyMasked;
  keyWillClear.value = false;
  modelTouched.value = false;
  resetTransientState();
  formError.value = "";
  form.name = provider.name;
  form.providerType = provider.providerType;
  form.baseUrl = provider.baseUrl;
  form.apiKey = "";
  form.model = provider.model;
  form.contextWindow = provider.contextWindow === null ? "" : String(provider.contextWindow);
  form.maxOutputTokens = provider.maxOutputTokens === null ? "" : String(provider.maxOutputTokens);
  showAdvanced.value = expandAdvanced;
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
    // 还没有配置在用时，第一份带模型名的配置直接设为「当前使用」，省一步操作。
    if (!providers.value.some((p) => p.isActive) && saved.model !== "") {
      await setActiveModelProvider(saved.id);
      await load();
    }
    emit("changed");
    // 回到该配置的编辑态：输入框清空，Key 显示为后端返回的打码串。
    startEdit(saved, false);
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
  modelTouched.value = true;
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
  // 模型名留空时服务端替我们选了一个：填回表单，保存后即可直接设为「当前使用」。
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

/** 设为「当前使用」（同一时间仅一份）。 */
async function activate(provider: ModelProvider) {
  if (provider.isActive || provider.model === "") {
    return;
  }
  listError.value = "";
  try {
    await setActiveModelProvider(provider.id);
    await load();
    emit("changed");
  } catch (e) {
    listError.value = `切换失败：${String(e)}`;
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
      clearForm();
    }
    await load();
    emit("changed");
  } catch (e) {
    listError.value = `删除失败：${String(e)}`;
  }
}
</script>

<template>
  <section class="provider-settings" data-testid="provider-settings-section">
    <p v-if="listError !== ''" class="error-text" data-testid="provider-list-error">
      {{ listError }}
    </p>

    <div class="content">
      <section class="list-pane">
        <div class="list-header">供应商</div>
        <ul
          v-if="providers.length > 0"
          class="provider-list"
          role="radiogroup"
          aria-label="当前使用"
        >
          <li
            v-for="p in providers"
            :key="p.id"
            class="provider-item"
            :class="{ selected: p.id === editingId }"
            :data-testid="`provider-item-${p.id}`"
          >
            <div class="provider-row">
              <!-- 单选框只反映后端的状态：拦掉浏览器自己的切换，免得切换失败时界面骗人。 -->
              <input
                type="radio"
                class="active-radio"
                name="provider-active"
                :checked="p.isActive"
                :disabled="p.model === ''"
                :title="activeTitle(p)"
                :aria-label="`当前使用：${p.name}`"
                :data-testid="`provider-active-${p.id}`"
                @click.prevent="activate(p)"
              />
              <div class="provider-main">
                <div class="provider-title">
                  <span class="provider-name">{{ p.name }}</span>
                  <span class="type-tag">{{ presetOf(p.providerType).label }}</span>
                  <span v-if="p.isActive" class="badge" data-testid="active-badge">当前使用</span>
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
                :title="
                  p.isActive ? '当前使用的配置不可删除，请先把「当前使用」切到别的配置' : '删除'
                "
                @click="deleteTarget = p"
              >
                删除
              </button>
            </div>
          </li>
        </ul>
        <p v-else class="placeholder-hint">还没有供应商，点下面的预设添加。</p>
        <p v-if="providers.length > 0" class="field-hint current-hint">
          单选框选中的那份就是「当前使用」：科研助手、翻译、备用通道都用它。
        </p>

        <div class="add-section">
          <div class="list-header">添加供应商</div>
          <div class="preset-grid">
            <button
              v-for="preset in PROVIDER_PRESETS"
              :key="preset.type"
              type="button"
              class="preset-option"
              :class="{ selected: mode === 'create' && form.providerType === preset.type }"
              :title="preset.hint"
              :data-testid="`preset-${preset.type}`"
              @click="onPresetClick(preset.type)"
            >
              {{ preset.label }}
            </button>
          </div>
        </div>
      </section>

      <section class="form-pane">
        <div v-if="mode === 'idle'" class="form-empty">
          <p class="placeholder-hint">点左侧的预设添加供应商；点列表里的「编辑」可以修改。</p>
        </div>

        <form v-else class="provider-form" data-testid="provider-form" @submit.prevent="submit">
          <div class="form-head" data-testid="provider-form-title">
            <span class="form-title">{{ formTitle }}</span>
            <span class="type-tag">{{ currentPreset.label }}</span>
          </div>
          <p class="field-hint form-hint" data-testid="preset-hint">{{ formHint }}</p>

          <div class="field">
            <label class="field-label" for="provider-api-key-input">
              API Key{{ currentPreset.keyRequired ? " *" : "" }}
            </label>
            <input
              id="provider-api-key-input"
              ref="keyInput"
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

          <button
            type="button"
            class="link-button advanced-toggle"
            data-testid="provider-advanced-toggle"
            :aria-expanded="advancedVisible"
            @click="showAdvanced = !showAdvanced"
          >
            {{ advancedVisible ? "▾ 收起其他设置" : "▸ 其他设置"
            }}<span v-if="advancedErrorCount > 0">（{{ advancedErrorCount }} 项要改）</span>
          </button>

          <div v-show="advancedVisible" class="advanced" data-testid="provider-advanced">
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
              <label class="field-label" for="provider-model-input">默认模型</label>
              <div class="inline-row">
                <input
                  id="provider-model-input"
                  v-model="form.model"
                  type="text"
                  spellcheck="false"
                  :placeholder="currentPreset.modelPlaceholder"
                  data-testid="provider-model"
                  @input="modelTouched = true"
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
                可先留空；设为「当前使用」前需要填写模型名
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
            <button type="submit" class="primary" data-testid="provider-save" :disabled="!canSave">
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
  </section>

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
.provider-settings {
  min-width: 0;
}

.content {
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  min-height: 0;
  overflow: auto;
  border: 1px solid var(--color-border);
  border-radius: 8px;
}

@media (max-width: 640px) {
  .content {
    grid-template-columns: minmax(0, 1fr);
  }

  .list-pane {
    border-right: none;
    border-bottom: 1px solid var(--color-border);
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

.provider-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}

.active-radio {
  flex: 0 0 auto;
  margin: 2px 0 0;
  accent-color: var(--color-accent);
  cursor: pointer;
}

.active-radio:disabled {
  cursor: not-allowed;
}

.provider-main {
  flex: 1 1 auto;
  min-width: 0;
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

.current-hint {
  margin: 8px 0 0;
}

.add-section {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px dashed var(--color-border);
}

.form-pane {
  padding: 12px 16px;
  min-width: 0;
}

.form-empty {
  padding: 24px 8px;
}

.provider-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.form-head {
  display: flex;
  align-items: center;
  gap: 8px;
}

.form-title {
  font-size: 14px;
  font-weight: 600;
}

.form-hint {
  margin: -6px 0 0;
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

.advanced-toggle {
  align-self: flex-start;
  font-size: 12px;
}

.advanced {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 2px 0 4px 10px;
  border-left: 2px solid var(--color-border);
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
  margin: 0 0 8px;
  padding: 6px 10px;
  border: 1px solid color-mix(in srgb, #d04545 40%, var(--color-border));
  border-radius: 6px;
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
