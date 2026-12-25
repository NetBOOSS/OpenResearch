<script setup lang="ts">
/**
 * 内联命名输入框：目录树的「新建目录」和「重命名」共用。
 *
 * 一出现就拿到焦点（并全选已有名字）：不用先点进去就能打字，Esc 和点外面也才有着落。
 * 只有回车确认；Esc、×，以及默认的失焦（点外面）都是取消——敲了一半走开不会留下目录。
 * 重命名按习惯反过来：点外面算确认（commitOnBlur），Esc / × 仍是取消。
 *
 * 输入法组字时的回车 / Esc 是给输入法的（上屏 / 清拼音），不当成确认 / 取消。
 */
import { onMounted, ref } from "vue";

const props = withDefaults(
  defineProps<{
    modelValue: string;
    /** 输入框的 data-testid；× 按钮的是 `${testId}-cancel` */
    testId: string;
    placeholder?: string;
    /** 失焦时确认（重命名的习惯）；默认失焦即取消（新建） */
    commitOnBlur?: boolean;
  }>(),
  { placeholder: "", commitOnBlur: false },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
  commit: [];
  cancel: [];
}>();

const input = ref<HTMLInputElement | null>(null);

onMounted(() => {
  input.value?.focus();
  input.value?.select();
});

function onKeydown(event: KeyboardEvent) {
  // WebKit 在组字结束的那一下回车上不带 isComposing，只留 keyCode 229。
  if (event.isComposing || event.keyCode === 229) {
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    emit("commit");
  } else if (event.key === "Escape") {
    emit("cancel");
  }
}

function onBlur() {
  if (props.commitOnBlur) {
    emit("commit");
  } else {
    emit("cancel");
  }
}
</script>

<template>
  <div class="inline-edit">
    <input
      ref="input"
      :value="modelValue"
      type="text"
      class="inline-input"
      :data-testid="testId"
      :placeholder="placeholder"
      @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
      @keydown="onKeydown"
      @blur="onBlur"
    />
    <!-- 按下时别把焦点从输入框拿走：重命名时失焦点算确认，× 就成了「确认」 -->
    <button
      type="button"
      class="inline-cancel"
      :data-testid="`${testId}-cancel`"
      title="取消"
      aria-label="取消"
      @mousedown.prevent
      @click="emit('cancel')"
    >
      ×
    </button>
  </div>
</template>

<style scoped>
.inline-edit {
  display: flex;
  align-items: center;
  gap: 4px;
}

.inline-input {
  flex: 1 1 auto;
  min-width: 0;
  border: 1px solid var(--color-accent);
  border-radius: 4px;
  padding: 3px 6px;
  font-size: 13px;
  font-family: inherit;
  color: var(--color-text);
  background-color: var(--color-bg);
}

.inline-cancel {
  flex: 0 0 auto;
  border: none;
  background: transparent;
  color: var(--color-text-secondary);
  font-size: 15px;
  line-height: 1;
  padding: 3px 5px;
  border-radius: 4px;
  cursor: pointer;
}

.inline-cancel:hover {
  background-color: var(--color-surface-hover);
  color: var(--color-text);
}
</style>
