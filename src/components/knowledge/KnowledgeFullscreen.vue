<script setup lang="ts">
/**
 * 本文知识 3D 全屏（四期 M2 建，五期 v0.4 R2 重做）：与设置页同一待遇——铺满中间区
 * 盖住阅读器（不卸载），Esc / ✕ 回阅读器。只从「知识」标签的「3D 全屏」进来，一定开着文献。
 *
 * v0.4 R2：画布换成 globe.ts 的自绘球体引擎（地球情报网式）——搜索命中触发点亮涟漪，
 * 相邻逐波点亮、无关区域暗化；自动自转，悬停节点 / 拖拽 / 滚轮缩放暂停，移开约一秒恢复；
 * 节点标签双语（英文主 + 中文副标）。悬停卡片与搜索框照旧。
 */
import { onBeforeUnmount, onMounted, ref } from "vue";
import { kgPaperSubgraph, type Subgraph } from "../../api/brain";
import BrainGlobe from "./BrainGlobe.vue";
import type { GlobeData, GlobeNode } from "./globe";
import AppIcon from "../common/AppIcon.vue";

const props = defineProps<{ paperId: number; paperTitle: string }>();
const emit = defineEmits<{ close: [] }>();

const container = ref<HTMLElement | null>(null);
const card = ref<HTMLElement | null>(null);
const search = ref("");
const globe = ref<InstanceType<typeof BrainGlobe> | null>(null);
const globeStatus = ref("");
const loading = ref(true);
const error = ref("");

let data: (Subgraph & { globe: GlobeData }) | null = null;

/** 这篇的子图 → 球体数据（节点键 = 实体 id 的字符串形式）。 */
function toGlobe(subgraph: Subgraph): GlobeData {
  return {
    nodes: subgraph.nodes.map((node) => ({
      key: String(node.id),
      name: node.name,
      nameZh: node.nameZh,
      papers: [subgraph.paperId],
      mentionCount: node.mentionCount,
    })),
    links: subgraph.edges.map((edge) => ({
      source: String(edge.subjectId),
      target: String(edge.objectId),
      predicate: edge.predicate,
    })),
  };
}

onMounted(async () => {
  window.addEventListener("keydown", onKeydown);
  try {
    const subgraph = await kgPaperSubgraph(props.paperId);
    data = { ...subgraph, globe: toGlobe(subgraph) };
    loading.value = false;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause);
    loading.value = false;
  }
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
});

function onKeydown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    emit("close");
  }
}

/** 悬停卡片：名称（双语）+ 相关三元组数（与原型同款，最多列 6 条）。 */
function onGlobeHover(node: GlobeNode | null, x: number, y: number) {
  if (!node || !card.value) {
    if (card.value) card.value.hidden = true;
    return;
  }
  const subgraph = data;
  const related: { predicate: string; other: string }[] = [];
  if (subgraph) {
    const nameOf = new Map(subgraph.nodes.map((item) => [String(item.id), item.name]));
    for (const edge of subgraph.edges) {
      if (String(edge.subjectId) === node.key) {
        related.push({
          predicate: edge.predicate,
          other: nameOf.get(String(edge.objectId)) ?? "?",
        });
      } else if (String(edge.objectId) === node.key) {
        related.push({
          predicate: edge.predicate,
          other: nameOf.get(String(edge.subjectId)) ?? "?",
        });
      }
    }
  }
  const rows = related
    .slice(0, 6)
    .map(
      (item) => `<tr><td>${escapeHtml(item.other)}</td><td>${escapeHtml(item.predicate)}</td></tr>`,
    )
    .join("");
  const more = related.length > 6 ? `<p class="card-more">…共 ${related.length} 条相关边</p>` : "";
  const cardElement = card.value;
  cardElement.innerHTML =
    `<h3>${escapeHtml(node.name)}${node.nameZh && node.nameZh !== node.name ? ` · ${escapeHtml(node.nameZh)}` : ""}</h3>` +
    `<p class="card-meta">${escapeHtml(props.paperTitle)} · 提及 ${node.mentionCount} 次 · 度 ${related.length}</p>` +
    `<table><thead><tr><th>相关实体</th><th>谓词</th></tr></thead><tbody>${rows}</tbody></table>${more}`;
  cardElement.hidden = false;
  const host = container.value;
  if (host) {
    const rect = host.getBoundingClientRect();
    cardElement.style.left = `${Math.min(x + 16, Math.max(0, rect.width - 250))}px`;
    cardElement.style.top = `${Math.min(y + 16, Math.max(0, rect.height - 170))}px`;
  }
}

function ignite() {
  globe.value?.ignite(search.value);
  search.value = "";
}

function resetGlobe() {
  globe.value?.reset();
  search.value = "";
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

defineExpose({
  /** 溢出护栏量尺寸用：视图的根元素。 */
  root: container,
});
</script>

<template>
  <div class="knowledge-fullscreen" data-testid="knowledge-fullscreen">
    <header class="kf-header">
      <h2 class="kf-title" :title="`${paperTitle} · 知识图谱`">{{ paperTitle }} · 知识图谱</h2>
      <input
        v-model="search"
        class="kf-search"
        type="text"
        placeholder="搜索实体，如 Graph-RAG"
        aria-label="搜索实体"
        data-testid="knowledge-fullscreen-search"
        @keydown.enter.prevent="ignite()"
      />
      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-testid="knowledge-fullscreen-ignite"
        @click="ignite()"
      >
        点亮
      </button>
      <button
        type="button"
        class="btn btn-ghost btn-sm"
        data-testid="knowledge-fullscreen-reset"
        title="清掉点亮与暗化，恢复默认"
        @click="resetGlobe()"
      >
        重置
      </button>
      <button
        type="button"
        class="icon-btn"
        data-testid="knowledge-fullscreen-close"
        title="退出全屏（Esc）"
        aria-label="退出全屏"
        @click="emit('close')"
      >
        <AppIcon name="x" />
      </button>
    </header>
    <div class="kf-stage">
      <template v-if="data !== null">
        <BrainGlobe
          ref="globe"
          :graph="data.globe"
          @status="globeStatus = $event"
          @hover="onGlobeHover"
        />
        <span class="mono kf-globe-status" data-testid="knowledge-globe-status">{{
          globeStatus
        }}</span>
      </template>
      <div ref="card" class="kf-card" hidden></div>
      <p v-if="loading" class="kf-note" data-testid="knowledge-fullscreen-loading">载入子图…</p>
      <p v-if="error !== ''" class="kf-note is-error" data-testid="knowledge-fullscreen-error">
        {{ error }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.knowledge-fullscreen {
  /* 与设置页同一待遇：铺满中间区，盖住阅读器（阅读器不卸载）。 */
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--bg);
}

.kf-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
}

.kf-title {
  flex: 1;
  min-width: 0;
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kf-search {
  width: 240px;
}

.kf-stage {
  position: relative;
  flex: 1;
  min-height: 0;
}

.kf-globe-status {
  position: absolute;
  right: 14px;
  top: 10px;
  z-index: 5;
  font-size: 11px;
  color: var(--muted);
  background: color-mix(in srgb, var(--bg) 82%, transparent);
  padding: 3px 8px;
  border-radius: var(--radius-lg, 4px);
  white-space: nowrap;
}

.kf-card {
  position: absolute;
  z-index: 10;
  width: 240px;
  max-width: 90%;
  padding: 10px 12px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 4px);
  font-size: var(--text-xs, 12px);
  pointer-events: none;
}

.kf-card h3 {
  margin: 0 0 4px;
  font-size: 13px;
}

.kf-card .card-meta {
  margin: 0 0 8px;
  color: var(--muted);
}

.kf-card .card-more {
  margin: 6px 0 0;
  color: var(--muted);
}

.kf-card table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
}

.kf-card th {
  text-align: left;
  color: var(--muted);
  font-weight: 400;
  padding: 2px 4px;
  border-bottom: 1px solid var(--border);
}

.kf-card td {
  padding: 2px 4px;
  color: var(--fg-2);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  max-width: 110px;
}

.kf-note {
  position: absolute;
  bottom: 12px;
  left: 16px;
  margin: 0;
  color: var(--fg-2);
  font-size: var(--text-sm, 13px);
}

.kf-note.is-error {
  color: var(--danger);
}
</style>
