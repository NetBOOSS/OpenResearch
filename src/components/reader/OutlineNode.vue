<script setup lang="ts">
/**
 * PDF 书签（outline）树节点：递归渲染，点击导航到对应页。
 *
 * 五期 P5B2/D2（owner 反馈 5 后半）：一行双语——英文标题下面一行是中文名，有才显示。
 * 中文名由父级给（`zhOf` 按书签条目取）：整篇译文里零成本配到的，或批量译名兜底的；
 * 取不到（还没译、没配模型）返回空串，这一行就只有英文，跳页照常。
 */
import { computed } from "vue";

export interface OutlineNavItem {
  title: string;
  pageNumber: number | null;
  children: OutlineNavItem[];
}

const props = defineProps<{
  item: OutlineNavItem;
  depth: number;
  /** 这一条书签的中文名；不给、或返回空串 = 只显示英文 */
  zhOf?: (item: OutlineNavItem) => string;
}>();

const emit = defineEmits<{
  navigate: [pageNumber: number];
}>();

const zh = computed(() => props.zhOf?.(props.item) ?? "");

/** 悬停提示：有中文名时两种文字都给全（行里放不下的靠它看），再说跳到第几页。 */
const hint = computed(() => {
  const jump =
    props.item.pageNumber === null ? "无法解析目标页" : `跳到第 ${props.item.pageNumber} 页`;
  return zh.value === "" ? jump : `${props.item.title} · ${zh.value}（${jump}）`;
});
</script>

<template>
  <li class="outline-node">
    <button
      type="button"
      class="outline-link"
      :class="{ disabled: item.pageNumber === null }"
      :style="{ paddingLeft: `${8 + depth * 14}px` }"
      :data-testid="`outline-item-${item.pageNumber ?? 'x'}`"
      :data-has-zh="zh !== ''"
      :disabled="item.pageNumber === null"
      :title="hint"
      @click="item.pageNumber !== null && emit('navigate', item.pageNumber)"
    >
      <span class="outline-title">{{ item.title }}</span>
      <span v-if="zh !== ''" class="outline-title-zh" data-testid="outline-title-zh">
        {{ zh }}
      </span>
    </button>
    <ul v-if="item.children.length > 0" class="outline-children">
      <OutlineNode
        v-for="(child, i) in item.children"
        :key="i"
        :item="child"
        :depth="depth + 1"
        :zh-of="zhOf"
        @navigate="(p) => emit('navigate', p)"
      />
    </ul>
  </li>
</template>

<style scoped>
.outline-node {
  list-style: none;
}

.outline-link {
  display: block;
  width: 100%;
  text-align: left;
  border: none;
  background: transparent;
  color: var(--fg);
  font-size: 12px;
  padding: 4px 8px;
  border-radius: var(--radius-sm);
  cursor: pointer;
}

/* 英文、中文各占一行，各自截断加省略号（超长的标题不会把栏撑宽）。 */
.outline-title,
.outline-title-zh {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.outline-title-zh {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--fg-2);
  margin-top: 1px;
}

.outline-link:hover {
  background-color: var(--surface-hover);
}

.outline-link.disabled {
  color: var(--fg-2);
  cursor: default;
}

.outline-children {
  margin: 0;
  padding: 0;
}
</style>
