<script setup lang="ts">
/**
 * 备注的悬停预览卡（三期 R4/T5；原型 page-7 的 .note-pop）：角标与图钉共用。
 * 内容 + 元信息（时间 mono、编辑 / 删除两个链接）。显隐由外层的 :hover / :focus-within
 * 控制（见 annotations.css），这里只管内容。
 *
 * 删除要点两下：第一下只是把链接变成「确认删除」，3 秒内再点一下才真的删——沿用
 * 三期之前备注框的防手滑（原型是点一下就删，见报告里的差异说明）。
 */
import { computed, onBeforeUnmount, ref } from "vue";
import type { NoteRecord } from "../../api/annotations";
import AppIcon from "../common/AppIcon.vue";
import { formatStoredTimeAsLocal } from "../../time";

const props = defineProps<{
  note: NoteRecord;
  /** 位置备注：卡顶上带一枚图钉图标（原型的 .note-pop-pin） */
  pinned?: boolean;
}>();

const emit = defineEmits<{
  edit: [];
  remove: [];
}>();

const confirmingRemove = ref(false);
let confirmTimer: ReturnType<typeof setTimeout> | null = null;

onBeforeUnmount(() => {
  if (confirmTimer !== null) {
    clearTimeout(confirmTimer);
  }
});

function removeNote() {
  if (!confirmingRemove.value) {
    confirmingRemove.value = true;
    confirmTimer = setTimeout(() => {
      confirmingRemove.value = false;
    }, 3000);
    return;
  }
  if (confirmTimer !== null) {
    clearTimeout(confirmTimer);
    confirmTimer = null;
  }
  confirmingRemove.value = false;
  emit("remove");
}

const empty = computed(() => props.note.content.trim() === "");
/** 时间到分钟（原型的 note-pop-time 是 "2025-12-24 15:02"）；库里存的是 UTC。 */
const time = computed(() => formatStoredTimeAsLocal(props.note.createdAt).slice(0, 16));
</script>

<template>
  <div class="note-pop" role="tooltip" data-testid="note-pop">
    <span v-if="pinned" class="note-pop-pin" data-testid="note-pop-pin">
      <AppIcon name="note" :size="12" />
    </span>
    <span class="note-pop-text" data-testid="note-pop-text">{{
      empty ? "（空备注）" : note.content
    }}</span>
    <span class="note-pop-meta">
      <span class="note-pop-time">{{ time }}</span>
      <span class="note-pop-links">
        <button type="button" data-testid="note-pop-edit" @click.stop="emit('edit')">编辑</button>
        <button
          type="button"
          data-testid="note-pop-delete"
          :class="{ 'is-confirming': confirmingRemove }"
          :title="confirmingRemove ? '再点一次确认删除' : '删除这条备注'"
          @click.stop="removeNote"
        >
          {{ confirmingRemove ? "确认删除" : "删除" }}
        </button>
      </span>
    </span>
  </div>
</template>
