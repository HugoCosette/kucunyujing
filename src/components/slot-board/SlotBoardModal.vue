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
  position: fixed;
  inset: 0;
  z-index: 3200;
}

.sb-modal-layer.sb-modal-enter-active,
.sb-modal-layer.sb-modal-leave-active {
  transition: opacity 0.18s ease;
}

.sb-modal-layer.sb-modal-enter-active .sb-modal,
.sb-modal-layer.sb-modal-leave-active .sb-modal {
  transition: transform 0.18s ease, opacity 0.18s ease;
}

.sb-modal-layer.sb-modal-enter-from,
.sb-modal-layer.sb-modal-leave-to {
  opacity: 0;
}

.sb-modal-layer.sb-modal-enter-from .sb-modal,
.sb-modal-layer.sb-modal-leave-to .sb-modal {
  transform: translate(-50%, -48%);
}

.sb-modal-mask {
  position: absolute;
  inset: 0;
  background: rgba(34, 49, 58, 0.36);
}

.sb-modal {
  position: absolute;
  top: 50%;
  left: 50%;
  display: flex;
  flex-direction: column;
  width: min(1040px, calc(100vw - 64px));
  height: min(760px, calc(100vh - 70px));
  max-height: calc(100vh - 70px);
  min-height: 440px;
  overflow: hidden;
  border: 1px solid #96a8b2;
  border-radius: 8px;
  background: #fff;
  box-shadow: 0 26px 60px -24px rgba(28, 49, 61, 0.55);
  transform: translate(-50%, -50%);
}

.sb-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex: 0 0 auto;
  min-height: 60px;
  padding: 10px 17px;
  border-bottom: 1px solid var(--sb-line, #aab6be);
  background: #edf3f5;
}

.sb-modal-head h3 {
  margin: 0;
  color: #2d4452;
  font-size: 16px;
  font-weight: 600;
}

.sb-modal-head p {
  margin: 3px 0 0;
  color: var(--sb-muted, #65737c);
  font-size: 11.5px;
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

.sb-modal-body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  background: #fff;
}
</style>
