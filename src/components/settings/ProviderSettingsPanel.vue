<script setup lang="ts">
/**
 * 模型服务设置（三期 R4/T8 按原型 06 页重排；列表和表单的规则沿用 R2/T2）。
 *
 * - 页面：一行一家——名称加「当前使用」标签 / 地址与模型 / 打码的 Key / 「编辑」「测试连接」和结果。
 *   分区标题右边是「添加供应商」。想换一份在用的，点那一行名称旁的「设为当前」。
 * - 添加和编辑都走居中的模态弹窗：上半是内置预设（单选；点一下，名称、地址、默认模型跟着填好），
 *   下半是表单（名称 / BaseURL / APIKEY / 默认模型名），上下文窗口和最大输出收在「其他设置」里。
 *   「添加并测试」= 先保存、关窗，再用存好的配置测一次连接，结果落在它那一行上；测试失败配置也留着，
 *   可以在行上重试，或点「编辑」改。删除在「编辑」里（当前使用的那份不可删）。
 * - 安全：完整 Key 只在「提交」那一刻经过这里；关窗即清空输入框，
 *   编辑时输入框留空表示保持原 Key，前端从头到尾拿不到已保存的完整 Key。
 */
import { computed, nextTick, onMounted, reactive, ref, watch } from "vue";
import {
  LLM_ERROR_LABELS,
  PROVIDER_PRESETS,
  type ConnectionTestResult,
  type ModelProvider,
  type ProviderInput,
  type ProviderPreset,
  type ProviderPresetType,
  type ProviderType,
  connectionTestText,
  defaultProviderBaseUrl,
  deleteModelProvider,
  describeLlmError,
  latencyText,
  listModelProviders,
  listRemoteModels,
  maskKeyForDisplay,
  presetOf,
  saveModelProvider,
  setActiveModelProvider,
  testProviderConnection,
} from "../../api/providers";
import AppIcon from "../common/AppIcon.vue";
import ConfirmDialog from "../common/ConfirmDialog.vue";

const emit = defineEmits<{
  /** 配置增删改或切换了当前使用的配置 */
  changed: [];
}>();

onMounted(() => {
  void load();
  void loadPresetUrls();
});

const providers = ref<ModelProvider[]>([]);
const listError = ref("");

/** idle = 没开弹窗；create = 添加；edit = 编辑某份配置 */
type Mode = "idle" | "create" | "edit";
const mode = ref<Mode>("idle");
const modalOpen = computed(() => mode.value !== "idle");
const editingId = ref<number | null>(null);
/** 编辑对象已保存的打码 Key（输入框留空 = 保持不变） */
const savedKeyMasked = ref("");
/** 编辑时点了「清除已保存的 Key」 */
const keyWillClear = ref(false);
/** 「其他设置」（上下文窗口 / 最大输出）展不展开 */
const showAdvanced = ref(false);
/** 用户亲手改过模型名：之后换预设不再拿预设的默认值覆盖它 */
const modelTouched = ref(false);
const keyInput = ref<HTMLInputElement | null>(null);
const nameInput = ref<HTMLInputElement | null>(null);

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

/** 预设卡第二行的地址：各类型的默认 BaseURL（单一事实源在 Rust 端，挂载时一次问齐）。 */
const presetUrls = reactive<Partial<Record<ProviderPresetType, string>>>({});

/** 「获取」到的模型名（属于拉取那一刻的 BaseURL）；空数组 = 没有可选列表 */
const modelOptions = ref<string[]>([]);
const modelsLoading = ref(false);
const modelsError = ref("");

/** 行上「测试连接」的结果，按配置 id 存 */
const itemTestResults = ref<Record<number, ConnectionTestResult>>({});
/** 正在测试的那些行。各行各测各的：「添加并测试」跟着保存就发，不用等别的行测完。 */
const testingIds = reactive(new Set<number>());
const isTesting = (id: number): boolean => testingIds.has(id);

/** 正在设为「当前使用」的那条 */
const activatingId = ref<number | null>(null);

/** 删除确认的目标 */
const deleteTarget = ref<ModelProvider | null>(null);

/** 打开弹窗时点的是哪个按钮（「添加供应商」或某一行的「编辑」）：关窗后把焦点还给它 */
let opener: HTMLElement | null = null;

const currentPreset = computed(() => presetOf(form.providerType));
const isEdit = computed(() => mode.value === "edit");
const editingProvider = computed(
  () => providers.value.find((p) => p.id === editingId.value) ?? null,
);

const formTitle = computed(() => (isEdit.value ? "编辑供应商" : "添加供应商"));
/** 标题右边的标签：添加时照原型写 MODEL；编辑时没有预设区，用这里说明它是哪一家。 */
const headTag = computed(() => (isEdit.value ? currentPreset.value.label : "MODEL"));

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
  () => [contextWindowError.value, maxOutputError.value].filter((error) => error !== "").length,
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

/**
 * Key 输入框前面的「sk-」前缀格（原型 key-prefix）。只是展示：输入框里始终是完整的 Key，
 * 当前输入的（或已保存的）那把以 sk- 开头才出现；智谱这类不带 sk- 的 Key 没有这一格。
 */
const keyPrefix = computed(() => {
  if (form.apiKey.startsWith("sk-")) {
    return "sk-";
  }
  if (form.apiKey === "" && !keyWillClear.value && savedKeyMasked.value.startsWith("sk-")) {
    return "sk-";
  }
  return "";
});

/** 预设切换的序号：连点两个预设时，只让最后一次点击的结果生效。 */
// 必须声明在下面的 watch 之前：watch 是 immediate 的，首次回调会同步跑到 clearForm。
let presetRequest = 0;

/** 地址一变，按旧地址拉到的模型列表和它的错误提示都不再成立。 */
watch(
  () => form.baseUrl,
  () => {
    modelOptions.value = [];
    modelsError.value = "";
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

async function loadPresetUrls() {
  await Promise.all(
    PROVIDER_PRESETS.map(async (preset) => {
      try {
        presetUrls[preset.type] = await defaultProviderBaseUrl(preset.type);
      } catch {
        // 问不到默认地址（不在应用里跑）：预设卡只显示名称。
      }
    }),
  );
}

/** 预设卡第二行：默认地址去掉协议头；自定义还没有地址，照原型写「填入 BaseURL」。 */
function presetLine(preset: ProviderPreset<ProviderPresetType>): string {
  if (preset.type === "custom") {
    return "填入 BaseURL";
  }
  return (presetUrls[preset.type] ?? "").replace(/^https?:\/\//u, "").replace(/\/+$/u, "");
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

/** 正在测试 / 编辑的那份配置 id（新建时为 null）：用来沿用已保存的 Key。 */
function currentProviderId(): number | null {
  return isEdit.value ? editingId.value : null;
}

function resetTransientState() {
  modelOptions.value = [];
  modelsError.value = "";
}

function rememberOpener(event: Event) {
  opener = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
}

/** 添加时默认选中的是第一张预设卡：云端预设只差 Key，光标直接落在 Key 输入框上，粘贴即可；其余落在名称上。 */
function focusFirstField() {
  void nextTick(() => {
    (currentPreset.value.keyRequired ? keyInput.value : nameInput.value)?.focus();
  });
}

/** 分区标题右边的「添加供应商」：打开弹窗，默认选中第一个预设，表单已经按它填好（照原型）。 */
async function openAdd(event: Event) {
  rememberOpener(event);
  await startCreate(PROVIDER_PRESETS[0]!.type);
  focusFirstField();
}

/** 弹窗里点预设卡：换一家（用户改过的字段保留）。 */
async function onPresetClick(type: ProviderPresetType) {
  if (saving.value) {
    return;
  }
  await applyPreset(type);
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
  showAdvanced.value = false;
  await applyPreset(type);
}

/** 按预设预填：类型，以及还没被用户改过的名称和默认模型；地址取后端的默认值。 */
async function applyPreset(type: ProviderPresetType) {
  const request = ++presetRequest;
  const preset = presetOf(type);
  const previous = currentPreset.value;
  form.providerType = type;
  if (form.name.trim() === "" || form.name.trim() === previous.label) {
    form.name = preset.label;
  }
  if (!modelTouched.value) {
    form.model = preset.defaultModel;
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

function startEdit(provider: ModelProvider, event: Event) {
  rememberOpener(event);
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
  showAdvanced.value = false;
  // 编辑没有「只差 Key」这一说：光标落在名称上。
  void nextTick(() => nameInput.value?.focus());
}

/** 关窗：没保存的输入（尤其是 Key）全部清掉。 */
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

function closeModal() {
  clearForm();
  // 焦点还给打开弹窗的按钮（列表重排后它可能已经没了）。
  if (opener?.isConnected) {
    opener.focus();
  }
  opener = null;
}

/** Esc 先关删除确认（它压在弹窗上面）；保存进行中不让 Esc 把窗口关掉——关了以后保存失败的原因就没地方显示了。 */
function onEscape() {
  if (deleteTarget.value !== null) {
    deleteTarget.value = null;
    return;
  }
  if (!saving.value) {
    closeModal();
  }
}

/** 「添加并测试」/「保存并测试」的前半段：保存。后半段见 testItem。 */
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
    closeModal();
    // 后半段：弹窗关了，用刚存好的配置测一次连接，结果落在它那一行上。
    void testItem(saved);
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
      form.model = models[0] ?? "";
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

/** 点内联列表里的一项：填进默认模型名输入框（R5/C5，替代原来的第二个下拉框）。 */
function pickModel(model: string) {
  modelTouched.value = true;
  form.model = model;
}

/** 行上的结果格里写什么：成功是延迟，失败是类别（完整原因在行下的 pv-detail 和悬停提示里）。 */
function resultText(result: ConnectionTestResult): string {
  if (result.ok) {
    return `✓ ${latencyText(result.latencyMs)}`;
  }
  const kind = result.error?.kind;
  return `✗ ${kind ? LLM_ERROR_LABELS[kind] : "连接失败"}`;
}

/** 这一行的 Key 打码串；没设 Key 时说明是「没填」还是「本来就可以不填」。 */
function keyText(provider: ModelProvider): string {
  if (provider.apiKeyMasked !== "") {
    return provider.apiKeyMasked;
  }
  return presetOf(provider.providerType).keyRequired ? "未设置" : "未设置（可选）";
}

/**
 * 用已保存的配置测连接（结果只显示，不改 Key）。
 * 「添加并测试」和行上的「测试连接」都走这里：已保存的 Key 由后端自己取。
 */
async function testItem(provider: ModelProvider) {
  testingIds.add(provider.id);
  try {
    let result: ConnectionTestResult;
    try {
      result = await testProviderConnection(
        {
          name: provider.name,
          providerType: provider.providerType,
          baseUrl: provider.baseUrl,
          apiKey: null,
          model: provider.model,
          contextWindow: provider.contextWindow,
          maxOutputTokens: provider.maxOutputTokens,
        },
        provider.id,
      );
    } catch (e) {
      // 命令本身约定不失败；万一失败了也照常展示原因，不吞掉。
      result = {
        ok: false,
        model: null,
        latencyMs: 0,
        error: { kind: "api", message: describeLlmError(e), status: null },
      };
    }
    itemTestResults.value = { ...itemTestResults.value, [provider.id]: result };
    // 模型名留空时服务端替我们选了一个：记到这份配置上，它才能被设为「当前使用」。
    if (result.ok && result.model !== null && provider.model === "") {
      await adoptTestedModel(provider, result.model);
    }
  } finally {
    // 记模型名的那一步也做完，这一行的「编辑」才重新可点（免得两边同时改同一份配置）。
    testingIds.delete(provider.id);
  }
}

/** 把测试时服务端选用的模型名记进配置；还没有在用的配置时顺手设为「当前使用」。 */
async function adoptTestedModel(provider: ModelProvider, model: string) {
  try {
    const updated = await saveModelProvider(provider.id, {
      name: provider.name,
      providerType: provider.providerType,
      baseUrl: provider.baseUrl,
      // 只改模型名：Key 保持原样。
      apiKey: null,
      model,
      contextWindow: provider.contextWindow,
      maxOutputTokens: provider.maxOutputTokens,
    });
    await load();
    if (!providers.value.some((p) => p.isActive)) {
      await setActiveModelProvider(updated.id);
      await load();
    }
    emit("changed");
  } catch (e) {
    listError.value = `连接成功，但模型名没能记进配置：${String(e)}`;
  }
}

/** 操作失败的原因：弹窗开着就写在弹窗里（列表被遮罩盖着，写在那儿看不见）。 */
function reportFailure(text: string) {
  if (modalOpen.value) {
    formError.value = text;
  } else {
    listError.value = text;
  }
}

/** 设为「当前使用」（同一时间仅一份）。 */
async function activate(provider: ModelProvider) {
  activatingId.value = provider.id;
  try {
    await setActiveModelProvider(provider.id);
    await load();
    emit("changed");
  } catch (e) {
    reportFailure(`切换失败：${String(e)}`);
  } finally {
    activatingId.value = null;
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
      closeModal();
    }
    await load();
    emit("changed");
  } catch (e) {
    reportFailure(`删除失败：${String(e)}`);
  }
}
</script>

<template>
  <section class="provider-settings" data-testid="provider-settings-section">
    <div class="set-sec-head">
      <h3 id="settings-sec-providers">模型服务</h3>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="provider-add"
        @click="openAdd"
      >
        <AppIcon name="plus" />添加供应商
      </button>
    </div>

    <p v-if="!modalOpen && listError !== ''" class="error-text" data-testid="provider-list-error">
      {{ listError }}
    </p>

    <div v-if="providers.length > 0" class="provider-list" data-testid="provider-list">
      <div
        v-for="p in providers"
        :key="p.id"
        class="provider-row"
        :data-testid="`provider-item-${p.id}`"
      >
        <div class="pv-name">
          <span class="pv-title" :title="p.name">{{ p.name }}</span>
          <span v-if="p.isActive" class="tag tag-current" data-testid="active-badge">
            当前使用
          </span>
          <!-- 没在用的那几行：标签位置是一个「设为当前」按钮。 -->
          <button
            v-else-if="p.model !== ''"
            type="button"
            class="tag tag-button"
            :data-testid="`provider-active-${p.id}`"
            :disabled="activatingId !== null"
            title="设为当前使用：科研助手、翻译、备用通道都用这一份"
            @click="activate(p)"
          >
            设为当前
          </button>
          <span
            v-else
            class="tag tag-muted"
            :data-testid="`provider-active-${p.id}`"
            title="还没有模型名，请先点「编辑」补上"
          >
            未设模型
          </span>
        </div>
        <div class="pv-url">
          <div class="pv-line mono" :title="p.baseUrl" :data-testid="`provider-url-${p.id}`">
            {{ p.baseUrl }}
          </div>
          <div class="pv-line mono" :title="p.model" :data-testid="`provider-model-${p.id}`">
            {{ p.model === "" ? "未设置模型" : p.model }}
          </div>
        </div>
        <div class="pv-key mono" :title="keyText(p)" :data-testid="`provider-key-${p.id}`">
          {{ keyText(p) }}
        </div>
        <div class="pv-test">
          <div class="pv-buttons">
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              :data-testid="`provider-edit-${p.id}`"
              :disabled="isTesting(p.id)"
              @click="startEdit(p, $event)"
            >
              编辑
            </button>
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              :data-testid="`provider-test-${p.id}`"
              :disabled="isTesting(p.id)"
              @click="testItem(p)"
            >
              {{ isTesting(p.id) ? "测试中…" : "测试连接" }}
            </button>
          </div>
          <span
            v-if="itemTestResults[p.id]"
            class="pv-result mono"
            :class="itemTestResults[p.id]?.ok ? 'is-ok' : 'is-failed'"
            :data-kind="itemTestResults[p.id]?.ok ? undefined : itemTestResults[p.id]?.error?.kind"
            :title="connectionTestText(itemTestResults[p.id]!)"
            :data-testid="`provider-test-result-${p.id}`"
          >
            {{ resultText(itemTestResults[p.id]!) }}
          </span>
          <!-- 还没测过的行留一个空的结果格：各行的按钮才排得齐。 -->
          <span v-else class="pv-result" aria-hidden="true"></span>
        </div>
        <p
          v-if="itemTestResults[p.id] && !itemTestResults[p.id]?.ok"
          class="pv-detail"
          :data-testid="`provider-test-detail-${p.id}`"
        >
          {{ connectionTestText(itemTestResults[p.id]!) }}
        </p>
      </div>
    </div>
    <p v-else class="meta-note provider-empty">还没有供应商，点右上角的「添加供应商」添加。</p>

    <p class="meta-note">
      供应商密钥仅存储在本机，请求时直连所选服务，不经过任何中转服务器。「添加供应商」会弹窗选择预设或自定义填入；科研助手、翻译和备用通道都用「当前使用」的那一份。
    </p>

    <!-- 弹窗挂到 body 上：盖住整个窗口（含左栏和工具箱），删除确认（z-index 60）压在它上面。 -->
    <Teleport to="body">
      <!-- Esc 先关最上面那层（删除确认），没有确认框时才关弹窗；焦点在两层里都接得到。 -->
      <div class="provider-overlays" @keydown.esc.prevent.stop="onEscape">
        <div v-if="modalOpen" class="modal-backdrop" data-testid="provider-modal">
          <form
            class="modal-dialog"
            role="dialog"
            aria-modal="true"
            :aria-label="formTitle"
            data-testid="provider-form"
            @submit.prevent="submit"
          >
            <div class="modal-head" data-testid="provider-form-title">
              <span class="modal-title">{{ formTitle }}</span>
              <span class="tag" data-testid="provider-form-tag">{{ headTag }}</span>
            </div>

            <!-- 编辑没有「换一家」这回事：预设区只在添加时出现。 -->
            <template v-if="!isEdit">
              <p class="modal-sec">内置预设 · 单选</p>
              <div class="preset-scroll">
                <div class="preset-grid2" role="radiogroup" aria-label="内置预设">
                  <button
                    v-for="preset in PROVIDER_PRESETS"
                    :key="preset.type"
                    type="button"
                    class="preset2"
                    role="radio"
                    :class="{ 'is-current': form.providerType === preset.type }"
                    :aria-checked="form.providerType === preset.type"
                    :title="preset.hint"
                    :data-testid="`preset-${preset.type}`"
                    @click="onPresetClick(preset.type)"
                  >
                    <span class="pv-name">{{ preset.label }}</span>
                    <span class="pv-url">{{ presetLine(preset) }}</span>
                  </button>
                </div>
              </div>
            </template>

            <p class="modal-sec">供应商信息</p>
            <div class="modal-form">
              <div class="mfield">
                <label for="provider-name-input">名称</label>
                <div class="mfield-body">
                  <input
                    id="provider-name-input"
                    ref="nameInput"
                    v-model="form.name"
                    type="text"
                    autocomplete="off"
                    data-testid="provider-name"
                  />
                  <span
                    v-if="nameError !== ''"
                    class="field-error"
                    data-testid="provider-name-error"
                  >
                    {{ nameError }}
                  </span>
                </div>
              </div>

              <div class="mfield">
                <label for="provider-base-url-input">BaseURL</label>
                <div class="mfield-body">
                  <input
                    id="provider-base-url-input"
                    v-model="form.baseUrl"
                    type="text"
                    spellcheck="false"
                    autocomplete="off"
                    data-testid="provider-base-url"
                  />
                  <span
                    v-if="baseUrlError !== ''"
                    class="field-error"
                    data-testid="provider-base-url-error"
                  >
                    {{ baseUrlError }}
                  </span>
                </div>
              </div>

              <div class="mfield">
                <label for="provider-api-key-input">
                  APIKEY{{ currentPreset.keyRequired && !isEdit ? " *" : "" }}
                </label>
                <div class="mfield-body">
                  <div class="key-wrap">
                    <span
                      v-if="keyPrefix !== ''"
                      class="key-prefix"
                      data-testid="provider-key-prefix"
                    >
                      {{ keyPrefix }}
                    </span>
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
                  </div>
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
              </div>

              <div class="mfield">
                <label for="provider-model-input">
                  默认模型名<span class="nowrap">（可留空）</span>
                </label>
                <div class="mfield-body">
                  <div class="inline-row">
                    <input
                      id="provider-model-input"
                      v-model="form.model"
                      type="text"
                      spellcheck="false"
                      autocomplete="off"
                      :placeholder="currentPreset.modelPlaceholder"
                      data-testid="provider-model"
                      @input="modelTouched = true"
                    />
                    <button
                      type="button"
                      class="btn btn-ghost btn-sm"
                      data-testid="provider-models-fetch"
                      title="从服务的 /models 接口获取模型名列表"
                      :disabled="modelsLoading || baseUrlError !== ''"
                      @click="loadModels(false)"
                    >
                      {{ modelsLoading ? "获取中…" : "获取" }}
                    </button>
                  </div>
                  <!-- 「获取」拉到的模型名直接附在输入框下面（R5/C5，owner 意见 21）：
                       一列可点的名字，点一下填进上面的输入框；不再另起一个下拉框。 -->
                  <div
                    v-if="modelOptions.length > 0"
                    class="model-options"
                    data-testid="provider-model-options"
                  >
                    <button
                      v-for="model in modelOptions"
                      :key="model"
                      type="button"
                      class="model-option mono"
                      :class="{ 'is-current': model === form.model }"
                      data-testid="provider-model-option"
                      :title="model"
                      @click="pickModel(model)"
                    >
                      {{ model }}
                    </button>
                  </div>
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
                    <span class="field-label" for="provider-max-output-input"
                      >最大输出（token）</span
                    >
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
            </div>

            <p v-if="formError !== ''" class="error-text" data-testid="provider-form-error">
              {{ formError }}
            </p>

            <div class="modal-actions">
              <button
                v-if="editingProvider"
                type="button"
                class="btn btn-ghost modal-delete"
                data-testid="provider-delete"
                :disabled="editingProvider.isActive || saving"
                :title="
                  editingProvider.isActive
                    ? '当前使用的配置不可删除，请先把「当前使用」切到别的配置'
                    : '删除这份配置'
                "
                @click="deleteTarget = editingProvider"
              >
                删除
              </button>
              <button
                type="button"
                class="btn btn-ghost"
                data-testid="provider-cancel"
                :disabled="saving"
                @click="closeModal"
              >
                取消
              </button>
              <button
                type="submit"
                class="btn btn-primary"
                data-testid="provider-save"
                :disabled="!canSave"
              >
                {{ saving ? "保存中…" : isEdit ? "保存并测试" : "添加并测试" }}
              </button>
            </div>
          </form>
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
      </div>
    </Teleport>
  </section>
</template>
