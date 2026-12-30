import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
    environment: 'node',
    setupFiles: ['./tests/isolated-home.ts'],
    // Windows CI can spend several seconds flushing a file-backed SQLite migration.
    ...(process.platform === 'win32'
      ? { testTimeout: 30000, hookTimeout: 30000, maxWorkers: 3 }
      : {}),
    server: { deps: { external: [/node:sqlite/] } },
  },
});
