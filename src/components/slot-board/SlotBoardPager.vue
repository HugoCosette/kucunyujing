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
  padding: 7px 11px;
  border-top: 1px solid var(--sb-line, #aab6be);
  background: var(--sb-soft, #f3f6f7);
  color: var(--sb-muted, #65737c);
  font-size: 11.5px;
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
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--sb-line, #aab6be);
  border-radius: 3px;
  background: var(--sb-surface, #fcfdfd);
  color: var(--sb-text, #2f3b43);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}

.sb-pager__btn:hover:not(:disabled) {
  border-color: var(--sb-primary, #3f718d);
  background: #f8fbfc;
  color: var(--sb-primary-dark, #315e77);
}

.sb-pager__btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

.sb-pager__page {
  min-width: 86px;
  padding: 0 4px;
  color: var(--sb-text, #2f3b43);
  text-align: center;
}
</style>
