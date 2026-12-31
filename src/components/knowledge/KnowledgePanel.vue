<script setup lang="ts">
/**
 * 「知识」标签页（四期 M2，owner 原话：备注右边放一个「知识」的标签页）。
 * 三块内容：本文子图（2D 小图 + 「2D 全屏」按钮）、三元组列表（按谓词筛选、
 * 按置信度排序；行操作：跳出处 / 就地编辑 / 删除二次确认）、抽取状态条
 * （未抽取 → 立即抽取；抽取中 → 段进度；完成 → 菜单里的重抽）。v0.4.7 起抽取默认不自动跑：
 * 这里的按钮就是「开始抽取」——读者点了图谱入队、脉络里没要点的节一并标成手动节。
 * 编辑 / 删除写回 M1 的表（kg_update_triple / kg_delete_triple）后整块刷新。
 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import {
  kgDeleteTriple,
  kgExtractPaperNow,
  kgPaperExtraction,
  kgPaperSubgraph,
  kgReextractPaper,
  kgUpdateTriple,
  type PaperExtraction,
  type Subgraph,
} from "../../api/brain";
import type { PaperRecord } from "../../api/library";
import { requestKnowledgeJump, requestKnowledgeFocus } from "../../reader/knowledgeStore";
import { digestRefreshRequest } from "../../reader/readerNav";
import { requestOpenPaper } from "../../ai/refs";
import MiniGraph2d from "./MiniGraph2d.vue";
import KnowledgeDetail from "./KnowledgeDetail.vue";
import type { DetailGroup, DetailRow, DetailSource } from "./KnowledgeDetail.vue";
import AppIcon from "../common/AppIcon.vue";

const props = defineProps<{ paper: PaperRecord }>();
const emit = defineEmits<{ expand: [] }>();

const state = reactive({
  loading: true,
  graph: null as Subgraph | null,
  extraction: null as PaperExtraction | null,
  error: "",
});

const filterPredicate = ref("");
const sortBy = ref<"confidence" | "subject">("confidence");
const editing = ref<number | null>(null);
const editDraft = reactive({ subject: "", predicate: "", object: "" });
const deleting = ref<number | null>(null);
const menuOpen = ref(false);

let timer: ReturnType<typeof setInterval> | null = null;

async function refresh(): Promise<void> {
  try {
    const [graph, extraction] = await Promise.all([
      kgPaperSubgraph(props.paper.id),
      kgPaperExtraction(props.paper.id),
    ]);
    state.graph = graph;
    state.extraction = extraction;
    state.loading = false;
    state.error = "";
  } catch (cause) {
    state.loading = false;
    state.error = cause instanceof Error ? cause.message : String(cause);
    stopPolling();
  }
}

function startPolling() {
  if (timer === null) {
    timer = setInterval(() => void refresh(), 2000);
  }
}

function stopPolling() {
  if (timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

onMounted(() => {
  void refresh();
  startPolling();
});

onBeforeUnmount(stopPolling);

watch(
  () => props.paper.id,
  () => {
    state.loading = true;
    state.graph = null;
    state.extraction = null;
    filterPredicate.value = "";
    editing.value = null;
    deleting.value = null;
    void refresh();
    startPolling();
  },
);

/** 抽取中 / 排队中才轮询，其他状态停在 2 秒一拍的第一拍之后停表（省 invoke）。 */
watch(
  () => state.extraction?.status,
  (status, previous) => {
    if (previous === "running" || previous === "pending") {
      void refresh();
    }
    if (status !== "running" && status !== "pending") {
      stopPolling();
    }
  },
);

const nodeNames = computed(() => {
  const map = new Map<number, string>();
  for (const node of state.graph?.nodes ?? []) {
    // 双名显示（五期 UX1/G3）：英文名 · 中文译名；没有译名就只显示原名。
    // 双名显示：译名为空或与原名相同（身翻译，如 PubHealth→PubHealth）都不拼。
    map.set(
      node.id,
      node.nameZh && node.nameZh !== node.name ? `${node.name} · ${node.nameZh}` : node.name,
    );
  }
  return map;
});

/** 原文写法（不带译名）：跳出处在原文里高亮要用这个，双名在 PDF 里搜不到。 */
const nodeRawNames = computed(() => {
  const map = new Map<number, string>();
  for (const node of state.graph?.nodes ?? []) {
    map.set(node.id, node.name);
  }
  return map;
});

// ── 知识详情面板（v0.4 R2/T2）：点三元组行的主 / 宾语、点 2D 小图节点都会打开。 ──
const detailKey = ref<number | null>(null);

function openDetail(id: number): void {
  detailKey.value = id;
}

function closeDetail(): void {
  detailKey.value = null;
}

const detailEntity = computed(() => {
  if (detailKey.value === null) return null;
  return state.graph?.nodes.find((node) => node.id === detailKey.value) ?? null;
});

/** 相关三元组按谓词分组（本实体是主语或宾语），组内按置信度降序；对端实体显示双名。 */
const detailGroups = computed<DetailGroup[]>(() => {
  const key = detailKey.value;
  const graph = state.graph;
  if (key === null || !graph) return [];
  const nameOf = (id: number) => nodeNames.value.get(id) ?? `#${id}`;
  const groups = new Map<string, DetailRow[]>();
  for (const edge of graph.edges) {
    let direction: "out" | "in";
    let other: string;
    if (edge.subjectId === key) {
      direction = "out";
      other = nameOf(edge.objectId);
    } else if (edge.objectId === key) {
      direction = "in";
      other = nameOf(edge.subjectId);
    } else {
      continue;
    }
    const list = groups.get(edge.predicate) ?? [];
    list.push({
      other,
      direction,
      confidence: edge.confidence,
      page: edge.sourcePage,
      segment: edge.sourceSegment,
      edited: edge.edited,
    });
    groups.set(edge.predicate, list);
  }
  return [...groups.entries()]
    .map(([predicate, rows]) => ({
      predicate,
      rows: rows.sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)),
    }))
    .sort((a, b) => b.rows.length - a.rows.length);
});

/** 来源文献：论文级就一篇（本文），页码取相关三元组里最早出现的。 */
const detailSources = computed<DetailSource[]>(() => {
  const key = detailKey.value;
  const graph = state.graph;
  if (key === null || !graph) return [];
  const pages = graph.edges
    .filter((edge) => edge.subjectId === key || edge.objectId === key)
    .map((edge) => edge.sourcePage);
  return [
    {
      paperId: props.paper.id,
      title: props.paper.title,
      page: pages.length > 0 ? Math.min(...pages) : undefined,
    },
  ];
});

/** 跳出处：翻到来源页并在文本层里闪实体原文（面板留着，读者可以回来继续看）。 */
function onDetailJump(row: DetailRow): void {
  if (row.page == null) return;
  requestKnowledgeJump(props.paper.id, row.page, detailEntity.value?.name ?? row.other);
}

/** 来源文献行：打开那篇文献（示意）。 */
function onDetailOpenPaper(source: DetailSource): void {
  closeDetail();
  requestOpenPaper(source.paperId, source.page ?? 1);
}

/** 在图谱中聚焦：开 2D 全屏并定位该实体 + 点亮邻域（经总线，全屏挂载时接住）。 */
function onDetailFocus(): void {
  const key = detailKey.value;
  if (key === null) return;
  closeDetail();
  requestKnowledgeFocus(String(key));
  emit("expand");
}

const predicates = computed(() => {
  const counts = new Map<string, number>();
  for (const edge of state.graph?.edges ?? []) {
    counts.set(edge.predicateNorm, (counts.get(edge.predicateNorm) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
});

const rows = computed(() => {
  const edges = state.graph?.edges ?? [];
  const filtered = filterPredicate.value
    ? edges.filter((edge) => edge.predicateNorm === filterPredicate.value)
    : edges;
  const withNames = filtered.map((edge) => ({
    edge,
    subject: nodeNames.value.get(edge.subjectId) ?? `#${edge.subjectId}`,
    object: nodeNames.value.get(edge.objectId) ?? `#${edge.objectId}`,
  }));
  if (sortBy.value === "confidence") {
    withNames.sort(
      (a, b) => b.edge.confidence - a.edge.confidence || a.subject.localeCompare(b.subject),
    );
  } else {
    withNames.sort(
      (a, b) => a.subject.localeCompare(b.subject) || a.object.localeCompare(b.object),
    );
  }
  return withNames;
});

/** 状态条的文案。 */
const statusText = computed(() => {
  const extraction = state.extraction;
  if (!extraction || extraction.status === null) {
    return "这篇还没抽取过知识图谱。";
  }
  switch (extraction.status) {
    case "pending":
      // 自动抽取关着（缺省）、这一篇也不是读者点的：队列里没人会来抽它，把入口指出来。
      if (!extraction.manual && !extraction.autoExtract) {
        return "排队中，但自动抽取已关：点「立即抽取」开始。";
      }
      return "排队中，等前面的文献抽完。";
    case "running":
      return `抽取中：第 ${extraction.segmentsDone}/${extraction.segmentsTotal} 段…`;
    case "failed":
      return `抽取失败：${extraction.lastError || "原因未知"}`;
    default: {
      const tokens = extraction.promptTokens + extraction.completionTokens;
      const cost = tokens > 0 ? ` · ${tokens.toLocaleString("zh-Hans-CN")} tokens` : "";
      return `已抽取 ${extraction.triples} 条三元组（${extraction.providerName} / ${extraction.model}${cost}）。`;
    }
  }
});

const canExtractNow = computed(() => {
  const status = state.extraction?.status;
  return status === null || status === "pending" || status === "failed";
});

/** 手动入口的悬停说明（v0.4.7：默认不自动抽取，点了才跑；脉络里没要点的节一并生成）。 */
const extractTitle = computed(() => {
  if (state.extraction?.status === "failed") {
    return "重新排队抽取本文；脉络里还没生成的要点也一并生成";
  }
  return "抽取本文的知识图谱，脉络里还没生成的要点也一并生成。手动触发：不点不会自动跑";
});

/** 状态条的彩色状态点（v0.4 R2/T3）。 */
const statusDot = computed<{ cls: string; title: string }>(() => {
  switch (state.extraction?.status ?? null) {
    case "done":
      return { cls: "dot-green", title: "抽取完成" };
    case "running":
      return { cls: "dot-yellow", title: "抽取中" };
    case "pending":
      return { cls: "dot-yellow", title: "排队中" };
    case "failed":
      return { cls: "dot-red", title: "抽取失败" };
    default:
      return { cls: "dot-grey", title: "还没抽取" };
  }
});

async function extractNow() {
  try {
    await kgExtractPaperNow(props.paper.id);
    // 读者点了这一篇：脉络那一侧的要点也标成了手动节，叫阅读器立刻重读一次状态
    // （它上一次可能按「没人在生成」的慢节奏排了 8 秒后的那一拍）。
    digestRefreshRequest.value += 1;
    await refresh();
    startPolling();
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

async function reextract() {
  menuOpen.value = false;
  try {
    await kgReextractPaper(props.paper.id);
    digestRefreshRequest.value += 1;
    await refresh();
    startPolling();
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

/** 跳到出处：翻页走 openRequest 总线（芯片 / open_paper 同一条路），
 * 高亮请求走 knowledgeStore（PdfReader 在当前页文本层里闪实体）。 */
function jumpToSource(edge: Subgraph["edges"][number], subject: string, object: string) {
  const rawSubject = nodeRawNames.value.get(edge.subjectId) ?? subject;
  const rawObject = nodeRawNames.value.get(edge.objectId) ?? object;
  requestKnowledgeJump(props.paper.id, edge.sourcePage, rawSubject || rawObject);
  requestOpenPaper(props.paper.id, edge.sourcePage);
}

function startEdit(
  edge: Subgraph["edges"][number],
  subject: string,
  predicate: string,
  object: string,
) {
  editing.value = edge.id;
  editDraft.subject = subject;
  editDraft.predicate = predicate;
  editDraft.object = object;
  deleting.value = null;
}

async function saveEdit(relationId: number) {
  try {
    await kgUpdateTriple(relationId, editDraft.subject, editDraft.predicate, editDraft.object);
    editing.value = null;
    await refresh();
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}

async function confirmDelete(relationId: number) {
  try {
    await kgDeleteTriple(relationId);
    deleting.value = null;
    await refresh();
  } catch (cause) {
    state.error = cause instanceof Error ? cause.message : String(cause);
  }
}
</script>

<template>
  <div class="kp-root" data-testid="knowledge-pane">
    <section class="knowledge-pane">
      <!-- 状态条 -->
      <div class="kp-status" data-testid="knowledge-status">
        <!-- 彩色状态点（v0.4 R2/T3）：绿=完成，黄=抽取中 / 排队，红=失败，灰=还没抽取。 -->
        <span
          class="dot"
          :class="statusDot.cls"
          data-testid="knowledge-status-dot"
          :title="statusDot.title"
        ></span>
        <p class="meta-note kp-status-text" data-testid="knowledge-status-text">{{ statusText }}</p>
        <div class="kp-status-actions">
          <button
            v-if="canExtractNow"
            type="button"
            class="btn btn-primary btn-sm"
            data-testid="knowledge-extract-now"
            :title="extractTitle"
            @click="extractNow()"
          >
            {{ state.extraction?.status === "failed" ? "重试抽取" : "立即抽取" }}
          </button>
          <div v-if="state.extraction?.status === 'done'" class="kp-menu">
            <button
              type="button"
              class="icon-btn"
              data-testid="knowledge-menu"
              title="更多操作"
              aria-label="更多操作"
              @click="menuOpen = !menuOpen"
            >
              <AppIcon name="dots" />
            </button>
            <div v-if="menuOpen" class="kp-menu-list" data-testid="knowledge-menu-list">
              <button
                type="button"
                class="kp-menu-item"
                data-testid="knowledge-reextract"
                title="按当前内容重新抽取，新一轮的结果替换本文现在的三元组（你编辑过的保留）；脉络里还没生成的要点也一并生成"
                @click="reextract()"
              >
                重新抽取本文
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- 子图 + 全屏入口 -->
      <div class="kp-graph-block">
        <div class="kp-graph-head">
          <span class="kp-block-title">本文子图</span>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-testid="knowledge-expand"
            :disabled="(state.graph?.nodes.length ?? 0) === 0"
            @click="emit('expand')"
          >
            2D 全屏
          </button>
        </div>
        <MiniGraph2d
          v-if="(state.graph?.nodes.length ?? 0) > 0"
          :graph="state.graph!"
          @select="openDetail"
        />
        <p
          v-else-if="!state.loading"
          class="meta-note kp-empty"
          data-testid="knowledge-graph-empty"
        >
          还没有可展示的子图{{ canExtractNow ? "，点「立即抽取」开始" : "" }}。
        </p>
      </div>

      <!-- 三元组列表 -->
      <div class="kp-list-block">
        <div class="kp-list-toolbar">
          <span class="kp-block-title">三元组（{{ rows.length }}）</span>
          <select
            v-model="filterPredicate"
            class="kp-filter"
            aria-label="按谓词筛选"
            data-testid="knowledge-filter"
          >
            <option value="">全部谓词</option>
            <option v-for="[norm, count] in predicates" :key="norm" :value="norm">
              {{ norm }}（{{ count }}）
            </option>
          </select>
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-testid="knowledge-sort"
            @click="sortBy = sortBy === 'confidence' ? 'subject' : 'confidence'"
          >
            {{ sortBy === "confidence" ? "按置信度" : "按主语" }}
          </button>
        </div>

        <ul class="kp-list" data-testid="knowledge-list">
          <li
            v-for="{ edge, subject, object } in rows"
            :key="edge.id"
            class="kp-row"
            :data-testid="`knowledge-row-${edge.id}`"
          >
            <template v-if="editing === edge.id">
              <div class="kp-edit" :data-testid="`knowledge-edit-${edge.id}`">
                <input v-model="editDraft.subject" class="kp-edit-input" aria-label="主语" />
                <input
                  v-model="editDraft.predicate"
                  class="kp-edit-input kp-edit-mid"
                  aria-label="谓词"
                />
                <input v-model="editDraft.object" class="kp-edit-input" aria-label="宾语" />
                <span class="kp-edit-actions">
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    :data-testid="`knowledge-save-${edge.id}`"
                    @click="saveEdit(edge.id)"
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    :data-testid="`knowledge-cancel-${edge.id}`"
                    @click="editing = null"
                  >
                    取消
                  </button>
                </span>
              </div>
            </template>
            <template v-else-if="deleting === edge.id">
              <div class="kp-delete" :data-testid="`knowledge-confirm-${edge.id}`">
                <span class="kp-delete-text">删除这条三元组？</span>
                <span class="kp-edit-actions">
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    :data-testid="`knowledge-delete-yes-${edge.id}`"
                    @click="confirmDelete(edge.id)"
                  >
                    删除
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm"
                    :data-testid="`knowledge-delete-no-${edge.id}`"
                    @click="deleting = null"
                  >
                    取消
                  </button>
                </span>
              </div>
            </template>
            <template v-else>
              <p class="kp-triple">
                <span
                  class="kp-entity is-link"
                  :title="`${subject} · 查看知识详情`"
                  data-testid="triple-subject"
                  @click.stop="openDetail(edge.subjectId)"
                  >{{ subject }}</span
                >
                <span class="kp-predicate mono" :title="edge.predicateNorm"
                  >—{{ edge.predicate }}→</span
                >
                <span
                  class="kp-entity is-link"
                  :title="`${object} · 查看知识详情`"
                  data-testid="triple-object"
                  @click.stop="openDetail(edge.objectId)"
                  >{{ object }}</span
                >
              </p>
              <!-- 行尾：出处 + 置信度；人工编辑过的标「已编辑」（重新抽取时它会保留）。 -->
              <p class="kp-row-meta mono">
                P{{ edge.sourcePage }} · 段{{ edge.sourceSegment }} ·
                {{ edge.edited ? "已编辑" : edge.confidence.toFixed(2) }}
              </p>
              <span class="kp-row-actions">
                <button
                  type="button"
                  class="icon-btn kp-action"
                  :data-testid="`knowledge-jump-${edge.id}`"
                  title="跳到出处"
                  aria-label="跳到出处"
                  @click="jumpToSource(edge, subject, object)"
                >
                  <AppIcon name="crosshair" />
                </button>
                <button
                  type="button"
                  class="icon-btn kp-action"
                  :data-testid="`knowledge-edit-btn-${edge.id}`"
                  title="编辑"
                  aria-label="编辑"
                  @click="
                    startEdit(
                      edge,
                      nodeRawNames.get(edge.subjectId) ?? subject,
                      edge.predicate,
                      nodeRawNames.get(edge.objectId) ?? object,
                    )
                  "
                >
                  <AppIcon name="pencil" />
                </button>
                <button
                  type="button"
                  class="icon-btn kp-action"
                  :data-testid="`knowledge-delete-btn-${edge.id}`"
                  title="删除"
                  aria-label="删除"
                  @click="deleting = edge.id"
                >
                  <AppIcon name="trash" />
                </button>
              </span>
            </template>
          </li>
        </ul>
        <p
          v-if="!state.loading && rows.length === 0"
          class="meta-note kp-empty"
          data-testid="knowledge-list-empty"
        >
          没有三元组{{ filterPredicate !== "" ? "（换个谓词筛选）" : "" }}。
        </p>
      </div>

      <p v-if="state.error !== ''" class="meta-note is-error" data-testid="knowledge-error">
        {{ state.error }}
      </p>
    </section>
    <!-- 知识详情面板（v0.4 R2/T2）：盖在整个工具箱面板上，右滑出。 -->
    <KnowledgeDetail
      :open="detailKey !== null"
      :title="detailEntity?.name ?? ''"
      :subtitle="detailEntity?.nameZh || '实体'"
      :kind="detailEntity?.entityType ?? ''"
      :groups="detailGroups"
      :sources="detailSources"
      can-jump
      @close="closeDetail"
      @jump="onDetailJump"
      @open-paper="onDetailOpenPaper"
      @focus="onDetailFocus"
    />
  </div>
</template>

<style scoped>
.knowledge-pane {
  display: flex;
  flex-direction: column;
  gap: var(--space-3, 12px);
  min-height: 0;
  flex: 1;
  overflow-y: auto;
  padding: var(--space-3, 12px);
}

/* 详情面板的定位上下文（面板 absolute inset 0 盖住整个工具箱面板，右滑出）。 */
.kp-root {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.kp-status {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2, 8px);
}

.kp-status-text {
  flex: 1;
  min-width: 0;
  margin: 0;
}

.kp-status-actions {
  display: flex;
  align-items: center;
  gap: var(--space-1, 4px);
}

.kp-menu {
  position: relative;
}

.kp-menu-list {
  position: absolute;
  right: 0;
  top: 100%;
  z-index: 5;
  margin-top: 4px;
  padding: 4px;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 4px);
}

.kp-menu-item {
  display: block;
  width: 100%;
  padding: 6px 10px;
  font: inherit;
  font-size: var(--text-sm, 13px);
  color: var(--fg);
  background: none;
  border: none;
  border-radius: var(--radius-lg, 4px);
  cursor: pointer;
  text-align: left;
  white-space: nowrap;
}

.kp-menu-item:hover {
  background: var(--surface-hover);
}

.kp-block-title {
  font-size: var(--text-sm, 13px);
  font-weight: 600;
  color: var(--fg-2);
}

.kp-graph-head,
.kp-list-toolbar {
  display: flex;
  align-items: center;
  gap: var(--space-2, 8px);
  margin-bottom: var(--space-2, 8px);
}

.kp-graph-head .kp-block-title,
.kp-list-toolbar .kp-block-title {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.kp-filter {
  max-width: 130px;
}

.kp-empty {
  margin: 0;
}

.kp-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.kp-row {
  position: relative;
  padding: 6px 88px 6px 8px;
  border: 1px solid transparent;
  border-radius: var(--radius-lg, 4px);
}

.kp-row:hover {
  background: var(--surface);
  border-color: var(--border-soft);
}

.kp-triple {
  display: flex;
  gap: 6px;
  margin: 0;
  font-size: var(--text-sm, 13px);
  line-height: 1.5;
}

.kp-entity {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 可点进知识详情的实体（v0.4 R2/T2）：主 / 宾语两处都能点。 */
.kp-entity.is-link {
  cursor: pointer;
}

.kp-entity.is-link:hover {
  color: var(--fg);
  text-decoration: underline;
}

.kp-predicate {
  flex: 0 0 auto;
  color: var(--fg-2);
  max-width: 110px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.kp-row-meta {
  margin: 2px 0 0;
  font-size: var(--text-xs, 12px);
  color: var(--muted);
}

.kp-row-actions {
  position: absolute;
  top: 6px;
  right: 6px;
  display: none;
  gap: 2px;
}

.kp-row:hover .kp-row-actions {
  display: inline-flex;
}

.kp-action {
  padding: 2px;
}

.kp-edit,
.kp-delete {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.kp-edit-input {
  min-width: 0;
  flex: 1 1 60px;
}

.kp-edit-mid {
  flex: 0 1 84px;
}

.kp-edit-actions {
  display: inline-flex;
  gap: 4px;
  flex: 0 0 auto;
}

.kp-delete-text {
  flex: 1;
  min-width: 0;
  font-size: var(--text-sm, 13px);
  color: var(--fg-2);
}
</style>
