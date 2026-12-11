#!/usr/bin/env node
/**
 * TryVibe Wave 2 — Offline Database-per-Service Isolation Verification Suite
 *
 * Verifies all Pillar 2 (CSDL PostgreSQL cô lập) guarantees 100% offline with
 * zero disk side-effects (uses isolated in-memory PostgreSQL 16 WASM via PGlite):
 *   (a) infra/sql/init-isolated-dbs.sql — LF, 10 DBs, 10 svc_* least-privilege roles,
 *       REVOKE PUBLIC (DB + schema), pgvector extension, no CREATE DATABASE inside DO $$.
 *   (b) infra/sql/migrations/002_rag_hnsw_versioning.sql — exists, HNSW + FTS GIN indexes,
 *       real pgvector DDL double-execution in in-memory PGlite.
 *   (c) All 9 SQL schema files (8 NestJS services + apps/mcp-copilot) — non-empty,
 *       CREATE TABLE IF NOT EXISTS, real PostgreSQL 16 DDL double-execution in PGlite.
 *   (d) services/ai-tryon/alembic/versions/ — unbroken 0001 -> 0002 -> 0003 -> 0004 chain,
 *       all 6 tryon_db tables + 7 Phase-5 tryon_sessions columns + cache_key index.
 *   (e) infra/docker-compose.yml & infra/docker-compose.prod.yml — valid YAML, LF,
 *       init-isolated-dbs.sql mount, locked atelier-private-tryon, bff 0 DB URLs,
 *       per-service *_DB_PASSWORD in prod with 0 superuser POSTGRES_PASSWORD leak.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import YAML from 'yaml';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const EXPECTED_ISOLATED_DBS = [
  { db: 'auth_db', role: 'svc_auth', service: 'auth-customer', envUrl: 'AUTH_DATABASE_URL', envPw: 'AUTH_DB_PASSWORD' },
  { db: 'catalog_db', role: 'svc_catalog', service: 'catalog-lookbook', envUrl: 'CATALOG_DATABASE_URL', envPw: 'CATALOG_DB_PASSWORD' },
  { db: 'media_db', role: 'svc_media', service: 'media-pipeline', envUrl: 'MEDIA_DATABASE_URL', envPw: 'MEDIA_DB_PASSWORD' },
  { db: 'inventory_db', role: 'svc_inventory', service: 'inventory', envUrl: 'INVENTORY_DATABASE_URL', envPw: 'INVENTORY_DB_PASSWORD' },
  { db: 'cart_db', role: 'svc_cart', service: 'cart-outfit', envUrl: 'CART_DATABASE_URL', envPw: 'CART_DB_PASSWORD' },
  { db: 'order_db', role: 'svc_order', service: 'order-rma', envUrl: 'ORDER_DATABASE_URL', envPw: 'ORDER_DB_PASSWORD' },
  { db: 'payment_db', role: 'svc_payment', service: 'payment-promo', envUrl: 'PAYMENT_DATABASE_URL', envPw: 'PAYMENT_DB_PASSWORD' },
  { db: 'notify_db', role: 'svc_notify', service: 'notify-review', envUrl: 'NOTIFY_DATABASE_URL', envPw: 'NOTIFY_DB_PASSWORD' },
  { db: 'tryon_db', role: 'svc_tryon', service: 'ai-tryon-api', envUrl: 'TRYON_DATABASE_URL', envPw: 'TRYON_DB_PASSWORD' },
  { db: 'rag_vector_db', role: 'svc_rag', service: 'mcp-copilot', envUrl: 'RAG_VECTOR_DATABASE_URL', envPw: 'RAG_DB_PASSWORD' },
];

const SERVICE_SCHEMA_SPECS = [
  { name: 'auth-customer', relPath: 'services/auth-customer/src/db/schema.sql', kind: 'nestjs' },
  { name: 'catalog-lookbook', relPath: 'services/catalog-lookbook/src/db/schema.sql', kind: 'nestjs' },
  { name: 'media-pipeline', relPath: 'services/media-pipeline/src/db/schema.sql', kind: 'nestjs' },
  { name: 'inventory', relPath: 'services/inventory/src/db/schema.sql', kind: 'nestjs' },
  { name: 'cart-outfit', relPath: 'services/cart-outfit/src/db/schema.sql', kind: 'nestjs' },
  { name: 'order-rma', relPath: 'services/order-rma/src/db/schema.sql', kind: 'nestjs' },
  { name: 'payment-promo', relPath: 'services/payment-promo/src/db/schema.sql', kind: 'nestjs' },
  { name: 'notify-review', relPath: 'services/notify-review/src/db/schema.sql', kind: 'nestjs' },
  { name: 'mcp-copilot', relPath: 'apps/mcp-copilot/src/db/schema.sql', kind: 'rag_copilot' },
];

// Base rag_vector_db tables created by PgVectorRagStore prior to apps/mcp-copilot/src/db/schema.sql
const RAG_COPILOT_BASE_DDL = `
CREATE TABLE IF NOT EXISTS ai_telemetry_events (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  portal TEXT NOT NULL DEFAULT 'ADMIN_PORTAL',
  role TEXT NOT NULL DEFAULT 'UNKNOWN',
  model TEXT NOT NULL DEFAULT 'unknown',
  tier INTEGER NOT NULL DEFAULT 0,
  latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0,
  tokens_per_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL DEFAULT 'SUCCESS',
  tool_name TEXT,
  prompt_eval_count INTEGER NOT NULL DEFAULT 0,
  eval_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS ai_copilot_feedback (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  session_id TEXT,
  portal TEXT NOT NULL DEFAULT 'ADMIN_PORTAL',
  actor_role TEXT NOT NULL DEFAULT 'UNKNOWN',
  role TEXT NOT NULL DEFAULT 'UNKNOWN',
  user_id TEXT NOT NULL DEFAULT 'anonymous',
  rating TEXT NOT NULL CHECK (rating IN ('UP', 'DOWN')),
  reason TEXT,
  prompt_text TEXT,
  response_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

/** @type {Array<{ id: string, title: string, ok: boolean, details: string[] }>} */
const results = [];

function record(id, title, ok, details) {
  results.push({ id, title, ok, details });
  const badge = ok ? '[PASS]' : '[FAIL]';
  console.log(`\n${badge} ${id} — ${title}`);
  for (const line of details) {
    console.log(`       ${line}`);
  }
}

function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
}

async function loadPglite() {
  const dbClientPkg = path.join(ROOT_DIR, 'packages', 'db-client', 'package.json');
  const req = createRequire(dbClientPkg);
  const pgliteEntry = pathToFileURL(req.resolve('@electric-sql/pglite')).href;
  const vectorEntry = pathToFileURL(req.resolve('@electric-sql/pglite/vector')).href;
  const [{ PGlite }, { vector }] = await Promise.all([import(pgliteEntry), import(vectorEntry)]);
  return { PGlite, vector };
}

function checkInitIsolatedDbsSql() {
  const relPath = 'infra/sql/init-isolated-dbs.sql';
  const fullPath = path.join(ROOT_DIR, relPath);
  const details = [];
  let ok = true;

  if (!fs.existsSync(fullPath)) {
    record('CHECK 1', `${relPath} isolation audit`, false, ['File does not exist']);
    return;
  }

  const raw = fs.readFileSync(fullPath, 'utf8');
  if (raw.includes('\r\n')) {
    ok = false;
    details.push('FAIL: contains CRLF line endings (LF required for Linux PostgreSQL container)');
  } else {
    details.push('LF line endings: OK');
  }

  const cleanSql = stripSqlComments(raw);

  // Verify 10 DBs + 10 roles
  const missingDbs = EXPECTED_ISOLATED_DBS.filter(
    ({ db, role }) =>
      !new RegExp(`CREATE DATABASE ${db} OWNER ${role}`, 'i').test(cleanSql) ||
      !new RegExp(`WHERE NOT EXISTS \\(SELECT 1 FROM pg_database WHERE datname = '${db}'\\)\\\\gexec`, 'i').test(cleanSql),
  ).map((x) => x.db);

  const missingRoles = EXPECTED_ISOLATED_DBS.filter(
    ({ role }) => !new RegExp(`'${role}'`, 'i').test(cleanSql),
  ).map((x) => x.role);

  const hasLeastPriv = /NOSUPERUSER\s+NOCREATEDB\s+NOCREATEROLE\s+NOINHERIT/i.test(cleanSql);

  const missingDbRevokes = EXPECTED_ISOLATED_DBS.filter(
    ({ db, role }) =>
      !new RegExp(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC;`, 'i').test(cleanSql) ||
      !new RegExp(`GRANT CONNECT, TEMP ON DATABASE ${db} TO ${role};`, 'i').test(cleanSql),
  ).map((x) => x.db);

  const schemaRevokeCount = (cleanSql.match(/REVOKE ALL ON SCHEMA public FROM PUBLIC;/gi) || []).length;
  const vectorExtCount = (cleanSql.match(/CREATE EXTENSION IF NOT EXISTS vector;/gi) || []).length;

  const doBlocks = [...cleanSql.matchAll(/DO\s+\$\$([\s\S]*?)\$\$/gi)];
  const illegalCreateDbInDo = doBlocks.some((match) => /\bCREATE\s+DATABASE\b/i.test(match[1]));

  if (missingDbs.length > 0) {
    ok = false;
    details.push(`FAIL: missing \\gexec CREATE DATABASE entries: ${missingDbs.join(', ')}`);
  }
  if (missingRoles.length > 0 || !hasLeastPriv) {
    ok = false;
    details.push(
      `FAIL: role check failed (missingRoles=${missingRoles.join(',') || 'none'}, leastPrivilege=${hasLeastPriv})`,
    );
  }
  if (missingDbRevokes.length > 0) {
    ok = false;
    details.push(`FAIL: missing REVOKE PUBLIC / GRANT CONNECT on DBs: ${missingDbRevokes.join(', ')}`);
  }
  if (schemaRevokeCount < EXPECTED_ISOLATED_DBS.length) {
    ok = false;
    details.push(
      `FAIL: expected >= ${EXPECTED_ISOLATED_DBS.length} 'REVOKE ALL ON SCHEMA public FROM PUBLIC', found ${schemaRevokeCount}`,
    );
  }
  if (vectorExtCount < 1) {
    ok = false;
    details.push('FAIL: missing CREATE EXTENSION IF NOT EXISTS vector');
  }
  if (illegalCreateDbInDo) {
    ok = false;
    details.push('FAIL: illegal CREATE DATABASE found inside DO $$ transaction block');
  }

  if (ok) {
    details.push(
      `Verified 10/10 DBs via \\gexec, 10/10 least-privilege svc_* roles, 10/10 DB+schema REVOKE PUBLIC locks, ${vectorExtCount}x pgvector extension, 0 CREATE DATABASE inside DO $$`,
    );
  }

  record('CHECK 1', `${relPath} isolation audit`, ok, details);
}

async function checkRagHnswMigration(PGlite, vector) {
  const relPath = 'infra/sql/migrations/002_rag_hnsw_versioning.sql';
  const fullPath = path.join(ROOT_DIR, relPath);
  const details = [];
  let ok = true;

  if (!fs.existsSync(fullPath)) {
    record('CHECK 2', `${relPath} HNSW + FTS GIN migration`, false, ['File does not exist']);
    return null;
  }

  const raw = fs.readFileSync(fullPath, 'utf8');
  if (raw.trim().length === 0) {
    record('CHECK 2', `${relPath} HNSW + FTS GIN migration`, false, ['File is empty']);
    return null;
  }
  if (raw.includes('\r\n')) {
    ok = false;
    details.push('FAIL: contains CRLF line endings (LF required)');
  }

  const hasVector = /CREATE\s+EXTENSION\s+IF\s+NOT\s+EXISTS\s+vector/i.test(raw);
  const hasHnsw = /USING\s+hnsw\s*\(\s*embedding\s+vector_cosine_ops\s*\)/i.test(raw);
  const hasGinFts = /USING\s+gin\s*\(\s*to_tsvector\s*\(/i.test(raw);

  if (!hasVector || !hasHnsw || !hasGinFts) {
    ok = false;
    details.push(`FAIL: static checks vector=${hasVector}, hnsw=${hasHnsw}, ginFts=${hasGinFts}`);
  }

  const db = await PGlite.create({ extensions: { vector } });
  try {
    await db.exec(raw);
    await db.exec(raw); // Verify idempotent re-execution

    const idxRes = await db.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'rag_documents' ORDER BY indexname`,
    );
    const indexNames = idxRes.rows.map((r) => String(r.indexname));
    const expectedIndexes = [
      'idx_rag_documents_active_category',
      'idx_rag_documents_embedding_hnsw',
      'idx_rag_documents_fts_simple',
      'idx_rag_documents_parent_chunk',
    ];
    const missingIdx = expectedIndexes.filter((name) => !indexNames.includes(name));
    if (missingIdx.length > 0) {
      ok = false;
      details.push(`FAIL: missing indexes after PGlite execution: ${missingIdx.join(', ')}`);
    } else {
      details.push(
        `PGlite pgvector double-execution OK — indexes verified: ${expectedIndexes.join(', ')}`,
      );
    }
  } catch (err) {
    ok = false;
    details.push(`FAIL: PGlite execution error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await db.close();
  }

  record('CHECK 2', `${relPath} HNSW + FTS GIN migration`, ok, details);
  return raw;
}

async function checkAllSqlSchemas(PGlite, vector, ragBaseMigrationSql) {
  const details = [];
  let ok = true;
  let totalTables = 0;

  for (const spec of SERVICE_SCHEMA_SPECS) {
    const fullPath = path.join(ROOT_DIR, spec.relPath);
    if (!fs.existsSync(fullPath)) {
      ok = false;
      details.push(`FAIL [${spec.name}]: missing ${spec.relPath}`);
      continue;
    }

    const raw = fs.readFileSync(fullPath, 'utf8');
    if (raw.trim().length === 0) {
      ok = false;
      details.push(`FAIL [${spec.name}]: ${spec.relPath} is empty`);
      continue;
    }

    const cleanSql = stripSqlComments(raw);
    const hasIfNotExists = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b/i.test(cleanSql);
    const nonIdempotentTables = [
      ...cleanSql.matchAll(/CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?!IF\s+NOT\s+EXISTS\b)([a-zA-Z0-9_."]+)/gi),
    ].map((m) => m[1]);

    if (!hasIfNotExists || nonIdempotentTables.length > 0) {
      ok = false;
      details.push(
        `FAIL [${spec.name}]: non-idempotent CREATE TABLE detected (hasIfNotExists=${hasIfNotExists}, bare=${nonIdempotentTables.join(',') || 'none'})`,
      );
      continue;
    }

    const db =
      spec.kind === 'rag_copilot'
        ? await PGlite.create({ extensions: { vector } })
        : await PGlite.create();

    try {
      if (spec.kind === 'rag_copilot') {
        if (ragBaseMigrationSql) {
          await db.exec(ragBaseMigrationSql);
        }
        await db.exec(RAG_COPILOT_BASE_DDL);
      }

      // Execute twice to guarantee real PostgreSQL 16 DDL syntax + strict idempotency
      await db.exec(raw);
      await db.exec(raw);

      const tblRes = await db.query(
        `SELECT count(*)::int AS cnt FROM pg_tables WHERE schemaname = 'public'`,
      );
      const tableCount = Number(tblRes.rows[0]?.cnt ?? 0);
      totalTables += tableCount;
      details.push(`OK   [${spec.name}]: ${spec.relPath} — ${tableCount} tables (PGlite x2 idempotent)`);
    } catch (err) {
      ok = false;
      details.push(
        `FAIL [${spec.name}]: PGlite DDL error: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      await db.close();
    }
  }

  details.push(`Summary: ${SERVICE_SCHEMA_SPECS.length}/9 schema files checked, ${totalTables} PostgreSQL tables materialized in PGlite`);
  record('CHECK 3', 'All 9 SQL schemas (8 NestJS + mcp-copilot) PGlite x2 execution', ok, details);
}

function checkAlembicChain() {
  const versionsDir = path.join(ROOT_DIR, 'services', 'ai-tryon', 'alembic', 'versions');
  const details = [];
  let ok = true;

  const expectedChain = [
    {
      file: '0001_init_tryon_schema.py',
      revision: '0001_init_tryon_schema',
      downRevision: null,
    },
    {
      file: '0002_phase5_demand_signals.py',
      revision: '0002_phase5_demand_signals',
      downRevision: '0001_init_tryon_schema',
    },
    {
      file: '0003_phase6_unpurged_index.py',
      revision: '0003_phase6_unpurged_index',
      downRevision: '0002_phase5_demand_signals',
    },
    {
      file: '0004_sync_tryon_session_phase5_columns.py',
      revision: '0004_sync_tryon_session_phase5_columns',
      downRevision: '0003_phase6_unpurged_index',
    },
  ];

  const fileSources = new Map();

  for (const step of expectedChain) {
    const filePath = path.join(versionsDir, step.file);
    if (!fs.existsSync(filePath)) {
      ok = false;
      details.push(`FAIL: missing Alembic migration ${step.file}`);
      continue;
    }
    const src = fs.readFileSync(filePath, 'utf8');
    fileSources.set(step.file, src);

    const revMatch = /^revision(?:\s*:\s*[^=]+)?\s*=\s*["']([^"']+)["']/m.exec(src);
    const downNoneMatch = /^down_revision(?:\s*:\s*[^=]+)?\s*=\s*None\b/m.test(src);
    const downStrMatch = /^down_revision(?:\s*:\s*[^=]+)?\s*=\s*["']([^"']+)["']/m.exec(src);

    const actualRev = revMatch ? revMatch[1] : null;
    const actualDown = downNoneMatch ? null : downStrMatch ? downStrMatch[1] : '<missing>';

    const hasUpgrade = /^def\s+upgrade\s*\(\s*\)/m.test(src);
    const hasDowngrade = /^def\s+downgrade\s*\(\s*\)/m.test(src);

    if (actualRev !== step.revision || actualDown !== step.downRevision || !hasUpgrade || !hasDowngrade) {
      ok = false;
      details.push(
        `FAIL [${step.file}]: rev=${actualRev} (want ${step.revision}), down=${String(actualDown)} (want ${String(step.downRevision)}), upgrade=${hasUpgrade}, downgrade=${hasDowngrade}`,
      );
    } else {
      details.push(`OK   [${step.file}]: ${actualDown ?? 'base'} -> ${actualRev} (upgrade + downgrade)`);
    }
  }

  // Verify 6 tryon_db tables in 0001
  const src0001 = fileSources.get('0001_init_tryon_schema.py') || '';
  const expectedTables = [
    'temp_user_images',
    'tryon_sessions',
    'tryon_jobs',
    'tryon_results',
    'saved_tryon_looks',
    'tryon_demand_events',
  ];
  const missingTables = expectedTables.filter(
    (tbl) => !new RegExp(`op\\.create_table\\(\\s*["']${tbl}["']`).test(src0001),
  );
  if (missingTables.length > 0) {
    ok = false;
    details.push(`FAIL [0001]: missing tryon_db tables: ${missingTables.join(', ')}`);
  } else {
    details.push(`OK   [0001]: all 6/6 tryon_db tables declared (${expectedTables.join(', ')})`);
  }

  // Verify 7 Phase-5 tryon_sessions columns + cache_key index + sa.inspect guard in 0004
  const src0004 = fileSources.get('0004_sync_tryon_session_phase5_columns.py') || '';
  const expectedPhase5Cols = [
    'provider_display_badge',
    'error_code',
    'cache_key',
    'lighting_preset',
    'expires_at',
    'is_purged',
    'purged_at',
  ];
  const missingPhase5Cols = expectedPhase5Cols.filter(
    (col) => !new RegExp(`["']${col}["']`).test(src0004),
  );
  const hasCacheKeyIndex = src0004.includes('ix_tryon_sessions_cache_key');
  const hasInspectGuard = /sa\.inspect\s*\(/.test(src0004);

  if (missingPhase5Cols.length > 0 || !hasCacheKeyIndex || !hasInspectGuard) {
    ok = false;
    details.push(
      `FAIL [0004]: missingCols=${missingPhase5Cols.join(',') || 'none'}, cacheKeyIndex=${hasCacheKeyIndex}, saInspectGuard=${hasInspectGuard}`,
    );
  } else {
    details.push(
      'OK   [0004]: all 7/7 Phase-5 tryon_sessions columns + ix_tryon_sessions_cache_key + sa.inspect() guard verified',
    );
  }

  record('CHECK 4', 'ai-tryon Alembic chain (0001 -> 0004) & 6 tables + 7 Phase-5 columns', ok, details);
}

function checkDockerComposeIsolation() {
  const devPath = path.join(ROOT_DIR, 'infra', 'docker-compose.yml');
  const prodPath = path.join(ROOT_DIR, 'infra', 'docker-compose.prod.yml');
  const secretsReadmePath = path.join(ROOT_DIR, 'infra', 'secrets', 'README.md');
  const details = [];
  let ok = true;

  const parseCompose = (label, filePath) => {
    if (!fs.existsSync(filePath)) {
      ok = false;
      details.push(`FAIL: ${label} missing`);
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    if (raw.includes('\r\n')) {
      ok = false;
      details.push(`FAIL: ${label} contains CRLF line endings (LF required)`);
    }
    try {
      const parsed = YAML.parse(raw);
      return { raw, parsed };
    } catch (err) {
      ok = false;
      details.push(`FAIL: ${label} invalid YAML: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const dev = parseCompose('infra/docker-compose.yml', devPath);
  const prod = parseCompose('infra/docker-compose.prod.yml', prodPath);

  for (const [label, doc] of [
    ['docker-compose.yml', dev],
    ['docker-compose.prod.yml', prod],
  ]) {
    if (!doc) continue;
    const services = doc.parsed?.services ?? {};
    const pgVolumes = Array.isArray(services['atelier-postgres']?.volumes)
      ? services['atelier-postgres'].volumes.map(String)
      : [];
    const mountsInitSql = pgVolumes.some((v) =>
      v.includes('./sql/init-isolated-dbs.sql:/docker-entrypoint-initdb.d/01-init-isolated-dbs.sql'),
    );
    if (!mountsInitSql) {
      ok = false;
      details.push(`FAIL [${label}]: atelier-postgres does not mount init-isolated-dbs.sql`);
    }

    const mcCmd = Array.isArray(services['atelier-minio-mc']?.command)
      ? services['atelier-minio-mc'].command.join('\n')
      : String(services['atelier-minio-mc']?.command ?? '');
    const locksPrivateTryon =
      mcCmd.includes('mc anonymous set none local/atelier-private-tryon') &&
      mcCmd.includes('local/atelier-private-tryon');
    if (!locksPrivateTryon) {
      ok = false;
      details.push(`FAIL [${label}]: atelier-minio-mc does not lock atelier-private-tryon (anonymous none)`);
    }

    if (mountsInitSql && locksPrivateTryon) {
      details.push(`OK   [${label}]: valid YAML, LF, init-isolated-dbs.sql mounted, atelier-private-tryon locked`);
    }
  }

  if (prod) {
    const services = prod.parsed?.services ?? {};

    // 1. bff MUST have 0 DB URLs and MUST NOT mount postgres_password
    const bffEnv = services.bff?.environment ?? {};
    const bffDbKeys = Object.keys(bffEnv).filter((k) => /DATABASE_URL|_DB_PASSWORD/i.test(k));
    const bffSecrets = Array.isArray(services.bff?.secrets) ? services.bff.secrets.map(String) : [];
    if (bffDbKeys.length > 0 || bffSecrets.includes('postgres_password')) {
      ok = false;
      details.push(`FAIL [prod bff]: leaked DB credentials/URLs: ${[...bffDbKeys, ...bffSecrets].join(', ')}`);
    } else {
      details.push('OK   [prod bff]: 0 *_DATABASE_URL vars and 0 postgres_password secret');
    }

    // 2. Superuser secret `postgres_password` and `${POSTGRES_PASSWORD}` MUST NOT leak into app services
    const leakedSecretServices = [];
    const leakedSuperuserEnv = [];
    for (const [svcName, svcDef] of Object.entries(services)) {
      if (svcName === 'atelier-postgres') continue;
      const secList = Array.isArray(svcDef?.secrets) ? svcDef.secrets.map(String) : [];
      if (secList.includes('postgres_password')) {
        leakedSecretServices.push(svcName);
      }
      const envObj = svcDef?.environment ?? {};
      for (const [envKey, envVal] of Object.entries(envObj)) {
        const valStr = String(envVal ?? '');
        if (valStr.includes('POSTGRES_PASSWORD') || valStr.includes('/run/secrets/postgres_password')) {
          leakedSuperuserEnv.push(`${svcName}.${envKey}`);
        }
      }
    }
    if (leakedSecretServices.length > 0 || leakedSuperuserEnv.length > 0) {
      ok = false;
      details.push(
        `FAIL [prod least-privilege]: superuser leak in secrets=[${leakedSecretServices.join(',')}], env=[${leakedSuperuserEnv.join(',')}]`,
      );
    } else {
      details.push('OK   [prod least-privilege]: 0 superuser POSTGRES_PASSWORD / postgres_password leaks in app services');
    }

    // 3. Every one of the 10 isolated DB URLs uses its own dedicated *_DB_PASSWORD
    const expectedProdBindings = [
      { service: 'auth-customer', envUrl: 'AUTH_DATABASE_URL', role: 'svc_auth', db: 'auth_db', envPw: 'AUTH_DB_PASSWORD' },
      { service: 'catalog-lookbook', envUrl: 'CATALOG_DATABASE_URL', role: 'svc_catalog', db: 'catalog_db', envPw: 'CATALOG_DB_PASSWORD' },
      { service: 'catalog-lookbook', envUrl: 'RAG_VECTOR_DATABASE_URL', role: 'svc_rag', db: 'rag_vector_db', envPw: 'RAG_DB_PASSWORD' },
      { service: 'media-pipeline', envUrl: 'MEDIA_DATABASE_URL', role: 'svc_media', db: 'media_db', envPw: 'MEDIA_DB_PASSWORD' },
      { service: 'inventory', envUrl: 'INVENTORY_DATABASE_URL', role: 'svc_inventory', db: 'inventory_db', envPw: 'INVENTORY_DB_PASSWORD' },
      { service: 'cart-outfit', envUrl: 'CART_DATABASE_URL', role: 'svc_cart', db: 'cart_db', envPw: 'CART_DB_PASSWORD' },
      { service: 'order-rma', envUrl: 'ORDER_DATABASE_URL', role: 'svc_order', db: 'order_db', envPw: 'ORDER_DB_PASSWORD' },
      { service: 'payment-promo', envUrl: 'PAYMENT_DATABASE_URL', role: 'svc_payment', db: 'payment_db', envPw: 'PAYMENT_DB_PASSWORD' },
      { service: 'notify-review', envUrl: 'NOTIFY_DATABASE_URL', role: 'svc_notify', db: 'notify_db', envPw: 'NOTIFY_DB_PASSWORD' },
      { service: 'ai-tryon-api', envUrl: 'TRYON_DATABASE_URL', role: 'svc_tryon', db: 'tryon_db', envPw: 'TRYON_DB_PASSWORD' },
      { service: 'ai-tryon-worker', envUrl: 'TRYON_DATABASE_URL', role: 'svc_tryon', db: 'tryon_db', envPw: 'TRYON_DB_PASSWORD' },
      { service: 'mcp-copilot', envUrl: 'RAG_VECTOR_DATABASE_URL', role: 'svc_rag', db: 'rag_vector_db', envPw: 'RAG_DB_PASSWORD' },
    ];

    const brokenBindings = [];
    for (const b of expectedProdBindings) {
      const val = String(services[b.service]?.environment?.[b.envUrl] ?? '');
      const hasRole = val.includes(b.role);
      const hasPwVar = val.includes(`\${${b.envPw}:?`);
      const hasDb = val.endsWith(`/${b.db}`);
      if (!hasRole || !hasPwVar || !hasDb) {
        brokenBindings.push(`${b.service}.${b.envUrl} (expected ${b.role} + \${${b.envPw}:?...} + /${b.db})`);
      }
    }

    if (brokenBindings.length > 0) {
      ok = false;
      details.push(`FAIL [prod per-service DB URLs]: ${brokenBindings.join('; ')}`);
    } else {
      details.push('OK   [prod per-service DB URLs]: all 12/12 service DB URLs wired to dedicated 10 *_DB_PASSWORD vars');
    }
  }

  // 4. Verify infra/secrets/README.md documents rotation for all 10 *_DB_PASSWORD vars
  if (!fs.existsSync(secretsReadmePath)) {
    ok = false;
    details.push('FAIL: infra/secrets/README.md missing');
  } else {
    const readmeRaw = fs.readFileSync(secretsReadmePath, 'utf8');
    const missingDocVars = EXPECTED_ISOLATED_DBS.filter((x) => !readmeRaw.includes(x.envPw)).map((x) => x.envPw);
    const hasAlterRole = /ALTER ROLE/i.test(readmeRaw);
    if (missingDocVars.length > 0 || !hasAlterRole) {
      ok = false;
      details.push(`FAIL [infra/secrets/README.md]: missingDocs=${missingDocVars.join(',') || 'none'}, alterRole=${hasAlterRole}`);
    } else {
      details.push('OK   [infra/secrets/README.md]: documents all 10 *_DB_PASSWORD vars & ALTER ROLE rotation');
    }
  }

  record('CHECK 5', 'Docker Compose (dev & prod) DB isolation & secret hygiene', ok, details);
}

async function main() {
  console.log('=============================================================================');
  console.log(' TryVibe Wave 2 — Offline Database-per-Service Isolation Verification');
  console.log('=============================================================================');

  checkInitIsolatedDbsSql();

  const { PGlite, vector } = await loadPglite();
  const ragBaseMigrationSql = await checkRagHnswMigration(PGlite, vector);
  await checkAllSqlSchemas(PGlite, vector, ragBaseMigrationSql);

  checkAlembicChain();
  checkDockerComposeIsolation();

  const failed = results.filter((r) => !r.ok);
  console.log('\n=============================================================================');
  console.log(` SUMMARY: ${results.length - failed.length}/${results.length} PASS, ${failed.length} FAIL`);
  console.log('=============================================================================');

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[FATAL] verify-db-isolation failed:', err);
  process.exitCode = 1;
});
