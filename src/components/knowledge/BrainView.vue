<script setup lang="ts">
/**
 * 软件级「科研大脑」视图（四期 M3 建，五期 v0.4 R2 重做）：左栏「科研大脑」按钮打开，
 * 主区盖住式铺满（阅读器不卸载、快捷键按 covered 关）。
 *
 * v0.4 R2（owner 原话「类似地球情报网，搜索一个东西之后神经元被点亮」）：画布换成
 * globe.ts 的自绘球体引擎——深空底 + 星点，节点 = 发光神经元，细而微光的边；
 * 搜索命中触发点亮涟漪（命中 → 相邻逐波点亮 → 无关区域暗化，状态行报
 * 「命中 N · 一度 M · 二度 K · 涟漪完成」）；自动自转，悬停节点 / 拖拽 / 滚轮缩放暂停，
 * 移开约一秒缓慢恢复；节点标签双语（英文主 + 中文副标，UX1 的 name_zh，没有译名只显英文）。
 * 镜头（五期 B1）：滚轮缩放 0.65–4 倍（以指针为锚）、左键拖平移（五期 PAN：转球与压扁的手动入口去掉）、
 * 聚焦带缩放居中；镜头不在原位时 Esc 先退镜头，再按一次才关视图。
 * 抽取状态总览条、超上限省略数、失败重抽全部、Esc / ✕ 退出照旧。
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import {
  kgBrainStatus,
  kgLibraryGraph,
  kgRetryFailedExtractions,
  type BrainStatus,
  type LibraryGraph,
} from "../../api/brain";
import { listPapers } from "../../api/library";
import { requestOpenPaper } from "../../ai/refs";
import { requestKnowledgeJump } from "../../reader/knowledgeStore";
import BrainGlobe from "./BrainGlobe.vue";
import KnowledgeDetail from "./KnowledgeDetail.vue";
import type { DetailGroup, DetailRow, DetailSource } from "./KnowledgeDetail.vue";
import type { GlobeData, GlobeNode } from "./globe";
import AppIcon from "../common/AppIcon.vue";

const emit = defineEmits<{ close: [] }>();

const globe = ref<InstanceType<typeof BrainGlobe> | null>(null);
const card = ref<HTMLElement | null>(null);
const search = ref("");
const globeStatus = ref("");
const state = reactive({
  loading: true,
  error: "",
  graph: null as LibraryGraph | null,
  status: null as BrainStatus | null,
  retrying: false,
});
const hoverNode = ref<GlobeNode | null>(null);

let titles = new Map<number, string>();
let timer: ReturnType<typeof setInterval> | null = null;

const globeData = computed<GlobeData>(() => {
  const library = state.graph;
  if (!library) {
    return { nodes: [], links: [] };
  }
  return {
    nodes: library.nodes.map((node) => ({
      key: node.key,
      name: node.name,
      nameZh: node.nameZh,
      papers: node.papers,
      mentionCount: node.mentionCount,
    })),
    links: library.links.map((link) => ({
      source: link.source,
      target: link.target,
      predicate: link.predicate,
    })),
  };
});

async function refreshStatus(): Promise<void> {
  try {
    state.status = await kgBrainStatus();
  } catch {
    // 状态条读不到就算了（图还能看）。
  }
}

onMounted(async () => {
  window.addEventListener("keydown", onKeydown);
  try {
    const [library, status, papers] = await Promise.all([
      kgLibraryGraph(),
      kgBrainStatus(),
      listPapers({ kind: "all" }),
    ]);
    titles = new Map(papers.map((paper) => [paper.id, paper.title]));
    state.graph = library;
    state.status = status;
    state.loading = false;
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
    state.loading = false;
  }
  updatePolling();
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown);
  stopPolling();
});

/** 抽取还在跑才轮询总览（2 秒一拍），闲下来停表。 */
function updatePolling() {
  const status = state.status;
  const busy = status !== null && (status.pending > 0 || status.running > 0);
  if (busy && timer === null) {
    timer = setInterval(() => void refreshStatus(), 2000);
  } else if (!busy) {
    stopPolling();
  }
}

function stopPolling() {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

watch(
  () => state.status,
  () => updatePolling(),
);

function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  // 镜头不在原位（放大过 / 平移过 / 聚焦中）：Esc 先退回原位，再按一次才关视图。
  if (globe.value?.isDefaultView() === false) {
    resetGlobe();
    return;
  }
  emit("close");
}

/** 总览条文案：X/Y 篇已抽 · 排队 · 失败（分母 = 进过队列的篇数）。 */
const statusText = computed(() => {
  const status = state.status;
  if (!status) {
    return "";
  }
  const queued = status.done + status.pending + status.running + status.failed;
  const parts = [`已抽 ${status.done} / ${queued} 篇`];
  if (status.totalTriples > 0) {
    parts.push(`共 ${status.totalTriples} 条三元组`);
  }
  return parts.join(" · ");
});

async function retryFailed() {
  state.retrying = true;
  try {
    await kgRetryFailedExtractions();
    await refreshStatus();
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
  } finally {
    state.retrying = false;
  }
}

/** 搜索点亮涟漪：命中节点先亮 → 相邻逐波点亮 → 无关区域暗化（状态行报结果）。 */
function ignite() {
  globe.value?.ignite(search.value);
  search.value = "";
}

function resetGlobe() {
  globe.value?.reset();
  search.value = "";
}

/** 悬停卡片：名称（双语）+ 来源文献 + 度数 + 提及数。坐标是画布宿主相对的。 */
function onGlobeHover(node: GlobeNode | null, x: number, y: number) {
  if (!node || !card.value) {
    if (card.value) card.value.hidden = true;
    hoverNode.value = null;
    return;
  }
  hoverNode.value = node;
  const papers = node.papers.map((id) => titles.get(id) ?? `文献 ${id}`);
  const degree = state.graph?.nodes.find((item) => item.key === node.key)?.degree ?? 0;
  const cardElement = card.value;
  cardElement.innerHTML =
    `<h3>${escapeHtml(node.name)}${node.nameZh && node.nameZh !== node.name ? ` · ${escapeHtml(node.nameZh)}` : ""}</h3>` +
    `<p class="card-meta">来源：${papers.map(escapeHtml).join("、")} · 度 ${degree}</p>` +
    `<p class="card-meta">提及 ${node.mentionCount} 次</p>`;
  cardElement.hidden = false;
  cardElement.style.left = `${Math.min(x + 16, Math.max(0, (cardElement.parentElement?.clientWidth ?? 600) - 250))}px`;
  cardElement.style.top = `${Math.min(y + 16, Math.max(0, (cardElement.parentElement?.clientHeight ?? 400) - 130))}px`;
}

// ── 知识详情面板（v0.4 R2/T2）：点球体上的节点打开（全库级：出处是「来源文献」）。 ──
const detailKey = ref<string | null>(null);
const detailEntity = ref<GlobeNode | null>(null);
const detailGroups = ref<DetailGroup[]>([]);
const detailSources = ref<DetailSource[]>([]);

function fillDetail(key: string): void {
  const library = state.graph;
  if (!library) return;
  const node = library.nodes.find((item) => item.key === key) ?? null;
  detailEntity.value = node;
  detailKey.value = key;
  const dualOf = (key: string) => {
    const item = library.nodes.find((entry) => entry.key === key);
    if (!item) return key;
    return item.nameZh && item.nameZh !== item.name ? `${item.name} · ${item.nameZh}` : item.name;
  };
  const groups = new Map<string, DetailRow[]>();
  for (const link of library.links) {
    let direction: "out" | "in";
    let other: string;
    if (link.source === key) {
      direction = "out";
      other = dualOf(link.target);
    } else if (link.target === key) {
      direction = "in";
      other = dualOf(link.source);
    } else {
      continue;
    }
    const list = groups.get(link.predicate) ?? [];
    list.push({ other, direction, confidence: link.confidence });
    groups.set(link.predicate, list);
  }
  detailGroups.value = [...groups.entries()]
    .map(([predicate, rows]) => ({
      predicate,
      rows: rows.sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)),
    }))
    .sort((a, b) => b.rows.length - a.rows.length);
  // 来源文献行：每篇带出处页（P5B3/E5 的 origins：该实体在这篇里涉及的三元组的最小 source_page）。
  // 旧后端没有 origins 时退回只有文献、不带页码。
  detailSources.value =
    node && node.origins && node.origins.length > 0
      ? [...node.origins]
          .sort((a, b) => a.paperId - b.paperId)
          .map((origin) => ({
            paperId: origin.paperId,
            title: titles.get(origin.paperId) ?? `文献 ${origin.paperId}`,
            page: origin.page,
          }))
      : (node?.papers ?? []).map((paperId) => ({
          paperId,
          title: titles.get(paperId) ?? `文献 ${paperId}`,
        }));
}

function closeDetail(): void {
  detailKey.value = null;
  detailEntity.value = null;
}

function onSelect(node: GlobeNode | null): void {
  if (node) fillDetail(node.key);
  else closeDetail();
}

function onDetailFocus(): void {
  const key = detailKey.value;
  if (key === null) return;
  closeDetail();
  globe.value?.focusNode(key);
}

/** 来源文献行：退出大脑视图、打开那篇文献并翻到出处页，落到正文里那个实体（P5B3/E5）。 */
function onDetailOpenPaper(source: DetailSource): void {
  emit("close");
  requestOpenPaper(source.paperId, source.page ?? 1);
  if (source.page != null) {
    requestKnowledgeJump(source.paperId, source.page, detailEntity.value?.name ?? "");
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** 溢出护栏 / 驱动脚本用：按 key 直接打开知识详情面板（画布上节点的位置会漂移，点不准）。 */
defineExpose({
  openDetailByKey: (key: string) => fillDetail(key),
});
</script>

<template>
  <div class="brain-view" data-testid="brain-view">
    <header class="bv-header">
      <h2 class="bv-title" title="科研大脑 · 全库知识图谱">科研大脑 · 全库知识图谱</h2>
      <div class="bv-search-row">
        <input
          v-model="search"
          class="bv-search"
          type="text"
          placeholder="搜索实体，如 Graph-RAG"
          aria-label="搜索实体"
          data-testid="brain-search"
          @keydown.enter.prevent="ignite()"
        />
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-testid="brain-ignite"
          @click="ignite()"
        >
          点亮
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-testid="brain-reset"
          title="清掉点亮与暗化，缩放平移回原位"
          @click="resetGlobe()"
        >
          重置
        </button>
      </div>
      <span class="mono bv-globe-status" data-testid="brain-globe-status" :title="globeStatus">{{
        globeStatus
      }}</span>
      <button
        type="button"
        class="icon-btn"
        data-testid="brain-close"
        title="退出（Esc）"
        aria-label="退出科研大脑"
        @click="emit('close')"
      >
        <AppIcon name="x" />
      </button>
    </header>
    <div class="bv-status" data-testid="brain-status">
      <template v-if="state.status !== null">
        <!-- 彩色状态点（v0.4 R2/T3）：绿 = 已抽完，黄 = 排队 / 正在抽，红 = 失败。 -->
        <span class="dot-stat" title="已抽完的篇">
          <span class="dot dot-green"></span><span class="mono">{{ state.status.done }}</span>
        </span>
        <span class="dot-stat" title="排队中 / 正在抽">
          <span class="dot dot-yellow"></span>
          <span class="mono">{{ state.status.pending + state.status.running }}</span>
        </span>
        <span class="dot-stat" title="失败的篇">
          <span class="dot dot-red"></span><span class="mono">{{ state.status.failed }}</span>
        </span>
      </template>
      <span class="bv-status-text" data-testid="brain-status-text">{{ statusText }}</span>
      <span
        v-if="(state.graph?.omittedNodes ?? 0) > 0"
        class="meta-note bv-omitted"
        data-testid="brain-omitted"
        :title="`全库合并图超出节点上限，按度数保留了前 ${state.graph?.nodeCap} 个`"
      >
        大库省略 {{ state.graph?.omittedNodes }} 节点 / {{ state.graph?.omittedLinks }} 边
      </span>
      <button
        v-if="(state.status?.failed ?? 0) > 0"
        type="button"
        class="btn btn-ghost btn-sm"
        :disabled="state.retrying"
        data-testid="brain-retry-failed"
        @click="retryFailed()"
      >
        失败重抽全部
      </button>
    </div>
    <div class="bv-stage">
      <BrainGlobe
        ref="globe"
        :graph="globeData"
        @status="globeStatus = $event"
        @hover="onGlobeHover"
        @select="onSelect"
      />
      <!-- 知识详情面板（v0.4 R2/T2）：右滑出的浮层（右栏宽度），球体留在左侧可见。 -->
      <div class="bv-detail-layer">
        <KnowledgeDetail
          :open="detailKey !== null"
          :title="detailEntity?.name ?? ''"
          :subtitle="detailEntity?.nameZh || '实体'"
          :kind="
            detailEntity
              ? (state.graph?.nodes.find((item) => item.key === detailKey)?.entityType ?? '')
              : ''
          "
          :groups="detailGroups"
          :sources="detailSources"
          :source-jump="true"
          @close="closeDetail"
          @open-paper="onDetailOpenPaper"
          @focus="onDetailFocus"
        />
      </div>
      <div ref="card" class="bv-card" hidden></div>
      <p v-if="state.loading" class="bv-note" data-testid="brain-loading">载入全库图谱…</p>
      <p v-if="state.error !== ''" class="bv-note is-error" data-testid="brain-error">
        {{ state.error }}
      </p>
    </div>
  </div>
</template>

<style scoped>
.brain-view {
  /* 与设置页 / 知识全屏同一待遇：铺满中间区，盖住阅读器（阅读器不卸载）。 */
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--bg);
}

.bv-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
}

.bv-title {
  flex: 0 0 auto;
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  white-space: nowrap;
}

.bv-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 0;
  min-width: 0;
}

.bv-search {
  flex: 1;
  /* 允许压到内容宽以下：默认窗宽下头部放不下时，搜索行内容会顶着状态行画（真窗口 1280 实测）。 */
  min-width: 0;
  max-width: 320px;
}

.bv-globe-status {
  /* 可收缩 + 省略：默认窗宽下标题/搜索框占满时状态行会顶到重置钮底下（真窗口 1280 实测），
     完整文案挂在 title 上，悬停可看。 */
  flex: 0 1 auto;
  min-width: 0;
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 34ch;
}

.bv-status {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 16px;
  border-bottom: 1px solid var(--border);
  font-size: var(--text-sm, 13px);
  color: var(--fg-2);
}

.bv-status-text {
  font-variant-numeric: tabular-nums;
}

.bv-omitted {
  margin: 0;
}

.bv-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* 详情面板浮层（右栏宽度）：kd-panel 在层里 inset 0，球体留在层外左侧可见。 */
.bv-detail-layer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  width: min(360px, 80%);
  z-index: 30;
  pointer-events: none;
}

.bv-detail-layer :deep(.kd-panel) {
  pointer-events: auto;
}

.bv-card {
  position: absolute;
  z-index: 10;
  width: 250px;
  max-width: 90%;
  padding: 10px 12px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 4px);
  font-size: var(--text-xs, 12px);
  pointer-events: none;
}

.bv-card h3 {
  margin: 0 0 4px;
  font-size: 13px;
}

.bv-card .card-meta {
  margin: 0 0 4px;
  color: var(--muted);
}

.bv-note {
  position: absolute;
  bottom: 12px;
  left: 16px;
  margin: 0;
  color: var(--fg-2);
  font-size: var(--text-sm, 13px);
}

.bv-note.is-error {
  color: var(--danger);
}
</style>
