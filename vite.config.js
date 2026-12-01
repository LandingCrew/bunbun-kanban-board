import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { createApi } from './server/api.js'

// Mounts the file-backed board API inside `vite` and `vite preview`.
function boardApi() {
  return {
    name: 'bunbun-board-api',
    configureServer(server) {
      server.middlewares.use(createApi())
    },
    configurePreviewServer(server) {
      server.middlewares.use(createApi())
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), boardApi()],
  server: {
    // The board file changes on every save; don't let Vite reload the page for it.
    watch: { ignored: ['**/data/**'] },
  },
})
