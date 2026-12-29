<script setup lang="ts">
/**
 * 右栏第三枚标签「脉络」的壳（五期第 3 批 E 线，P5B3/E4）。
 *
 * owner 定的方向：「右栏骨架，我的目的就是要一边读一边看」——脉络做在右栏，伴读形态。
 * 原来的「知识」标签改名为「脉络」，里面分两侧：
 * - 脉络：节目录 + 每节的内容槽位（OutlinePane，P5B3/E1–E3），默认落在这一侧；
 * - 图谱：原「知识」标签的三块（2D 小图、三元组列表、抽取状态条与 3D 全屏）原样挪过来，
 *   编辑 / 删除入口不动、行为不变（KnowledgePanel 一行没改）。
 * 上次停在哪一侧记在本地：在图谱侧改三元组、切去别的标签再回来，还在图谱侧。
 * 软件级的「科研大脑」整页视图不在这里（左栏入口），不动。
 */
import { ref, watch } from "vue";
import type { PaperRecord } from "../../api/library";
import OutlinePane from "./OutlinePane.vue";
import KnowledgePanel from "./KnowledgePanel.vue";

defineProps<{
  paper: PaperRecord;
}>();

const emit = defineEmits<{
  /** 图谱侧点了「3D 全屏」：App 进主区的知识全屏视图（与原「知识」标签同一条路）。 */
  expand: [];
}>();

type Side = "outline" | "graph";

const SIDE_KEY = "paper-reader.outline-side";

function readSide(): Side {
  try {
    return localStorage.getItem(SIDE_KEY) === "graph" ? "graph" : "outline";
  } catch {
    return "outline";
  }
}

const side = ref<Side>(readSide());

watch(side, (value) => {
  try {
    localStorage.setItem(SIDE_KEY, value);
  } catch {
    // 存不了只影响「下次还在这一侧」，不影响这一次。
  }
});
</script>

<template>
  <div class="ot-root" data-testid="outline-tab">
    <div class="ot-sides" role="tablist" aria-label="脉络标签的两侧">
      <button
        type="button"
        role="tab"
        class="ot-side"
        :class="{ 'is-active': side === 'outline' }"
        :aria-selected="side === 'outline'"
        data-testid="outline-side-outline"
        @click="side = 'outline'"
      >
        脉络
      </button>
      <button
        type="button"
        role="tab"
        class="ot-side"
        :class="{ 'is-active': side === 'graph' }"
        :aria-selected="side === 'graph'"
        data-testid="outline-side-graph"
        @click="side = 'graph'"
      >
        图谱
      </button>
    </div>
    <!-- 两侧用 v-if 互斥渲染：图谱侧的知识面板卸载后状态都在它自己的模块里，切回来即恢复。 -->
    <div class="ot-body">
      <OutlinePane v-if="side === 'outline'" :paper="paper" />
      <KnowledgePanel v-else :paper="paper" @expand="emit('expand')" />
    </div>
  </div>
</template>

<style scoped>
.ot-root {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

/* 两侧的切换：一排分段钮，压在面板最上面（不跟着内容滚）。 */
.ot-sides {
  flex: none;
  display: flex;
  gap: 2px;
  padding: 8px 12px 6px;
  border-bottom: 1px solid var(--border-soft);
}

.ot-side {
  flex: 1 1 0;
  min-width: 0;
  padding: 5px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-lg, 4px);
  background: transparent;
  color: var(--muted);
  font-family: inherit;
  font-size: var(--text-sm, 13px);
  cursor: pointer;
  white-space: nowrap;
  transition:
    color var(--motion-fast, 120ms) var(--ease-standard, ease),
    background-color var(--motion-fast, 120ms) var(--ease-standard, ease);
}

.ot-side:hover {
  color: var(--fg);
}

.ot-side.is-active {
  color: var(--fg);
  background: var(--surface-warm);
  border-color: var(--border-strong);
}

/* 内容区：自己的定位上下文——知识面板的详情浮层（absolute inset 0）只盖这一块，不盖切换条。 */
.ot-body {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
</style>
