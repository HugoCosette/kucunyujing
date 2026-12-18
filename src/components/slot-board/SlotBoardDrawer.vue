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
  --sb-primary: #2f6fed;
  --sb-primary-dark: #1e58c9;
  --sb-primary-soft: #eaf2ff;
  --sb-text: #102844;
  --sb-muted: #617791;
  --sb-line: #dbe6f4;
  --sb-line-strong: #bfd1e8;
  --sb-soft: #f4f8fd;
  --sb-surface: #ffffff;
  --sb-ok: #2d8a64;
  --sb-ok-bg: #eaf6f0;
  --sb-warn: #b97514;
  --sb-warn-bg: #fff5e3;
  --sb-over: #c94a45;
  --sb-over-bg: #fdeceb;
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
  background: rgba(15, 37, 64, 0.32);
  backdrop-filter: blur(2px);
}

.sb-drawer {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  width: min(720px, 96vw);
  border-left: 1px solid var(--sb-line, #dbe6f4);
  background: #f4f8fd;
  box-shadow: -14px 0 36px rgba(15, 43, 80, 0.18);
}

.sb-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  flex: 0 0 auto;
  padding: 15px 18px 14px;
  border-bottom: 1px solid var(--sb-line, #dbe6f4);
  background: #fff;
}

.sb-drawer-heading {
  min-width: 0;
}

.sb-drawer-heading h3 {
  margin: 0;
  color: var(--sb-text, #102844);
  font-size: 18px;
  font-weight: 700;
  line-height: 1.35;
}

.sb-drawer-heading p {
  margin: 5px 0 0;
  color: var(--sb-muted, #617791);
  font-size: 12px;
  line-height: 1.5;
}

.sb-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid var(--sb-line, #dbe6f4);
  border-radius: 8px;
  background: #fff;
  color: var(--sb-muted, #617791);
  font-size: 20px;
  line-height: 1;
  cursor: pointer;
}

.sb-icon-btn:hover {
  border-color: var(--sb-primary, #2f6fed);
  color: var(--sb-primary, #2f6fed);
}

.sb-drawer-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 14px 16px 28px;
}
</style>
