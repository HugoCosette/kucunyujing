<script setup>
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import { MAIN_PANEL } from '@/data/panels'

// 销售表的三个子面板：销售表 / 销售明细湖 / 差异对照。
// 与「采购下单 → 下单面板 / 下单历史」同模式，只在本页内切换，顶部导航不加新入口。
// 缺几天不在这里挂徽标：状态只在明细湖子面板里说一次。
const route = useRoute()
const active = computed(() => {
  if (route.name === MAIN_PANEL.salesLedgerRouteName) return 'ledger'
  if (route.name === MAIN_PANEL.salesDiffRouteName) return 'diff'
  return 'sales'
})
</script>

<template>
  <nav class="sales-tabs" aria-label="销售表子面板">
    <RouterLink
      class="sales-tabs__item"
      :class="{ 'is-active': active === 'sales' }"
      :to="{ name: MAIN_PANEL.allRouteName }"
    >
      {{ MAIN_PANEL.salesTabLabel }}
    </RouterLink>
    <RouterLink
      class="sales-tabs__item"
      :class="{ 'is-active': active === 'ledger' }"
      :to="{ name: MAIN_PANEL.salesLedgerRouteName }"
    >
      {{ MAIN_PANEL.salesLedgerLabel }}
    </RouterLink>
    <RouterLink
      class="sales-tabs__item"
      :class="{ 'is-active': active === 'diff' }"
      :to="{ name: MAIN_PANEL.salesDiffRouteName }"
    >
      {{ MAIN_PANEL.salesDiffLabel }}
    </RouterLink>
  </nav>
</template>

<style scoped>
/* 子面板标签：比顶部导航轻一级，只在本页内切换（与采购下单页的 purchase-tabs 同一套观感） */
.sales-tabs {
  display: flex;
  flex: 0 0 auto;
  gap: 2px;
  margin-bottom: 8px;
  border-bottom: 1px solid var(--industrial-grid);
}

.sales-tabs__item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 14px;
  border-bottom: 2px solid transparent;
  color: var(--industrial-muted);
  font-size: 13px;
  text-decoration: none;
}

.sales-tabs__item:hover {
  color: var(--industrial-primary);
}

.sales-tabs__item.is-active {
  border-bottom-color: var(--industrial-primary);
  color: var(--industrial-primary);
  font-weight: 600;
}
</style>
