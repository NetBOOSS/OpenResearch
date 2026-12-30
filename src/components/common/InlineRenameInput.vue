<script setup lang="ts">
/**
 * 原位重命名输入框（v0.4.6 #5）：文献夹与文献共用同一套交互。
 *
 * 只渲染一个 input——不包一行、不带叉号：它替换掉行里的名字，占同一块地方，行高不变
 * （高度由使用方的行高定，见 .inline-rename 的 18px 与行里名字的 line-height 对齐）。
 *
 * 一出现就聚焦并全选：带扩展名的名字只选主名（`paper.v2.pdf` 选到 `paper.v2`），不带
 * 扩展名的（文献夹）全选。Enter / Tab 提交（Tab 不拦默认行为，提交完焦点照常往下走），
 * 失焦提交，Esc 还原。输入法组字时的 Enter / Esc 是给输入法的（上屏 / 清拼音），不当成
 * 确认 / 取消——WebKit 在组字结束的那一下回车上不带 isComposing，只留 keyCode 229。
 */
import { onMounted, ref } from "vue";

const props = defineProps<{
  modelValue: string;
  testId: string;
  /** 无障碍名字（读屏用） */
  ariaLabel?: string;
  /** 校验失败时的红框与提示（v0.4.6 #5：错误用红框 + toast，不新增错误行） */
  invalid?: string;
}>();

const emit = defineEmits<{
  "update:modelValue": [value: string];
  /** source：enter / tab / blur——使用方据此决定无效时是留着改（回车）还是关掉还原（失焦） */
  commit: [source: "enter" | "tab" | "blur"];
  cancel: [];
}>();

const input = ref<HTMLInputElement | null>(null);

onMounted(() => {
  const element = input.value;
  if (element === null) {
    return;
  }
  element.focus();
  const dot = props.modelValue.lastIndexOf(".");
  const end = dot > 0 ? dot : props.modelValue.length;
  element.setSelectionRange(0, end);
});

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) {
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    emit("commit", "enter");
  } else if (event.key === "Escape") {
    event.preventDefault();
    emit("cancel");
  } else if (event.key === "Tab") {
    // 不 preventDefault：提交之后焦点照常移到下一个控件。
    emit("commit", "tab");
  }
}

function onBlur() {
  emit("commit", "blur");
}
</script>

<template>
  <input
    ref="input"
    :value="modelValue"
    type="text"
    class="inline-rename"
    :class="{ 'is-invalid': invalid !== undefined && invalid !== '' }"
    :data-testid="testId"
    :aria-label="ariaLabel ?? '名称'"
    :aria-invalid="invalid !== undefined && invalid !== '' ? 'true' : undefined"
    :title="invalid !== undefined && invalid !== '' ? invalid : undefined"
    @input="emit('update:modelValue', ($event.target as HTMLInputElement).value)"
    @keydown="onKeydown"
    @blur="onBlur"
  />
</template>

<style scoped>
.inline-rename {
  flex: 1 1 0;
  min-width: 0;
  height: 18px;
  box-sizing: border-box;
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 0 4px;
  font-family: inherit;
  font-size: inherit;
  line-height: 16px;
  color: var(--fg);
  background-color: var(--bg);
}

.inline-rename:focus {
  outline: none;
  border-color: var(--fg);
}

.inline-rename.is-invalid {
  border-color: var(--danger);
}
</style>
