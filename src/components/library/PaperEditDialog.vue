<script setup lang="ts">
/**
 * 文献元数据编辑对话框（T2.5）。
 * 空标题拦截：错误文案 + 禁用保存按钮，双重保证。
 */
import { computed, reactive, watch } from "vue";
import type { PaperRecord, PaperUpdateInput } from "../../api/library";

const props = defineProps<{
  /** 正在编辑的文献；为 null 时关闭对话框 */
  paper: PaperRecord | null;
}>();

const emit = defineEmits<{
  close: [];
  save: [input: PaperUpdateInput];
}>();

const form = reactive({
  title: "",
  authors: "",
  year: "",
  journal: "",
  remarks: "",
});

// 打开时把当前文献值填进表单。
watch(
  () => props.paper,
  (paper) => {
    if (paper) {
      form.title = paper.title;
      form.authors = paper.authors;
      form.year = paper.year === null ? "" : String(paper.year);
      form.journal = paper.journal;
      form.remarks = paper.remarks;
    }
  },
  { immediate: true },
);

const titleError = computed(() => (form.title.trim() === "" ? "标题不能为空" : ""));

function parseYear(raw: string | number): number | null {
  // type="number" 的 v-model 会把输入转成 number（空值是空字符串），统一按字符串处理。
  const trimmed = String(raw).trim();
  if (trimmed === "") {
    return null;
  }
  const year = Number(trimmed);
  return Number.isInteger(year) ? year : null;
}

function submit() {
  if (titleError.value) {
    return;
  }
  emit("save", {
    title: form.title.trim(),
    authors: form.authors.trim(),
    year: parseYear(form.year),
    journal: form.journal.trim(),
    remarks: form.remarks.trim(),
  });
}
</script>

<template>
  <div v-if="paper" class="dialog-backdrop" data-testid="edit-dialog">
    <div class="dialog" role="dialog" aria-modal="true" aria-label="编辑文献信息">
      <h3>编辑文献信息</h3>

      <label class="field">
        <span class="field-label">标题 *</span>
        <input v-model="form.title" type="text" data-testid="edit-title" />
        <span v-if="titleError" class="field-error" data-testid="title-error">
          {{ titleError }}
        </span>
      </label>

      <label class="field">
        <span class="field-label">作者</span>
        <input v-model="form.authors" type="text" data-testid="edit-authors" />
      </label>

      <label class="field">
        <span class="field-label">年份</span>
        <input v-model="form.year" type="number" min="1900" max="2100" data-testid="edit-year" />
      </label>

      <label class="field">
        <span class="field-label">期刊 / 会议</span>
        <input v-model="form.journal" type="text" data-testid="edit-journal" />
      </label>

      <label class="field">
        <span class="field-label">备注</span>
        <textarea v-model="form.remarks" rows="3" data-testid="edit-remarks"></textarea>
      </label>

      <div class="actions">
        <button type="button" data-testid="edit-cancel" @click="emit('close')">取消</button>
        <button
          type="button"
          class="primary"
          data-testid="edit-save"
          :disabled="titleError !== ''"
          @click="submit"
        >
          保存
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.dialog-backdrop {
  position: fixed;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
  z-index: 50;
}

.dialog {
  width: 420px;
  max-width: calc(100vw - 48px);
  background-color: var(--color-surface);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.25);
}

h3 {
  margin: 0;
  font-size: 15px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-label {
  font-size: 12px;
  color: var(--color-text-secondary);
}

.field input,
.field textarea {
  border: 1px solid var(--color-border);
  border-radius: 6px;
  padding: 6px 8px;
  font-size: 13px;
  font-family: inherit;
  color: var(--color-text);
  background-color: var(--color-bg);
  resize: vertical;
}

.field input:focus,
.field textarea:focus {
  outline: 1px solid var(--color-accent);
}

.field-error {
  font-size: 12px;
  color: #d04545;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.actions button {
  border: 1px solid var(--color-border);
  background: transparent;
  color: var(--color-text);
  border-radius: 6px;
  padding: 6px 14px;
  font-size: 13px;
  cursor: pointer;
}

.actions button.primary {
  background-color: var(--color-accent);
  border-color: var(--color-accent);
  color: #fff;
}

.actions button.primary:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>
