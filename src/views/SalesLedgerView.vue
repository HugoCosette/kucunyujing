<script setup>
import PanelNavigation from '@/components/PanelNavigation.vue'
import SalesTabs from '@/components/SalesTabs.vue'
import SalesLedgerPanel from '@/components/SalesLedgerPanel.vue'

// 销售明细湖页：导航 + 子面板标签 + 明细湖面板。
// 页面标题由标签承担，不再重复一个 h1 和页头状态胶囊（状态在面板里统一展示）。
</script>

<template>
  <main class="ledger-page">
    <div class="page-sticky-header">
      <PanelNavigation />
      <SalesTabs />
    </div>
    <SalesLedgerPanel />
  </main>
</template>

<style scoped>
.ledger-page {
  display: flex;
  flex-direction: column;
  height: 100vh;
  padding: 8px 14px 12px;
  overflow: hidden;
  color: var(--industrial-text);
  background: var(--industrial-page);
}

.page-sticky-header {
  position: relative;
  z-index: 20;
  flex: 0 0 auto;
  margin: 0;
  padding: 0;
  background: transparent;
  box-shadow: none;
}
</style>
