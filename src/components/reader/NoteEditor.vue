<script setup lang="ts">
/**
 * 备注输入浮层（三期 R4/T5；原型 page-7 的 .note-input-pop）：文字备注与位置备注共用。
 * v0.4.3/B 起浮层里有一行预设色块（无色 + 六色，与底色右键菜单是两套，互不带色）——
 * 编辑已有备注的浮层不带走色（颜色只在添加时选）。根元素是一个零尺寸的锚点，父组件用页内
 * 坐标把它摆到角标 / 图钉旁边（styles 见 annotations.css 的 .note-pop-anchor）。
 *
 * - Enter 保存、Shift+Enter 换行、Esc 取消；输入法组字时的回车是「上屏」。
 * - 点别处：写了东西就保存，没写就取消（沿用三期之前「写完点别处保存」的做法）。
 * - 保存没成（后端出错）由父组件把 saving 复位：浮层留着，写好的字不丢，可以再存。
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import { NOTE_PRESETS, NO_NOTE_COLOR } from "../../reader/annotationStore";

const props = withDefaults(
  defineProps<{
    /** 标题里的页码（「添加备注 · 第 N 页」） */
    page: number;
    /** 位置备注：标题后面多「· 位置」 */
    position?: boolean;
    initial?: string;
    /** 正在存库：这时按钮点不动 */
    saving?: boolean;
    /** 在锚点的上面还是下面 */
    placement?: "above" | "below";
    /** 左缘还是右缘对齐锚点 */
    align?: "left" | "right";
    /** 触发它的东西的半宽（角标 0、图钉 13px）：浮层离它 10px */
    anchorHalf?: number;
    /** 带不带预设色板行（添加时带；编辑已有备注时不带） */
    allowColor?: boolean;
  }>(),
  {
    position: false,
    initial: "",
    saving: false,
    placement: "above",
    align: "left",
    anchorHalf: 0,
    allowColor: true,
  },
);

const emit = defineEmits<{
  save: [content: string, color: string];
  cancel: [];
}>();

const rootEl = ref<HTMLElement | null>(null);
const textEl = ref<HTMLTextAreaElement | null>(null);
const draft = ref(props.initial);
const color = ref(NO_NOTE_COLOR);

const title = `添加备注 · 第 ${props.page} 页${props.position ? " · 位置" : ""}`;
const anchorStyle = { "--anchor-half": `${props.anchorHalf}px` };

onMounted(() => {
  // 一挂载焦点就在输入框里，光标放在末尾。
  void nextTick(() => {
    const el = textEl.value;
    if (!el) {
      return;
    }
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
  });
  document.addEventListener("pointerdown", onOutsidePointerDown, true);
});

onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onOutsidePointerDown, true);
});

/** 点别处：写了东西就保存，没写就取消。 */
function onOutsidePointerDown(event: PointerEvent) {
  const target = event.target;
  if (target instanceof Node && rootEl.value?.contains(target)) {
    return;
  }
  leave();
}

function save() {
  if (!props.saving) {
    emit("save", draft.value, color.value);
  }
}

function leave() {
  if (props.saving) {
    return;
  }
  if (draft.value.trim() === "") {
    emit("cancel");
  } else {
    emit("save", draft.value, color.value);
  }
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) {
    // 输入法组字时的回车是「上屏」，不是保存。
    return;
  }
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    save();
  } else if (event.key === "Escape") {
    // 不往上传：阅读器把 Esc 当成「退出放置模式」之类的快捷键。
    event.stopPropagation();
    if (!props.saving) {
      emit("cancel");
    }
  }
}
</script>

<template>
  <div ref="rootEl" class="note-pop-anchor" :style="anchorStyle" data-testid="note-editor-anchor">
    <div
      class="note-input-pop"
      :class="[
        placement === 'below' ? 'is-below' : 'is-above',
        align === 'right' ? 'is-right' : 'is-left',
      ]"
      role="dialog"
      :aria-label="title"
      data-testid="note-input-pop"
    >
      <span
        class="pop-arrow"
        :class="[placement === 'below' ? 'at-top' : 'at-bottom', { 'arrow-pin': position }]"
      ></span>
      <div class="np-head">
        <span class="np-title">{{ title }}</span>
      </div>
      <textarea
        ref="textEl"
        v-model="draft"
        class="np-textarea"
        rows="3"
        maxlength="2000"
        aria-label="备注内容"
        placeholder="写点备注…（Enter 保存，Shift+Enter 换行，Esc 取消）"
        data-testid="note-text"
        @keydown="onKeydown"
      ></textarea>
      <!-- 预设色板（v0.4.3/B）：无色 + 六色，存的是色值本身；行可换行，不撑破浮层。 -->
      <div v-if="allowColor" class="np-colors" data-testid="note-colors">
        <button
          type="button"
          class="np-color is-none"
          :class="{ 'is-on': color === '' }"
          title="默认（无色）"
          aria-label="默认（无色）"
          data-testid="note-color-none"
          @click="color = ''"
        ></button>
        <button
          v-for="preset in NOTE_PRESETS"
          :key="preset.value"
          type="button"
          class="np-color"
          :class="{ 'is-on': color === preset.value }"
          :style="{ background: preset.value }"
          :title="`备注颜色：${preset.label}`"
          :aria-label="`备注颜色：${preset.label}`"
          :data-testid="`note-color-${preset.className}`"
          @click="color = preset.value"
        ></button>
      </div>
      <div class="np-foot">
        <div class="np-actions">
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            data-testid="note-cancel"
            :disabled="saving"
            @mousedown.prevent
            @click="emit('cancel')"
          >
            取消
          </button>
          <button
            type="button"
            class="btn btn-primary btn-sm"
            data-testid="note-save"
            :disabled="saving"
            @mousedown.prevent
            @click="save"
          >
            {{ saving ? "保存中…" : "保存" }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
