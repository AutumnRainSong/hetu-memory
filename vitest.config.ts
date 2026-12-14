import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
    environment: 'node',
    // Windows CI can spend several seconds flushing a file-backed SQLite migration.
    ...(process.platform === 'win32' && process.env.CI ? { testTimeout: 20000 } : {}),
    server: { deps: { external: [/node:sqlite/] } },
  },
});
