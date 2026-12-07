#!/usr/bin/env node
/**
 * ============================================================================
 * TryVibe · fashion-atelier-ai-platform (v9.0) — Clean-Slate Production Reset
 * ============================================================================
 * Command: `pnpm db:clean-slate` (`node scripts/clean-slate.mjs [flags]`)
 *
 * Flags:
 *   --dry-run      Preview every action (ports, backup, cleanup, .env, 10 DBs)
 *                  WITHOUT modifying any files, processes, databases, or `.env`.
 *   --no-backup    Skip Step 2 safety backup (DEFAULT: ALWAYS backs up!).
 *   --help, -h     Print usage instructions.
 *
 * Guarantees:
 *   - NEVER touches `D:\github\TryVibe\.project-data\ai-models\` (CatVTON,
 *     SegFormer, TryVibe LoRA, Ollama models).
 *   - NEVER prints raw `ADMIN_BOOTSTRAP_PASSWORD` to stdout/stderr.
 *   - Initializes all 10 isolated DB schemas + `rag_vector_db` cleanly with
 *     ZERO business demo rows, preserving ONLY RBAC (6 roles + permissions)
 *     and 1 owner `SUPER_ADMIN` account (0 points, 0 VND lifetime spend).
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

const PROJECT_DATA_DIR = path.join(ROOT_DIR, '.project-data');
const PROJECT_TMP_DIR = path.join(PROJECT_DATA_DIR, 'tmp');
const AI_MODELS_DIR = path.join(PROJECT_DATA_DIR, 'ai-models');
const BACKUPS_ROOT_DIR = path.join(PROJECT_DATA_DIR, 'backups');

const LOCAL_PGDATA_DIR = path.join(ROOT_DIR, '.local-pgdata');
const LOCAL_MINIO_DIR = path.join(ROOT_DIR, '.local-minio');
const LEGACY_SEED_MARKER = path.join(ROOT_DIR, '.secrets', '.seeded-v3');
const ENV_PATH = path.join(ROOT_DIR, '.env');
const ENV_EXAMPLE_PATH = path.join(ROOT_DIR, '.env.example');

const DEFAULT_SUPER_ADMIN_EMAIL = 'lebao01121@gmail.com';
const LEGACY_DEMO_PASSWORD = ['Atelier', '@2026!'].join('');

const MANAGED_APP_PORTS = [
  3000, 3001, 4000, 4001, 4002, 4003, 4004, 4005, 4006, 4007, 4008, 4009, 4010,
];

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
};

// ============================================================================
// CLI Arguments & Logging Helpers
// ============================================================================
function parseArgs(argv) {
  const flags = new Set(argv.map((a) => a.trim()).filter(Boolean));
  return {
    help: flags.has('--help') || flags.has('-h'),
    dryRun: flags.has('--dry-run'),
    noBackup: flags.has('--no-backup'),
    internalDbInit: flags.has('--internal-db-init'),
  };
}

function printHelp() {
  console.log(`
${ANSI.bold}${ANSI.brightYellow}========================================================================${ANSI.reset}
${ANSI.bold}  TryVibe v9.0 — Clean-Slate Reset (100% Dữ liệu thật · 0 Dữ liệu mẫu)${ANSI.reset}
${ANSI.bold}${ANSI.brightYellow}========================================================================${ANSI.reset}

Cách dùng:
  pnpm db:clean-slate [--dry-run] [--no-backup]
  node scripts/clean-slate.mjs [--dry-run] [--no-backup]

Các cờ hỗ trợ:
  ${ANSI.green}(mặc định)${ANSI.reset}    Sao lưu an toàn vào .project-data/backups/pre-clean-slate-<timestamp>/
                sau đó làm sạch DB & MinIO cục bộ, khởi tạo 10 DB sạch + RBAC + 1 SUPER_ADMIN.
  ${ANSI.green}--dry-run${ANSI.reset}     Mô phỏng toàn bộ 5 bước kiểm tra & báo cáo chi tiết (KHÔNG sửa/xóa gì).
  ${ANSI.green}--no-backup${ANSI.reset}   Bỏ qua Bước 2 sao lưu (không khuyến nghị cho dữ liệu hiện hữu).
  ${ANSI.green}--help, -h${ANSI.reset}    Hiển thị hướng dẫn này.
`);
}

function logStep(stepNo, title) {
  console.log(
    `\n${ANSI.bold}${ANSI.cyan}[BƯỚC ${stepNo}/5]${ANSI.reset} ${ANSI.bold}${title}${ANSI.reset}`,
  );
}

function logOk(msg) {
  console.log(`  ${ANSI.green}[OK]${ANSI.reset}   ${msg}`);
}

function logInfo(msg) {
  console.log(`  ${ANSI.cyan}[INFO]${ANSI.reset} ${msg}`);
}

function logWarn(msg) {
  console.log(`  ${ANSI.yellow}[WARN]${ANSI.reset} ${msg}`);
}

function logErr(msg) {
  console.error(`  ${ANSI.red}[ERR]${ANSI.reset}  ${msg}`);
}

function configureTempEnv(dryRun) {
  if (!dryRun) {
    fs.mkdirSync(PROJECT_TMP_DIR, { recursive: true });
  }
  process.env.TEMP = PROJECT_TMP_DIR;
  process.env.TMP = PROJECT_TMP_DIR;
  process.env.TMPDIR = PROJECT_TMP_DIR;
}

function formatBackupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

// ============================================================================
// Filesystem & Safety Inspection Helpers
// ============================================================================
function countFilesRecursive(targetPath) {
  if (!fs.existsSync(targetPath)) return { exists: false, files: 0, dirs: 0, bytes: 0 };
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return { exists: true, files: 1, dirs: 0, bytes: stat.size };
  let files = 0;
  let dirs = 0;
  let bytes = 0;
  const stack = [targetPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        dirs += 1;
        stack.push(full);
      } else if (entry.isFile()) {
        files += 1;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          // ignore transient files
        }
      }
    }
  }
  return { exists: true, files, dirs, bytes };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function snapshotAiModelsGuard() {
  if (!fs.existsSync(AI_MODELS_DIR)) {
    return { exists: false, topLevelEntries: [] };
  }
  const topLevelEntries = fs
    .readdirSync(AI_MODELS_DIR)
    .slice()
    .sort();
  return { exists: true, topLevelEntries };
}

function assertNotAiModelsPath(targetPath) {
  const resolvedTarget = path.resolve(targetPath).toLowerCase();
  const resolvedAiModels = path.resolve(AI_MODELS_DIR).toLowerCase();
  if (
    resolvedTarget === resolvedAiModels ||
    resolvedTarget.startsWith(`${resolvedAiModels}${path.sep}`) ||
    resolvedAiModels.startsWith(`${resolvedTarget}${path.sep}`)
  ) {
    throw new Error(
      `SAFETY ABORT: Refused to touch protected AI models directory (${AI_MODELS_DIR})!`,
    );
  }
}

// ============================================================================
// Port, Process & Network Helpers
// ============================================================================
function findPidsListeningOnPorts(ports) {
  const pidMap = new Map(); // pid -> Set<port>
  const portSet = new Set(ports.map(Number));

  if (IS_WIN) {
    // Omit `-p TCP` so Windows `netstat -ano` returns BOTH IPv4 (0.0.0.0) and IPv6 ([::]) listeners
    const res = spawnSync('netstat', ['-ano'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    for (const line of (res.stdout || '').split(/\r?\n/)) {
      if (!line.includes('LISTENING')) continue;
      const parts = line.trim().split(/\s+/);
      if (parts.length < 5 || !parts[0].toUpperCase().startsWith('TCP')) continue;
      const localAddr = parts[1];
      const pid = Number(parts[4]);
      const colonIdx = localAddr.lastIndexOf(':');
      if (colonIdx === -1) continue;
      const port = Number(localAddr.slice(colonIdx + 1));
      if (portSet.has(port) && Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
        if (!pidMap.has(pid)) pidMap.set(pid, new Set());
        pidMap.get(pid).add(port);
      }
    }
  } else {
    for (const p of ports) {
      const res = spawnSync('lsof', ['-ti', `tcp:${p}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const tok of (res.stdout || '').split(/\s+/)) {
        const pid = Number(tok);
        if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) {
          if (!pidMap.has(pid)) pidMap.set(pid, new Set());
          pidMap.get(pid).add(p);
        }
      }
    }
  }
  return [...pidMap.entries()].map(([pid, portList]) => ({
    pid,
    ports: [...portList].sort((a, b) => a - b),
  }));
}

function killPidTree(pid) {
  if (!pid || pid === process.pid) return;
  try {
    if (IS_WIN) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        process.kill(pid, 'SIGTERM');
      }
    }
  } catch {
    // ignore already exited PID
  }
}

function isTcpReachable(host, port, timeoutMs = 600) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
    sock.connect(port, host);
  });
}

function isDockerContainerRunning(containerName) {
  const res = spawnSync(
    'docker',
    ['inspect', '--format', '{{.State.Status}}', containerName],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 3000 },
  );
  return res.status === 0 && (res.stdout || '').trim() === 'running';
}

function encodeRespCommand(parts) {
  let out = `*${parts.length}\r\n`;
  for (const part of parts) {
    const str = String(part);
    out += `$${Buffer.byteLength(str, 'utf8')}\r\n${str}\r\n`;
  }
  return out;
}

function flushRedisIfReachable(host, port, password) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let settled = false;
    let buffer = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(result);
    };

    sock.setTimeout(2500);
    sock.once('timeout', () => finish({ flushed: false, reason: 'timeout' }));
    sock.once('error', (err) => finish({ flushed: false, reason: err.message }));

    let stage = password ? 'auth' : 'flush';
    sock.once('connect', () => {
      if (password) {
        sock.write(encodeRespCommand(['AUTH', password]));
      } else {
        sock.write(encodeRespCommand(['FLUSHALL']));
      }
    });

    sock.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      if (!buffer.includes('\r\n')) return;
      const line = buffer.slice(0, buffer.indexOf('\r\n'));
      buffer = buffer.slice(buffer.indexOf('\r\n') + 2);
      if (stage === 'auth') {
        stage = 'flush';
        sock.write(encodeRespCommand(['FLUSHALL']));
      } else {
        if (line.startsWith('+OK')) {
          finish({ flushed: true, reason: 'FLUSHALL OK' });
        } else {
          finish({ flushed: false, reason: line || 'unexpected reply' });
        }
      }
    });

    sock.connect(port, host);
  });
}

async function flushMeilisearchIfReachable(hostUrl, masterKey) {
  const baseUrl = String(hostUrl || 'http://127.0.0.1:7700').replace(/\/+$/, '');
  const headers = masterKey ? { Authorization: `Bearer ${masterKey}` } : {};
  try {
    const health = await fetch(`${baseUrl}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!health.ok) return { reachable: false, clearedIndexes: 0 };

    const idxRes = await fetch(`${baseUrl}/indexes?limit=100`, {
      headers,
      signal: AbortSignal.timeout(2500),
    });
    if (!idxRes.ok) {
      return { reachable: true, clearedIndexes: 0, note: `HTTP ${idxRes.status}` };
    }
    const payload = await idxRes.json();
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.results)
        ? payload.results
        : [];
    let cleared = 0;
    for (const item of list) {
      const uid = typeof item?.uid === 'string' ? item.uid : null;
      if (!uid) continue;
      const delRes = await fetch(
        `${baseUrl}/indexes/${encodeURIComponent(uid)}/documents`,
        {
          method: 'DELETE',
          headers,
          signal: AbortSignal.timeout(2500),
        },
      );
      if (delRes.ok) cleared += 1;
    }
    return { reachable: true, clearedIndexes: cleared };
  } catch {
    return { reachable: false, clearedIndexes: 0 };
  }
}

// ============================================================================
// .env Parsing & Safe Secret Generation Helpers
// ============================================================================
function parseDotEnvFile(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
}

function generateStrongPassword(length = 20) {
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const digits = '23456789';
  // Shell & .env-safe symbols (no quotes, backslashes, #, $, spaces, or backticks)
  const symbols = '!@%^*_-+=:?';
  const all = upper + lower + digits + symbols;

  const pick = (alphabet) => alphabet[crypto.randomInt(0, alphabet.length)];
  const chars = [
    pick(upper),
    pick(upper),
    pick(lower),
    pick(lower),
    pick(digits),
    pick(digits),
    pick(symbols),
    pick(symbols),
  ];
  while (chars.length < length) {
    chars.push(pick(all));
  }
  // Fisher-Yates shuffle using crypto.randomInt
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

function upsertDotEnvKeys(rawContent, updates) {
  const eol = rawContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = rawContent.split(/\r?\n/);
  const remaining = new Map(Object.entries(updates));

  const nextLines = lines.map((line) => {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    if (match && remaining.has(match[1])) {
      const key = match[1];
      const val = remaining.get(key);
      remaining.delete(key);
      return `${key}=${val}`;
    }
    return line;
  });

  if (remaining.size > 0) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1].trim() !== '') {
      nextLines.push('');
    }
    nextLines.push('# Owner Super Admin Bootstrap (100% Real Data Mode)');
    for (const [key, val] of remaining.entries()) {
      nextLines.push(`${key}=${val}`);
    }
  }

  return `${nextLines.join(eol).replace(/(\r?\n)*$/, '')}${eol}`;
}

function resolvePythonBin() {
  const candidates = IS_WIN
    ? [
        path.join(ROOT_DIR, 'services', 'ai-tryon', '.venv', 'Scripts', 'python.exe'),
        'python',
      ]
    : [
        path.join(ROOT_DIR, 'services', 'ai-tryon', '.venv', 'bin', 'python'),
        'python3',
        'python',
      ];
  for (const candidate of candidates) {
    if (!candidate.includes(path.sep) || fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

// ============================================================================
// Step 5 Internal Runner (Executed via `tsx` so TS & workspace imports work)
// ============================================================================
const SYSTEM_CONFIG_TABLES = {
  payment_db: new Set(['einvoice_series']),
  notify_db: new Set(['automation_flows']),
};

const SQL_SERVICES = [
  {
    dbName: 'auth_db',
    envUrlKey: 'AUTH_DATABASE_URL',
    defaultUrl: 'postgresql://svc_auth:Atelier_Auth2026!@127.0.0.1:5432/auth_db?schema=public',
    schemaRelPath: 'services/auth-customer/src/db/schema.sql',
    needsOutbox: false,
    isAuth: true,
  },
  {
    dbName: 'catalog_db',
    envUrlKey: 'CATALOG_DATABASE_URL',
    defaultUrl: 'postgresql://svc_catalog:Atelier_Cat2026!@127.0.0.1:5432/catalog_db?schema=public',
    schemaRelPath: 'services/catalog-lookbook/src/db/schema.sql',
    needsOutbox: false,
  },
  {
    dbName: 'media_db',
    envUrlKey: 'MEDIA_DATABASE_URL',
    defaultUrl: 'postgresql://svc_media:Atelier_Media2026!@127.0.0.1:5432/media_db?schema=public',
    schemaRelPath: 'services/media-pipeline/src/db/schema.sql',
    needsOutbox: false,
  },
  {
    dbName: 'inventory_db',
    envUrlKey: 'INVENTORY_DATABASE_URL',
    defaultUrl: 'postgresql://svc_inventory:Atelier_Inv2026!@127.0.0.1:5432/inventory_db?schema=public',
    schemaRelPath: 'services/inventory/src/db/schema.sql',
    needsOutbox: false,
  },
  {
    dbName: 'cart_db',
    envUrlKey: 'CART_DATABASE_URL',
    defaultUrl: 'postgresql://svc_cart:Atelier_Cart2026!@127.0.0.1:5432/cart_db?schema=public',
    schemaRelPath: 'services/cart-outfit/src/db/schema.sql',
    needsOutbox: false,
  },
  {
    dbName: 'order_db',
    envUrlKey: 'ORDER_DATABASE_URL',
    defaultUrl: 'postgresql://svc_order:Atelier_Order2026!@127.0.0.1:5432/order_db?schema=public',
    schemaRelPath: 'services/order-rma/src/db/schema.sql',
    needsOutbox: true,
    extraSql: `
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS vat_invoice_requested BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_vat_info_jsonb JSONB NULL;
      ALTER TABLE orders ADD COLUMN IF NOT EXISTS vat_request_deadline_at TIMESTAMPTZ NULL;
    `,
  },
  {
    dbName: 'payment_db',
    envUrlKey: 'PAYMENT_DATABASE_URL',
    defaultUrl: 'postgresql://svc_payment:Atelier_Pay2026!@127.0.0.1:5432/payment_db?schema=public',
    schemaRelPath: 'services/payment-promo/src/db/schema.sql',
    needsOutbox: true,
  },
  {
    dbName: 'notify_db',
    envUrlKey: 'NOTIFY_DATABASE_URL',
    defaultUrl: 'postgresql://svc_notify:Atelier_Notify2026!@127.0.0.1:5432/notify_db?schema=public',
    schemaRelPath: 'services/notify-review/src/db/schema.sql',
    needsOutbox: true,
  },
];

async function importFirstExisting(relPaths) {
  let lastErr = null;
  for (const rel of relPaths) {
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      return await import(pathToFileURL(abs).href);
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Không thể nạp module từ [${relPaths.join(', ')}]${lastErr ? `: ${lastErr.message}` : ''}`,
  );
}

async function truncateAllPublicTables(client) {
  const res = await client.query(
    `SELECT tablename
     FROM pg_tables
     WHERE schemaname = 'public'
       AND tablename <> 'alembic_version'
     ORDER BY tablename`,
  );
  if (res.rows.length === 0) return 0;
  const quoted = res.rows
    .map((r) => `"${String(r.tablename).replace(/"/g, '""')}"`)
    .join(', ');
  await client.exec(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`);
  return res.rows.length;
}

async function inspectAllTableCounts(client) {
  const tablesRes = await client.query(
    `SELECT tablename
     FROM pg_tables
     WHERE schemaname = 'public'
     ORDER BY tablename`,
  );
  const counts = {};
  for (const row of tablesRes.rows) {
    const tbl = String(row.tablename);
    const safeIdent = `"${tbl.replace(/"/g, '""')}"`;
    const cntRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM ${safeIdent}`);
    counts[tbl] = Number(cntRes.rows[0]?.cnt ?? 0);
  }
  return counts;
}

function initAndAuditTryOnPythonDb(envVars) {
  const pyBin = resolvePythonBin();
  const pyDir = path.join(ROOT_DIR, 'services', 'ai-tryon');
  const pySnippet = [
    'import asyncio, json, os',
    'from sqlalchemy import text',
    'from app.config import get_settings',
    'from app.db.database import TryOnDatabase',
    'from app.db.models import Base',
    'async def run():',
    '    settings = get_settings()',
    '    db = TryOnDatabase(',
    '        database_url=settings.tryon_database_url,',
    '        sqlite_path=settings.tryon_sqlite_path,',
    '        infra_mode=settings.infra_mode,',
    '    )',
    '    mode = await db.initialize()',
    '    counts = {}',
    '    async with db.session() as sess:',
    '        if mode == "postgres":',
    '            for tbl in sorted(Base.metadata.tables.keys()):',
    '                await sess.execute(text(f\'TRUNCATE TABLE "{tbl}" CASCADE\'))',
    '            await sess.commit()',
    '        for tbl in sorted(Base.metadata.tables.keys()):',
    '            res = await sess.execute(text(f\'SELECT COUNT(*) FROM "{tbl}"\'))',
    '            counts[tbl] = int(res.scalar() or 0)',
    '    await db.close()',
    '    print(json.dumps({"dbMode": mode, "dialect": db.database_dialect, "tables": counts}))',
    'asyncio.run(run())',
  ].join('\n');

  const res = spawnSync(pyBin, ['-c', pySnippet], {
    cwd: pyDir,
    env: {
      ...envVars,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });

  if (res.status !== 0) {
    throw new Error(
      `Python TryOnDatabase.initialize() thất bại (exit=${res.status}): ${(res.stderr || res.stdout || '').trim()}`,
    );
  }

  const lines = (res.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const jsonLine = [...lines].reverse().find((l) => l.startsWith('{') && l.endsWith('}'));
  if (!jsonLine) {
    throw new Error(`Không đọc được JSON audit từ ai-tryon: ${res.stdout}`);
  }
  return JSON.parse(jsonLine);
}

async function runInternalDbInitAndAudit() {
  configureTempEnv(false);
  const dotEnv = parseDotEnvFile(ENV_PATH);
  const envVars = { ...process.env, ...dotEnv };
  for (const [k, v] of Object.entries(dotEnv)) {
    if (v !== undefined) process.env[k] = v;
  }

  const dbClientMod = await importFirstExisting([
    'packages/db-client/dist/index.js',
    'packages/db-client/src/index.ts',
  ]);
  const { createIsolatedPgClient, ensureOutboxAndProcessedEventsSchema } = dbClientMod;

  const authBootstrapMod = await importFirstExisting([
    'services/auth-customer/src/db/bootstrap.ts',
    'services/auth-customer/dist/db/bootstrap.js',
  ]);
  const bootstrapAuthSystem =
    authBootstrapMod.bootstrapAuthSystem || authBootstrapMod.default?.bootstrapAuthSystem;
  if (typeof bootstrapAuthSystem !== 'function') {
    throw new Error(
      'Không tìm thấy hàm `bootstrapAuthSystem` trong services/auth-customer/src/db/bootstrap.ts (Track 1 phải hoàn tất trước khi chạy clean-slate thực tế).',
    );
  }

  const ragStoreMod = await importFirstExisting([
    'packages/ai-harness/src/layer3-rag/pgvector-rag-store.ts',
    'packages/ai-harness/dist/index.js',
  ]);
  const PgVectorRagStore = ragStoreMod.PgVectorRagStore;
  if (typeof PgVectorRagStore !== 'function') {
    throw new Error('Không tìm thấy PgVectorRagStore trong @atelier/ai-harness.');
  }

  const auditRows = [];
  const failures = [];
  let detectedPgMode = 'pglite';

  // 1. Initialize & Audit 8 TypeScript DDD Service Databases
  for (const svc of SQL_SERVICES) {
    const databaseUrl = envVars[svc.envUrlKey] || svc.defaultUrl;
    const client = await createIsolatedPgClient({
      databaseUrl,
      dbName: svc.dbName,
      dataDirRoot: LOCAL_PGDATA_DIR,
    });
    detectedPgMode = client.mode;

    try {
      if (client.mode === 'postgres') {
        await truncateAllPublicTables(client);
      }

      const schemaPath = path.join(ROOT_DIR, svc.schemaRelPath);
      const schemaSql = fs.readFileSync(schemaPath, 'utf8');
      await client.exec(schemaSql);

      if (svc.extraSql) {
        await client.exec(svc.extraSql);
      }
      if (svc.needsOutbox) {
        await ensureOutboxAndProcessedEventsSchema(client);
      }

      if (svc.isAuth) {
        const expectedEmailForBoot = (
          envVars.ADMIN_BOOTSTRAP_EMAIL || DEFAULT_SUPER_ADMIN_EMAIL
        )
          .trim()
          .toLowerCase();
        await bootstrapAuthSystem(client, {
          email: expectedEmailForBoot,
          password: envVars.ADMIN_BOOTSTRAP_PASSWORD,
        });
      }

      const tableCounts = await inspectAllTableCounts(client);
      const totalTables = Object.keys(tableCounts).length;
      const systemConfigSet = SYSTEM_CONFIG_TABLES[svc.dbName] ?? new Set();
      const systemConfigEntries = Object.entries(tableCounts).filter(
        ([tbl, cnt]) => systemConfigSet.has(tbl) && cnt > 0,
      );
      const nonZeroTables = Object.entries(tableCounts).filter(
        ([tbl, cnt]) =>
          tbl !== 'alembic_version' && !systemConfigSet.has(tbl) && cnt > 0,
      );

      if (svc.isAuth) {
        const expectedEmail = (
          envVars.ADMIN_BOOTSTRAP_EMAIL || DEFAULT_SUPER_ADMIN_EMAIL
        )
          .trim()
          .toLowerCase();
        const userRows = await client.query(
          `SELECT u.id, u.email, u.phone, u.loyalty_tier, u.supplier_id,
                  COALESCE(lw.available_points, 0)::int AS available_points,
                  COALESCE(lw.lifetime_spend_vnd, 0)::bigint AS lifetime_spend_vnd,
                  ARRAY_REMOVE(ARRAY_AGG(r.code), NULL) AS roles
           FROM users u
           LEFT JOIN user_roles ur ON ur.user_id = u.id
           LEFT JOIN roles r ON r.id = ur.role_id
           LEFT JOIN loyalty_wallets lw ON lw.user_id = u.id
           GROUP BY u.id, u.email, u.phone, u.loyalty_tier, u.supplier_id, lw.available_points, lw.lifetime_spend_vnd`,
        );

        const usersCount = tableCounts.users ?? 0;
        const rolesCount = tableCounts.roles ?? 0;
        const permsCount = tableCounts.permissions ?? 0;
        const demoCountRes = await client.query(
          `SELECT COUNT(*)::int AS cnt
           FROM users
           WHERE lower(email) <> $1`,
          [expectedEmail],
        );
        const demoUsersCount = Number(demoCountRes.rows[0]?.cnt ?? 0);
        const adminRow = userRows.rows[0];
        const adminRoles = Array.isArray(adminRow?.roles) ? adminRow.roles : [];
        const hasSuperAdminRole = adminRoles.includes('SUPER_ADMIN');
        const availPts = Number(adminRow?.available_points ?? -1);
        const lifetimeSpend = Number(adminRow?.lifetime_spend_vnd ?? -1);

        let status = 'PASS';
        const notes = [];
        if (usersCount !== 1) {
          status = 'FAIL';
          failures.push(`auth_db.users=${usersCount} (expected 1)`);
        }
        if (rolesCount !== 6) {
          status = 'FAIL';
          failures.push(`auth_db.roles=${rolesCount} (expected 6)`);
        }
        if (permsCount <= 0) {
          status = 'FAIL';
          failures.push(`auth_db.permissions=${permsCount} (expected > 0)`);
        }
        if (demoUsersCount !== 0) {
          status = 'FAIL';
          failures.push(`auth_db has ${demoUsersCount} demo/partner users (expected 0)`);
        }
        if (!adminRow || String(adminRow.email).toLowerCase() !== expectedEmail || !hasSuperAdminRole) {
          status = 'FAIL';
          failures.push(
            `auth_db SUPER_ADMIN mismatch (found email=${adminRow?.email ?? 'none'}, roles=${adminRoles.join(',')})`,
          );
        }
        if (availPts !== 0 || lifetimeSpend !== 0) {
          status = 'FAIL';
          failures.push(
            `auth_db SUPER_ADMIN loyalty not zeroed (points=${availPts}, lifetime_spend_vnd=${lifetimeSpend})`,
          );
        }
        notes.push(
          `users=${usersCount} (${adminRow?.email ?? 'none'} · SUPER_ADMIN · pts=${availPts} · spend=${lifetimeSpend}₫)`,
        );
        notes.push(`roles=${rolesCount}, perms=${permsCount}, demoUsers=${demoUsersCount}`);

        auditRows.push({
          dbName: svc.dbName,
          mode: client.mode,
          tables: totalTables,
          businessRows: demoUsersCount,
          status,
          detail: notes.join(' | '),
        });
      } else {
        const totalRows = nonZeroTables.reduce((acc, [, c]) => acc + c, 0);
        const status = totalRows === 0 ? 'PASS' : 'FAIL';
        if (totalRows > 0) {
          failures.push(
            `${svc.dbName} has non-zero business rows: ${nonZeroTables.map(([t, c]) => `${t}=${c}`).join(', ')}`,
          );
        }
        const businessTablesCount = Object.keys(tableCounts).filter(
          (tbl) => tbl !== 'alembic_version' && !systemConfigSet.has(tbl),
        ).length;
        const sysConfigLabel =
          systemConfigEntries.length > 0
            ? ` | SYSTEM_CONFIG: ${systemConfigEntries.map(([t, c]) => `${t}=${c}`).join(', ')}`
            : '';
        auditRows.push({
          dbName: svc.dbName,
          mode: client.mode,
          tables: totalTables,
          businessRows: totalRows,
          status,
          detail:
            totalRows === 0
              ? `0 dòng nghiệp vụ trên ${businessTablesCount} bảng${sysConfigLabel}`
              : nonZeroTables.map(([t, c]) => `${t}=${c}`).join(', '),
        });
      }
    } finally {
      await client.close();
    }
  }

  // 2. Initialize & Audit rag_vector_db (+ rag_vector_db_copilot in PGlite mode)
  const ragDatabaseUrl =
    envVars.RAG_VECTOR_DATABASE_URL ||
    'postgresql://svc_rag:Atelier_Rag2026!@127.0.0.1:5432/rag_vector_db?schema=public';
  const chatbotSchemaPath = path.join(ROOT_DIR, 'apps', 'mcp-copilot', 'src', 'db', 'schema.sql');
  const chatbotSchemaSql = fs.existsSync(chatbotSchemaPath)
    ? fs.readFileSync(chatbotSchemaPath, 'utf8')
    : '';

  const ragTargets = [
    { dbName: 'rag_vector_db', forcePglite: false },
    ...(detectedPgMode === 'pglite'
      ? [{ dbName: 'rag_vector_db_copilot', forcePglite: true }]
      : []),
  ];

  for (const target of ragTargets) {
    const ragStore = new PgVectorRagStore({
      databaseUrl: ragDatabaseUrl,
      dbName: target.dbName,
      dataDirRoot: LOCAL_PGDATA_DIR,
      forcePglite: target.forcePglite,
      autoSeed: false,
    });
    try {
      const ragClient = await ragStore.ensureInitialized();
      if (ragClient.mode === 'postgres') {
        await truncateAllPublicTables(ragClient);
      }
      if (chatbotSchemaSql) {
        await ragClient.exec(chatbotSchemaSql);
      }
      // Guarantee 0 seeded RAG documents even if an older build ran auto-seed
      const tableCounts = await inspectAllTableCounts(ragClient);
      const totalTables = Object.keys(tableCounts).length;
      const nonZeroTables = Object.entries(tableCounts).filter(
        ([tbl, cnt]) => tbl !== 'alembic_version' && cnt > 0,
      );
      const totalRows = nonZeroTables.reduce((acc, [, c]) => acc + c, 0);
      const status = totalRows === 0 ? 'PASS' : 'FAIL';
      if (totalRows > 0) {
        failures.push(
          `${target.dbName} has non-zero rows: ${nonZeroTables.map(([t, c]) => `${t}=${c}`).join(', ')}`,
        );
      }
      auditRows.push({
        dbName: target.dbName,
        mode: ragClient.mode,
        tables: totalTables,
        businessRows: totalRows,
        status,
        detail:
          totalRows === 0
            ? `0 tài liệu RAG & 0 phiên chat trên ${totalTables} bảng`
            : nonZeroTables.map(([t, c]) => `${t}=${c}`).join(', '),
      });
    } finally {
      if (typeof ragStore.close === 'function') {
        await ragStore.close();
      }
    }
  }

  // 3. Initialize & Audit Python tryon_db
  const tryonAudit = initAndAuditTryOnPythonDb(envVars);
  const tryonEntries = Object.entries(tryonAudit.tables || {});
  const tryonNonZero = tryonEntries.filter(
    ([tbl, cnt]) => tbl !== 'alembic_version' && Number(cnt) > 0,
  );
  const tryonTotalRows = tryonNonZero.reduce((acc, [, c]) => acc + Number(c), 0);
  if (tryonTotalRows > 0) {
    failures.push(
      `tryon_db has non-zero rows: ${tryonNonZero.map(([t, c]) => `${t}=${c}`).join(', ')}`,
    );
  }
  auditRows.push({
    dbName: 'tryon_db',
    mode: tryonAudit.dbMode || tryonAudit.dialect || 'unknown',
    tables: tryonEntries.length,
    businessRows: tryonTotalRows,
    status: tryonTotalRows === 0 ? 'PASS' : 'FAIL',
    detail:
      tryonTotalRows === 0
        ? `0 dòng dữ liệu mẫu trên ${tryonEntries.length} bảng (${tryonAudit.dialect})`
        : tryonNonZero.map(([t, c]) => `${t}=${c}`).join(', '),
  });

  // Print clean audit table
  console.log('');
  console.log(
    `${ANSI.bold}  ${'DATABASE'.padEnd(23)} | ${'MODE'.padEnd(20)} | ${'TABLES'.padEnd(6)} | ${'STATUS'.padEnd(6)} | CHI TIẾT${ANSI.reset}`,
  );
  console.log(`  ${'-'.repeat(23)}-+-${'-'.repeat(20)}-+-${'-'.repeat(6)}-+-${'-'.repeat(6)}-+-${'-'.repeat(42)}`);
  for (const row of auditRows) {
    const statusColored =
      row.status === 'PASS'
        ? `${ANSI.green}PASS  ${ANSI.reset}`
        : `${ANSI.red}FAIL  ${ANSI.reset}`;
    console.log(
      `  ${row.dbName.padEnd(23)} | ${String(row.mode).padEnd(20)} | ${String(row.tables).padStart(6)} | ${statusColored} | ${row.detail}`,
    );
  }
  console.log('');

  if (failures.length > 0) {
    logErr(`Kiểm toán Clean-Slate phát hiện ${failures.length} lỗi:`);
    for (const f of failures) {
      logErr(`  - ${f}`);
    }
    process.exit(1);
  }
}

function invokeStep5ViaTsx(envVars) {
  return new Promise((resolve) => {
    const tsxCli = path.join(ROOT_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const args = fs.existsSync(tsxCli)
      ? [tsxCli, __filename, '--internal-db-init']
      : [__filename, '--internal-db-init'];

    const child = spawn(process.execPath, args, {
      cwd: ROOT_DIR,
      env: {
        ...process.env,
        ...envVars,
        TEMP: PROJECT_TMP_DIR,
        TMP: PROJECT_TMP_DIR,
        TMPDIR: PROJECT_TMP_DIR,
      },
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', (err) => resolve({ ok: false, code: -1, error: err.message }));
    child.on('close', (code) => resolve({ ok: code === 0, code: code ?? -1 }));
  });
}

// ============================================================================
// Main Orchestrator (Steps 1 -> 5)
// ============================================================================
async function main() {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.internalDbInit) {
    await runInternalDbInitAndAudit();
    return;
  }

  if (flags.help) {
    printHelp();
    process.exit(0);
  }

  configureTempEnv(flags.dryRun);
  const aiModelsBefore = snapshotAiModelsGuard();

  console.log(
    `\n${ANSI.bold}${ANSI.brightYellow}================================================================================${ANSI.reset}`,
  );
  console.log(
    `${ANSI.bold}${ANSI.brightYellow}  TRYVIBE v9.0 — CLEAN-SLATE RESET ${flags.dryRun ? '(DRY-RUN · KHÔNG THAY ĐỔI DỮ LIỆU)' : '(100% DỮ LIỆU THẬT)'}${ANSI.reset}`,
  );
  console.log(
    `${ANSI.bold}${ANSI.brightYellow}================================================================================${ANSI.reset}`,
  );
  logInfo(`Workspace        : ${ROOT_DIR}`);
  logInfo(`Temp/Tmp (D:)    : ${PROJECT_TMP_DIR}`);
  logInfo(
    `AI Models Guard  : ${AI_MODELS_DIR} (${aiModelsBefore.exists ? `${aiModelsBefore.topLevelEntries.length} mục được bảo vệ tuyệt đối` : 'chưa tạo'})`,
  );

  // --------------------------------------------------------------------------
  // BƯỚC 1: Giải phóng tiến trình giữ cổng 3000..4010
  // --------------------------------------------------------------------------
  logStep(1, 'Kiểm tra & giải phóng tiến trình đang giữ cổng ứng dụng (3000..4010)');
  const listening = findPidsListeningOnPorts(MANAGED_APP_PORTS);
  if (listening.length === 0) {
    logOk('Không có tiến trình nào đang chiếm cổng 3000..4010 (an toàn cho PGlite/SQLite).');
  } else if (flags.dryRun) {
    logWarn(
      `[DRY-RUN] Phát hiện ${listening.length} PID đang giữ cổng ứng dụng (sẽ dừng khi chạy thật):`,
    );
    for (const item of listening) {
      logInfo(`  PID ${item.pid} -> cổng ${item.ports.join(', ')}`);
    }
  } else {
    for (const item of listening) {
      logInfo(`Đang dừng PID ${item.pid} (cổng ${item.ports.join(', ')})...`);
      killPidTree(item.pid);
    }
    await new Promise((r) => setTimeout(r, 600));
    logOk(`Đã giải phóng ${listening.length} tiến trình trên các cổng 3000..4010.`);
  }

  // --------------------------------------------------------------------------
  // BƯỚC 2: Sao lưu an toàn dữ liệu hiện hữu vào .project-data/backups/
  // --------------------------------------------------------------------------
  logStep(2, 'Sao lưu an toàn .local-pgdata/, .local-minio/ & .secrets/.seeded-v3');
  const backupTargets = [
    { label: '.local-pgdata', src: LOCAL_PGDATA_DIR, relDest: '.local-pgdata' },
    { label: '.local-minio', src: LOCAL_MINIO_DIR, relDest: '.local-minio' },
    { label: '.secrets/.seeded-v3', src: LEGACY_SEED_MARKER, relDest: path.join('.secrets', '.seeded-v3') },
  ];
  const existingBackupTargets = backupTargets.filter((t) => fs.existsSync(t.src));
  const backupStamp = formatBackupTimestamp();
  const backupDir = path.join(BACKUPS_ROOT_DIR, `pre-clean-slate-${backupStamp}`);
  assertNotAiModelsPath(backupDir);

  if (flags.noBackup) {
    logWarn('Đã truyền cờ --no-backup -> bỏ qua sao lưu theo yêu cầu.');
  } else if (existingBackupTargets.length === 0) {
    logInfo('Không tìm thấy dữ liệu cục bộ cũ cần sao lưu (.local-pgdata / .local-minio chưa tồn tại).');
  } else if (flags.dryRun) {
    logInfo(`[DRY-RUN] Sẽ sao lưu ${existingBackupTargets.length} mục vào: ${backupDir}`);
    for (const item of existingBackupTargets) {
      const stats = countFilesRecursive(item.src);
      logInfo(
        `  • ${item.label}: ${stats.files} tệp (${formatBytes(stats.bytes)}) -> ${path.join(backupDir, item.relDest)}`,
      );
    }
  } else {
    fs.mkdirSync(backupDir, { recursive: true });
    const manifestEntries = [];
    for (const item of existingBackupTargets) {
      const dest = path.join(backupDir, item.relDest);
      assertNotAiModelsPath(item.src);
      assertNotAiModelsPath(dest);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const stats = countFilesRecursive(item.src);
      fs.cpSync(item.src, dest, { recursive: true, force: true });
      manifestEntries.push({
        label: item.label,
        source: item.src,
        destination: dest,
        files: stats.files,
        bytes: stats.bytes,
      });
      logOk(`Đã sao lưu ${item.label} (${stats.files} tệp · ${formatBytes(stats.bytes)}).`);
    }
    fs.writeFileSync(
      path.join(backupDir, 'manifest.json'),
      `${JSON.stringify({ createdAt: new Date().toISOString(), items: manifestEntries }, null, 2)}\n`,
      'utf8',
    );
    logOk(`Hoàn tất sao lưu tại: ${backupDir}`);
  }

  // --------------------------------------------------------------------------
  // BƯỚC 3: Làm sạch .local-pgdata/, .secrets/.seeded-v3, .local-minio/ & hạ tầng chạy nền
  // --------------------------------------------------------------------------
  logStep(3, 'Xóa dữ liệu demo cục bộ (.local-pgdata, .local-minio, .secrets/.seeded-v3) & kiểm tra hạ tầng');
  const existingEnv = parseDotEnvFile(ENV_PATH);
  const exampleEnv = parseDotEnvFile(ENV_EXAMPLE_PATH);
  const mergedPreviewEnv = { ...exampleEnv, ...existingEnv };

  const minioBuckets = [
    ...new Set([
      mergedPreviewEnv.MINIO_BUCKET_PUBLIC || 'atelier-public',
      mergedPreviewEnv.MINIO_BUCKET_GARMENTS || 'atelier-garments',
      mergedPreviewEnv.MINIO_BUCKET_PRIVATE_TRYON || 'atelier-private-tryon',
      mergedPreviewEnv.MINIO_BUCKET_DOCUMENTS || 'atelier-documents',
    ]),
  ];

  const pgHost = mergedPreviewEnv.POSTGRES_HOST || '127.0.0.1';
  const pgPort = Number(mergedPreviewEnv.POSTGRES_PORT || '5432') || 5432;
  const redisHost = mergedPreviewEnv.REDIS_HOST || '127.0.0.1';
  const redisPort = Number(mergedPreviewEnv.REDIS_PORT || '6379') || 6379;
  const meiliHost = mergedPreviewEnv.MEILISEARCH_HOST || 'http://127.0.0.1:7700';

  const [pgUp, redisUp] = await Promise.all([
    isTcpReachable(pgHost, pgPort, 500),
    isTcpReachable(redisHost, redisPort, 500),
  ]);
  const dockerPostgresRunning = isDockerContainerRunning('atelier-postgres');
  const dockerMinioRunning = isDockerContainerRunning('atelier-minio');

  if (flags.dryRun) {
    logInfo(`[DRY-RUN] Sẽ xóa: ${LOCAL_PGDATA_DIR} (${fs.existsSync(LOCAL_PGDATA_DIR) ? 'đang tồn tại' : 'không tồn tại'})`);
    logInfo(`[DRY-RUN] Sẽ xóa: ${LEGACY_SEED_MARKER} (${fs.existsSync(LEGACY_SEED_MARKER) ? 'đang tồn tại' : 'không tồn tại'})`);
    logInfo(`[DRY-RUN] Sẽ xóa toàn bộ object trong ${LOCAL_MINIO_DIR} và tạo lại bucket rỗng: ${minioBuckets.join(', ')}`);
    logInfo(
      `[DRY-RUN] Hạ tầng phát hiện: PostgreSQL ${pgHost}:${pgPort}=${pgUp ? 'ONLINE (sẽ TRUNCATE 10 DB trong Bước 5)' : 'OFFLINE (dùng PGlite sạch)'} | Docker atelier-postgres=${dockerPostgresRunning ? 'RUNNING' : 'STOPPED'} | Redis :${redisPort}=${redisUp ? 'ONLINE (sẽ FLUSHALL)' : 'OFFLINE'} | Docker atelier-minio=${dockerMinioRunning ? 'RUNNING' : 'STOPPED'}`,
    );
  } else {
    assertNotAiModelsPath(LOCAL_PGDATA_DIR);
    assertNotAiModelsPath(LOCAL_MINIO_DIR);

    if (fs.existsSync(LOCAL_PGDATA_DIR)) {
      fs.rmSync(LOCAL_PGDATA_DIR, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 200,
      });
      logOk('Đã xóa sạch thư mục .local-pgdata/');
    } else {
      logInfo('Thư mục .local-pgdata/ chưa tồn tại — bỏ qua.');
    }

    if (fs.existsSync(LEGACY_SEED_MARKER)) {
      fs.rmSync(LEGACY_SEED_MARKER, { force: true });
      logOk('Đã xóa tệp đánh dấu demo cũ .secrets/.seeded-v3');
    }

    if (fs.existsSync(LOCAL_MINIO_DIR)) {
      fs.rmSync(LOCAL_MINIO_DIR, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 200,
      });
    }
    for (const bucket of minioBuckets) {
      fs.mkdirSync(path.join(LOCAL_MINIO_DIR, bucket), { recursive: true });
    }
    logOk(`Đã làm sạch .local-minio/ và tái tạo ${minioBuckets.length} bucket rỗng (${minioBuckets.join(', ')}).`);

    if (pgUp) {
      logInfo(
        `Phát hiện PostgreSQL đang chạy tại ${pgHost}:${pgPort} (${dockerPostgresRunning ? 'Docker atelier-postgres' : 'External Postgres'}) — Bước 5 sẽ TRUNCATE sạch mọi bảng nghiệp vụ trên từng DB cô lập.`,
      );
    }

    if (redisUp) {
      const redisRes = await flushRedisIfReachable(
        redisHost,
        redisPort,
        mergedPreviewEnv.REDIS_PASSWORD || '',
      );
      if (redisRes.flushed) {
        logOk(`Redis (${redisHost}:${redisPort}) -> FLUSHALL thành công.`);
      } else {
        logWarn(`Redis (${redisHost}:${redisPort}) đang chạy nhưng không thể FLUSHALL (${redisRes.reason}).`);
      }
    } else {
      logInfo(`Redis (${redisHost}:${redisPort}) đang tắt — không có cache demo tồn đọng.`);
    }

    const meiliRes = await flushMeilisearchIfReachable(
      meiliHost,
      mergedPreviewEnv.MEILISEARCH_MASTER_KEY || '',
    );
    if (meiliRes.reachable) {
      logOk(`Meilisearch (${meiliHost}) -> đã xóa toàn bộ tài liệu trong ${meiliRes.clearedIndexes} index.`);
    } else {
      logInfo(`Meilisearch (${meiliHost}) đang tắt — bỏ qua.`);
    }

    if (dockerMinioRunning) {
      logWarn(
        'Phát hiện container Docker `atelier-minio` đang chạy — nếu bạn đang dùng Docker MinIO có object demo cũ, chạy `./run --reset` (docker compose down -v) để làm sạch volume Docker MinIO.',
      );
    }
  }

  // --------------------------------------------------------------------------
  // BƯỚC 4: Kiểm tra tệp .env & cấu hình SUPER_ADMIN bootstrap an toàn
  // --------------------------------------------------------------------------
  logStep(4, 'Kiểm tra tệp .env & mật khẩu khởi tạo SUPER_ADMIN (không in mật khẩu ra màn hình)');

  const envExists = fs.existsSync(ENV_PATH);
  const currentEmail = (existingEnv.ADMIN_BOOTSTRAP_EMAIL || '').trim();
  const currentPassword = (existingEnv.ADMIN_BOOTSTRAP_PASSWORD || '').trim();
  const needsEmail = !currentEmail;
  const needsPassword = !currentPassword || currentPassword === LEGACY_DEMO_PASSWORD;

  let activeEnvVars = { ...mergedPreviewEnv };

  if (flags.dryRun) {
    if (!envExists) {
      logInfo('[DRY-RUN] Chưa có .env -> sẽ sao chép từ .env.example.');
    } else {
      logOk('[DRY-RUN] Đã tìm thấy tệp .env hiện hữu.');
    }
    logInfo(
      `[DRY-RUN] ADMIN_BOOTSTRAP_EMAIL: ${needsEmail ? `chưa đặt -> sẽ ghi mặc định "${DEFAULT_SUPER_ADMIN_EMAIL}"` : `giữ nguyên "${currentEmail}"`}`,
    );
    logInfo(
      `[DRY-RUN] ADMIN_BOOTSTRAP_PASSWORD: ${needsPassword ? 'chưa cấu hình mật khẩu riêng -> sẽ sinh mật khẩu mạnh 20 ký tự và lưu vào .env (không in ra stdout)' : 'đã cấu hình mật khẩu riêng trong .env -> giữ nguyên (không thay đổi)'}`,
    );
  } else {
    if (!envExists) {
      if (!fs.existsSync(ENV_EXAMPLE_PATH)) {
        throw new Error('Không tìm thấy cả .env lẫn .env.example tại thư mục gốc dự án.');
      }
      fs.copyFileSync(ENV_EXAMPLE_PATH, ENV_PATH);
      logOk('Đã tạo tệp .env mới từ .env.example.');
    }

    const rawEnvContent = fs.readFileSync(ENV_PATH, 'utf8');
    const updates = {};
    if (needsEmail) {
      updates.ADMIN_BOOTSTRAP_EMAIL = DEFAULT_SUPER_ADMIN_EMAIL;
    }
    if (needsPassword) {
      updates.ADMIN_BOOTSTRAP_PASSWORD = generateStrongPassword(20);
    }

    if (Object.keys(updates).length > 0) {
      const updatedContent = upsertDotEnvKeys(rawEnvContent, updates);
      fs.writeFileSync(ENV_PATH, updatedContent, 'utf8');
      if (updates.ADMIN_BOOTSTRAP_EMAIL) {
        logOk(`Đã ghi ADMIN_BOOTSTRAP_EMAIL=${updates.ADMIN_BOOTSTRAP_EMAIL} vào tệp .env.`);
      }
      if (updates.ADMIN_BOOTSTRAP_PASSWORD) {
        logOk(
          'Đã sinh mật khẩu mạnh ngẫu nhiên (20 ký tự) và lưu trực tiếp vào tệp .env tại khóa ADMIN_BOOTSTRAP_PASSWORD (mật khẩu không được in ra terminal để bảo mật).',
        );
      }
    } else {
      logOk(
        `Giữ nguyên ADMIN_BOOTSTRAP_EMAIL=${currentEmail} và mật khẩu ADMIN_BOOTSTRAP_PASSWORD đã cấu hình sẵn trong .env.`,
      );
    }

    activeEnvVars = { ...exampleEnv, ...parseDotEnvFile(ENV_PATH) };
  }

  // --------------------------------------------------------------------------
  // BƯỚC 5: Khởi tạo sạch 10 DB cô lập + rag_vector_db & Kiểm toán số dòng
  // --------------------------------------------------------------------------
  logStep(5, 'Khởi tạo sạch 10 DB cô lập + rag_vector_db (RBAC + 1 SUPER_ADMIN) & Kiểm toán số dòng');

  if (flags.dryRun) {
    const dbList = [
      ...SQL_SERVICES.map((s) => s.dbName),
      'rag_vector_db',
      ...(pgUp ? [] : ['rag_vector_db_copilot']),
      'tryon_db',
    ];
    logInfo(`[DRY-RUN] Sẽ khởi tạo DDL & kiểm toán ${dbList.length} DB: ${dbList.join(', ')}`);
    logInfo(
      `[DRY-RUN] auth_db sẽ gọi bootstrapAuthSystem() -> xác minh users=1 (SUPER_ADMIN · ${currentEmail || DEFAULT_SUPER_ADMIN_EMAIL} · 0 điểm · 0₫ chi tiêu), roles=6, permissions>0, demoUsers=0.`,
    );
    logInfo(
      '[DRY-RUN] Các DB còn lại (catalog_db, media_db, inventory_db, cart_db, order_db, payment_db, notify_db, rag_vector_db, tryon_db) sẽ được xác minh = 0 dòng nghiệp vụ trên toàn bộ bảng (miễn trừ duy nhất bảng SYSTEM_CONFIG: payment_db.einvoice_series, notify_db.automation_flows).',
    );
    const minioPublicStats = countFilesRecursive(
      path.join(LOCAL_MINIO_DIR, mergedPreviewEnv.MINIO_BUCKET_PUBLIC || 'atelier-public'),
    );
    logInfo(
      `[DRY-RUN] MinIO cục bộ (atelier-public) hiện có ${minioPublicStats.files} tệp -> sẽ được làm sạch về 0 tệp.`,
    );
    logOk(
      `[DRY-RUN] Bảo vệ AI Models: ${AI_MODELS_DIR} (${aiModelsBefore.exists ? `${aiModelsBefore.topLevelEntries.length} thư mục/mô hình` : 'chưa có'}) — KHÔNG BAO GIỜ BỊ ĐỤNG CHẠM.`,
    );
    console.log(
      `\n${ANSI.bold}${ANSI.brightGreen}[DRY-RUN COMPLETE]${ANSI.reset} Không có tệp, tiến trình hay cơ sở dữ liệu nào bị thay đổi.\n`,
    );
    return;
  }

  const initRes = await invokeStep5ViaTsx(activeEnvVars);
  if (!initRes.ok) {
    throw new Error(`Bước 5 khởi tạo & kiểm toán DB thất bại (exit=${initRes.code}).`);
  }

  // Final filesystem audits: MinIO atelier-public == 0 files & .project-data/ai-models untouched!
  const publicBucketName = activeEnvVars.MINIO_BUCKET_PUBLIC || 'atelier-public';
  const publicBucketStats = countFilesRecursive(path.join(LOCAL_MINIO_DIR, publicBucketName));
  if (publicBucketStats.files !== 0) {
    throw new Error(
      `Kiểm toán MinIO thất bại: .local-minio/${publicBucketName} vẫn còn ${publicBucketStats.files} tệp!`,
    );
  }
  logOk(`Kiểm toán MinIO (.local-minio/${publicBucketName}): 0 tệp (100% sạch).`);

  const aiModelsAfter = snapshotAiModelsGuard();
  const aiModelsIntact =
    aiModelsBefore.exists === aiModelsAfter.exists &&
    aiModelsBefore.topLevelEntries.length === aiModelsAfter.topLevelEntries.length &&
    aiModelsBefore.topLevelEntries.every((name, i) => name === aiModelsAfter.topLevelEntries[i]);
  if (!aiModelsIntact) {
    throw new Error('CẢNH BÁO: Trạng thái .project-data/ai-models thay đổi bất thường!');
  }
  logOk(
    `Kiểm toán AI Models (${AI_MODELS_DIR}): NGUYÊN VẸN 100% (${aiModelsAfter.topLevelEntries.length} mục không bị đụng chạm).`,
  );

  console.log(
    `\n${ANSI.bold}${ANSI.brightGreen}================================================================================${ANSI.reset}`,
  );
  console.log(
    `${ANSI.bold}${ANSI.brightGreen}  [CLEAN-SLATE PASS] HỆ THỐNG ĐÃ SẠCH 100% DỮ LIỆU DEMO — SẴN SÀNG VẬN HÀNH THẬT${ANSI.reset}`,
  );
  console.log(
    `${ANSI.bold}${ANSI.brightGreen}================================================================================${ANSI.reset}`,
  );
  console.log(
    `  • Tài khoản SUPER_ADMIN : ${activeEnvVars.ADMIN_BOOTSTRAP_EMAIL || DEFAULT_SUPER_ADMIN_EMAIL}`,
  );
  console.log(
    '  • Mật khẩu đăng nhập    : Đọc tại khóa ADMIN_BOOTSTRAP_PASSWORD trong tệp .env',
  );
  if (!flags.noBackup && existingBackupTargets.length > 0) {
    console.log(`  • Bản sao lưu an toàn   : ${backupDir}`);
  }
  console.log(
    '  • Bước tiếp theo        : Chạy `./run` và đăng nhập Admin Portal (:3001) để nhập dữ liệu thật.\n',
  );
}

main().catch((err) => {
  logErr(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
