#!/usr/bin/env node
/**
 * TryVibe Wave 2 — Offline Database-per-Service Isolation Verification Suite
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';
import { createGateRunner, readUtf8, ROOT_DIR } from './_lib.mjs';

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

const RAG_COPILOT_BASE_DDL = `
CREATE TABLE IF NOT EXISTS ai_telemetry_events (
  id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, portal TEXT NOT NULL DEFAULT 'ADMIN_PORTAL',
  role TEXT NOT NULL DEFAULT 'UNKNOWN', model TEXT NOT NULL DEFAULT 'unknown', tier INTEGER NOT NULL DEFAULT 0,
  latency_ms DOUBLE PRECISION NOT NULL DEFAULT 0, tokens_per_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
  cache_hit BOOLEAN NOT NULL DEFAULT FALSE, status TEXT NOT NULL DEFAULT 'SUCCESS', tool_name TEXT,
  prompt_eval_count INTEGER NOT NULL DEFAULT 0, eval_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS ai_copilot_feedback (
  id TEXT PRIMARY KEY, trace_id TEXT NOT NULL, session_id TEXT, portal TEXT NOT NULL DEFAULT 'ADMIN_PORTAL',
  actor_role TEXT NOT NULL DEFAULT 'UNKNOWN', role TEXT NOT NULL DEFAULT 'UNKNOWN', user_id TEXT NOT NULL DEFAULT 'anonymous',
  rating TEXT NOT NULL CHECK (rating IN ('UP', 'DOWN')), reason TEXT, prompt_text TEXT, response_text TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);`;

const gate = createGateRunner({
  title: ' TryVibe Wave 2 — Offline Database-per-Service Isolation Verification',
});

const stripSqlComments = (sql) => sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');

async function loadPglite() {
  const req = createRequire(path.join(ROOT_DIR, 'packages', 'db-client', 'package.json'));
  const [{ PGlite }, { vector }] = await Promise.all([
    import(pathToFileURL(req.resolve('@electric-sql/pglite')).href),
    import(pathToFileURL(req.resolve('@electric-sql/pglite/vector')).href),
  ]);
  return { PGlite, vector };
}

function checkInitIsolatedDbsSql() {
  const relPath = 'infra/sql/init-isolated-dbs.sql';
  const raw = readUtf8(relPath);
  if (!raw) return gate.record('CHECK 1', `${relPath} isolation audit`, false, ['File does not exist']);

  const details = [];
  let ok = true;
  if (raw.includes('\r\n')) {
    ok = false;
    details.push('FAIL: contains CRLF line endings (LF required for Linux PostgreSQL container)');
  } else {
    details.push('LF line endings: OK');
  }

  const cleanSql = stripSqlComments(raw);
  const missingDbs = EXPECTED_ISOLATED_DBS.filter(
    ({ db, role }) =>
      !new RegExp(`CREATE DATABASE ${db} OWNER ${role}`, 'i').test(cleanSql) ||
      !new RegExp(`WHERE NOT EXISTS \\(SELECT 1 FROM pg_database WHERE datname = '${db}'\\)\\\\gexec`, 'i').test(cleanSql),
  ).map((x) => x.db);
  const missingRoles = EXPECTED_ISOLATED_DBS.filter(({ role }) => !new RegExp(`'${role}'`, 'i').test(cleanSql)).map((x) => x.role);
  const hasLeastPriv = /NOSUPERUSER\s+NOCREATEDB\s+NOCREATEROLE\s+NOINHERIT/i.test(cleanSql);
  const missingDbRevokes = EXPECTED_ISOLATED_DBS.filter(
    ({ db, role }) =>
      !new RegExp(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC;`, 'i').test(cleanSql) ||
      !new RegExp(`GRANT CONNECT, TEMP ON DATABASE ${db} TO ${role};`, 'i').test(cleanSql),
  ).map((x) => x.db);
  const schemaRevokeCount = (cleanSql.match(/REVOKE ALL ON SCHEMA public FROM PUBLIC;/gi) || []).length;
  const vectorExtCount = (cleanSql.match(/CREATE EXTENSION IF NOT EXISTS vector;/gi) || []).length;
  const illegalCreateDbInDo = [...cleanSql.matchAll(/DO\s+\$\$([\s\S]*?)\$\$/gi)].some((m) => /\bCREATE\s+DATABASE\b/i.test(m[1]));

  if (missingDbs.length) { ok = false; details.push(`FAIL: missing \\gexec CREATE DATABASE entries: ${missingDbs.join(', ')}`); }
  if (missingRoles.length || !hasLeastPriv) { ok = false; details.push(`FAIL: role check failed (missingRoles=${missingRoles.join(',') || 'none'}, leastPrivilege=${hasLeastPriv})`); }
  if (missingDbRevokes.length) { ok = false; details.push(`FAIL: missing REVOKE PUBLIC / GRANT CONNECT on DBs: ${missingDbRevokes.join(', ')}`); }
  if (schemaRevokeCount < EXPECTED_ISOLATED_DBS.length) { ok = false; details.push(`FAIL: expected >= ${EXPECTED_ISOLATED_DBS.length} 'REVOKE ALL ON SCHEMA public FROM PUBLIC', found ${schemaRevokeCount}`); }
  if (vectorExtCount < 1) { ok = false; details.push('FAIL: missing CREATE EXTENSION IF NOT EXISTS vector'); }
  if (illegalCreateDbInDo) { ok = false; details.push('FAIL: illegal CREATE DATABASE found inside DO $$ transaction block'); }
  if (ok) {
    details.push(`Verified 10/10 DBs via \\gexec, 10/10 least-privilege svc_* roles, 10/10 DB+schema REVOKE PUBLIC locks, ${vectorExtCount}x pgvector extension, 0 CREATE DATABASE inside DO $$`);
  }
  gate.record('CHECK 1', `${relPath} isolation audit`, ok, details);
}

async function checkRagHnswMigration(PGlite, vector) {
  const relPath = 'infra/sql/migrations/002_rag_hnsw_versioning.sql';
  const raw = readUtf8(relPath);
  if (!raw || raw.trim().length === 0) {
    gate.record('CHECK 2', `${relPath} HNSW + FTS GIN migration`, false, [raw === null ? 'File does not exist' : 'File is empty']);
    return null;
  }

  const details = [];
  let ok = true;
  if (raw.includes('\r\n')) { ok = false; details.push('FAIL: contains CRLF line endings (LF required)'); }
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
    await db.exec(raw);
    const idxRes = await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'rag_documents' ORDER BY indexname`);
    const indexNames = idxRes.rows.map((r) => String(r.indexname));
    const expectedIndexes = ['idx_rag_documents_active_category', 'idx_rag_documents_embedding_hnsw', 'idx_rag_documents_fts_simple', 'idx_rag_documents_parent_chunk'];
    const missingIdx = expectedIndexes.filter((name) => !indexNames.includes(name));
    if (missingIdx.length) {
      ok = false;
      details.push(`FAIL: missing indexes after PGlite execution: ${missingIdx.join(', ')}`);
    } else {
      details.push(`PGlite pgvector double-execution OK — indexes verified: ${expectedIndexes.join(', ')}`);
    }
  } catch (err) {
    ok = false;
    details.push(`FAIL: PGlite execution error: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    await db.close();
  }

  gate.record('CHECK 2', `${relPath} HNSW + FTS GIN migration`, ok, details);
  return raw;
}

async function checkAllSqlSchemas(PGlite, vector, ragBaseMigrationSql) {
  const details = [];
  let ok = true;
  let totalTables = 0;

  for (const spec of SERVICE_SCHEMA_SPECS) {
    const raw = readUtf8(spec.relPath);
    if (!raw || raw.trim().length === 0) {
      ok = false;
      details.push(`FAIL [${spec.name}]: ${raw === null ? 'missing' : 'empty'} ${spec.relPath}`);
      continue;
    }
    const cleanSql = stripSqlComments(raw);
    const hasIfNotExists = /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\b/i.test(cleanSql);
    const bareTables = [...cleanSql.matchAll(/CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?!IF\s+NOT\s+EXISTS\b)([a-zA-Z0-9_."]+)/gi)].map((m) => m[1]);
    if (!hasIfNotExists || bareTables.length) {
      ok = false;
      details.push(`FAIL [${spec.name}]: non-idempotent CREATE TABLE detected (hasIfNotExists=${hasIfNotExists}, bare=${bareTables.join(',') || 'none'})`);
      continue;
    }

    const db = spec.kind === 'rag_copilot' ? await PGlite.create({ extensions: { vector } }) : await PGlite.create();
    try {
      if (spec.kind === 'rag_copilot') {
        if (ragBaseMigrationSql) await db.exec(ragBaseMigrationSql);
        await db.exec(RAG_COPILOT_BASE_DDL);
      }
      await db.exec(raw);
      await db.exec(raw);
      const tblRes = await db.query(`SELECT count(*)::int AS cnt FROM pg_tables WHERE schemaname = 'public'`);
      const tableCount = Number(tblRes.rows[0]?.cnt ?? 0);
      totalTables += tableCount;
      details.push(`OK   [${spec.name}]: ${spec.relPath} — ${tableCount} tables (PGlite x2 idempotent)`);
    } catch (err) {
      ok = false;
      details.push(`FAIL [${spec.name}]: PGlite DDL error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      await db.close();
    }
  }

  details.push(`Summary: ${SERVICE_SCHEMA_SPECS.length}/9 schema files checked, ${totalTables} PostgreSQL tables materialized in PGlite`);
  gate.record('CHECK 3', 'All 9 SQL schemas (8 NestJS + mcp-copilot) PGlite x2 execution', ok, details);
}

function checkAlembicChain() {
  const details = [];
  let ok = true;
  const expectedChain = [
    { file: '0001_init_tryon_schema.py', revision: '0001_init_tryon_schema', downRevision: null },
    { file: '0002_phase5_demand_signals.py', revision: '0002_phase5_demand_signals', downRevision: '0001_init_tryon_schema' },
    { file: '0003_phase6_unpurged_index.py', revision: '0003_phase6_unpurged_index', downRevision: '0002_phase5_demand_signals' },
    { file: '0004_sync_tryon_session_phase5_columns.py', revision: '0004_sync_tryon_session_phase5_columns', downRevision: '0003_phase6_unpurged_index' },
  ];
  const fileSources = new Map();

  for (const step of expectedChain) {
    const src = readUtf8(`services/ai-tryon/alembic/versions/${step.file}`);
    if (!src) { ok = false; details.push(`FAIL: missing Alembic migration ${step.file}`); continue; }
    fileSources.set(step.file, src);
    const actualRev = /^revision(?:\s*:\s*[^=]+)?\s*=\s*["']([^"']+)["']/m.exec(src)?.[1] ?? null;
    const actualDown = /^down_revision(?:\s*:\s*[^=]+)?\s*=\s*None\b/m.test(src)
      ? null
      : (/^down_revision(?:\s*:\s*[^=]+)?\s*=\s*["']([^"']+)["']/m.exec(src)?.[1] ?? '<missing>');
    const hasUpgrade = /^def\s+upgrade\s*\(\s*\)/m.test(src);
    const hasDowngrade = /^def\s+downgrade\s*\(\s*\)/m.test(src);
    if (actualRev !== step.revision || actualDown !== step.downRevision || !hasUpgrade || !hasDowngrade) {
      ok = false;
      details.push(`FAIL [${step.file}]: rev=${actualRev} (want ${step.revision}), down=${String(actualDown)} (want ${String(step.downRevision)}), upgrade=${hasUpgrade}, downgrade=${hasDowngrade}`);
    } else {
      details.push(`OK   [${step.file}]: ${actualDown ?? 'base'} -> ${actualRev} (upgrade + downgrade)`);
    }
  }

  const src0001 = fileSources.get('0001_init_tryon_schema.py') || '';
  const expectedTables = ['temp_user_images', 'tryon_sessions', 'tryon_jobs', 'tryon_results', 'saved_tryon_looks', 'tryon_demand_events'];
  const missingTables = expectedTables.filter((t) => !new RegExp(`op\\.create_table\\(\\s*["']${t}["']`).test(src0001));
  if (missingTables.length) { ok = false; details.push(`FAIL [0001]: missing tryon_db tables: ${missingTables.join(', ')}`); }
  else details.push(`OK   [0001]: all 6/6 tryon_db tables declared (${expectedTables.join(', ')})`);

  const src0004 = fileSources.get('0004_sync_tryon_session_phase5_columns.py') || '';
  const phase5Cols = ['provider_display_badge', 'error_code', 'cache_key', 'lighting_preset', 'expires_at', 'is_purged', 'purged_at'];
  const missingCols = phase5Cols.filter((c) => !new RegExp(`["']${c}["']`).test(src0004));
  const hasIdx = src0004.includes('ix_tryon_sessions_cache_key');
  const hasInspect = /sa\.inspect\s*\(/.test(src0004);
  if (missingCols.length || !hasIdx || !hasInspect) {
    ok = false;
    details.push(`FAIL [0004]: missingCols=${missingCols.join(',') || 'none'}, cacheKeyIndex=${hasIdx}, saInspectGuard=${hasInspect}`);
  } else {
    details.push('OK   [0004]: all 7/7 Phase-5 tryon_sessions columns + ix_tryon_sessions_cache_key + sa.inspect() guard verified');
  }

  gate.record('CHECK 4', 'ai-tryon Alembic chain (0001 -> 0004) & 6 tables + 7 Phase-5 columns', ok, details);
}

function checkDockerComposeIsolation() {
  const details = [];
  let ok = true;

  const parseCompose = (relPath) => {
    const raw = readUtf8(relPath);
    if (!raw) { ok = false; details.push(`FAIL: ${relPath} missing`); return null; }
    if (raw.includes('\r\n')) { ok = false; details.push(`FAIL: ${relPath} contains CRLF line endings (LF required)`); }
    try { return { raw, parsed: YAML.parse(raw) }; }
    catch (err) { ok = false; details.push(`FAIL: ${relPath} invalid YAML: ${err instanceof Error ? err.message : String(err)}`); return null; }
  };

  const dev = parseCompose('infra/docker-compose.yml');
  const prod = parseCompose('infra/docker-compose.prod.yml');

  for (const [label, doc, expectedMount, expectedScriptName] of [
    ['docker-compose.yml', dev, './sql/init-isolated-dbs.sql:/docker-entrypoint-initdb.d/01-init-isolated-dbs.sql', 'init-isolated-dbs.sql'],
    ['docker-compose.prod.yml', prod, './sql/init-isolated-dbs.sh:/docker-entrypoint-initdb.d/01-init-isolated-dbs.sh', 'init-isolated-dbs.sh'],
  ]) {
    if (!doc) continue;
    const services = doc.parsed?.services ?? {};
    const pgVols = Array.isArray(services['atelier-postgres']?.volumes) ? services['atelier-postgres'].volumes.map(String) : [];
    const mountsInit = pgVols.some((v) => v.includes(expectedMount));
    const prodMountsDevSql =
      label === 'docker-compose.prod.yml' && pgVols.some((v) => v.includes('init-isolated-dbs.sql'));
    const mcCmd = Array.isArray(services['atelier-minio-mc']?.command) ? services['atelier-minio-mc'].command.join('\n') : String(services['atelier-minio-mc']?.command ?? '');
    const locksPrivate = mcCmd.includes('mc anonymous set none local/atelier-private-tryon');
    if (!mountsInit) { ok = false; details.push(`FAIL [${label}]: atelier-postgres does not mount ${expectedScriptName}`); }
    if (prodMountsDevSql) { ok = false; details.push(`FAIL [${label}]: atelier-postgres must not mount dev hardcoded-password init-isolated-dbs.sql`); }
    if (!locksPrivate) { ok = false; details.push(`FAIL [${label}]: atelier-minio-mc does not lock atelier-private-tryon (anonymous none)`); }
    if (mountsInit && !prodMountsDevSql && locksPrivate) details.push(`OK   [${label}]: valid YAML, LF, ${expectedScriptName} mounted, atelier-private-tryon locked`);
  }

  if (prod) {
    const services = prod.parsed?.services ?? {};
    const bffDbKeys = Object.keys(services.bff?.environment ?? {}).filter((k) => /DATABASE_URL|_DB_PASSWORD/i.test(k));
    const bffSecrets = Array.isArray(services.bff?.secrets) ? services.bff.secrets.map(String) : [];
    if (bffDbKeys.length || bffSecrets.includes('postgres_password')) {
      ok = false;
      details.push(`FAIL [prod bff]: leaked DB credentials/URLs: ${[...bffDbKeys, ...bffSecrets].join(', ')}`);
    } else {
      details.push('OK   [prod bff]: 0 *_DATABASE_URL vars and 0 postgres_password secret');
    }

    const leakedSecrets = [];
    const leakedEnv = [];
    for (const [svcName, svcDef] of Object.entries(services)) {
      if (svcName === 'atelier-postgres') continue;
      if ((Array.isArray(svcDef?.secrets) ? svcDef.secrets.map(String) : []).includes('postgres_password')) leakedSecrets.push(svcName);
      for (const [envKey, envVal] of Object.entries(svcDef?.environment ?? {})) {
        const s = String(envVal ?? '');
        if (s.includes('POSTGRES_PASSWORD') || s.includes('/run/secrets/postgres_password')) leakedEnv.push(`${svcName}.${envKey}`);
      }
    }
    if (leakedSecrets.length || leakedEnv.length) {
      ok = false;
      details.push(`FAIL [prod least-privilege]: superuser leak in secrets=[${leakedSecrets.join(',')}], env=[${leakedEnv.join(',')}]`);
    } else {
      details.push('OK   [prod least-privilege]: 0 superuser POSTGRES_PASSWORD / postgres_password leaks in app services');
    }

    const prodBindings = [
      ...EXPECTED_ISOLATED_DBS,
      { service: 'catalog-lookbook', envUrl: 'RAG_VECTOR_DATABASE_URL', role: 'svc_rag', db: 'rag_vector_db', envPw: 'RAG_DB_PASSWORD' },
      { service: 'ai-tryon-worker', envUrl: 'TRYON_DATABASE_URL', role: 'svc_tryon', db: 'tryon_db', envPw: 'TRYON_DB_PASSWORD' },
    ];
    const broken = prodBindings.filter((b) => {
      const val = String(services[b.service]?.environment?.[b.envUrl] ?? '');
      return !val.includes(b.role) || !val.includes(`\${${b.envPw}:?`) || !val.endsWith(`/${b.db}`);
    });
    if (broken.length) {
      ok = false;
      details.push(`FAIL [prod per-service DB URLs]: ${broken.map((b) => `${b.service}.${b.envUrl}`).join('; ')}`);
    } else {
      details.push('OK   [prod per-service DB URLs]: all 12/12 service DB URLs wired to dedicated 10 *_DB_PASSWORD vars');
    }
  }

  const readmeRaw = readUtf8('infra/secrets/README.md');
  if (!readmeRaw) {
    ok = false;
    details.push('FAIL: infra/secrets/README.md missing');
  } else {
    const missingDocVars = EXPECTED_ISOLATED_DBS.filter((x) => !readmeRaw.includes(x.envPw)).map((x) => x.envPw);
    const hasAlterRole = /ALTER ROLE/i.test(readmeRaw);
    if (missingDocVars.length || !hasAlterRole) {
      ok = false;
      details.push(`FAIL [infra/secrets/README.md]: missingDocs=${missingDocVars.join(',') || 'none'}, alterRole=${hasAlterRole}`);
    } else {
      details.push('OK   [infra/secrets/README.md]: documents all 10 *_DB_PASSWORD vars & ALTER ROLE rotation');
    }
  }

  gate.record('CHECK 5', 'Docker Compose (dev & prod) DB isolation & secret hygiene', ok, details);
}

async function main() {
  gate.banner();
  checkInitIsolatedDbsSql();
  const { PGlite, vector } = await loadPglite();
  const ragBaseMigrationSql = await checkRagHnswMigration(PGlite, vector);
  await checkAllSqlSchemas(PGlite, vector, ragBaseMigrationSql);
  checkAlembicChain();
  checkDockerComposeIsolation();
  gate.summarize();
}

main().catch((err) => {
  console.error('[FATAL] verify-db-isolation failed:', err);
  process.exitCode = 1;
});
