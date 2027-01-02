import { defineConfig } from 'vitest/config'

/**
 * Sandbox-friendly vitest config: threads pool, single thread, and realpath
 * resolution disabled so the EPERM spawn in vite's windowsSafeRealPathSync
 * never runs inside the DSH file sandbox.
 */
export default defineConfig({
  resolve: {
    preserveSymlinks: true,
  },
  esbuild: {
    target: 'node24',
  },
  test: {
    pool: 'threads',
    poolOptions: {
      threads: {
        singleThread: true,
      },
    },
    maxConcurrency: 1,
    watch: false,
  },
})
