<script setup lang="ts">
/**
 * Claude CLI 设置（二期 C5）：模型服务设置里的一节，管可选外接的 Claude Code 命令行。
 *
 * 收起时只有一行：当前生效的路径、从哪儿找到的、版本。展开后可以手填路径（发现顺序的
 * 第 1 步，优先于一切）或点「重新探测」（按设计 4.3 的顺序再找一遍：固定目录 → nvm →
 * 登录 shell；后者慢，探测一次后缓存）。找不到不阻塞默认的科研助手路线。
 */
import { computed, onMounted, ref } from "vue";
import {
  type ClaudeCliStatus,
  agentBackendStatus,
  claudeCliRedetect,
  getClaudeCliPath,
  setClaudeCliPath,
} from "../../api/agent";
import { describeLlmError } from "../../api/providers";

const expanded = ref(false);
/** 设置里手填的路径（空串 = 不手填，按发现顺序自动找）。 */
const savedPath = ref("");
const draft = ref("");
const status = ref<ClaudeCliStatus | null>(null);
const error = ref("");
const detecting = ref(false);
const saving = ref(false);

async function readStatus() {
  status.value = (await agentBackendStatus()).claude ?? null;
}

onMounted(async () => {
  try {
    savedPath.value = await getClaudeCliPath();
    draft.value = savedPath.value;
    await readStatus();
  } catch (cause) {
    error.value = `读取 Claude CLI 设置失败：${describeLlmError(cause)}`;
  }
});

const dirty = computed(() => draft.value.trim() !== savedPath.value);

async function save() {
  saving.value = true;
  error.value = "";
  try {
    const path = draft.value.trim();
    await setClaudeCliPath(path);
    savedPath.value = path;
    draft.value = path;
    // 状态命令会先按设置重探一遍，回来的是新路径下的结果。
    await readStatus();
  } catch (cause) {
    error.value = `保存失败：${describeLlmError(cause)}`;
  } finally {
    saving.value = false;
  }
}

async function redetect() {
  detecting.value = true;
  error.value = "";
  try {
    status.value = await claudeCliRedetect();
  } catch (cause) {
    error.value = `探测失败：${describeLlmError(cause)}`;
  } finally {
    detecting.value = false;
  }
}

/** 把当前生效的路径填进输入框（保存之后就变成「设置页手填」）。 */
function pinDetected() {
  if (status.value !== null && status.value.path !== "") {
    draft.value = status.value.path;
  }
}

const stateText = computed(() => {
  switch (status.value?.state) {
    case "ready":
      return "常驻进程就绪";
    case "starting":
      return "启动中…";
    case "stopped":
      return "已找到";
    case "missing":
      return "未检测到";
    default:
      return "";
  }
});

const sourceText = computed(() => {
  switch (status.value?.source) {
    case "setting":
      return "设置页手填";
    case "fixed":
      return "固定目录";
    case "nvm":
      return "nvm 目录";
    case "shell":
      return "登录 shell 探测";
    default:
      return "";
  }
});

/** 收起时那一行：状态 · 路径 · 版本。 */
const summary = computed(() => {
  const current = status.value;
  if (current === null) {
    return "还没读到状态";
  }
  return [stateText.value, current.path || null, current.version || null]
    .filter((part) => part !== null && part !== "")
    .join(" · ");
});
</script>

<template>
  <section class="claude-cli" data-testid="claude-cli-section">
    <button
      type="button"
      class="claude-head"
      data-testid="claude-cli-toggle"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span class="claude-chevron" aria-hidden="true">{{ expanded ? "▾" : "▸" }}</span>
      <span class="claude-title">Claude CLI（可选外接）</span>
      <span
        class="claude-summary"
        data-testid="claude-cli-summary"
        :data-state="status?.state ?? ''"
        >{{ summary }}</span
      >
    </button>

    <div v-if="expanded" class="claude-body">
      <p v-if="status !== null" class="claude-facts">
        <span class="claude-fact" data-testid="claude-cli-state">{{ stateText }}</span>
        <span v-if="status.path !== ''" class="claude-fact mono" data-testid="claude-cli-path">
          {{ status.path }}
        </span>
        <span v-if="sourceText !== ''" class="claude-fact" data-testid="claude-cli-source">
          {{ sourceText }}
        </span>
        <span v-if="status.version !== null" class="claude-fact" data-testid="claude-cli-version">
          {{ status.version }}
        </span>
      </p>
      <p v-if="status?.detail" class="claude-detail" data-testid="claude-cli-detail">
        {{ status.detail }}
      </p>

      <form class="claude-form" data-testid="claude-cli-form" @submit.prevent="save">
        <label class="claude-label" for="claude-cli-input">claude 可执行文件的路径</label>
        <input
          id="claude-cli-input"
          v-model="draft"
          class="claude-input"
          data-testid="claude-cli-input"
          spellcheck="false"
          placeholder="留空 = 自动查找：~/.local/bin、Homebrew、/usr/local/bin、nvm、登录 shell"
        />
        <div class="claude-actions">
          <button
            type="button"
            data-testid="claude-cli-pin"
            title="把当前生效的路径填进输入框，保存后固定用它"
            :disabled="status === null || status.path === ''"
            @click="pinDetected"
          >
            填入当前路径
          </button>
          <button
            type="button"
            data-testid="claude-cli-redetect"
            title="按发现顺序再找一遍；固定目录都没有时用登录 shell 探测一次（可能要十几秒）"
            :disabled="detecting || saving"
            @click="redetect"
          >
            {{ detecting ? "探测中…" : "重新探测" }}
          </button>
          <button
            type="submit"
            class="primary"
            data-testid="claude-cli-save"
            :disabled="saving || !dirty"
          >
            {{ saving ? "保存中…" : "保存" }}
          </button>
        </div>
      </form>

      <p v-if="error !== ''" class="claude-error" data-testid="claude-cli-error" role="alert">
        {{ error }}
      </p>
      <p class="claude-note">
        应用以干净的环境启动它（只带 HOME / USER / LOGNAME / SHELL / TMPDIR / PATH），
        工作目录是一个空的固定目录，不加载工具与 MCP；它用的是你自己安装的 Claude Code
        和登录方式，对话会在 ~/.claude 下另留一份它自己的会话记录。全在本机进行。
      </p>
    </div>
  </section>
</template>

<style scoped>
.claude-cli {
  flex: 0 0 auto;
  border-top: 1px solid var(--color-border);
  font-size: 12px;
}

.claude-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 16px;
  border: none;
  background: transparent;
  font-family: inherit;
  color: var(--color-text);
  text-align: left;
  cursor: pointer;
}

.claude-head:hover {
  background-color: var(--color-surface-hover);
}

.claude-chevron {
  flex: none;
  color: var(--color-text-secondary);
}

.claude-title {
  flex: none;
  font-weight: 600;
}

.claude-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-secondary);
}

.claude-summary[data-state="missing"] {
  color: #d04545;
}

.claude-body {
  padding: 4px 16px 12px 34px;
}

.claude-facts {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  margin: 0 0 6px;
}

.claude-fact {
  color: var(--color-text-secondary);
}

.mono {
  font-family: ui-monospace, sfmono-regex, menlo, monospace;
  word-break: break-all;
}

.claude-detail,
.claude-note {
  margin: 0 0 8px;
  color: var(--color-text-secondary);
  line-height: 1.5;
}

.claude-form {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.claude-label {
  color: var(--color-text);
}

.claude-input {
  padding: 5px 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background-color: var(--color-bg);
  color: var(--color-text);
  font-family: ui-monospace, sfmono-regex, menlo, monospace;
  font-size: 12px;
}

.claude-input:focus {
  outline: none;
  border-color: var(--color-accent);
}

.claude-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.claude-actions button {
  padding: 4px 10px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: transparent;
  font-family: inherit;
  font-size: 12px;
  color: var(--color-text);
  cursor: pointer;
}

.claude-actions button:hover:not(:disabled) {
  background-color: var(--color-surface-hover);
}

.claude-actions button:disabled {
  opacity: 0.5;
  cursor: default;
}

.claude-actions button.primary {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.claude-error {
  margin: 8px 0 0;
  color: #d04545;
}
</style>
