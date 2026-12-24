<script setup lang="ts">
/**
 * PDF 书签（outline）树节点：递归渲染，点击导航到对应页。
 */
export interface OutlineNavItem {
  title: string;
  pageNumber: number | null;
  children: OutlineNavItem[];
}

defineProps<{
  item: OutlineNavItem;
  depth: number;
}>();

const emit = defineEmits<{
  navigate: [pageNumber: number];
}>();
</script>

<template>
  <li class="outline-node">
    <button
      type="button"
      class="outline-link"
      :class="{ disabled: item.pageNumber === null }"
      :style="{ paddingLeft: `${8 + depth * 14}px` }"
      :data-testid="`outline-item-${item.pageNumber ?? 'x'}`"
      :disabled="item.pageNumber === null"
      :title="item.pageNumber === null ? '无法解析目标页' : `跳到第 ${item.pageNumber} 页`"
      @click="item.pageNumber !== null && emit('navigate', item.pageNumber)"
    >
      {{ item.title }}
    </button>
    <ul v-if="item.children.length > 0" class="outline-children">
      <OutlineNode
        v-for="(child, i) in item.children"
        :key="i"
        :item="child"
        :depth="depth + 1"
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
  color: var(--color-text);
  font-size: 12px;
  padding: 4px 8px;
  border-radius: 4px;
  cursor: pointer;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.outline-link:hover {
  background-color: var(--color-surface-hover);
}

.outline-link.disabled {
  color: var(--color-text-secondary);
  cursor: default;
}

.outline-children {
  margin: 0;
  padding: 0;
}
</style>
