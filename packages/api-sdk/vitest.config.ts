import * as fs from 'node:fs';
import * as path from 'node:path';
import { defineConfig } from 'vitest/config';

const linkedContractsDir = path.resolve(__dirname, 'node_modules/@atelier/contracts');
const fallbackContractsEntry = path.resolve(__dirname, '../contracts/src/index.ts');

export default defineConfig({
  resolve: fs.existsSync(linkedContractsDir)
    ? undefined
    : {
        alias: {
          '@atelier/contracts': fallbackContractsEntry,
        },
      },
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
    globals: false,
    clearMocks: true,
    restoreMocks: true,
  },
});
