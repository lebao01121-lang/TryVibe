import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.spec.ts', 'src/**/*.spec.ts'],
    globals: false,
    clearMocks: true,
    restoreMocks: true,
    testTimeout: 90_000,
    hookTimeout: 90_000,
  },
});
