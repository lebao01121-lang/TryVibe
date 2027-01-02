import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';
import { Pool, type PoolClient } from 'pg';
import { findRepoRoot } from './env';

export type AtelierDbMode = 'postgres' | 'pglite';

export interface AtelierQueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface AtelierDbExecutor {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<AtelierQueryResult<T>>;
  exec(sql: string): Promise<void>;
}

export interface AtelierDbClient extends AtelierDbExecutor {
  readonly mode: AtelierDbMode;
  readonly dbName: string;
  readonly dataDir?: string;
  transaction<T>(fn: (tx: AtelierDbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface CreateIsolatedPgClientOptions {
  databaseUrl: string;
  dbName: string;
  enableVector?: boolean;
  dataDirRoot?: string;
  connectTimeoutMs?: number;
  forcePglite?: boolean;
  statementTimeoutMs?: number;
  idleInTransactionSessionTimeoutMs?: number;
}

interface PgliteQueryResult<T = Record<string, unknown>> {
  rows: T[];
  affectedRows?: number;
}

interface PgliteTransactionLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<PgliteQueryResult<T>>;
  exec(sql: string): Promise<unknown>;
}

interface PgliteInstanceLike extends PgliteTransactionLike {
  waitReady: Promise<void>;
  transaction<T>(callback: (tx: PgliteTransactionLike) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

interface PgliteOpenOptions {
  extensions?: Record<string, unknown>;
  relaxedDurability?: boolean;
}

interface PgliteModuleLike {
  PGlite: {
    new (dataDir?: string, options?: PgliteOpenOptions): PgliteInstanceLike;
    create?: (
      dataDir?: string,
      options?: PgliteOpenOptions,
    ) => Promise<PgliteInstanceLike>;
  };
}

interface PgliteVectorModuleLike {
  vector: unknown;
}

// Preserve native ESM import() even when compiled to CommonJS by tsc,
// while falling back cleanly inside Vitest's VM module runner.
const dynamicImport = new Function('specifier', 'return import(specifier);') as <T>(
  specifier: string,
) => Promise<T>;

async function loadEsmModule<T>(specifier: string): Promise<T> {
  try {
    return await dynamicImport<T>(specifier);
  } catch {
    return (await import(/* @vite-ignore */ specifier)) as T;
  }
}

function parsePgHostPort(databaseUrl: string): { host: string; port: number } {
  try {
    const parsed = new URL(databaseUrl);
    return {
      host: parsed.hostname || '127.0.0.1',
      port: parsed.port ? Number(parsed.port) : 5432,
    };
  } catch {
    return { host: '127.0.0.1', port: 5432 };
  }
}

export function isTcpReachable(
  host: string,
  port: number,
  timeoutMs: number = 1500,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;

    const finish = (reachable: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(reachable);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

function sanitizeDbDirName(dbName: string): string {
  const cleaned = dbName.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleaned) {
    throw new Error(`Invalid dbName "${dbName}" for isolated storage directory`);
  }
  return cleaned;
}

function normalizePgliteResult<T>(res: PgliteQueryResult<T>): AtelierQueryResult<T> {
  const rows = Array.isArray(res.rows) ? res.rows : [];
  const rowCount =
    typeof res.affectedRows === 'number' && res.affectedRows > 0
      ? res.affectedRows
      : rows.length;
  return { rows, rowCount };
}

function wrapPgPool(pool: Pool, dbName: string): AtelierDbClient {
  return {
    mode: 'postgres',
    dbName,
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<AtelierQueryResult<T>> {
      const res = await pool.query(sql, params);
      const rows = res.rows as T[];
      return {
        rows,
        rowCount: res.rowCount ?? rows.length,
      };
    },
    async exec(sql: string): Promise<void> {
      await pool.query(sql);
    },
    async transaction<T>(fn: (tx: AtelierDbExecutor) => Promise<T>): Promise<T> {
      const client: PoolClient = await pool.connect();
      let releaseError: Error | undefined;
      try {
        await client.query('BEGIN');
        const tx: AtelierDbExecutor = {
          async query<R = Record<string, unknown>>(
            sql: string,
            params?: unknown[],
          ): Promise<AtelierQueryResult<R>> {
            const res = await client.query(sql, params);
            const rows = res.rows as R[];
            return {
              rows,
              rowCount: res.rowCount ?? rows.length,
            };
          },
          async exec(sql: string): Promise<void> {
            await client.query(sql);
          },
        };
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          releaseError =
            rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
        }
        throw error;
      } finally {
        client.release(releaseError);
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

function createAsyncMutex(): <T>(task: () => Promise<T>) => Promise<T> {
  let queue: Promise<void> = Promise.resolve();

  return async function runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const previous = queue;
    let release!: () => void;
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  };
}

interface SharedPgliteState {
  readonly instanceSeq: number;
  readonly db: PgliteInstanceLike;
  readonly dataDir: string;
  readonly runExclusive: <T>(task: () => Promise<T>) => Promise<T>;
  refCount: number;
  closingPromise: Promise<void> | null;
}

interface ActivePgliteRegistrySlot {
  initPromise: Promise<SharedPgliteState>;
  state: SharedPgliteState | null;
}

let nextPgliteInstanceSeq = 0;
const activePgliteClientsByDir = new Map<string, ActivePgliteRegistrySlot>();
const closingPgliteDirs = new Map<string, Promise<void>>();

export function normalizePgliteDirKey(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getActivePgliteDirectoryCount(): number {
  return activePgliteClientsByDir.size;
}

export function isPgliteDirectoryActive(dirPath: string): boolean {
  return activePgliteClientsByDir.has(normalizePgliteDirKey(dirPath));
}

export function getTotalPgliteInstancesCreated(): number {
  return nextPgliteInstanceSeq;
}

export function isTestOrVitestRuntime(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const vitestFlag = String(env.VITEST ?? '').trim().toLowerCase();
  if (vitestFlag.length > 0 && vitestFlag !== 'false' && vitestFlag !== '0') {
    return true;
  }
  if (String(env.NODE_ENV ?? '').trim().toLowerCase() === 'test') {
    return true;
  }
  if (String(env.VITEST_POOL_ID ?? '').trim().length > 0) {
    return true;
  }
  if (String(env.VITEST_WORKER_ID ?? '').trim().length > 0) {
    return true;
  }
  if (String(env.VITEST_PGLITE_ROOT_OVERRIDE ?? '').trim().length > 0) {
    return true;
  }
  return false;
}

export interface ResolvePgliteDataDirRootOptions {
  dataDirRoot?: string;
  env?: NodeJS.ProcessEnv;
  pid?: number;
  isWorkerThread?: boolean;
  workerThreadId?: number;
  repoRoot?: string;
}

function inspectLocalPgdataPath(dirPath: string): {
  pointsInsideLocalPgdata: boolean;
  subSegments: string[];
} {
  const resolved = path.resolve(dirPath);
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  const markerIdx = segments.findIndex((seg) => seg.toLowerCase() === '.local-pgdata');
  if (markerIdx === -1) {
    return { pointsInsideLocalPgdata: false, subSegments: [] };
  }
  const subSegments = segments
    .slice(markerIdx + 1)
    .map((seg) => seg.trim().replace(/[^a-zA-Z0-9_-]/g, '_'))
    .filter((seg) => seg.length > 0);
  return { pointsInsideLocalPgdata: true, subSegments };
}

export function resolveDefaultPgliteDataDirRoot(
  options?: ResolvePgliteDataDirRootOptions,
): string {
  const env = options?.env ?? process.env;
  const pid = options?.pid ?? process.pid;
  const rawOverride = String(env.VITEST_PGLITE_ROOT_OVERRIDE ?? '').trim();
  const hasValidOverride =
    rawOverride.length > 0 && !inspectLocalPgdataPath(rawOverride).pointsInsideLocalPgdata;
  const testIsolationActive = isTestOrVitestRuntime(env) || hasValidOverride;

  let detectedRepoRoot: string | null = null;
  if (options?.repoRoot && options.repoRoot.trim().length > 0) {
    detectedRepoRoot = path.resolve(options.repoRoot.trim());
  } else {
    for (const seedDir of [process.cwd(), __dirname]) {
      try {
        const candidate = findRepoRoot(seedDir);
        if (
          fs.existsSync(path.join(candidate, 'pnpm-workspace.yaml')) ||
          fs.existsSync(path.join(candidate, '.env'))
        ) {
          detectedRepoRoot = candidate;
          break;
        }
      } catch {
        // continue checking fallback seed directories
      }
    }
  }

  const computeIsolatedTestRoot = (): string => {
    let pidRoot: string;
    if (hasValidOverride) {
      const resolvedOverride = path.resolve(rawOverride);
      const pidLabel = `pid-${pid}`;
      pidRoot =
        path.basename(resolvedOverride).toLowerCase() === pidLabel.toLowerCase()
          ? resolvedOverride
          : path.join(resolvedOverride, pidLabel);
    } else {
      const baseTmpDir = detectedRepoRoot
        ? path.join(detectedRepoRoot, '.project-data', 'tmp')
        : os.tmpdir();
      pidRoot = path.resolve(baseTmpDir, 'vitest-pgdata', `pid-${pid}`);
    }

    const workerActive = options?.isWorkerThread ?? !isMainThread;
    const wid = options?.workerThreadId ?? threadId;
    if (workerActive && wid > 0) {
      return path.join(pidRoot, `thread-${wid}`);
    }
    return pidRoot;
  };

  if (options?.dataDirRoot && options.dataDirRoot.trim().length > 0) {
    const trimmedRoot = options.dataDirRoot.trim();
    const localPgdataCheck = inspectLocalPgdataPath(trimmedRoot);
    if (testIsolationActive && localPgdataCheck.pointsInsideLocalPgdata) {
      const isolatedBase = computeIsolatedTestRoot();
      return localPgdataCheck.subSegments.length > 0
        ? path.join(isolatedBase, ...localPgdataCheck.subSegments)
        : isolatedBase;
    }
    return path.resolve(trimmedRoot);
  }

  if (testIsolationActive) {
    return computeIsolatedTestRoot();
  }

  const liveBase = detectedRepoRoot ?? findRepoRoot();
  return path.resolve(liveBase, '.local-pgdata');
}

const PGLITE_MISSING_RELFILENODE_OR_CORRUPTION_RE =
  /could not open file\s+"?(?:base|global|pg_tblspc|pg_wal|pg_xact|pg_multixact|pg_subtrans|pg_clog)\/|(?:base|global|pg_tblspc|pg_wal|pg_xact)\/[^\s"']*:\s*No such file or directory|No such file or directory[\s\S]*?(?:base|global|pg_tblspc|pg_wal|pg_xact)\/\d+|\brelfilenode\b|invalid page in block|unexpected data beyond eof|corrupted page|Aborted\(\)|_pg_initdb|\bPANIC\b/i;

function extractPgliteErrorText(error: unknown, depth: number = 0): string {
  if (error === null || error === undefined || depth > 3) {
    return '';
  }
  if (error instanceof Error) {
    const causeText =
      error.cause !== undefined ? ` ${extractPgliteErrorText(error.cause, depth + 1)}` : '';
    return `${error.name}: ${error.message}${causeText}`;
  }
  if (typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof rec.name === 'string') parts.push(rec.name);
    if (typeof rec.message === 'string') parts.push(rec.message);
    if (typeof rec.code === 'string') parts.push(rec.code);
    if (rec.cause !== undefined) parts.push(extractPgliteErrorText(rec.cause, depth + 1));
    if (parts.length > 0) {
      return parts.join(' ');
    }
  }
  return String(error);
}

/**
 * Detects PGlite / PostgreSQL missing heap/index relfilenode (`base/1/...`, `global/...`),
 * `No such file or directory` on pg data files, `relfilenode` corruption, and WASM init/PANIC crashes.
 */
export function isPgliteMissingRelfilenodeError(error: unknown): boolean {
  const text = extractPgliteErrorText(error).trim();
  if (!text) {
    return false;
  }
  return PGLITE_MISSING_RELFILENODE_OR_CORRUPTION_RE.test(text);
}

async function quarantinePgliteDirectoryOnDisk(
  resolvedDataDir: string,
  safeDbName?: string,
): Promise<string | null> {
  const hasExistingFiles =
    fs.existsSync(resolvedDataDir) && fs.readdirSync(resolvedDataDir).length > 0;

  if (!hasExistingFiles) {
    fs.mkdirSync(resolvedDataDir, { recursive: true });
    return null;
  }

  const effectiveDbName = sanitizeDbDirName(
    safeDbName && safeDbName.trim().length > 0
      ? safeDbName
      : path.basename(resolvedDataDir) || 'pglite_db',
  );

  const isSameOrInsideDataDir = (candidate: string): boolean => {
    const rel = path.relative(resolvedDataDir, path.resolve(candidate));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };

  let repoRoot: string;
  try {
    repoRoot = findRepoRoot(resolvedDataDir);
  } catch {
    repoRoot = process.cwd();
  }
  if (isSameOrInsideDataDir(repoRoot)) {
    try {
      repoRoot = findRepoRoot(process.cwd());
    } catch {
      repoRoot = process.cwd();
    }
  }

  let recoveryRoot = path.join(repoRoot, '.project-data', 'pgdata-auto-recovery');
  if (isSameOrInsideDataDir(recoveryRoot)) {
    recoveryRoot = path.join(path.dirname(resolvedDataDir), 'pgdata-auto-recovery');
  }
  fs.mkdirSync(recoveryRoot, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backupDir = path.join(recoveryRoot, `${effectiveDbName}-${stamp}`);
  if (fs.existsSync(backupDir)) {
    backupDir = `${backupDir}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  }

  try {
    fs.renameSync(resolvedDataDir, backupDir);
  } catch {
    await new Promise((r) => setTimeout(r, 150));
    fs.cpSync(resolvedDataDir, backupDir, { recursive: true });
    fs.rmSync(resolvedDataDir, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 150,
    });
  }

  fs.mkdirSync(resolvedDataDir, { recursive: true });
  return backupDir;
}

/**
 * Safely closes any active single-owner PGlite registry slot for `dataDir`, moves the corrupted
 * directory into `.project-data/pgdata-auto-recovery/<safeDbName>-<timestamp>`, and recreates a
 * clean empty `dataDir` ready for re-initialization.
 */
export async function quarantineCorruptedPgliteDirectory(
  dataDir: string,
  safeDbName?: string,
): Promise<string | null> {
  if (!dataDir || !dataDir.trim()) {
    throw new Error('dataDir is required for quarantineCorruptedPgliteDirectory');
  }
  const resolvedDir = path.resolve(dataDir.trim());
  const dirKey = normalizePgliteDirKey(resolvedDir);

  const pendingClose = closingPgliteDirs.get(dirKey);
  if (pendingClose) {
    await pendingClose.catch(() => undefined);
  }

  const existingSlot = activePgliteClientsByDir.get(dirKey);
  if (existingSlot) {
    activePgliteClientsByDir.delete(dirKey);
    const shared =
      existingSlot.state ?? (await existingSlot.initPromise.catch(() => null));
    if (shared) {
      shared.refCount = 0;
      const closeTask = Promise.resolve()
        .then(() => shared.db.close())
        .catch(() => undefined)
        .finally(() => {
          if (closingPgliteDirs.get(dirKey) === closeTask) {
            closingPgliteDirs.delete(dirKey);
          }
        });
      shared.closingPromise = closeTask;
      closingPgliteDirs.set(dirKey, closeTask);
      await closeTask;
    }
  }

  return quarantinePgliteDirectoryOnDisk(resolvedDir, safeDbName);
}

export const recoverCorruptedPgliteDirectory = quarantineCorruptedPgliteDirectory;

function createSharedPgliteHandle(
  shared: SharedPgliteState,
  dbName: string,
  dirKey: string,
): AtelierDbClient {
  let handleClosed = false;

  const assertOpen = (): void => {
    if (handleClosed) {
      throw new Error(`PGlite client handle for "${dbName}" is already closed`);
    }
  };

  return {
    mode: 'pglite',
    dbName,
    dataDir: shared.dataDir,
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<AtelierQueryResult<T>> {
      assertOpen();
      return shared.runExclusive(async () => {
        assertOpen();
        const res = await shared.db.query<T>(sql, params);
        return normalizePgliteResult(res);
      });
    },
    async exec(sql: string): Promise<void> {
      assertOpen();
      return shared.runExclusive(async () => {
        assertOpen();
        await shared.db.exec(sql);
      });
    },
    async transaction<T>(fn: (tx: AtelierDbExecutor) => Promise<T>): Promise<T> {
      assertOpen();
      return shared.runExclusive(async () => {
        assertOpen();
        return shared.db.transaction(async (rawTx) => {
          const tx: AtelierDbExecutor = {
            async query<R = Record<string, unknown>>(
              sql: string,
              params?: unknown[],
            ): Promise<AtelierQueryResult<R>> {
              const res = await rawTx.query<R>(sql, params);
              return normalizePgliteResult(res);
            },
            async exec(sql: string): Promise<void> {
              await rawTx.exec(sql);
            },
          };
          return fn(tx);
        });
      });
    },
    async close(): Promise<void> {
      if (handleClosed) {
        if (shared.closingPromise) {
          await shared.closingPromise;
        }
        return;
      }
      handleClosed = true;
      shared.refCount = Math.max(0, shared.refCount - 1);
      if (shared.refCount > 0) {
        return;
      }

      const currentSlot = activePgliteClientsByDir.get(dirKey);
      if (currentSlot?.state === shared) {
        activePgliteClientsByDir.delete(dirKey);
      }

      const closeTask = shared
        .runExclusive(async () => {
          await shared.db.close();
        })
        .finally(() => {
          if (closingPgliteDirs.get(dirKey) === closeTask) {
            closingPgliteDirs.delete(dirKey);
          }
        });

      shared.closingPromise = closeTask;
      closingPgliteDirs.set(dirKey, closeTask);
      await closeTask;
    },
  };
}

async function openRawPgliteDirectory(
  dataDir: string,
  safeDbName: string,
  enableVector: boolean,
): Promise<PgliteInstanceLike> {
  fs.mkdirSync(dataDir, { recursive: true });

  const { PGlite } = await loadEsmModule<PgliteModuleLike>('@electric-sql/pglite');
  const extensions: Record<string, unknown> = {};

  if (enableVector) {
    const { vector } = await loadEsmModule<PgliteVectorModuleLike>('@electric-sql/pglite/vector');
    extensions.vector = vector;
  }

  const rawOptions: PgliteOpenOptions = {};
  if (Object.keys(extensions).length > 0) {
    rawOptions.extensions = extensions;
  }
  if (isTestOrVitestRuntime()) {
    rawOptions.relaxedDurability = true;
  }
  const pgliteOptions = Object.keys(rawOptions).length > 0 ? rawOptions : undefined;
  const openPglite = async (): Promise<PgliteInstanceLike> => {
    nextPgliteInstanceSeq += 1;
    if (typeof PGlite.create === 'function') {
      return PGlite.create(dataDir, pgliteOptions);
    }
    const instance = new PGlite(dataDir, pgliteOptions);
    await instance.waitReady;
    return instance;
  };

  try {
    return await openPglite();
  } catch (err) {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    const isWalInitCrash =
      /Aborted\(\)|_pg_initdb|checkpoint|PANIC|RuntimeError/i.test(msg);
    const isRecoverableCorruption =
      isWalInitCrash || isPgliteMissingRelfilenodeError(err);
    const hasExistingFiles =
      fs.existsSync(dataDir) && fs.readdirSync(dataDir).length > 0;

    if (!isRecoverableCorruption || !hasExistingFiles) {
      throw err;
    }

    const backupDir = await quarantinePgliteDirectoryOnDisk(dataDir, safeDbName);

    console.warn(
      `[@atelier/db-client] PGlite auto-recovery for "${safeDbName}": moved corrupted dir to "${backupDir}" and re-initializing cleanly.`,
    );
    return openPglite();
  }
}

/**
 * Creates a database-per-service PostgreSQL client:
 * - Connects to real PostgreSQL via `pg.Pool` when TCP host:port is reachable (`mode: 'postgres'`).
 * - Falls back automatically to an isolated per-DB `@electric-sql/pglite` PostgreSQL 16 WASM
 *   directory (`mode: 'pglite'`):
 *   * Under `.project-data/tmp/vitest-pgdata/pid-<pid>` whenever Vitest / `NODE_ENV=test` is active
 *     and `dataDirRoot` is not explicitly provided (preventing collisions with live `.local-pgdata`).
 *   * Under `.local-pgdata/<dbName>` for normal live local services.
 *   * Guarded by an in-process single-owner directory registry normalized via `path.resolve` so
 *     the same Node process never opens two separate `PGlite` instances against the same directory.
 */
export async function createIsolatedPgClient(
  opts: CreateIsolatedPgClientOptions,
): Promise<AtelierDbClient> {
  const timeoutMs = opts.connectTimeoutMs ?? 1500;
  const { host, port } = parsePgHostPort(opts.databaseUrl);

  const reachable = opts.forcePglite ? false : await isTcpReachable(host, port, timeoutMs);

  if (reachable) {
    const statementTimeoutMs = Math.max(1000, opts.statementTimeoutMs ?? 30_000);
    const idleInTxTimeoutMs = Math.max(1000, opts.idleInTransactionSessionTimeoutMs ?? 15_000);
    const pool = new Pool({
      connectionString: opts.databaseUrl,
      connectionTimeoutMillis: Math.max(timeoutMs, 3000),
      statement_timeout: statementTimeoutMs,
      idle_in_transaction_session_timeout: idleInTxTimeoutMs,
      max: 10,
    });
    pool.on('error', () => {
      // Prevent unhandled idle pool errors from crashing worker processes
    });
    return wrapPgPool(pool, opts.dbName);
  }

  const baseRoot = resolveDefaultPgliteDataDirRoot({
    dataDirRoot: opts.dataDirRoot,
  });
  const safeDbName = sanitizeDbDirName(opts.dbName);
  const dataDir = path.resolve(baseRoot, safeDbName);
  const dirKey = normalizePgliteDirKey(dataDir);

  for (;;) {
    const pendingClose = closingPgliteDirs.get(dirKey);
    if (pendingClose) {
      await pendingClose;
    }

    const existingSlot = activePgliteClientsByDir.get(dirKey);
    if (existingSlot) {
      const shared = await existingSlot.initPromise;
      if (shared.closingPromise || activePgliteClientsByDir.get(dirKey) !== existingSlot) {
        if (shared.closingPromise) {
          await shared.closingPromise;
        }
        continue;
      }
      shared.refCount += 1;
      return createSharedPgliteHandle(shared, opts.dbName, dirKey);
    }

    const slot: ActivePgliteRegistrySlot = {
      initPromise: null as unknown as Promise<SharedPgliteState>,
      state: null,
    };
    const initPromise: Promise<SharedPgliteState> = (async () => {
      const db = await openRawPgliteDirectory(
        dataDir,
        safeDbName,
        Boolean(opts.enableVector),
      );
      const state: SharedPgliteState = {
        instanceSeq: nextPgliteInstanceSeq,
        db,
        dataDir,
        runExclusive: createAsyncMutex(),
        refCount: 1,
        closingPromise: null,
      };
      slot.state = state;
      return state;
    })();
    slot.initPromise = initPromise;
    activePgliteClientsByDir.set(dirKey, slot);

    try {
      const shared = await initPromise;
      return createSharedPgliteHandle(shared, opts.dbName, dirKey);
    } catch (err) {
      if (activePgliteClientsByDir.get(dirKey) === slot) {
        activePgliteClientsByDir.delete(dirKey);
      }
      throw err;
    }
  }
}
