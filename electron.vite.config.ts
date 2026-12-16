import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'electron-vite'
import { resolve } from 'node:path'

export default defineConfig({
  main: {},
  preload: {
    build: {
      rollupOptions: {
        input: {
          shell: resolve('src/preload/shell.ts'),
          guest: resolve('src/preload/guest.ts')
        }
      }
    }
  },
  renderer: {
    plugins: [vue()],
    server: { host: '127.0.0.1' }
  }
})
