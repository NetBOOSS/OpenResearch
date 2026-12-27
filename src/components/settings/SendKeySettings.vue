<script setup lang="ts">
/**
 * 设置页的「对话」分区（R5/C4，owner 意见 1a）：聊天输入框的发送键行为两选一——
 * 回车发送（Shift+回车换行，默认）/ Shift+回车发送（回车换行）。
 * 聊天面板（Lane-A）读 sendKey.mode（设置表 send_key 键）；这里只管写。
 */
import { sendKeyLabel, sendKey, setSendKeyMode, type SendKeyMode } from "../../sendKey";

const OPTIONS: SendKeyMode[] = ["enter", "shift-enter"];

function pick(mode: SendKeyMode) {
  void setSendKeyMode(mode);
}
</script>

<template>
  <div class="cache-row send-key-row" data-testid="send-key-settings">
    <div class="cache-info">
      <div class="cache-line">
        发送键
        <span class="mono" data-testid="send-key-current">{{ sendKeyLabel(sendKey.mode) }}</span>
      </div>
      <p class="meta-note">
        聊天输入框里按哪个键发送、哪个键换行。只影响回车和 Shift+回车，别的键不变。
      </p>
    </div>
    <div class="cache-actions">
      <div class="seg" role="radiogroup" aria-label="发送键行为">
        <button
          v-for="option in OPTIONS"
          :key="option"
          type="button"
          class="seg-btn"
          role="radio"
          :class="{ 'is-active': sendKey.mode === option }"
          :aria-checked="sendKey.mode === option"
          :data-testid="`send-key-option-${option}`"
          @click="pick(option)"
        >
          {{ option === "enter" ? "回车" : "Shift+回车" }}
        </button>
      </div>
    </div>
  </div>
</template>
