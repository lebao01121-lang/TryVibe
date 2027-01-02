import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const serviceDir = path.dirname(fileURLToPath(import.meta.url));
const vitestPgRoot = path.resolve(
  serviceDir,
  '../../.project-data/tmp/vitest-pgdata/inventory',
);
fs.mkdirSync(vitestPgRoot, { recursive: true });
process.env.ATELIER_VITEST_PGLITE_ROOT = vitestPgRoot;

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    globals: false,
    clearMocks: true,
    restoreMocks: true,
    fileParallelism: false,
    testTimeout: 90_000,
    hookTimeout: 90_000,
    env: {
      ATELIER_VITEST_PGLITE_ROOT: vitestPgRoot,
      TEMP: vitestPgRoot,
      TMP: vitestPgRoot,
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      include: ['src/services/inventory.service.ts', 'src/services/procurement.service.ts'],
      exclude: ['src/**/*.spec.ts', 'src/**/*.d.ts'],
    },
  },
});
