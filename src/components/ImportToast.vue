<script setup>
import { useImportToast } from '@/composables/useImportToast'

const { importToast, hideImportToast, runImportToastAction } = useImportToast()
</script>

<template>
  <div
    v-if="importToast.visible"
    class="import-toast"
    :class="`import-toast--${importToast.tone}`"
  >
    <span class="import-toast__icon" aria-hidden="true">
      <svg v-if="importToast.tone === 'success'" viewBox="0 0 16 16">
        <path d="M6.5 11.5 3 8l1.06-1.06 2.44 2.44 5.44-5.44L13 5l-6.5 6.5Z" fill="currentColor" />
      </svg>
      <svg v-else viewBox="0 0 16 16">
        <path
          d="M8 1.2 15.3 14H.7L8 1.2Zm0 4.3a.9.9 0 0 0-.9.9v3.1a.9.9 0 0 0 1.8 0V6.4a.9.9 0 0 0-.9-.9Zm0 6.1a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z"
          fill="currentColor"
        />
      </svg>
    </span>
    <span class="import-toast__message" role="status" aria-live="polite">
      {{ importToast.message }}
    </span>
    <button
      v-if="importToast.actionLabel"
      type="button"
      class="import-toast__action"
      @click="runImportToastAction"
    >
      {{ importToast.actionLabel }}
    </button>
    <button
      v-if="importToast.tone === 'error'"
      type="button"
      class="import-toast__close"
      aria-label="关闭提示"
      @click="hideImportToast"
    >
      ×
    </button>
    <div class="import-toast__progress">
      <div class="import-toast__progress-bar" :style="{ width: `${importToast.progress}%` }"></div>
    </div>
  </div>
</template>

<style scoped>
.import-toast {
  position: fixed;
  top: 16px;
  left: 50%;
  z-index: 5000;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 320px;
  max-width: 560px;
  padding: 12px 16px 10px;
  color: var(--industrial-text);
  border: 1px solid #e1f3d8;
  border-radius: 4px;
  background: #f0f9eb;
  box-shadow: 0 4px 12px rgba(34, 57, 69, 0.15);
  overflow: hidden;
}

.import-toast__icon {
  flex: 0 0 auto;
  width: 16px;
  height: 16px;
  color: #67c23a;
}

.import-toast__icon svg {
  width: 16px;
  height: 16px;
}

.import-toast__message {
  flex: 1;
  font-size: 14px;
  line-height: 1.5;
  text-align: left;
  /* 拒绝类提示按行写成「结论 + ① + ②」，这里保留换行 */
  white-space: pre-line;
}

/* toast 里的动作按钮：与提示同色系、无填充，避免抢走「成功」本身的视觉重量。 */
.import-toast__action {
  flex: 0 0 auto;
  padding: 2px 8px;
  color: #4e9b34;
  font-size: 13px;
  line-height: 1.5;
  background: transparent;
  border: 1px solid #b7dfa4;
  border-radius: 4px;
  cursor: pointer;
  transition:
    color 120ms ease,
    background 120ms ease,
    border-color 120ms ease;
}

.import-toast__action:hover {
  color: #fff;
  background: #67c23a;
  border-color: #67c23a;
}

.import-toast__action:focus-visible {
  outline: 2px solid #67c23a;
  outline-offset: 1px;
}

.import-toast__close {
  flex: 0 0 auto;
  align-self: flex-start;
  padding: 0 2px;
  color: inherit;
  font-size: 16px;
  line-height: 1;
  background: transparent;
  border: none;
  opacity: 0.55;
  cursor: pointer;
}

.import-toast__close:hover {
  opacity: 1;
}

.import-toast__progress {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 3px;
  background: rgba(103, 194, 58, 0.15);
}

.import-toast__progress-bar {
  height: 100%;
  background: #67c23a;
  transition: width 50ms linear;
}

/* ---------- 拒绝类：红色系，多行左对齐 ---------- */
.import-toast--error {
  align-items: flex-start;
  padding-right: 12px;
  border-color: #f3c3c3;
  background: #fef0f0;
  color: #8d3b3b;
}

.import-toast--error .import-toast__icon {
  margin-top: 2px;
  color: #f56c6c;
}

.import-toast--error .import-toast__action {
  color: #c45656;
  border-color: #f0b4b4;
}

.import-toast--error .import-toast__action:hover {
  color: #fff;
  background: #f56c6c;
  border-color: #f56c6c;
}

.import-toast--error .import-toast__action:focus-visible {
  outline-color: #f56c6c;
}

.import-toast--error .import-toast__progress {
  background: rgba(245, 108, 108, 0.16);
}

.import-toast--error .import-toast__progress-bar {
  background: #f56c6c;
}
</style>
