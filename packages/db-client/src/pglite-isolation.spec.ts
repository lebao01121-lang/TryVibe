import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findRepoRoot } from './env';
import {
  createIsolatedPgClient,
  getTotalPgliteInstancesCreated,
  isPgliteDirectoryActive,
  isTestOrVitestRuntime,
  normalizePgliteDirKey,
  resolveDefaultPgliteDataDirRoot,
  type AtelierDbClient,
} from './pg-client';

describe('PGlite Vitest isolation & single-owner directory guard', () => {
  const openClients: AtelierDbClient[] = [];
  const tempCleanupDirs: string[] = [];

  afterEach(async () => {
    while (openClients.length > 0) {
      const client = openClients.pop();
      if (client) {
        await client.close();
      }
    }
    while (tempCleanupDirs.length > 0) {
      const dir = tempCleanupDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('detects VITEST, NODE_ENV=test, VITEST_POOL_ID, and VITEST_WORKER_ID accurately', () => {
    expect(isTestOrVitestRuntime({ VITEST: 'true' })).toBe(true);
    expect(isTestOrVitestRuntime({ NODE_ENV: 'test' })).toBe(true);
    expect(isTestOrVitestRuntime({ NODE_ENV: 'development', VITEST_POOL_ID: '1' })).toBe(true);
    expect(isTestOrVitestRuntime({ NODE_ENV: 'development', VITEST_WORKER_ID: '2' })).toBe(true);
    expect(isTestOrVitestRuntime({ NODE_ENV: 'development', VITEST: 'false' })).toBe(false);
    expect(isTestOrVitestRuntime({ NODE_ENV: 'production' })).toBe(false);
  });

  it('defaults Vitest / test dataDirRoot to .project-data/tmp/vitest-pgdata/pid-<pid> and never points to .local-pgdata', () => {
    const repoRoot = findRepoRoot();
    const resolvedMain = resolveDefaultPgliteDataDirRoot({
      env: { VITEST: 'true', NODE_ENV: 'test' },
      pid: 42424,
      isWorkerThread: false,
      repoRoot,
    });

    expect(resolvedMain).toBe(
      path.resolve(repoRoot, '.project-data', 'tmp', 'vitest-pgdata', 'pid-42424'),
    );
    expect(resolvedMain.toLowerCase()).not.toContain('.local-pgdata');

    const resolvedWorker = resolveDefaultPgliteDataDirRoot({
      env: { NODE_ENV: 'test', VITEST_WORKER_ID: '3' },
      pid: 42424,
      isWorkerThread: true,
      workerThreadId: 3,
      repoRoot,
    });
    expect(resolvedWorker).toBe(
      path.resolve(repoRoot, '.project-data', 'tmp', 'vitest-pgdata', 'pid-42424', 'thread-3'),
    );
    expect(resolvedWorker.toLowerCase()).not.toContain('.local-pgdata');

    // Current live Vitest execution without arguments must also isolate away from .local-pgdata
    const liveVitestDefault = resolveDefaultPgliteDataDirRoot();
    const activeOverride = String(process.env.VITEST_PGLITE_ROOT_OVERRIDE ?? '').trim();
    if (activeOverride.length > 0) {
      expect(liveVitestDefault.toLowerCase()).toContain(
        path.resolve(activeOverride).toLowerCase(),
      );
      expect(liveVitestDefault.toLowerCase()).toContain(`pid-${process.pid}`);
    } else {
      expect(liveVitestDefault.toLowerCase()).toContain(
        path.join('vitest-pgdata', `pid-${process.pid}`).toLowerCase(),
      );
    }
    expect(liveVitestDefault.toLowerCase()).not.toContain('.local-pgdata');
  });

  it('preserves .local-pgdata for non-test live services and respects explicit custom dataDirRoot', () => {
    const repoRoot = findRepoRoot();
    const liveDefault = resolveDefaultPgliteDataDirRoot({
      env: { NODE_ENV: 'development' },
      isWorkerThread: false,
      repoRoot,
    });
    expect(liveDefault).toBe(path.resolve(repoRoot, '.local-pgdata'));

    const customRoot = path.join(os.tmpdir(), 'custom-pglite-root-check');
    const explicitResolved = resolveDefaultPgliteDataDirRoot({
      dataDirRoot: customRoot,
      env: { VITEST: 'true', NODE_ENV: 'test' },
    });
    expect(explicitResolved).toBe(path.resolve(customRoot));
  });

  it('creates an actual PGlite client isolated inside vitest-pgdata when dataDirRoot is omitted under Vitest', async () => {
    const uniqueDbName = `iso_default_spec_${Date.now()}`;
    const client = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc:test@127.0.0.1:5432/iso_default_spec',
      dbName: uniqueDbName,
      forcePglite: true,
    });
    openClients.push(client);
    if (client.dataDir) {
      tempCleanupDirs.push(client.dataDir);
    }

    expect(client.mode).toBe('pglite');
    expect(client.dataDir).toBeDefined();
    expect(client.dataDir!.toLowerCase()).not.toContain('.local-pgdata');
    const activeOverride = String(process.env.VITEST_PGLITE_ROOT_OVERRIDE ?? '').trim();
    if (activeOverride.length > 0) {
      expect(client.dataDir!.toLowerCase()).toContain(
        path.resolve(activeOverride).toLowerCase(),
      );
      expect(client.dataDir!.toLowerCase()).toContain(`pid-${process.pid}`);
    } else {
      expect(client.dataDir!.toLowerCase()).toContain(
        path.join('.project-data', 'tmp', 'vitest-pgdata', `pid-${process.pid}`).toLowerCase(),
      );
    }

    const res = await client.query<{ val: number }>('SELECT 7 AS val');
    expect(res.rows[0]?.val).toBe(7);
  });

  it('prevents opening two separate PGlite instances concurrently against the same directory in one process', async () => {
    const repoRoot = findRepoRoot();
    const sharedRoot = path.join(
      repoRoot,
      '.project-data',
      'tmp',
      'vitest-pgdata',
      `single-owner-spec-${process.pid}-${Date.now()}`,
    );
    tempCleanupDirs.push(sharedRoot);

    // Use unnormalized relative/mixed-slash variants pointing to the exact same directory
    const rootVariantA = sharedRoot;
    const rootVariantB = path.join(sharedRoot, '.', '..', path.basename(sharedRoot));
    expect(normalizePgliteDirKey(rootVariantA)).toBe(normalizePgliteDirKey(rootVariantB));

    const instancesBefore = getTotalPgliteInstancesCreated();

    const [clientA, clientB] = await Promise.all([
      createIsolatedPgClient({
        databaseUrl: 'postgresql://svc:test@127.0.0.1:5432/shared_lock_db',
        dbName: 'shared_lock_db',
        dataDirRoot: rootVariantA,
        forcePglite: true,
      }),
      createIsolatedPgClient({
        databaseUrl: 'postgresql://svc:test@127.0.0.1:5432/shared_lock_db',
        dbName: 'shared_lock_db',
        dataDirRoot: rootVariantB,
        forcePglite: true,
      }),
    ]);
    openClients.push(clientA, clientB);

    const instancesAfter = getTotalPgliteInstancesCreated();
    expect(instancesAfter - instancesBefore).toBe(1);
    expect(clientA.dataDir).toBe(clientB.dataDir);
    expect(isPgliteDirectoryActive(clientA.dataDir!)).toBe(true);

    await clientA.exec('CREATE TABLE IF NOT EXISTS lock_probe (id INT PRIMARY KEY, label TEXT)');
    await Promise.all([
      clientA.query('INSERT INTO lock_probe (id, label) VALUES ($1, $2)', [1, 'alpha']),
      clientB.query('INSERT INTO lock_probe (id, label) VALUES ($1, $2)', [2, 'beta']),
    ]);

    const rowsFromB = await clientB.query<{ id: number; label: string }>(
      'SELECT id, label FROM lock_probe ORDER BY id ASC',
    );
    expect(rowsFromB.rows).toEqual([
      { id: 1, label: 'alpha' },
      { id: 2, label: 'beta' },
    ]);

    // Closing handle A keeps underlying PGlite open for handle B until handle B also closes
    await clientA.close();
    expect(isPgliteDirectoryActive(clientB.dataDir!)).toBe(true);

    const stillReadable = await clientB.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM lock_probe',
    );
    expect(stillReadable.rows[0]?.cnt).toBe(2);

    await clientB.close();
    expect(isPgliteDirectoryActive(clientB.dataDir!)).toBe(false);

    // Re-opening after close() cleanly registers a fresh single-owner instance and reads persisted rows
    const reopened = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc:test@127.0.0.1:5432/shared_lock_db',
      dbName: 'shared_lock_db',
      dataDirRoot: rootVariantA,
      forcePglite: true,
    });
    openClients.push(reopened);
    expect(isPgliteDirectoryActive(reopened.dataDir!)).toBe(true);
    const persistedAfterReopen = await reopened.query<{ cnt: number }>(
      'SELECT COUNT(*)::int AS cnt FROM lock_probe',
    );
    expect(persistedAfterReopen.rows[0]?.cnt).toBe(2);
    await reopened.close();
    expect(isPgliteDirectoryActive(reopened.dataDir!)).toBe(false);
  });
});
