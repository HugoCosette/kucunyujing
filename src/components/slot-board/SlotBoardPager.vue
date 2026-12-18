<script setup>
import { computed } from 'vue'

const props = defineProps({
  page: { type: Number, default: 1 },
  pageSize: { type: Number, default: 50 },
  total: { type: Number, default: 0 },
})

const emit = defineEmits(['update:page'])

const pageCount = computed(() =>
  Math.max(1, Math.ceil(Math.max(0, props.total) / Math.max(1, props.pageSize))),
)
const currentPage = computed(() => Math.min(Math.max(1, props.page), pageCount.value))
const from = computed(() =>
  props.total > 0 ? (currentPage.value - 1) * props.pageSize + 1 : 0,
)
const to = computed(() => Math.min(props.total, currentPage.value * props.pageSize))

function go(page) {
  const next = Math.min(Math.max(1, page), pageCount.value)
  if (next === currentPage.value) return
  emit('update:page', next)
}
</script>

<template>
  <div v-if="total > 0" class="sb-pager">
    <span class="sb-pager__info">
      第 {{ from.toLocaleString('zh-CN') }}–{{ to.toLocaleString('zh-CN') }} 行，共
      {{ total.toLocaleString('zh-CN') }} 行
    </span>
    <div class="sb-pager__controls">
      <button
        type="button"
        class="sb-pager__btn"
        :disabled="currentPage <= 1"
        @click="go(1)"
      >
        首页
      </button>
      <button
        type="button"
        class="sb-pager__btn"
        :disabled="currentPage <= 1"
        @click="go(currentPage - 1)"
      >
        上一页
      </button>
      <span class="sb-pager__page">第 {{ currentPage }} / {{ pageCount }} 页</span>
      <button
        type="button"
        class="sb-pager__btn"
        :disabled="currentPage >= pageCount"
        @click="go(currentPage + 1)"
      >
        下一页
      </button>
      <button
        type="button"
        class="sb-pager__btn"
        :disabled="currentPage >= pageCount"
        @click="go(pageCount)"
      >
        末页
      </button>
    </div>
  </div>
</template>

<style scoped>
.sb-pager {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 14px;
  padding: 9px 12px;
  border-top: 1px solid var(--sb-line, #dbe6f4);
  background: var(--sb-soft, #f4f8fd);
  color: var(--sb-muted, #617791);
  font-size: 12px;
}

.sb-pager__info,
.sb-pager__page {
  font-variant-numeric: tabular-nums;
}

.sb-pager__controls {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.sb-pager__btn {
  height: 26px;
  padding: 0 9px;
  border: 1px solid var(--sb-line, #dbe6f4);
  border-radius: 5px;
  background: var(--sb-surface, #fff);
  color: var(--sb-text, #102844);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.sb-pager__btn:hover:not(:disabled) {
  border-color: var(--sb-primary, #2f6fed);
  color: var(--sb-primary, #2f6fed);
}

.sb-pager__btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.sb-pager__page {
  min-width: 86px;
  padding: 0 4px;
  color: var(--sb-text, #102844);
  text-align: center;
}
</style>
