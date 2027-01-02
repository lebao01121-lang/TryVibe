import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const serviceDir = path.dirname(fileURLToPath(import.meta.url));
const vitestPgRoot = path.resolve(
  serviceDir,
  '../../.project-data/tmp/vitest-pgdata/payment-promo',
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
      include: [
        'src/payments/payment-helpers.ts',
        'src/payments/adapters/vnpay.adapter.ts',
        'src/payments/adapters/momo.adapter.ts',
        'src/payments/adapters/payos.adapter.ts',
        'src/payments/adapters/sepay-banks.ts',
        'src/payments/adapters/sepay.adapter.ts',
        'src/payments/payments.service.ts',
        'src/promotions/promotions.service.ts',
      ],
      exclude: ['src/**/*.spec.ts', 'src/**/*.d.ts'],
    },
  },
});
