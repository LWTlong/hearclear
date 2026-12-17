<script setup lang="ts">
const paths = {
  key: 'M14 13a6 6 0 1 0-3-3L3 18v3h4v-3h3v-2zM17 7h.01',
  transcript: 'M4 5h16M4 10h10M4 15h16M4 20h10',
  clip: 'M4 4h16v16H4ZM4 9h16M9 4l-3 5M15 4l-3 5M12 12l4 2.5-4 2.5Z',
  settings: 'M3 7h6m4 0h8M3 17h10m4 0h4M9 4h4v6H9zM13 14h4v6h-4z',
  back: 'M10 5 3 12l7 7M3 12h18',
  forward: 'm14 5 7 7-7 7M3 12h18',
  plus: 'M5 12h14M12 5v14',
  folder: 'M3 19V6q0-2 2-2h5l2 3h7q2 0 2 2v2M3 19l3-8h16l-3 8H3Z',
  close: 'M6 6l12 12M18 6 6 18',
  reload: 'M20 11a8 8 0 1 0-1 5M20 5v6h-6',
  home: 'm3 10 9-7 9 7v10h-6v-7H9v7H3Z',
  globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM3 12h18M12 3c5 4 5 14 0 18-5-4-5-14 0-18Z',
  play: 'M6 4l13 8-13 8Z',
  pause: 'M8 5v14M16 5v14',
  captions: 'M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2ZM6 12h2m4 0h6M6 15h7m3 0h2',
  lock: 'M7 10V8a5 5 0 1 1 10 0v2M5 10h14v10H5Z',
  link: 'M10 7l2-2a5 5 0 1 1 7 7l-2 2M7 10l-2 2a5 5 0 1 0 7 7l2-2M9 15l6-6',
  mark: 'M2 11v4M7 6v13M12 3v13M17 7v11M22 10v3'
}

defineProps<{ name: keyof typeof paths }>()
</script>

<template>
  <svg :class="['icon', name]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">
    <path :d="paths[name]" />
  </svg>
</template>
