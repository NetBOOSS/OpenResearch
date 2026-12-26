<script setup lang="ts">
/**
 * 外部 Agent 接入（二期 E7，设计 6.1）：终端或 Orca 里的 claude / codex 可以把
 * 文献库的 8 个只读工具注册成自己的 MCP server。这里把注册命令（带真实路径）写清楚，
 * 并显示桥在不在——应用没开时注册了也用不了（工具会返回明确的提示，不挂起）。
 */
import { computed, onMounted, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { describeLlmError } from "../../api/providers";

interface ExternalAgentInfo {
  running: boolean;
  sidecarPath: string;
  runtimePath: string;
}

const expanded = ref(false);
const info = ref<ExternalAgentInfo | null>(null);
const error = ref("");

async function readInfo(): Promise<void> {
  try {
    info.value = await invoke<ExternalAgentInfo>("external_agent_info");
    error.value = "";
  } catch (cause) {
    error.value = `读不到接入信息：${describeLlmError(cause)}`;
  }
}

onMounted(() => {
  void readInfo();
});

/** 面板展开时刷新一次状态（应用开关不频繁，够了）。 */
function toggle(): void {
  expanded.value = !expanded.value;
  if (expanded.value) {
    void readInfo();
  }
}

const registerCommand = computed(() => {
  const current = info.value;
  if (current === null || current.runtimePath === "") {
    return "（应用没在运行，先打开文献阅读器）";
  }
  return [
    `"${current.sidecarPath}"`,
    "--mcp-serve",
    `"${current.runtimePath}"`,
    "--caller",
    "<你的名字，比如 codex>",
  ].join(" ");
});

const statusText = computed(() => {
  if (error.value !== "") {
    return "状态未知";
  }
  return info.value?.running ? "应用运行中，可以注册" : "应用没在运行，注册了也调不到";
});
</script>

<template>
  <section class="external-agent" data-testid="external-agent-section">
    <button
      type="button"
      class="external-toggle"
      data-testid="external-agent-toggle"
      :aria-expanded="expanded"
      @click="toggle"
    >
      <span class="arrow" aria-hidden="true">{{ expanded ? "▾" : "▸" }}</span>
      外部 Agent 接入（实验）
      <span class="external-summary" data-testid="external-agent-summary">{{ statusText }}</span>
    </button>
    <div v-if="expanded" class="external-body" data-testid="external-agent-body">
      <p class="hint">
        终端或 Orca 里的 claude / codex 可以把文献库的 8 个只读工具（检索、读原文等） 注册成自己的
        MCP server；每次调用都记审计，写不进任何东西。把它加进你的 MCP 配置：
      </p>
      <pre class="command" data-testid="external-agent-command">{{ registerCommand }}</pre>
      <p class="hint">应用没开时每个工具都会返回「请先打开文献阅读器」，不会挂起。</p>
      <p v-if="error !== ''" class="error" data-testid="external-agent-error">{{ error }}</p>
    </div>
  </section>
</template>

<style scoped>
.external-agent {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--color-border);
  font-size: 13px;
}

.external-toggle {
  border: none;
  background: transparent;
  padding: 2px 0;
  font-family: inherit;
  font-size: 13px;
  color: var(--color-text);
  cursor: pointer;
  text-align: left;
}

.arrow {
  display: inline-block;
  width: 14px;
}

.external-summary {
  margin-left: 8px;
  color: var(--color-text-secondary);
}

.external-body {
  margin-top: 6px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hint {
  margin: 0;
  color: var(--color-text-secondary);
  line-height: 1.6;
}

.command {
  margin: 0;
  padding: 6px 8px;
  border: 1px solid var(--color-border);
  border-radius: 6px;
  background: var(--color-surface);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  line-height: 1.6;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: all;
}

.error {
  margin: 0;
  color: #d04545;
}
</style>
