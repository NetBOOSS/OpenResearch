<script setup lang="ts">
/**
 * PDF 书签（outline）树节点：递归渲染，点击导航到对应页。
 *
 * 五期 P5B2/D2（owner 反馈 5 后半）：一行双语——英文标题下面一行是中文名，有才显示。
 * 中文名由父级给（`zhOf` 按书签条目取）：整篇译文里零成本配到的，或批量译名兜底的；
 * 取不到（还没译、没配模型）返回空串，这一行就只有英文，跳页照常。
 *
 * 五期 P5B2/D2b（主理人口径：并排时译文侧看中文）：`zhFirst` 为真时（并排译文开着、
 * 书签栏是浮层）两行换位——中文名在上、用主字号，英文标题退为小字在下；
 * 常驻书签栏不传它，照旧英文在上。跳页、两栏联动都不受影响。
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
  /** 中文为主（并排译文开着时书签栏是浮层）：中文名在上、主字号，英文小字在下 */
  zhFirst?: boolean;
}>();

const emit = defineEmits<{
  navigate: [pageNumber: number];
}>();

const zh = computed(() => props.zhOf?.(props.item) ?? "");

/** 这一行换不换主次：浮层里且有中文名才换；只有英文的行没什么可换。 */
const zhOnTop = computed(() => props.zhFirst === true && zh.value !== "");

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
      :class="{ disabled: item.pageNumber === null, 'is-zh-first': zhOnTop }"
      :style="{ paddingLeft: `${8 + depth * 14}px` }"
      :data-testid="`outline-item-${item.pageNumber ?? 'x'}`"
      :data-has-zh="zh !== ''"
      :disabled="item.pageNumber === null"
      :title="hint"
      @click="item.pageNumber !== null && emit('navigate', item.pageNumber)"
    >
      <template v-if="zhOnTop">
        <!-- 浮层里中文为主（P5B2/D2b）：中文名在上，英文标题小字在下。 -->
        <span class="outline-title-zh" data-testid="outline-title-zh">
          {{ zh }}
        </span>
        <span class="outline-title">{{ item.title }}</span>
      </template>
      <template v-else>
        <span class="outline-title">{{ item.title }}</span>
        <span v-if="zh !== ''" class="outline-title-zh" data-testid="outline-title-zh">
          {{ zh }}
        </span>
      </template>
    </button>
    <ul v-if="item.children.length > 0" class="outline-children">
      <OutlineNode
        v-for="(child, i) in item.children"
        :key="i"
        :item="child"
        :depth="depth + 1"
        :zh-of="zhOf"
        :zh-first="zhFirst"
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

/* 浮层里中文为主（P5B2/D2b）：两行互换主次——中文名用主字号与行的前景色
   （跟着行走：解析不出页码的灰行还是灰的），英文标题退为小字。 */
.outline-link.is-zh-first .outline-title-zh {
  font-size: 12px;
  line-height: inherit;
  color: inherit;
  margin-top: 0;
}

.outline-link.is-zh-first .outline-title {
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
