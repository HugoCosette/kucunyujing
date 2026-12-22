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
    <button
      type="button"
      class="sb-pager__btn"
      :disabled="currentPage <= 1"
      aria-label="上一页"
      @click="go(currentPage - 1)"
    >
      ‹
    </button>
    <span class="sb-pager__info">
      {{ from.toLocaleString('zh-CN') }}–{{ to.toLocaleString('zh-CN') }} /
      {{ total.toLocaleString('zh-CN') }}
    </span>
    <button
      type="button"
      class="sb-pager__btn"
      :disabled="currentPage >= pageCount"
      aria-label="下一页"
      @click="go(currentPage + 1)"
    >
      ›
    </button>
  </div>
</template>

<style scoped>
.sb-pager {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--sb-muted, #65737c);
  font-size: 11.5px;
}

.sb-pager__info {
  padding: 0 2px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.sb-pager__btn {
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--sb-line, #aab6be);
  border-radius: 3px;
  background: var(--sb-card, #fcfdfd);
  color: var(--sb-text-2, #55656f);
  font: inherit;
  font-size: 15px;
  line-height: 1;
  cursor: pointer;
}

.sb-pager__btn:hover:not(:disabled) {
  border-color: var(--sb-primary, #3f718d);
  color: var(--sb-primary-dark, #315e77);
}

.sb-pager__btn:disabled {
  opacity: 0.45;
  cursor: default;
}
</style>
