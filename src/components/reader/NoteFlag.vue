<script setup lang="ts">
/**
 * 文字备注的行尾角标（三期 R4/T5；原型 page-7 的 .note-flag-wrap）：画在选区最后一行的
 * 行尾（位置由父组件按文本层里的零宽锚点量出来给）。本身就是备注图层里的一个绝对定位
 * 元素，不吃文本层的事件。
 *
 * - 悬停：预览卡（内容 + 时间 + 编辑 / 删除）。
 * - 点一下：发 locate——父组件让备注面板里这一条亮着并滚过来（原型：flag 点击 →
 *   列表条目 is-active + scrollIntoView）。
 */
import type { NoteRecord } from "../../api/annotations";
import AppIcon from "../common/AppIcon.vue";
import NoteHoverCard from "./NoteHoverCard.vue";
import { noteMarker } from "../../reader/annotationStore";

defineProps<{
  note: NoteRecord;
  /** 锚点在页面里的像素位置（左上角；缩放后由父组件重量） */
  x: number;
  y: number;
  /** 跳转过来时闪一下 */
  highlight: boolean;
  /** 贴着页顶：预览卡放角标下面 */
  below?: boolean;
  /** 预览卡的水平对齐（靠页面边缘时往回收，免得伸出显示范围） */
  align?: "left" | "center" | "right";
  /** 它的输入浮层正开着：这时不出预览卡 */
  editing?: boolean;
}>();

const emit = defineEmits<{
  locate: [];
  edit: [];
  remove: [];
}>();
</script>

<template>
  <span
    class="note-flag-wrap"
    :class="[
      { 'is-highlight': highlight, 'at-bottom': below },
      align === 'left' ? 'align-left' : align === 'right' ? 'align-right' : '',
    ]"
    :style="{ left: `${x}px`, top: `${y}px` }"
    :data-testid="`note-flag-${note.id}`"
    :data-note-id="note.id"
    :data-position="`${x},${y}`"
  >
    <button
      type="button"
      class="note-flag"
      :class="noteMarker(note.color).class"
      :style="noteMarker(note.color).style"
      data-testid="note-flag-button"
      aria-label="查看这条备注"
      title="查看备注"
      @click="emit('locate')"
    >
      <AppIcon name="note" :size="12" />
    </button>
    <NoteHoverCard v-if="!editing" :note="note" @edit="emit('edit')" @remove="emit('remove')" />
  </span>
</template>
