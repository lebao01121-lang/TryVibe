import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Loads the authoritative idempotent 5-table Stage 9A Chatbot DDL (`src/db/schema.sql`)
 * from disk (supporting both TypeScript `src/` and compiled `dist/` execution layouts).
 */
export function loadChatbotSchemaSql(): string {
  const candidates = [
    resolve(__dirname, 'schema.sql'),
    resolve(__dirname, '../db/schema.sql'),
    resolve(__dirname, '../../src/db/schema.sql'),
    resolve(process.cwd(), 'src/db/schema.sql'),
    resolve(process.cwd(), 'apps/mcp-copilot/src/db/schema.sql'),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, 'utf8');
    }
  }

  throw new Error(
    `Unable to locate Stage 9A chatbot schema.sql in candidates: ${candidates.join(', ')}`,
  );
}
