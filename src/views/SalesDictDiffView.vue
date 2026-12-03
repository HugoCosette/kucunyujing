<script setup>
import PanelNavigation from '@/components/PanelNavigation.vue'
import SalesTabs from '@/components/SalesTabs.vue'
import SalesDictDiffPanel from '@/components/SalesDictDiffPanel.vue'

// 销售表 → 缺出码率：码单位 SKU 缺「一码 = 多少公斤」时，引擎会剔除，报表里看不到，在这里补。
</script>

<template>
  <main class="diff-page">
    <div class="page-sticky-header">
      <PanelNavigation />
      <SalesTabs />
    </div>
    <SalesDictDiffPanel />
  </main>
</template>

<style scoped>
.diff-page {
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
