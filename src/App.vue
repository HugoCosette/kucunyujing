<script setup>
import { useRoute } from 'vue-router'
import ImportToast from './components/ImportToast.vue'

const route = useRoute()
</script>

<template>
  <RouterView :key="route.path" />
  <ImportToast />
</template>
