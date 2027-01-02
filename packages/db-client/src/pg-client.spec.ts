import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findRepoRoot,
  isAllowedCorsOrigin,
  loadRootEnv,
  parseCorsOrigins,
  parseIsolatedDatabaseTarget,
  parsePort,
  parseServicePort,
} from './env';
import {
  createIsolatedPgClient,
  isPgliteDirectoryActive,
  isPgliteMissingRelfilenodeError,
  quarantineCorruptedPgliteDirectory,
  recoverCorruptedPgliteDirectory,
  resolveDefaultPgliteDataDirRoot,
  type AtelierDbClient,
} from './pg-client';

describe('@atelier/db-client — Hard Test Isolation Guard & Relfilenode Auto-Recovery', () => {
  const openClients: AtelierDbClient[] = [];
  const cleanupPaths: string[] = [];

  afterEach(async () => {
    while (openClients.length > 0) {
      const client = openClients.pop();
      if (client) {
        await client.close().catch(() => undefined);
      }
    }
    while (cleanupPaths.length > 0) {
      const target = cleanupPaths.pop();
      if (target && fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it('redirects explicit .local-pgdata dataDirRoot to .project-data/tmp/vitest-pgdata/pid-<pid> under Vitest / NODE_ENV=test while preserving sub-folder basenames', () => {
    const repoRoot = findRepoRoot();
    const accidentalLiveRoot = path.join(repoRoot, '.local-pgdata');

    const redirectedMain = resolveDefaultPgliteDataDirRoot({
      dataDirRoot: accidentalLiveRoot,
      env: { VITEST: 'true', NODE_ENV: 'test' },
      pid: 77889,
      isWorkerThread: false,
      repoRoot,
    });
    expect(redirectedMain).toBe(
      path.resolve(repoRoot, '.project-data', 'tmp', 'vitest-pgdata', 'pid-77889'),
    );
    expect(redirectedMain.toLowerCase()).not.toContain('.local-pgdata');

    const accidentalLiveSubfolder = path.join(repoRoot, '.local-pgdata', 'rag_vector_db_copilot');
    const redirectedSubfolder = resolveDefaultPgliteDataDirRoot({
      dataDirRoot: accidentalLiveSubfolder,
      env: { NODE_ENV: 'test' },
      pid: 77889,
      isWorkerThread: false,
      repoRoot,
    });
    expect(redirectedSubfolder).toBe(
      path.resolve(
        repoRoot,
        '.project-data',
        'tmp',
        'vitest-pgdata',
        'pid-77889',
        'rag_vector_db_copilot',
      ),
    );
    expect(redirectedSubfolder.toLowerCase()).not.toContain('.local-pgdata');

    const customOverrideDir = path.join(
      repoRoot,
      '.project-data',
      'tmp',
      'vitest-pgdata',
      'worker-override-check',
    );
    const redirectedViaOverride = resolveDefaultPgliteDataDirRoot({
      dataDirRoot: accidentalLiveSubfolder,
      env: {
        NODE_ENV: 'development',
        VITEST_PGLITE_ROOT_OVERRIDE: customOverrideDir,
      },
      pid: 51515,
      isWorkerThread: true,
      workerThreadId: 2,
      repoRoot,
    });
    expect(redirectedViaOverride).toBe(
      path.join(
        path.resolve(customOverrideDir),
        'pid-51515',
        'thread-2',
        'rag_vector_db_copilot',
      ),
    );
    expect(redirectedViaOverride.toLowerCase()).not.toContain('.local-pgdata');
  });

  it('redirects createIsolatedPgClient away from .local-pgdata even when caller passes dataDirRoot=".local-pgdata"', async () => {
    const repoRoot = findRepoRoot();
    const dbName = `guard_redirect_spec_${Date.now()}`;
    const client = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc:test@127.0.0.1:65431/guard_redirect_spec',
      dbName,
      dataDirRoot: path.join(repoRoot, '.local-pgdata'),
      forcePglite: true,
    });
    openClients.push(client);
    if (client.dataDir) {
      cleanupPaths.push(client.dataDir);
    }

    expect(client.mode).toBe('pglite');
    expect(client.dataDir).toBeDefined();
    expect(client.dataDir!.toLowerCase()).not.toContain('.local-pgdata');
    expect(fs.existsSync(path.join(repoRoot, '.local-pgdata', dbName))).toBe(false);

    const probe = await client.query<{ ok: number }>('SELECT 1 AS ok');
    expect(probe.rows[0]?.ok).toBe(1);
  });

  it('accurately detects missing relfilenode (base/1/16811), global catalog, and WAL/PANIC errors without false positives on normal SQL errors', () => {
    expect(
      isPgliteMissingRelfilenodeError(
        new Error('error: could not open file "base/1/16811": No such file or directory'),
      ),
    ).toBe(true);
    expect(
      isPgliteMissingRelfilenodeError(
        new Error('could not open file "global/1262": No such file or directory'),
      ),
    ).toBe(true);
    expect(
      isPgliteMissingRelfilenodeError(
        new Error('relation relfilenode 24592 missing after crash'),
      ),
    ).toBe(true);
    expect(
      isPgliteMissingRelfilenodeError(
        new Error('RuntimeError: Aborted() during _pg_initdb'),
      ),
    ).toBe(true);
    expect(
      isPgliteMissingRelfilenodeError(
        new Error('PANIC: could not locate a valid checkpoint record'),
      ),
    ).toBe(true);

    // Nested cause support
    const wrapped = new Error('RAG query failed', {
      cause: new Error('could not open file "base/1/16811": No such file or directory'),
    });
    expect(isPgliteMissingRelfilenodeError(wrapped)).toBe(true);

    // Normal SQL / validation errors must NOT trigger directory quarantine
    expect(
      isPgliteMissingRelfilenodeError(new Error('relation "non_existent_table" does not exist')),
    ).toBe(false);
    expect(
      isPgliteMissingRelfilenodeError(
        new Error('duplicate key value violates unique constraint "orders_pkey"'),
      ),
    ).toBe(false);
    expect(isPgliteMissingRelfilenodeError(null)).toBe(false);
    expect(isPgliteMissingRelfilenodeError('')).toBe(false);
  });

  it('quarantines an active or broken PGlite directory to .project-data/pgdata-auto-recovery and recreates a clean reopenable directory', async () => {
    expect(recoverCorruptedPgliteDirectory).toBe(quarantineCorruptedPgliteDirectory);

    const repoRoot = findRepoRoot();
    const isolatedRoot = path.join(
      repoRoot,
      '.project-data',
      'tmp',
      'vitest-pgdata',
      `quarantine-spec-${process.pid}-${Date.now()}`,
    );
    cleanupPaths.push(isolatedRoot);

    const dbName = 'corrupt_relfilenode_spec_db';
    const client = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc:test@127.0.0.1:65431/corrupt_relfilenode_spec_db',
      dbName,
      dataDirRoot: isolatedRoot,
      forcePglite: true,
    });

    await client.exec('CREATE TABLE sample_items (id INT PRIMARY KEY, name TEXT)');
    await client.query('INSERT INTO sample_items (id, name) VALUES ($1, $2)', [1, 'mens-oxford-shirt']);
    const dataDir = client.dataDir!;
    expect(isPgliteDirectoryActive(dataDir)).toBe(true);

    // Quarantine while client slot is active: closes slot, moves directory, recreates clean folder
    const backupDir = await quarantineCorruptedPgliteDirectory(dataDir, dbName);
    expect(backupDir).not.toBeNull();
    if (backupDir) {
      cleanupPaths.push(backupDir);
    }

    expect(isPgliteDirectoryActive(dataDir)).toBe(false);
    expect(backupDir!).toContain(path.join('.project-data', 'pgdata-auto-recovery'));
    expect(path.basename(backupDir!)).toContain(dbName);
    expect(fs.existsSync(backupDir!)).toBe(true);
    expect(fs.readdirSync(backupDir!).length).toBeGreaterThan(0);

    // Original dataDir now exists as a clean empty directory
    expect(fs.existsSync(dataDir)).toBe(true);
    expect(fs.readdirSync(dataDir)).toHaveLength(0);

    // Re-opening against the quarantined dataDir initializes a fresh healthy PGlite database
    const freshClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc:test@127.0.0.1:65431/corrupt_relfilenode_spec_db',
      dbName,
      dataDirRoot: isolatedRoot,
      forcePglite: true,
    });
    openClients.push(freshClient);

    const tableCheck = await freshClient.query<{ exists_flag: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'sample_items'
       ) AS exists_flag`,
    );
    expect(tableCheck.rows[0]?.exists_flag).toBe(false);
  });

  it('quarantines a PGlite directory located outside the repo tree without self-nesting backupDir inside dataDir', async () => {
    const externalParent = fs.mkdtempSync(path.join(os.tmpdir(), 'tryvibe-ext-pgdata-'));
    cleanupPaths.push(externalParent);

    const externalDataDir = path.join(externalParent, 'rag_vector_ext_db');
    fs.mkdirSync(externalDataDir, { recursive: true });
    fs.writeFileSync(path.join(externalDataDir, 'PG_VERSION'), '16\n', 'utf8');

    const backupDir = await quarantineCorruptedPgliteDirectory(externalDataDir, 'rag_vector_ext_db');
    expect(backupDir).not.toBeNull();
    if (backupDir) {
      cleanupPaths.push(backupDir);
    }

    const relToSource = path.relative(externalDataDir, backupDir!);
    expect(relToSource.startsWith('..') || path.isAbsolute(relToSource)).toBe(true);
    expect(fs.existsSync(path.join(backupDir!, 'PG_VERSION'))).toBe(true);
    expect(fs.existsSync(externalDataDir)).toBe(true);
    expect(fs.readdirSync(externalDataDir)).toHaveLength(0);
  });

  it('executes mcp-copilot, order-rma, and payment-promo schema.sql twice idempotently on isolated PGlite instances and verifies compact functional indexes', async () => {
    const repoRoot = findRepoRoot();
    const schemaRoot = path.join(
      repoRoot,
      '.project-data',
      'tmp',
      'vitest-pgdata',
      `schema-idempotency-spec-${process.pid}-${Date.now()}`,
    );
    cleanupPaths.push(schemaRoot);

    const mcpSchemaSql = fs.readFileSync(
      path.join(repoRoot, 'apps', 'mcp-copilot', 'src', 'db', 'schema.sql'),
      'utf8',
    );
    const orderSchemaSql = fs.readFileSync(
      path.join(repoRoot, 'services', 'order-rma', 'src', 'db', 'schema.sql'),
      'utf8',
    );
    const paymentSchemaSql = fs.readFileSync(
      path.join(repoRoot, 'services', 'payment-promo', 'src', 'db', 'schema.sql'),
      'utf8',
    );

    const mcpDb = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc:test@127.0.0.1:65431/mcp_schema_spec',
      dbName: 'mcp_schema_spec',
      dataDirRoot: schemaRoot,
      forcePglite: true,
    });
    openClients.push(mcpDb);

    // Execute twice idempotently
    await mcpDb.exec(mcpSchemaSql);
    await mcpDb.exec(mcpSchemaSql);

    const mcpCols = await mcpDb.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name IN ('chat_sessions', 'chat_messages', 'chat_staff_presence')`,
    );
    const colSet = new Set(mcpCols.rows.map((r) => `${r.table_name}.${r.column_name}`));
    for (const expected of [
      'chat_messages.visibility',
      'chat_messages.whisper_metadata_jsonb',
      'chat_messages.whisper_metadata_enc',
      'chat_messages.content_enc',
      'chat_messages.prev_integrity_hash',
      'chat_messages.integrity_hash',
      'chat_messages.search_blind_hashes',
      'chat_sessions.unread_staff_count',
      'chat_sessions.awaiting_staff_reply',
      'chat_sessions.session_key_salt',
      'chat_sessions.encryption_version',
      'chat_sessions.crypto_shredded_at',
      'chat_sessions.last_message_preview',
      'chat_sessions.last_message_preview_enc',
      'chat_sessions.title_enc',
      'chat_sessions.session_blind_hashes',
      'chat_sessions.dispatch_mode',
      'chat_sessions.auto_assigned_at',
      'chat_sessions.sla_reassign_count',
      'chat_staff_presence.staff_user_id',
      'chat_staff_presence.is_accepting_chats',
      'chat_staff_presence.presence_status',
    ]) {
      expect(colSet.has(expected)).toBe(true);
    }

    const orderDb = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc:test@127.0.0.1:65431/order_schema_spec',
      dbName: 'order_schema_spec',
      dataDirRoot: schemaRoot,
      forcePglite: true,
    });
    openClients.push(orderDb);

    await orderDb.exec(orderSchemaSql);
    await orderDb.exec(orderSchemaSql);

    const orderIndexes = await orderDb.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN ('idx_orders_compact_order_code', 'idx_rma_active_size_exchange_order')`,
    );
    const orderIdxMap = new Map(orderIndexes.rows.map((r) => [r.indexname, r.indexdef]));
    expect(orderIdxMap.has('idx_orders_compact_order_code')).toBe(true);
    expect(orderIdxMap.get('idx_orders_compact_order_code')!.toLowerCase()).toContain('replace');
    expect(orderIdxMap.has('idx_rma_active_size_exchange_order')).toBe(true);

    const paymentDb = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc:test@127.0.0.1:65431/payment_schema_spec',
      dbName: 'payment_schema_spec',
      dataDirRoot: schemaRoot,
      forcePglite: true,
    });
    openClients.push(paymentDb);

    await paymentDb.exec(paymentSchemaSql);
    await paymentDb.exec(paymentSchemaSql);

    const paymentIndexes = await paymentDb.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN ('idx_payment_receipts_compact_receipt_no', 'idx_payment_receipts_compact_order_code')`,
    );
    const paymentIdxMap = new Map(paymentIndexes.rows.map((r) => [r.indexname, r.indexdef]));
    expect(paymentIdxMap.has('idx_payment_receipts_compact_receipt_no')).toBe(true);
    expect(paymentIdxMap.get('idx_payment_receipts_compact_receipt_no')!.toLowerCase()).toContain(
      'replace',
    );
    expect(paymentIdxMap.has('idx_payment_receipts_compact_order_code')).toBe(true);
    expect(paymentIdxMap.get('idx_payment_receipts_compact_order_code')!.toLowerCase()).toContain(
      'replace',
    );
  });

  it('parses service ports, isolated database targets, and CORS origins safely across dev and production', () => {
    expect(parseServicePort(undefined, 4002)).toBe(4002);
    expect(parsePort('4015', 4000)).toBe(4015);
    expect(() => parseServicePort('70000', 4000, '@atelier/test')).toThrow(/Invalid port/);
    expect(() => parseServicePort('4000abc', 4000)).toThrow(/Invalid port/);

    const fallbackDb = parseIsolatedDatabaseTarget(
      undefined,
      'postgresql://svc_catalog:pw@127.0.0.1:5432/catalog_db?schema=public',
      'catalog_db',
      'CATALOG_DATABASE_URL',
    );
    expect(fallbackDb).toEqual({
      envVar: 'CATALOG_DATABASE_URL',
      url: 'postgresql://svc_catalog:pw@127.0.0.1:5432/catalog_db?schema=public',
      configured: false,
      targetDatabase: 'catalog_db',
      dbName: 'catalog_db',
      host: '127.0.0.1',
      port: 5432,
    });

    const configuredDb = parseIsolatedDatabaseTarget(
      'postgresql://svc_pay:pw@db.internal:5433/payment_db',
      'postgresql://svc_pay:pw@127.0.0.1:5432/payment_db',
      { envVar: 'PAYMENT_DATABASE_URL', expectedDbName: 'payment_db' },
    );
    expect(configuredDb.configured).toBe(true);
    expect(configuredDb.host).toBe('db.internal');
    expect(configuredDb.port).toBe(5433);
    expect(configuredDb.targetDatabase).toBe('payment_db');

    const origins = parseCorsOrigins('https://tryvibe.vn/, https://admin.tryvibe.vn', [
      'http://localhost:3000',
    ]);
    expect(origins).toEqual([
      'http://localhost:3000',
      'https://tryvibe.vn',
      'https://admin.tryvibe.vn',
    ]);
    expect(isAllowedCorsOrigin('https://tryvibe.vn/', origins, 'production')).toBe(true);
    expect(isAllowedCorsOrigin('http://localhost:4007', origins, 'development')).toBe(true);
    expect(isAllowedCorsOrigin('http://localhost:4007', origins, 'production')).toBe(false);
    expect(isAllowedCorsOrigin('https://evil.example', origins, 'development')).toBe(false);

    const tmpEnvRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tryvibe-env-test-'));
    cleanupPaths.push(tmpEnvRoot);
    fs.writeFileSync(path.join(tmpEnvRoot, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    fs.writeFileSync(
      path.join(tmpEnvRoot, '.env'),
      [
        'TRYVIBE_TEST_DUP_KEY=127.0.0.1',
        'TRYVIBE_TEST_SHELL_KEY=from_file',
        'TRYVIBE_TEST_DUP_KEY=smtp.gmail.com',
      ].join('\n'),
    );
    delete process.env.TRYVIBE_TEST_DUP_KEY;
    process.env.TRYVIBE_TEST_SHELL_KEY = 'from_shell';
    try {
      loadRootEnv(tmpEnvRoot);
      expect(process.env.TRYVIBE_TEST_DUP_KEY).toBe('smtp.gmail.com');
      expect(process.env.TRYVIBE_TEST_SHELL_KEY).toBe('from_shell');
    } finally {
      delete process.env.TRYVIBE_TEST_DUP_KEY;
      delete process.env.TRYVIBE_TEST_SHELL_KEY;
    }
  });
});
