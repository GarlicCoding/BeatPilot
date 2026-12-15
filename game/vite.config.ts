import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
export default defineConfig({
  base: './',
  build: {
    rollupOptions: {
      // Multi-page build: the game and the in-browser chart editor.
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        editor: fileURLToPath(new URL('./editor.html', import.meta.url)),
      },
    },
  },
  server: { fs: { allow: ['..'] } },
  test: {
    globals: true,
    // jsdom stays the default so any new DOM test just works; vmThreads creates the jsdom
    // environment once per worker (each file still gets its own isolated VM context) instead of
    // once per file, which was ~88% of suite time.
    environment: 'jsdom',
    pool: 'vmThreads',
  },
});
