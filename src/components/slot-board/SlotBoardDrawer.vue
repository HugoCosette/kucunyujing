<script setup>
defineProps({
  open: { type: Boolean, default: false },
  title: { type: String, default: '' },
  subtitle: { type: String, default: '' },
})

const emit = defineEmits(['close'])
</script>

<template>
  <Teleport to="body">
    <Transition name="sb-drawer">
      <div v-if="open" class="sb-drawer-layer">
        <div class="sb-drawer-mask" @click="emit('close')" />
        <aside
          class="sb-drawer"
          role="dialog"
          aria-modal="true"
          :aria-label="title || '明细'"
        >
          <header class="sb-drawer-head">
            <div class="sb-drawer-heading">
              <h3>{{ title }}</h3>
              <p v-if="subtitle">{{ subtitle }}</p>
            </div>
            <button
              type="button"
              class="sb-icon-btn"
              aria-label="关闭抽屉"
              @click="emit('close')"
            >
              ×
            </button>
          </header>
          <div class="sb-drawer-body">
            <slot />
          </div>
        </aside>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.sb-drawer-layer {
  position: fixed;
  inset: 0;
  z-index: 3000;
}

.sb-drawer-layer.sb-drawer-enter-active,
.sb-drawer-layer.sb-drawer-leave-active {
  transition: opacity 0.18s ease;
}

.sb-drawer-layer.sb-drawer-enter-active .sb-drawer,
.sb-drawer-layer.sb-drawer-leave-active .sb-drawer {
  transition: transform 0.2s ease;
}

.sb-drawer-layer.sb-drawer-enter-from,
.sb-drawer-layer.sb-drawer-leave-to {
  opacity: 0;
}

.sb-drawer-layer.sb-drawer-enter-from .sb-drawer,
.sb-drawer-layer.sb-drawer-leave-to .sb-drawer {
  transform: translateX(48px);
}

.sb-drawer-mask {
  position: absolute;
  inset: 0;
  background: rgba(34, 49, 58, 0.36);
}

.sb-drawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  width: min(720px, 96vw);
  border-left: 1px solid var(--sb-line, #aab6be);
  background: #fff;
  box-shadow: -18px 0 42px -24px rgba(35, 54, 65, 0.52);
}

.sb-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex: 0 0 auto;
  min-height: 64px;
  padding: 13px 16px 12px;
  border-bottom: 1px solid var(--sb-line, #aab6be);
  background: #edf3f5;
}

.sb-drawer-heading {
  min-width: 0;
}

.sb-drawer-heading h3 {
  margin: 0;
  color: #2d4452;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.3;
}

.sb-drawer-heading p {
  margin: 5px 0 0;
  color: var(--sb-muted, #65737c);
  font-size: 11.5px;
  line-height: 1.55;
}

.sb-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 29px;
  height: 29px;
  padding: 0;
  border: 1px solid #bcc9d0;
  border-radius: 5px;
  background: #fff;
  color: #49606d;
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
}

.sb-icon-btn:hover {
  border-color: var(--sb-primary, #3f718d);
  background: #f8fbfc;
  color: var(--sb-primary-dark, #315e77);
}

.sb-drawer-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 14px 16px 20px;
  background: #fff;
}
</style>
