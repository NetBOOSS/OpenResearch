<script setup lang="ts">
/**
 * 知识详情面板（v0.4 R2/T2，意见 6，原型 page-1 右滑出）：点图内节点 / 三元组行 /
 * 列表条目时，从宿主右侧滑出——实体名（英文大 + 中文副标）与类型；相关三元组按谓词
 * 分组（本实体是主语用 →、是宾语用 ←，一眼看出方向），带出处的可跳出处；来源文献行
 * （点击打开该文献）；底部「在图谱中聚焦」交给宿主接 2D 图谱视图。
 *
 * 覆盖在宿主容器上（absolute inset 0），260ms 滑入；宿主给相对定位即可。
 */
import AppIcon from "../common/AppIcon.vue";

export interface DetailRow {
  /** 对端实体的显示名。 */
  other: string;
  /** out = 本实体是主语；in = 本实体是宾语。 */
  direction: "out" | "in";
  confidence?: number;
  /** 有页码的行才显示「跳出处」。 */
  page?: number;
  segment?: number;
  edited?: boolean;
}

export interface DetailGroup {
  /** 谓词显示形式（分组标题）。 */
  predicate: string;
  rows: DetailRow[];
}

export interface DetailSource {
  paperId: number;
  title: string;
  page?: number;
}

defineProps<{
  open: boolean;
  /** 实体英文名（大字）。 */
  title: string;
  /** 中文译名副标；没有就写「实体」。 */
  subtitle: string;
  /** 实体类型（可为空串，不显示）。 */
  kind?: string;
  groups: DetailGroup[];
  sources: DetailSource[];
  /** 有出处可跳（论文级）才显示行上的「跳出处」。 */
  canJump?: boolean;
  /** 来源行有页码时带「跳出处」标签（P5B3/E5：科研大脑详情面板用）。 */
  sourceJump?: boolean;
}>();

const emit = defineEmits<{
  close: [];
  jump: [row: DetailRow];
  openPaper: [paper: DetailSource];
  focus: [];
}>();
</script>

<template>
  <div
    class="kd-panel"
    :class="{ 'is-open': open }"
    data-testid="knowledge-detail"
    aria-label="知识详情面板"
    :aria-hidden="!open"
  >
    <div class="kd-head">
      <div class="kd-title-block">
        <div class="kd-title" data-testid="knowledge-detail-title">{{ title }}</div>
        <div class="kd-sub" data-testid="knowledge-detail-sub">
          {{ subtitle }}<template v-if="kind"> · {{ kind }}</template>
        </div>
      </div>
      <button
        type="button"
        class="icon-btn"
        data-testid="knowledge-detail-close"
        aria-label="关闭详情"
        @click="emit('close')"
      >
        <AppIcon name="x" />
      </button>
    </div>
    <div class="kd-body">
      <div v-for="group in groups" :key="group.predicate" class="kd-group">
        <div class="kd-group-label">{{ group.predicate }}</div>
        <div
          v-for="(row, index) in group.rows"
          :key="`${row.other}-${row.direction}-${index}`"
          class="kd-triple"
          data-testid="knowledge-detail-row"
        >
          <span
            class="kd-dir mono"
            :title="row.direction === 'out' ? '本实体是主语' : '本实体是宾语'"
            >{{ row.direction === "out" ? "→" : "←" }}</span
          >
          <span class="kd-other" :title="row.other">{{ row.other }}</span>
          <span v-if="row.edited" class="kd-edited" title="人工编辑过，重抽时保留">已编辑</span>
          <button
            v-if="canJump && row.page != null"
            type="button"
            class="kd-jump mono"
            :data-testid="`knowledge-detail-jump-${index}`"
            @click="emit('jump', row)"
          >
            跳出处
          </button>
        </div>
      </div>
      <div v-if="sources.length > 0" class="kd-group">
        <div class="kd-group-label">来源文献</div>
        <div
          v-for="source in sources"
          :key="source.paperId"
          class="kd-src"
          data-testid="knowledge-detail-source"
          :title="
            sourceJump && source.page != null
              ? '跳出处：打开这篇文献并翻到出处页、定位正文'
              : '点击打开这篇文献'
          "
          @click="emit('openPaper', source)"
        >
          <span class="dot dot-green" title="已入库"></span>
          <AppIcon name="file" />
          <span class="kd-src-title" :title="source.title">{{ source.title }}</span>
          <span v-if="source.page != null" class="kd-src-page mono">p.{{ source.page }}</span>
          <span
            v-if="sourceJump && source.page != null"
            class="kd-src-jump"
            :data-testid="`knowledge-detail-source-jump-${source.paperId}`"
            >跳出处</span
          >
        </div>
      </div>
      <p v-if="groups.length === 0" class="kd-empty mono">该实体暂无三元组</p>
    </div>
    <div class="kd-foot">
      <button
        type="button"
        class="btn btn-primary btn-sm"
        data-testid="knowledge-detail-focus"
        @click="emit('focus')"
      >
        在图谱中聚焦
      </button>
    </div>
  </div>
</template>

<style scoped>
/* 原型 page-1 的 kd-* 契约（shared.css 1102 起），令牌换应用的。 */
.kd-panel {
  position: absolute;
  inset: 0;
  z-index: 20;
  background: var(--bg);
  border-left: 1px solid var(--border);
  box-shadow: -10px 0 30px -14px var(--panel-glow, rgba(0, 0, 0, 0.35));
  transform: translateX(100%);
  /* 收起态对量尺与命中完全隐形（visibility 延迟到滑出结束再翻，保住滑出动画）。 */
  visibility: hidden;
  transition:
    transform 260ms var(--ease-standard, ease),
    visibility 0s linear 260ms;
  display: flex;
  flex-direction: column;
}

.kd-panel.is-open {
  transform: translateX(0);
  visibility: visible;
  transition:
    transform 260ms var(--ease-standard, ease),
    visibility 0s;
}

.kd-head {
  flex: none;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: flex-start;
  gap: 10px;
}

.kd-title-block {
  flex: 1 1 0;
  min-width: 0;
}

.kd-title {
  font-family: var(--font-mono, monospace);
  font-size: 14px;
  color: var(--fg);
  overflow-wrap: anywhere;
}

.kd-sub {
  font-size: 11px;
  color: var(--muted);
  margin-top: 2px;
}

.kd-body {
  flex: 1 1 0;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px;
}

.kd-group-label {
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--muted);
  margin: 10px 0 6px;
}

.kd-triple {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  margin-bottom: 5px;
}

.kd-dir {
  flex: none;
  color: var(--muted);
}

.kd-other {
  flex: 1 1 0;
  min-width: 0;
  font-size: 12px;
  color: var(--fg);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.kd-edited {
  flex: none;
  font-size: 10px;
  color: var(--muted);
  border: 1px solid var(--border);
  padding: 1px 5px;
  border-radius: var(--radius-pill, 999px);
}

.kd-jump {
  flex: none;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--fg-2);
  font-size: 10px;
  padding: 2px 6px;
  cursor: pointer;
}

.kd-jump:hover {
  color: var(--fg);
  background: var(--surface-warm, transparent);
}

.kd-src {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  margin-bottom: 5px;
  cursor: pointer;
}

.kd-src:hover {
  background: var(--surface-warm, transparent);
}

.kd-src-title {
  flex: 1 1 0;
  min-width: 0;
  font-size: 11.5px;
  color: var(--fg-2);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.kd-src-page {
  font-family: var(--font-mono, monospace);
  font-size: 10px;
  color: var(--muted);
  flex: none;
}

.kd-src-jump {
  flex: none;
  border: 1px solid var(--border);
  color: var(--fg-2);
  font-size: 10px;
  padding: 2px 6px;
}

.kd-empty {
  margin: 10px 0;
  color: var(--muted);
  font-size: 11px;
}

.kd-foot {
  flex: none;
  padding: 10px 14px;
  border-top: 1px solid var(--border);
}

.kd-foot .btn {
  width: 100%;
  justify-content: center;
}
</style>
