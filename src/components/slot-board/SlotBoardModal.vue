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
    <Transition name="sb-modal">
      <div v-if="open" class="sb-modal-layer">
        <div class="sb-modal-mask" @click="emit('close')" />
        <section
          class="sb-modal"
          role="dialog"
          aria-modal="true"
          :aria-label="title || '说明'"
        >
          <header class="sb-modal-head">
            <div>
              <h3>{{ title }}</h3>
              <p v-if="subtitle">{{ subtitle }}</p>
            </div>
            <button
              type="button"
              class="sb-icon-btn"
              aria-label="关闭弹窗"
              @click="emit('close')"
            >
              ×
            </button>
          </header>
          <div class="sb-modal-body">
            <slot />
          </div>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.sb-modal-layer {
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
  z-index: 3200;
}

.sb-modal-layer.sb-modal-enter-active,
.sb-modal-layer.sb-modal-leave-active {
  transition: opacity 0.16s ease;
}

.sb-modal-layer.sb-modal-enter-active .sb-modal,
.sb-modal-layer.sb-modal-leave-active .sb-modal {
  transition: transform 0.18s ease;
}

.sb-modal-layer.sb-modal-enter-from,
.sb-modal-layer.sb-modal-leave-to {
  opacity: 0;
}

.sb-modal-layer.sb-modal-enter-from .sb-modal,
.sb-modal-layer.sb-modal-leave-to .sb-modal {
  transform: translate(-50%, calc(-50% + 10px)) scale(0.99);
}

.sb-modal-mask {
  position: absolute;
  inset: 0;
  background: rgba(15, 37, 64, 0.36);
  backdrop-filter: blur(2px);
}

.sb-modal {
  position: absolute;
  top: 50%;
  left: 50%;
  display: flex;
  flex-direction: column;
  width: min(1120px, calc(100vw - 40px));
  height: min(88vh, 860px);
  max-height: 88vh;
  min-height: 440px;
  overflow: hidden;
  border: 1px solid #cddff7;
  border-radius: 14px;
  background: #f4f8fd;
  box-shadow: 0 22px 64px rgba(15, 43, 80, 0.28);
  transform: translate(-50%, -50%);
}

.sb-modal-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex: 0 0 auto;
  padding: 16px 18px 14px;
  border-bottom: 1px solid var(--sb-line, #dbe6f4);
  background: #fff;
}

.sb-modal-head h3 {
  margin: 0;
  color: var(--sb-text, #102844);
  font-size: 18px;
  font-weight: 700;
}

.sb-modal-head p {
  margin: 5px 0 0;
  color: var(--sb-muted, #617791);
  font-size: 12px;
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

.sb-modal-body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
</style>
