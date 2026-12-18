#!/usr/bin/env node
/**
 * ============================================================================
 * TryVibe · fashion-atelier-ai-platform (v9.0)
 * Selective Demo Catalog Restore — 100% Zero-Cashflow (0₫)
 * ============================================================================
 * Command: `pnpm db:restore-catalog-demo`
 *          (`node scripts/restore-catalog-demo.mjs [flags]`)
 *
 * Flags:
 *   --dry-run             Preview every step, verified backup paths & counts
 *                         WITHOUT modifying any files, processes, or databases.
 *   --backup-dir <path>   Optional explicit backup directory containing both
 *                         `.local-pgdata/` and `.local-minio/`. Defaults to the
 *                         newest `pre-clean-slate-*` under `.project-data/backups/`.
 *   --help, -h            Print usage instructions.
 *
 * Hard Safety Guarantees:
 *   - NEVER modifies `.project-data/backups/` (read-only backup source).
 *   - NEVER modifies `.project-data/ai-models/` (CatVTON, SegFormer, LoRA, Ollama).
 *   - NEVER modifies `.env` or `.env.example`, and NEVER prints raw passwords/tokens.
 *   - NEVER overwrites `.local-pgdata/auth_db`, `order_db`, `notify_db`, `cart_db`,
 *     or `tryon_db` (`tryon_db.sqlite`) from backup.
 *   - NEVER restores `atelier-documents` or `atelier-private-tryon` from backup.
 *   - Scrubs 100% of cashflow / order / payment / receipt / e-invoice / PO / GRN /
 *     AP / cost lot / KOL / chat / review rows to strictly `0` and verifies all
 *     11 databases + MinIO buckets + SePay MB Bank (configured in `.env`) in Step 5.
 */

import { spawn, spawnSync } from 'node:child_process';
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
const ENV_PATH = path.join(ROOT_DIR, '.env');
const ENV_EXAMPLE_PATH = path.join(ROOT_DIR, '.env.example');

const DEFAULT_SUPER_ADMIN_EMAIL = 'lebao01121@gmail.com';
const DEFAULT_SEPAY_ACCOUNT_NO = '0000000000';
const DEFAULT_SEPAY_ACCOUNT_NAME = 'TRYVIBE ATELIER';

function resolveSePayFromEnv(envVars = {}) {
  const accountNo =
    String(
      envVars.SEPAY_ACCOUNT_NO ||
        envVars.VIETQR_ACCOUNT_NO ||
        process.env.SEPAY_ACCOUNT_NO ||
        process.env.VIETQR_ACCOUNT_NO ||
        DEFAULT_SEPAY_ACCOUNT_NO,
    ).trim() || DEFAULT_SEPAY_ACCOUNT_NO;
  const accountName =
    String(
      envVars.SEPAY_ACCOUNT_NAME ||
        envVars.VIETQR_ACCOUNT_NAME ||
        process.env.SEPAY_ACCOUNT_NAME ||
        process.env.VIETQR_ACCOUNT_NAME ||
        DEFAULT_SEPAY_ACCOUNT_NAME,
    ).trim() || DEFAULT_SEPAY_ACCOUNT_NAME;
  const bankAccountLabel =
    String(envVars.EINVOICE_SELLER_BANK_ACCOUNT || process.env.EINVOICE_SELLER_BANK_ACCOUNT || '').trim() ||
    `${accountNo} (${accountName}) - Ngân hàng TMCP Quân đội (MB Bank)`;
  return { accountNo, accountName, bankAccountLabel };
}

const MANAGED_APP_PORTS = [
  3000, 3001, 4000, 4001, 4002, 4003, 4004, 4005, 4006, 4007, 4008, 4009, 4010,
];

const RESTORE_DB_NAMES = [
  'catalog_db',
  'media_db',
  'inventory_db',
  'payment_db',
  'rag_vector_db',
  'rag_vector_db_copilot',
];

const REQUIRED_BACKUP_DB_NAMES = [
  'catalog_db',
  'media_db',
  'inventory_db',
  'payment_db',
  'rag_vector_db',
];

const FORBIDDEN_OVERWRITE_DB_NAMES = new Set([
  'auth_db',
  'order_db',
  'notify_db',
  'cart_db',
  'tryon_db',
]);

const CATALOG_KEPT_TABLES = new Set([
  'categories',
  'size_charts',
  'brands',
  'copyrights',
  'brand_product_lines',
  'products',
  'product_variants',
  'skus',
  'occasion_lookbooks',
  'occasion_lookbook_items',
  'seasonal_collections',
  'lookbook_hotspots',
  'editorial_articles',
  'packaging_options',
  'homepage_campaigns',
  'product_media',
]);

const CATALOG_SCRUB_TABLES = [
  'supplier_product_submissions',
  'lookbook_studio_sessions',
  'outbox_events',
  'processed_events',
];

const MEDIA_KEPT_TABLES = new Set([
  'media_assets',
  'asset_spatial_metadata',
]);

const INVENTORY_KEPT_TABLES = new Set([
  'warehouses',
  'suppliers',
  'supplier_sku_catalog',
  'supplier_price_tiers',
  'stock_levels',
]);

const INVENTORY_SCRUB_TABLES = [
  'stock_reservations',
  'stock_reservation_items',
  'inventory_outbound_shipments',
  'inventory_ledger',
  'purchase_orders',
  'purchase_order_items',
  'goods_receipts',
  'goods_receipt_items',
  'sku_valuations',
  'inventory_cost_lots',
  'supplier_payables',
  'warehouse_transfer_orders',
  'warehouse_transfer_items',
  'rfq_requests',
  'rfq_items',
  'rfq_quotes',
  'rfq_quote_items',
  'po_revisions',
  'supplier_shipments',
  'supplier_shipment_items',
  'supplier_invoices',
  'return_to_vendor_orders',
  'rtv_items',
  'supplier_debit_notes',
  'supplier_payment_installments',
  'supplier_statements',
  'supplier_sla_snapshots',
  'bi_sku_inventory_health_facts',
  'bi_supplier_profitability_facts',
  'outbox_events',
  'processed_events',
];

const PAYMENT_KEPT_TABLES = new Set([
  'promotions',
  'marketing_campaigns',
  'flash_sale_events',
  'flash_sale_items',
  'promo_banners',
  'hero_stage_slots',
  'einvoice_series',
]);

const PAYMENT_SCRUB_TABLES = [
  'payment_transactions',
  'processed_webhooks',
  'voucher_redemptions',
  'payment_receipts',
  'receipt_sequences',
  'einvoices',
  'einvoice_items',
  'einvoice_audit_logs',
  'flash_sale_reservations',
  'voucher_code_pools',
  'kol_affiliates',
  'referral_clicks',
  'affiliate_commission_ledger',
  'hero_stage_metrics',
  'social_posts',
  'kol_campaign_assignments',
  'kol_seeding_shipments',
  'kol_payout_settlements',
  'outbox_events',
  'processed_events',
];

const NOTIFY_SYSTEM_CONFIG_TABLES = new Set(['automation_flows']);

const ORDER_EXTRA_SQL = `
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS vat_invoice_requested BOOLEAN NOT NULL DEFAULT FALSE;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_vat_info_jsonb JSONB NULL;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS vat_request_deadline_at TIMESTAMPTZ NULL;
`;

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
  let help = false;
  let dryRun = false;
  let backupDir = null;
  let internalDbRestore = false;

  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] || '').trim();
    if (!token || token === '--') continue;
    if (token === '--help' || token === '-h') {
      help = true;
    } else if (token === '--dry-run') {
      dryRun = true;
    } else if (token === '--internal-db-restore') {
      internalDbRestore = true;
    } else if (token === '--backup-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Thiếu giá trị đường dẫn cho cờ `--backup-dir <path>`.');
      }
      backupDir = next.trim();
      i += 1;
    } else if (token.startsWith('--backup-dir=')) {
      const value = token.slice('--backup-dir='.length).trim();
      if (!value) {
        throw new Error('Giá trị `--backup-dir=` không được để trống.');
      }
      backupDir = value;
    } else {
      throw new Error(
        `Không nhận diện được tham số "${token}". Chạy \`node scripts/restore-catalog-demo.mjs --help\` để xem hướng dẫn.`,
      );
    }
  }

  return { help, dryRun, backupDir, internalDbRestore };
}

function printHelp() {
  console.log(`
${ANSI.bold}${ANSI.brightYellow}========================================================================${ANSI.reset}
${ANSI.bold}  TryVibe v9.0 — Khôi Phục Sản Phẩm Demo (100% Dòng Tiền = 0₫)${ANSI.reset}
${ANSI.bold}${ANSI.brightYellow}========================================================================${ANSI.reset}

Cách dùng:
  pnpm db:restore-catalog-demo [--dry-run] [--backup-dir <path>]
  node scripts/restore-catalog-demo.mjs [--dry-run] [--backup-dir <path>]

Các cờ hỗ trợ:
  ${ANSI.green}(mặc định)${ANSI.reset}            Tự chọn bản sao lưu \`pre-clean-slate-*\` mới nhất trong
                        \`.project-data/backups/\`, khôi phục chọn lọc sản phẩm/tồn kho/
                        trưng bày/ảnh MinIO/RAG và xóa sạch 100% dòng tiền (= 0₫).
  ${ANSI.green}--dry-run${ANSI.reset}             Mô phỏng toàn bộ 5 bước & kiểm tra đường dẫn/số tệp backup
                        (KHÔNG thay đổi tệp, tiến trình hay cơ sở dữ liệu nào).
  ${ANSI.green}--backup-dir <path>${ANSI.reset}   Chỉ định thủ công thư mục backup chứa cả \`.local-pgdata\`
                        và \`.local-minio\`.
  ${ANSI.green}--help, -h${ANSI.reset}            Hiển thị hướng dẫn này.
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

// ============================================================================
// Filesystem, Backup Discovery & Safety Guard Helpers
// ============================================================================
function isExistingDir(targetPath) {
  try {
    return fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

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

function snapshotTopLevelDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return { exists: false, topLevelEntries: [] };
  }
  const topLevelEntries = fs
    .readdirSync(dirPath)
    .slice()
    .sort();
  return { exists: true, topLevelEntries };
}

function isSameOrChildPath(candidatePath, basePath) {
  const resolvedCandidate = path.resolve(candidatePath).toLowerCase();
  const resolvedBase = path.resolve(basePath).toLowerCase();
  return (
    resolvedCandidate === resolvedBase ||
    resolvedCandidate.startsWith(`${resolvedBase}${path.sep}`)
  );
}

function isOverlappingPath(a, b) {
  return isSameOrChildPath(a, b) || isSameOrChildPath(b, a);
}

function assertNotProtectedWritePath(targetPath, backupDir) {
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget.toLowerCase() === path.resolve(ROOT_DIR).toLowerCase()) {
    throw new Error(`SAFETY ABORT: Refused to mutate workspace root (${ROOT_DIR})!`);
  }
  if (isOverlappingPath(resolvedTarget, AI_MODELS_DIR)) {
    throw new Error(
      `SAFETY ABORT: Refused to touch protected AI models directory (${AI_MODELS_DIR})!`,
    );
  }
  if (isOverlappingPath(resolvedTarget, BACKUPS_ROOT_DIR)) {
    throw new Error(
      `SAFETY ABORT: Refused to write/delete inside read-only backups root (${BACKUPS_ROOT_DIR})!`,
    );
  }
  if (backupDir && isOverlappingPath(resolvedTarget, backupDir)) {
    throw new Error(
      `SAFETY ABORT: Refused to write/delete inside read-only backup source (${backupDir})!`,
    );
  }
}

function isValidBackupDir(candidateDir) {
  if (!isExistingDir(candidateDir)) return false;
  const pgDir = path.join(candidateDir, '.local-pgdata');
  const minioDir = path.join(candidateDir, '.local-minio');
  return isExistingDir(pgDir) && isExistingDir(minioDir);
}

function resolveBackupDir(explicitBackupDir, minioPublicBucket, minioGarmentsBucket) {
  let resolved;

  if (explicitBackupDir) {
    const fromCwd = path.resolve(process.cwd(), explicitBackupDir);
    const fromRoot = path.resolve(ROOT_DIR, explicitBackupDir);
    resolved = fs.existsSync(fromCwd) ? fromCwd : fromRoot;
    if (!isValidBackupDir(resolved)) {
      throw new Error(
        `Thư mục backup không hợp lệ: "${resolved}" (phải tồn tại đồng thời \`.local-pgdata/\` và \`.local-minio/\`).`,
      );
    }
  } else {
    if (!isExistingDir(BACKUPS_ROOT_DIR)) {
      throw new Error(
        `Không tìm thấy thư mục sao lưu tại "${BACKUPS_ROOT_DIR}". Hãy truyền \`--backup-dir <path>\`.`,
      );
    }
    const candidates = fs
      .readdirSync(BACKUPS_ROOT_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('pre-clean-slate-'))
      .map((entry) => ({
        name: entry.name,
        fullPath: path.join(BACKUPS_ROOT_DIR, entry.name),
      }))
      .sort((a, b) => b.name.localeCompare(a.name));

    const matched = candidates.find((c) => isValidBackupDir(c.fullPath));
    if (!matched) {
      throw new Error(
        `Không tìm thấy thư mục \`pre-clean-slate-*\` hợp lệ (có cả \`.local-pgdata\` và \`.local-minio\`) trong "${BACKUPS_ROOT_DIR}".`,
      );
    }
    resolved = matched.fullPath;
  }

  // Validate backup is not pointing at live data directories or AI models
  if (
    isOverlappingPath(resolved, LOCAL_PGDATA_DIR) ||
    isOverlappingPath(resolved, LOCAL_MINIO_DIR) ||
    isOverlappingPath(resolved, AI_MODELS_DIR)
  ) {
    throw new Error(
      `SAFETY ABORT: Backup dir "${resolved}" không được trùng với dữ liệu sống hoặc .project-data/ai-models/.`,
    );
  }

  // Validate mandatory subdirectories inside backup
  const backupPgRoot = path.join(resolved, '.local-pgdata');
  const backupMinioRoot = path.join(resolved, '.local-minio');
  const missingDbs = REQUIRED_BACKUP_DB_NAMES.filter(
    (dbName) => !isExistingDir(path.join(backupPgRoot, dbName)),
  );
  if (missingDbs.length > 0) {
    throw new Error(
      `Backup "${resolved}" thiếu thư mục DB bắt buộc trong .local-pgdata/: ${missingDbs.join(', ')}.`,
    );
  }

  const missingBuckets = [minioPublicBucket, minioGarmentsBucket].filter(
    (bucket) => !isExistingDir(path.join(backupMinioRoot, bucket)),
  );
  if (missingBuckets.length > 0) {
    throw new Error(
      `Backup "${resolved}" thiếu bucket bắt buộc trong .local-minio/: ${missingBuckets.join(', ')}.`,
    );
  }

  return {
    backupDir: resolved,
    backupPgRoot,
    backupMinioRoot,
    autoSelected: !explicitBackupDir,
  };
}

function listStaleLockFiles(dbDir) {
  if (!isExistingDir(dbDir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dbDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (
      entry.name === 'postmaster.pid' ||
      /^\.s\.PGSQL\..*\.lock/i.test(entry.name)
    ) {
      found.push(entry.name);
    }
  }
  return found.sort();
}

function removeStaleLockFiles(dbDir, backupDir) {
  assertNotProtectedWritePath(dbDir, backupDir);
  const lockFiles = listStaleLockFiles(dbDir);
  const removed = [];
  for (const name of lockFiles) {
    const full = path.join(dbDir, name);
    try {
      fs.rmSync(full, { force: true });
      removed.push(name);
    } catch {
      // ignore already removed
    }
  }
  return removed;
}

function replaceDirClean(srcDir, destDir, backupDir) {
  assertNotProtectedWritePath(destDir, backupDir);
  if (fs.existsSync(destDir)) {
    fs.rmSync(destDir, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 200,
    });
  }
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true, force: true });
}

function ensureEmptyDir(targetDir, backupDir) {
  assertNotProtectedWritePath(targetDir, backupDir);
  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 200,
    });
  }
  fs.mkdirSync(targetDir, { recursive: true });
}

function removePathIfExists(targetPath, backupDir) {
  assertNotProtectedWritePath(targetPath, backupDir);
  if (fs.existsSync(targetPath)) {
    fs.rmSync(targetPath, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 200,
    });
  }
}

// ============================================================================
// Port, Process, .env & Cache Network Helpers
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
      } else if (line.startsWith('+OK')) {
        finish({ flushed: true, reason: 'FLUSHALL OK' });
      } else {
        finish({ flushed: false, reason: line || 'unexpected reply' });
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

function loadReadOnlyEnv() {
  const exampleEnv = parseDotEnvFile(ENV_EXAMPLE_PATH);
  const existingEnv = parseDotEnvFile(ENV_PATH);
  return {
    envExists: fs.existsSync(ENV_PATH),
    vars: { ...exampleEnv, ...existingEnv },
  };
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
// SQL Helpers (Internal tsx Worker — Step 3 Scrubbing & Step 5 Strict Audit)
// ============================================================================
function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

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

async function listPublicTables(executor) {
  const res = await executor.query(
    `SELECT tablename
     FROM pg_tables
     WHERE schemaname = 'public'
     ORDER BY tablename`,
  );
  return res.rows.map((r) => String(r.tablename));
}

async function inspectAllTableCounts(executor) {
  const tables = await listPublicTables(executor);
  const counts = {};
  for (const tbl of tables) {
    const cntRes = await executor.query(
      `SELECT COUNT(*)::int AS cnt FROM ${quoteIdent(tbl)}`,
    );
    counts[tbl] = Number(cntRes.rows[0]?.cnt ?? 0);
  }
  return counts;
}

async function refreshAndCountMatViews(executor) {
  const mvRes = await executor.query(
    `SELECT matviewname
     FROM pg_matviews
     WHERE schemaname = 'public'
     ORDER BY matviewname`,
  );
  const counts = {};
  for (const row of mvRes.rows) {
    const mvName = String(row.matviewname);
    await executor.exec(`REFRESH MATERIALIZED VIEW ${quoteIdent(mvName)}`);
    const cntRes = await executor.query(
      `SELECT COUNT(*)::int AS cnt FROM ${quoteIdent(mvName)}`,
    );
    counts[mvName] = Number(cntRes.rows[0]?.cnt ?? 0);
  }
  return counts;
}

/**
 * Safely clears `targetTableNames` inside an open transaction WITHOUT ever
 * letting `TRUNCATE ... CASCADE` wipe a kept table that holds an FK pointing
 * into a scrubbed table (e.g. `promotions.linked_affiliate_id -> kol_affiliates.id`).
 *
 * - Tables NOT referenced by any non-target table are cleared with
 *   `TRUNCATE TABLE ... RESTART IDENTITY CASCADE` (which also bypasses row-level
 *   immutability triggers on `einvoices` / `payment_receipts` safely).
 * - Tables referenced by a kept table are cleared with `DELETE FROM <table>`
 *   after their child tables are truncated and caller nulled kept-table FKs.
 */
async function scrubTablesSafely(tx, targetTableNames) {
  const existing = new Set(await listPublicTables(tx));
  const targets = [
    ...new Set(targetTableNames.filter((tbl) => existing.has(tbl) && tbl !== 'alembic_version')),
  ];
  if (targets.length === 0) {
    return { truncated: [], deleted: [] };
  }

  const targetSet = new Set(targets);
  const fkRes = await tx.query(
    `SELECT
       src_rel.relname AS child_table,
       ref_rel.relname AS parent_table
     FROM pg_constraint c
     JOIN pg_class src_rel ON src_rel.oid = c.conrelid
     JOIN pg_namespace src_ns ON src_ns.oid = src_rel.relnamespace
     JOIN pg_class ref_rel ON ref_rel.oid = c.confrelid
     JOIN pg_namespace ref_ns ON ref_ns.oid = ref_rel.relnamespace
     WHERE c.contype = 'f'
       AND src_ns.nspname = 'public'
       AND ref_ns.nspname = 'public'`,
  );

  const referencedByKeptTable = new Set();
  for (const row of fkRes.rows) {
    const child = String(row.child_table);
    const parent = String(row.parent_table);
    if (targetSet.has(parent) && !targetSet.has(child)) {
      referencedByKeptTable.add(parent);
    }
  }

  const safeToTruncate = targets.filter((t) => !referencedByKeptTable.has(t));
  const mustDeleteOnly = targets.filter((t) => referencedByKeptTable.has(t));

  if (safeToTruncate.length > 0) {
    const quoted = safeToTruncate.map(quoteIdent).join(', ');
    await tx.exec(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`);
  }

  for (const tbl of mustDeleteOnly) {
    await tx.exec(`DELETE FROM ${quoteIdent(tbl)}`);
  }

  return { truncated: safeToTruncate, deleted: mustDeleteOnly };
}

const LEGACY_HERO_POSTER_REGEX =
  /(?:https?:\/\/[^/\s"']+)?\/media\/atelier-hero-poster\.webp/gi;

function rewriteHeroPosterInValue(val, targetUrl) {
  if (val === null || val === undefined) {
    return { value: val, changed: false, replacements: 0 };
  }
  if (typeof val === 'string') {
    let replacements = 0;
    const next = val.replace(LEGACY_HERO_POSTER_REGEX, () => {
      replacements += 1;
      return targetUrl;
    });
    return { value: next, changed: replacements > 0, replacements };
  }
  if (Array.isArray(val)) {
    let changed = false;
    let replacements = 0;
    const nextArr = val.map((item) => {
      const res = rewriteHeroPosterInValue(item, targetUrl);
      if (res.changed) changed = true;
      replacements += res.replacements;
      return res.value;
    });
    return { value: nextArr, changed, replacements };
  }
  if (typeof val === 'object') {
    let changed = false;
    let replacements = 0;
    const nextObj = {};
    for (const [k, v] of Object.entries(val)) {
      const res = rewriteHeroPosterInValue(v, targetUrl);
      if (res.changed) changed = true;
      replacements += res.replacements;
      nextObj[k] = res.value;
    }
    return { value: nextObj, changed, replacements };
  }
  return { value: val, changed: false, replacements: 0 };
}

function rewriteHeroPosterInJsonbColumn(rawVal, targetUrl) {
  if (rawVal === null || rawVal === undefined) {
    return { serialized: null, changed: false, replacements: 0 };
  }
  let parsed = rawVal;
  if (typeof rawVal === 'string') {
    try {
      parsed = JSON.parse(rawVal);
    } catch {
      const res = rewriteHeroPosterInValue(rawVal, targetUrl);
      return {
        serialized: JSON.stringify(res.value),
        changed: res.changed,
        replacements: res.replacements,
      };
    }
  }
  const res = rewriteHeroPosterInValue(parsed, targetUrl);
  return {
    serialized: JSON.stringify(res.value),
    changed: res.changed,
    replacements: res.replacements,
  };
}

function clearAndAuditTryOnPythonDb(envVars) {
  const pyBin = resolvePythonBin();
  const pyDir = path.join(ROOT_DIR, 'services', 'ai-tryon');
  const pySnippet = [
    'import asyncio, json',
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
    '    table_names = sorted(Base.metadata.tables.keys())',
    '    counts = {}',
    '    async with db.session() as sess:',
    '        if mode == "postgres":',
    '            for tbl in table_names:',
    '                await sess.execute(text(f\'TRUNCATE TABLE "{tbl}" CASCADE\'))',
    '        else:',
    '            await sess.execute(text("PRAGMA foreign_keys = OFF"))',
    '            for tbl in reversed(table_names):',
    '                await sess.execute(text(f\'DELETE FROM "{tbl}"\'))',
    '            await sess.execute(text("PRAGMA foreign_keys = ON"))',
    '        await sess.commit()',
    '        for tbl in table_names:',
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
      `Python TryOnDatabase audit/clean thất bại (exit=${res.status}): ${(res.stderr || res.stdout || '').trim()}`,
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

// ============================================================================
// Internal tsx Worker: Surgical SQL Scrubbing + Full 11-DB Audit
// ============================================================================
async function runInternalDbScrubAndAudit() {
  configureTempEnv(false);
  const { vars: envVars } = loadReadOnlyEnv();
  for (const [k, v] of Object.entries(envVars)) {
    if (v !== undefined) process.env[k] = v;
  }

  const minioPublicUrl = String(
    envVars.MINIO_PUBLIC_URL || 'http://127.0.0.1:9000',
  ).replace(/\/+$/, '');
  const minioPublicBucket = envVars.MINIO_BUCKET_PUBLIC || 'atelier-public';
  const targetHeroPosterUrl = `${minioPublicUrl}/${minioPublicBucket}/seed/atelier-hero-poster.webp`;
  const expectedAdminEmail = (
    envVars.ADMIN_BOOTSTRAP_EMAIL || DEFAULT_SUPER_ADMIN_EMAIL
  )
    .trim()
    .toLowerCase();

  const dbClientMod = await importFirstExisting([
    'packages/db-client/dist/index.js',
    'packages/db-client/src/index.ts',
  ]);
  const { createIsolatedPgClient, ensureOutboxAndProcessedEventsSchema } = dbClientMod;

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

  const openLocalPglite = async (dbName, envUrlKey, defaultUrl) =>
    createIsolatedPgClient({
      databaseUrl: envVars[envUrlKey] || defaultUrl,
      dbName,
      dataDirRoot: LOCAL_PGDATA_DIR,
      forcePglite: true,
    });

  // --------------------------------------------------------------------------
  // 1. auth_db (KEEP CLEAN UNTOUCHED — Read-Only Verification ONLY!)
  // --------------------------------------------------------------------------
  {
    const client = await openLocalPglite(
      'auth_db',
      'AUTH_DATABASE_URL',
      'postgresql://svc_auth:Atelier_Auth2026!@127.0.0.1:5432/auth_db?schema=public',
    );
    try {
      const tableCounts = await inspectAllTableCounts(client);
      const totalTables = Object.keys(tableCounts).length;
      const usersCount = tableCounts.users ?? 0;
      const rolesCount = tableCounts.roles ?? 0;
      const permsCount = tableCounts.permissions ?? 0;
      const ledgerCount = tableCounts.loyalty_point_ledger ?? 0;
      const rfmCount = tableCounts.customer_rfm_snapshots ?? 0;

      const userRows = await client.query(
        `SELECT u.id, u.email, u.loyalty_tier, u.supplier_id,
                COALESCE(lw.available_points, 0)::int AS available_points,
                COALESCE(lw.lifetime_spend_vnd, 0)::bigint AS lifetime_spend_vnd,
                ARRAY_REMOVE(ARRAY_AGG(r.code), NULL) AS roles
         FROM users u
         LEFT JOIN user_roles ur ON ur.user_id = u.id
         LEFT JOIN roles r ON r.id = ur.role_id
         LEFT JOIN loyalty_wallets lw ON lw.user_id = u.id
         GROUP BY u.id, u.email, u.loyalty_tier, u.supplier_id, lw.available_points, lw.lifetime_spend_vnd`,
      );
      const demoCountRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM users WHERE lower(email) <> $1`,
        [expectedAdminEmail],
      );
      const demoUsersCount = Number(demoCountRes.rows[0]?.cnt ?? 0);
      const adminRow = userRows.rows[0];
      const adminRoles = Array.isArray(adminRow?.roles) ? adminRow.roles : [];
      const hasSuperAdminRole = adminRoles.includes('SUPER_ADMIN');
      const availPts = Number(adminRow?.available_points ?? -1);
      const lifetimeSpend = Number(adminRow?.lifetime_spend_vnd ?? -1);

      let status = 'PASS';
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
        failures.push(`auth_db has ${demoUsersCount} unexpected non-owner/demo users (expected 0)`);
      }
      if (
        !adminRow ||
        String(adminRow.email).toLowerCase() !== expectedAdminEmail ||
        !hasSuperAdminRole
      ) {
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
      if (ledgerCount !== 0 || rfmCount !== 0) {
        status = 'FAIL';
        failures.push(
          `auth_db financial history not empty (loyalty_point_ledger=${ledgerCount}, customer_rfm_snapshots=${rfmCount})`,
        );
      }

      auditRows.push({
        dbName: 'auth_db',
        policy: 'KEEP_UNTOUCHED',
        tables: totalTables,
        status,
        detail: `users=${usersCount} (${adminRow?.email ?? 'none'} · pts=${availPts} · spend=${lifetimeSpend}₫) | roles=${rolesCount}, perms=${permsCount}, demoUsers=${demoUsersCount}`,
      });
    } finally {
      await client.close();
    }
  }

  // --------------------------------------------------------------------------
  // 2. catalog_db (RESTORE FROM BACKUP & SCRUB)
  // --------------------------------------------------------------------------
  {
    const client = await openLocalPglite(
      'catalog_db',
      'CATALOG_DATABASE_URL',
      'postgresql://svc_catalog:Atelier_Cat2026!@127.0.0.1:5432/catalog_db?schema=public',
    );
    try {
      const schemaSql = fs.readFileSync(
        path.join(ROOT_DIR, 'services', 'catalog-lookbook', 'src', 'db', 'schema.sql'),
        'utf8',
      );
      await client.exec(schemaSql);

      let rewrittenCampaignRows = 0;
      let rewrittenPosterRefs = 0;

      await client.transaction(async (tx) => {
        await scrubTablesSafely(tx, CATALOG_SCRUB_TABLES);

        const campRes = await tx.query(
          `SELECT id, hero_image_url, intro_jsonb, hero_jsonb, atelier_steps_jsonb, finale_jsonb
           FROM homepage_campaigns`,
        );
        for (const row of campRes.rows) {
          const heroUrlRes = rewriteHeroPosterInValue(
            row.hero_image_url,
            targetHeroPosterUrl,
          );
          const introRes = rewriteHeroPosterInJsonbColumn(
            row.intro_jsonb,
            targetHeroPosterUrl,
          );
          const heroJsonRes = rewriteHeroPosterInJsonbColumn(
            row.hero_jsonb,
            targetHeroPosterUrl,
          );
          const stepsRes = rewriteHeroPosterInJsonbColumn(
            row.atelier_steps_jsonb,
            targetHeroPosterUrl,
          );
          const finaleRes = rewriteHeroPosterInJsonbColumn(
            row.finale_jsonb,
            targetHeroPosterUrl,
          );

          const anyChanged =
            heroUrlRes.changed ||
            introRes.changed ||
            heroJsonRes.changed ||
            stepsRes.changed ||
            finaleRes.changed;
          if (anyChanged) {
            await tx.query(
              `UPDATE homepage_campaigns
               SET hero_image_url = $2,
                   intro_jsonb = $3::jsonb,
                   hero_jsonb = $4::jsonb,
                   atelier_steps_jsonb = $5::jsonb,
                   finale_jsonb = $6::jsonb,
                   updated_at = NOW()
               WHERE id = $1`,
              [
                row.id,
                heroUrlRes.value,
                introRes.serialized,
                heroJsonRes.serialized,
                stepsRes.serialized,
                finaleRes.serialized,
              ],
            );
            rewrittenCampaignRows += 1;
            rewrittenPosterRefs +=
              heroUrlRes.replacements +
              introRes.replacements +
              heroJsonRes.replacements +
              stepsRes.replacements +
              finaleRes.replacements;
          }
        }
      });

      const tableCounts = await inspectAllTableCounts(client);
      const totalTables = Object.keys(tableCounts).length;
      const nonZeroScrub = Object.entries(tableCounts).filter(
        ([tbl, cnt]) =>
          tbl !== 'alembic_version' && !CATALOG_KEPT_TABLES.has(tbl) && cnt > 0,
      );
      const legacyPosterRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
         FROM homepage_campaigns
         WHERE COALESCE(hero_image_url, '') ILIKE '%/media/atelier-hero-poster.webp%'
            OR COALESCE(intro_jsonb::text, '') ILIKE '%/media/atelier-hero-poster.webp%'
            OR COALESCE(hero_jsonb::text, '') ILIKE '%/media/atelier-hero-poster.webp%'
            OR COALESCE(atelier_steps_jsonb::text, '') ILIKE '%/media/atelier-hero-poster.webp%'
            OR COALESCE(finale_jsonb::text, '') ILIKE '%/media/atelier-hero-poster.webp%'`,
      );
      const legacyPosterLeft = Number(legacyPosterRes.rows[0]?.cnt ?? 0);

      let status = 'PASS';
      if ((tableCounts.products ?? 0) === 0) {
        status = 'FAIL';
        failures.push('catalog_db.products=0 (expected > 0)');
      }
      if ((tableCounts.skus ?? 0) === 0) {
        status = 'FAIL';
        failures.push('catalog_db.skus=0 (expected > 0)');
      }
      if (nonZeroScrub.length > 0) {
        status = 'FAIL';
        failures.push(
          `catalog_db scrub tables non-zero: ${nonZeroScrub.map(([t, c]) => `${t}=${c}`).join(', ')}`,
        );
      }
      if (legacyPosterLeft > 0) {
        status = 'FAIL';
        failures.push(
          `catalog_db.homepage_campaigns still has ${legacyPosterLeft} rows referencing /media/atelier-hero-poster.webp`,
        );
      }

      auditRows.push({
        dbName: 'catalog_db',
        policy: 'RESTORE+SCRUB',
        tables: totalTables,
        status,
        detail: `products=${tableCounts.products ?? 0}, skus=${tableCounts.skus ?? 0}, cats=${tableCounts.categories ?? 0}, brands=${tableCounts.brands ?? 0}, lookbooks=${tableCounts.occasion_lookbooks ?? 0}, seasons=${tableCounts.seasonal_collections ?? 0} | scrub=0 | posterRewrites=${rewrittenPosterRefs} (${rewrittenCampaignRows} rows)`,
      });
    } finally {
      await client.close();
    }
  }

  // --------------------------------------------------------------------------
  // 3. media_db (RESTORE FROM BACKUP — Keep media_assets & spatial metadata)
  // --------------------------------------------------------------------------
  {
    const client = await openLocalPglite(
      'media_db',
      'MEDIA_DATABASE_URL',
      'postgresql://svc_media:Atelier_Media2026!@127.0.0.1:5432/media_db?schema=public',
    );
    try {
      const schemaSql = fs.readFileSync(
        path.join(ROOT_DIR, 'services', 'media-pipeline', 'src', 'db', 'schema.sql'),
        'utf8',
      );
      await client.exec(schemaSql);

      await client.transaction(async (tx) => {
        await scrubTablesSafely(tx, ['outbox_events', 'processed_events']);
      });

      const tableCounts = await inspectAllTableCounts(client);
      const totalTables = Object.keys(tableCounts).length;
      const nonZeroUnexpected = Object.entries(tableCounts).filter(
        ([tbl, cnt]) =>
          tbl !== 'alembic_version' && !MEDIA_KEPT_TABLES.has(tbl) && cnt > 0,
      );

      let status = 'PASS';
      if ((tableCounts.media_assets ?? 0) === 0) {
        status = 'FAIL';
        failures.push('media_db.media_assets=0 (expected > 0)');
      }
      if (nonZeroUnexpected.length > 0) {
        status = 'FAIL';
        failures.push(
          `media_db non-kept tables non-zero: ${nonZeroUnexpected.map(([t, c]) => `${t}=${c}`).join(', ')}`,
        );
      }

      auditRows.push({
        dbName: 'media_db',
        policy: 'RESTORE_KEEP',
        tables: totalTables,
        status,
        detail: `media_assets=${tableCounts.media_assets ?? 0}, asset_spatial_metadata=${tableCounts.asset_spatial_metadata ?? 0}`,
      });
    } finally {
      await client.close();
    }
  }

  // --------------------------------------------------------------------------
  // 4. inventory_db (RESTORE FROM BACKUP & ZERO ALL CASHFLOW / PROCUREMENT / BI)
  // --------------------------------------------------------------------------
  {
    const client = await openLocalPglite(
      'inventory_db',
      'INVENTORY_DATABASE_URL',
      'postgresql://svc_inventory:Atelier_Inv2026!@127.0.0.1:5432/inventory_db?schema=public',
    );
    try {
      const schemaSql = fs.readFileSync(
        path.join(ROOT_DIR, 'services', 'inventory', 'src', 'db', 'schema.sql'),
        'utf8',
      );
      await client.exec(schemaSql);

      await client.transaction(async (tx) => {
        // Dynamically catch all 31 explicit cashflow/procurement/cost/BI/ledger/reservation
        // tables plus any unexpected non-kept table in `public`.
        const allTables = await listPublicTables(tx);
        const extraScrub = allTables.filter(
          (tbl) => tbl !== 'alembic_version' && !INVENTORY_KEPT_TABLES.has(tbl),
        );
        const fullScrubList = [...new Set([...INVENTORY_SCRUB_TABLES, ...extraScrub])];
        await scrubTablesSafely(tx, fullScrubList);

        await tx.exec(
          `UPDATE stock_levels
           SET reserved_qty = 0,
               committed_qty = 0,
               in_transit_qty = 0,
               damaged_qty = 0,
               updated_at = NOW()`,
        );
      });

      const mvCounts = await refreshAndCountMatViews(client);
      const tableCounts = await inspectAllTableCounts(client);
      const totalTables = Object.keys(tableCounts).length;

      const nonZeroCashflow = Object.entries(tableCounts).filter(
        ([tbl, cnt]) =>
          tbl !== 'alembic_version' && !INVENTORY_KEPT_TABLES.has(tbl) && cnt > 0,
      );
      const nonZeroMvs = Object.entries(mvCounts).filter(([, cnt]) => cnt > 0);

      const stockCheckRes = await client.query(
        `SELECT
           COUNT(*)::int AS total_rows,
           COUNT(*) FILTER (WHERE available_qty > 0)::int AS sellable_rows,
           COALESCE(SUM(available_qty), 0)::bigint AS total_available_qty,
           COUNT(*) FILTER (
             WHERE reserved_qty <> 0
                OR committed_qty <> 0
                OR in_transit_qty <> 0
                OR damaged_qty <> 0
           )::int AS dirty_rows
         FROM stock_levels`,
      );
      const stockStats = stockCheckRes.rows[0] || {};
      const stockRows = Number(stockStats.total_rows ?? 0);
      const sellableRows = Number(stockStats.sellable_rows ?? 0);
      const totalAvailQty = Number(stockStats.total_available_qty ?? 0);
      const dirtyStockRows = Number(stockStats.dirty_rows ?? 0);

      let status = 'PASS';
      if ((tableCounts.warehouses ?? 0) === 0) {
        status = 'FAIL';
        failures.push('inventory_db.warehouses=0 (expected > 0)');
      }
      if (stockRows === 0 || sellableRows === 0) {
        status = 'FAIL';
        failures.push(
          `inventory_db.stock_levels invalid (rows=${stockRows}, sellable_rows=${sellableRows})`,
        );
      }
      if (dirtyStockRows > 0) {
        status = 'FAIL';
        failures.push(
          `inventory_db.stock_levels still has ${dirtyStockRows} rows with non-zero reserved/committed/in_transit/damaged qty`,
        );
      }
      if (nonZeroCashflow.length > 0) {
        status = 'FAIL';
        failures.push(
          `inventory_db cashflow/procurement tables non-zero: ${nonZeroCashflow.map(([t, c]) => `${t}=${c}`).join(', ')}`,
        );
      }
      if (nonZeroMvs.length > 0) {
        status = 'FAIL';
        failures.push(
          `inventory_db BI materialized views non-zero: ${nonZeroMvs.map(([m, c]) => `${m}=${c}`).join(', ')}`,
        );
      }

      auditRows.push({
        dbName: 'inventory_db',
        policy: 'RESTORE+SCRUB',
        tables: totalTables,
        status,
        detail: `warehouses=${tableCounts.warehouses ?? 0}, suppliers=${tableCounts.suppliers ?? 0}, stock_levels=${stockRows} (sellable=${sellableRows}, availQty=${totalAvailQty}, locked=0) | 31 cashflow/PO/GRN/AP/BI tables=0`,
      });
    } finally {
      await client.close();
    }
  }

  // --------------------------------------------------------------------------
  // 5. payment_db (RESTORE FROM BACKUP & ZERO ALL PAYMENTS / RECEIPTS / VAT / KOL)
  // --------------------------------------------------------------------------
  {
    const client = await openLocalPglite(
      'payment_db',
      'PAYMENT_DATABASE_URL',
      'postgresql://svc_payment:Atelier_Pay2026!@127.0.0.1:5432/payment_db?schema=public',
    );
    try {
      const schemaSql = fs.readFileSync(
        path.join(ROOT_DIR, 'services', 'payment-promo', 'src', 'db', 'schema.sql'),
        'utf8',
      );
      await client.exec(schemaSql);
      await ensureOutboxAndProcessedEventsSchema(client);

      await client.transaction(async (tx) => {
        // Detach nullable FK `promotions.linked_affiliate_id -> kol_affiliates(id)` BEFORE
        // clearing `kol_affiliates`, and zero promotion counters.
        await tx.exec(
          `UPDATE promotions
           SET used_count = 0,
               budget_spent_vnd = 0,
               linked_affiliate_id = NULL,
               affiliate_code = NULL,
               updated_at = NOW()`,
        );

        const allTables = await listPublicTables(tx);
        const extraScrub = allTables.filter(
          (tbl) => tbl !== 'alembic_version' && !PAYMENT_KEPT_TABLES.has(tbl),
        );
        const fullScrubList = [...new Set([...PAYMENT_SCRUB_TABLES, ...extraScrub])];
        await scrubTablesSafely(tx, fullScrubList);

        await tx.exec(
          `UPDATE marketing_campaigns
           SET budget_vnd = 0,
               spent_vnd = 0,
               updated_at = NOW()`,
        );
        await tx.exec(
          `UPDATE flash_sale_items
           SET flash_sold = 0,
               updated_at = NOW()`,
        );
        const { bankAccountLabel: sepayEinvoiceBankAccount } = resolveSePayFromEnv(process.env);
        await tx.query(
          `UPDATE einvoice_series
           SET current_seq = 0,
               seller_bank_account = $1,
               updated_at = NOW()`,
          [sepayEinvoiceBankAccount],
        );
        await tx.query(
          `UPDATE hero_stage_slots
           SET poster_image_url = $1,
               updated_at = NOW()
           WHERE poster_image_url LIKE '%/media/atelier-hero-poster.webp%'`,
          [targetHeroPosterUrl],
        );
      });

      const tableCounts = await inspectAllTableCounts(client);
      const totalTables = Object.keys(tableCounts).length;
      const nonZeroCashflow = Object.entries(tableCounts).filter(
        ([tbl, cnt]) =>
          tbl !== 'alembic_version' && !PAYMENT_KEPT_TABLES.has(tbl) && cnt > 0,
      );

      const einvoiceSeriesRes = await client.query(
        `SELECT symbol, current_seq::bigint AS current_seq, seller_bank_account
         FROM einvoice_series`,
      );
      const dirtyPromoRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM promotions WHERE used_count <> 0 OR budget_spent_vnd <> 0`,
      );
      const dirtyCampRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM marketing_campaigns WHERE budget_vnd <> 0 OR spent_vnd <> 0`,
      );
      const dirtyFlashRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM flash_sale_items WHERE flash_sold <> 0`,
      );
      const legacyHeroSlotRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM hero_stage_slots WHERE poster_image_url LIKE '%/media/atelier-hero-poster.webp%'`,
      );

      const { accountNo: sepayExpectedAccountNo } = resolveSePayFromEnv(process.env);
      const seriesRows = einvoiceSeriesRes.rows;
      const hasSepayBankAccount =
        seriesRows.length > 0 &&
        seriesRows.every((r) =>
          String(r.seller_bank_account || '').includes(sepayExpectedAccountNo),
        );
      const hasZeroSeriesSeq =
        seriesRows.length > 0 &&
        seriesRows.every((r) => Number(r.current_seq ?? -1) === 0);

      let status = 'PASS';
      if (nonZeroCashflow.length > 0) {
        status = 'FAIL';
        failures.push(
          `payment_db cashflow/KOL/tax tables non-zero: ${nonZeroCashflow.map(([t, c]) => `${t}=${c}`).join(', ')}`,
        );
      }
      if (!hasSepayBankAccount) {
        status = 'FAIL';
        failures.push(
          `payment_db.einvoice_series does not contain SePay MB Bank account ${sepayExpectedAccountNo}`,
        );
      }
      if (!hasZeroSeriesSeq) {
        status = 'FAIL';
        failures.push('payment_db.einvoice_series.current_seq is not 0');
      }
      if (Number(dirtyPromoRes.rows[0]?.cnt ?? 0) > 0) {
        status = 'FAIL';
        failures.push('payment_db.promotions still has non-zero used_count or budget_spent_vnd');
      }
      if (Number(dirtyCampRes.rows[0]?.cnt ?? 0) > 0) {
        status = 'FAIL';
        failures.push('payment_db.marketing_campaigns still has non-zero budget_vnd or spent_vnd');
      }
      if (Number(dirtyFlashRes.rows[0]?.cnt ?? 0) > 0) {
        status = 'FAIL';
        failures.push('payment_db.flash_sale_items still has non-zero flash_sold');
      }
      if (Number(legacyHeroSlotRes.rows[0]?.cnt ?? 0) > 0) {
        status = 'FAIL';
        failures.push(
          'payment_db.hero_stage_slots still contains legacy /media/atelier-hero-poster.webp',
        );
      }

      auditRows.push({
        dbName: 'payment_db',
        policy: 'RESTORE+SCRUB',
        tables: totalTables,
        status,
        detail: `promos=${tableCounts.promotions ?? 0}, campaigns=${tableCounts.marketing_campaigns ?? 0}, flashItems=${tableCounts.flash_sale_items ?? 0}, heroSlots=${tableCounts.hero_stage_slots ?? 0} | 20 cashflow/VAT/KOL tables=0 | MB ${sepayExpectedAccountNo}`,
      });
    } finally {
      await client.close();
    }
  }

  // --------------------------------------------------------------------------
  // 6 & 7. rag_vector_db & rag_vector_db_copilot (KEEP rag_documents, SCRUB REST)
  // --------------------------------------------------------------------------
  const ragDatabaseUrl =
    envVars.RAG_VECTOR_DATABASE_URL ||
    'postgresql://svc_rag:Atelier_Rag2026!@127.0.0.1:5432/rag_vector_db?schema=public';
  const chatbotSchemaPath = path.join(
    ROOT_DIR,
    'apps',
    'mcp-copilot',
    'src',
    'db',
    'schema.sql',
  );
  const chatbotSchemaSql = fs.existsSync(chatbotSchemaPath)
    ? fs.readFileSync(chatbotSchemaPath, 'utf8')
    : '';

  const ragDbNames = ['rag_vector_db', 'rag_vector_db_copilot'];
  for (const ragDbName of ragDbNames) {
    const ragStore = new PgVectorRagStore({
      databaseUrl: ragDatabaseUrl,
      dbName: ragDbName,
      dataDirRoot: LOCAL_PGDATA_DIR,
      forcePglite: true,
      autoSeed: false,
    });
    try {
      const ragClient = await ragStore.ensureInitialized();
      if (chatbotSchemaSql) {
        await ragClient.exec(chatbotSchemaSql);
      }

      await ragClient.transaction(async (tx) => {
        const allTables = await listPublicTables(tx);
        const scrubTargets = allTables.filter(
          (tbl) => tbl !== 'rag_documents' && tbl !== 'alembic_version',
        );
        await scrubTablesSafely(tx, scrubTargets);
      });

      const tableCounts = await inspectAllTableCounts(ragClient);
      const totalTables = Object.keys(tableCounts).length;
      const ragDocsCount = tableCounts.rag_documents ?? 0;
      const nonZeroChatTables = Object.entries(tableCounts).filter(
        ([tbl, cnt]) =>
          tbl !== 'rag_documents' && tbl !== 'alembic_version' && cnt > 0,
      );

      let status = 'PASS';
      if (ragDbName === 'rag_vector_db' && ragDocsCount === 0) {
        status = 'FAIL';
        failures.push('rag_vector_db.rag_documents=0 (expected > 0)');
      }
      if (nonZeroChatTables.length > 0) {
        status = 'FAIL';
        failures.push(
          `${ragDbName} non-rag_documents tables non-zero: ${nonZeroChatTables.map(([t, c]) => `${t}=${c}`).join(', ')}`,
        );
      }

      auditRows.push({
        dbName: ragDbName,
        policy: 'RESTORE+SCRUB',
        tables: totalTables,
        status,
        detail: `rag_documents=${ragDocsCount} | chat/feedback/telemetry=${nonZeroChatTables.length === 0 ? '0' : nonZeroChatTables.map(([t, c]) => `${t}=${c}`).join(', ')}`,
      });
    } finally {
      if (typeof ragStore.close === 'function') {
        await ragStore.close();
      }
    }
  }

  // --------------------------------------------------------------------------
  // 8, 9, 10. KEEP CLEAN EMPTY: order_db, notify_db, cart_db
  // --------------------------------------------------------------------------
  const cleanEmptyServices = [
    {
      dbName: 'order_db',
      envUrlKey: 'ORDER_DATABASE_URL',
      defaultUrl:
        'postgresql://svc_order:Atelier_Order2026!@127.0.0.1:5432/order_db?schema=public',
      schemaRelPath: 'services/order-rma/src/db/schema.sql',
      needsOutbox: true,
      extraSql: ORDER_EXTRA_SQL,
      systemConfigTables: new Set(),
      refreshMvs: true,
    },
    {
      dbName: 'notify_db',
      envUrlKey: 'NOTIFY_DATABASE_URL',
      defaultUrl:
        'postgresql://svc_notify:Atelier_Notify2026!@127.0.0.1:5432/notify_db?schema=public',
      schemaRelPath: 'services/notify-review/src/db/schema.sql',
      needsOutbox: true,
      extraSql: null,
      systemConfigTables: NOTIFY_SYSTEM_CONFIG_TABLES,
      refreshMvs: false,
    },
    {
      dbName: 'cart_db',
      envUrlKey: 'CART_DATABASE_URL',
      defaultUrl:
        'postgresql://svc_cart:Atelier_Cart2026!@127.0.0.1:5432/cart_db?schema=public',
      schemaRelPath: 'services/cart-outfit/src/db/schema.sql',
      needsOutbox: false,
      extraSql: null,
      systemConfigTables: new Set(),
      refreshMvs: false,
    },
  ];

  for (const svc of cleanEmptyServices) {
    const client = await openLocalPglite(svc.dbName, svc.envUrlKey, svc.defaultUrl);
    try {
      const schemaSql = fs.readFileSync(path.join(ROOT_DIR, svc.schemaRelPath), 'utf8');
      await client.exec(schemaSql);
      if (svc.extraSql) {
        await client.exec(svc.extraSql);
      }
      if (svc.needsOutbox) {
        await ensureOutboxAndProcessedEventsSchema(client);
      }

      await client.transaction(async (tx) => {
        const allTables = await listPublicTables(tx);
        const scrubTargets = allTables.filter(
          (tbl) => tbl !== 'alembic_version' && !svc.systemConfigTables.has(tbl),
        );
        await scrubTablesSafely(tx, scrubTargets);
      });

      const mvCounts = svc.refreshMvs ? await refreshAndCountMatViews(client) : {};
      const tableCounts = await inspectAllTableCounts(client);
      const totalTables = Object.keys(tableCounts).length;

      const nonZeroBusiness = Object.entries(tableCounts).filter(
        ([tbl, cnt]) =>
          tbl !== 'alembic_version' && !svc.systemConfigTables.has(tbl) && cnt > 0,
      );
      const nonZeroMvs = Object.entries(mvCounts).filter(([, cnt]) => cnt > 0);
      const sysConfigInfo = [...svc.systemConfigTables]
        .map((tbl) => `${tbl}=${tableCounts[tbl] ?? 0}`)
        .join(', ');

      let status = 'PASS';
      if (nonZeroBusiness.length > 0) {
        status = 'FAIL';
        failures.push(
          `${svc.dbName} non-zero business tables: ${nonZeroBusiness.map(([t, c]) => `${t}=${c}`).join(', ')}`,
        );
      }
      if (nonZeroMvs.length > 0) {
        status = 'FAIL';
        failures.push(
          `${svc.dbName} non-zero materialized views: ${nonZeroMvs.map(([m, c]) => `${m}=${c}`).join(', ')}`,
        );
      }
      if (svc.dbName === 'notify_db' && (tableCounts.automation_flows ?? 0) === 0) {
        status = 'FAIL';
        failures.push('notify_db.automation_flows=0 (expected system flows > 0)');
      }

      const businessTablesCount = Object.keys(tableCounts).filter(
        (tbl) => tbl !== 'alembic_version' && !svc.systemConfigTables.has(tbl),
      ).length;
      auditRows.push({
        dbName: svc.dbName,
        policy: 'KEEP_EMPTY',
        tables: totalTables,
        status,
        detail:
          nonZeroBusiness.length === 0
            ? `0 dòng nghiệp vụ (${businessTablesCount} bảng)${sysConfigInfo ? ` | SYSTEM: ${sysConfigInfo}` : ''}`
            : nonZeroBusiness.map(([t, c]) => `${t}=${c}`).join(', '),
      });
    } finally {
      await client.close();
    }
  }

  // --------------------------------------------------------------------------
  // 11. tryon_db (KEEP CLEAN EMPTY via Python TryOnDatabase)
  // --------------------------------------------------------------------------
  const tryonAudit = clearAndAuditTryOnPythonDb(envVars);
  const tryonEntries = Object.entries(tryonAudit.tables || {});
  const tryonNonZero = tryonEntries.filter(
    ([tbl, cnt]) => tbl !== 'alembic_version' && Number(cnt) > 0,
  );
  if (tryonNonZero.length > 0) {
    failures.push(
      `tryon_db has non-zero rows: ${tryonNonZero.map(([t, c]) => `${t}=${c}`).join(', ')}`,
    );
  }
  auditRows.push({
    dbName: 'tryon_db',
    policy: 'KEEP_EMPTY',
    tables: tryonEntries.length,
    status: tryonNonZero.length === 0 ? 'PASS' : 'FAIL',
    detail:
      tryonNonZero.length === 0
        ? `0 dòng Try-On (${tryonEntries.length} bảng · ${tryonAudit.dialect})`
        : tryonNonZero.map(([t, c]) => `${t}=${c}`).join(', '),
  });

  // --------------------------------------------------------------------------
  // Print 11-DB Audit Summary Table
  // --------------------------------------------------------------------------
  console.log('');
  console.log(
    `${ANSI.bold}  ${'DATABASE (11)'.padEnd(23)} | ${'POLICY'.padEnd(14)} | ${'TABLES'.padEnd(6)} | ${'STATUS'.padEnd(6)} | CHI TIẾT KIỂM TOÁN${ANSI.reset}`,
  );
  console.log(
    `  ${'-'.repeat(23)}-+-${'-'.repeat(14)}-+-${'-'.repeat(6)}-+-${'-'.repeat(6)}-+-${'-'.repeat(54)}`,
  );
  for (const row of auditRows) {
    const statusColored =
      row.status === 'PASS'
        ? `${ANSI.green}PASS  ${ANSI.reset}`
        : `${ANSI.red}FAIL  ${ANSI.reset}`;
    console.log(
      `  ${row.dbName.padEnd(23)} | ${row.policy.padEnd(14)} | ${String(row.tables).padStart(6)} | ${statusColored} | ${row.detail}`,
    );
  }
  console.log('');

  if (failures.length > 0) {
    logErr(`Kiểm toán 11 DB phát hiện ${failures.length} vi phạm:`);
    for (const f of failures) {
      logErr(`  - ${f}`);
    }
    process.exit(1);
  }
}

function invokeInternalDbRestoreViaTsx(envVars) {
  return new Promise((resolve) => {
    const tsxCli = path.join(ROOT_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const args = fs.existsSync(tsxCli)
      ? [tsxCli, __filename, '--internal-db-restore']
      : [__filename, '--internal-db-restore'];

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

  if (flags.internalDbRestore) {
    await runInternalDbScrubAndAudit();
    return;
  }

  if (flags.help) {
    printHelp();
    process.exit(0);
  }

  configureTempEnv(flags.dryRun);

  const { envExists, vars: envVars } = loadReadOnlyEnv();
  const minioPublicBucket = envVars.MINIO_BUCKET_PUBLIC || 'atelier-public';
  const minioGarmentsBucket = envVars.MINIO_BUCKET_GARMENTS || 'atelier-garments';
  const minioDocumentsBucket = envVars.MINIO_BUCKET_DOCUMENTS || 'atelier-documents';
  const minioPrivateTryonBucket =
    envVars.MINIO_BUCKET_PRIVATE_TRYON || 'atelier-private-tryon';
  const minioPublicUrl = String(
    envVars.MINIO_PUBLIC_URL || 'http://127.0.0.1:9000',
  ).replace(/\/+$/, '');
  const expectedAdminEmail = (
    envVars.ADMIN_BOOTSTRAP_EMAIL || DEFAULT_SUPER_ADMIN_EMAIL
  )
    .trim()
    .toLowerCase();

  const resolvedBackup = resolveBackupDir(
    flags.backupDir,
    minioPublicBucket,
    minioGarmentsBucket,
  );
  const { backupDir, backupPgRoot, backupMinioRoot, autoSelected } = resolvedBackup;

  const aiModelsBefore = snapshotTopLevelDir(AI_MODELS_DIR);
  const backupBefore = snapshotTopLevelDir(backupDir);

  console.log(
    `\n${ANSI.bold}${ANSI.brightYellow}================================================================================${ANSI.reset}`,
  );
  console.log(
    `${ANSI.bold}${ANSI.brightYellow}  TRYVIBE v9.0 — RESTORE DEMO CATALOG (0₫ CASHFLOW) ${flags.dryRun ? '(DRY-RUN · KHÔNG THAY ĐỔI DỮ LIỆU)' : '(THỰC THI)'}${ANSI.reset}`,
  );
  console.log(
    `${ANSI.bold}${ANSI.brightYellow}================================================================================${ANSI.reset}`,
  );
  logInfo(`Workspace         : ${ROOT_DIR}`);
  logInfo(`Temp/Tmp (D:)     : ${PROJECT_TMP_DIR}`);
  logInfo(
    `Backup Source     : ${backupDir} (${autoSelected ? 'tự động chọn bản pre-clean-slate-* mới nhất' : 'chỉ định qua --backup-dir'} · CHỈ ĐỌC)`,
  );
  logInfo(
    `AI Models Guard   : ${AI_MODELS_DIR} (${aiModelsBefore.exists ? `${aiModelsBefore.topLevelEntries.length} mục được bảo vệ tuyệt đối` : 'chưa tạo'})`,
  );
  logInfo(
    `Env & SePay Guard : ${envExists ? '.env tồn tại (GIỮ NGUYÊN 100%)' : 'chưa có .env (dùng mặc định .env.example)'} | MINIO_PUBLIC_URL=${minioPublicUrl}`,
  );

  // --------------------------------------------------------------------------
  // BƯỚC 1: Giải phóng cổng ứng dụng (3000..4010)
  // --------------------------------------------------------------------------
  logStep(1, 'Kiểm tra & giải phóng tiến trình đang giữ cổng ứng dụng (3000..4010)');
  const listening = findPidsListeningOnPorts(MANAGED_APP_PORTS);
  if (listening.length === 0) {
    logOk('Không có tiến trình nào đang chiếm cổng 3000..4010 (an toàn cho PGlite/SQLite).');
  } else if (flags.dryRun) {
    logWarn(
      `[DRY-RUN] Phát hiện ${listening.length} PID đang giữ cổng ứng dụng (sẽ dừng gọn khi chạy thật):`,
    );
    for (const item of listening) {
      logInfo(`  PID ${item.pid} -> cổng ${item.ports.join(', ')}`);
    }
  } else {
    for (const item of listening) {
      logInfo(`Đang dừng PID ${item.pid} (cổng ${item.ports.join(', ')})...`);
      killPidTree(item.pid);
    }
    await new Promise((r) => setTimeout(r, 700));
    const remaining = findPidsListeningOnPorts(MANAGED_APP_PORTS);
    if (remaining.length > 0) {
      for (const item of remaining) {
        killPidTree(item.pid);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    logOk(`Đã giải phóng ${listening.length} tiến trình trên các cổng 3000..4010.`);
  }

  // --------------------------------------------------------------------------
  // BƯỚC 2: Khôi phục chọn lọc MinIO (chỉ atelier-public & atelier-garments)
  // --------------------------------------------------------------------------
  logStep(
    2,
    `Khôi phục chọn lọc .local-minio/ (${minioPublicBucket}, ${minioGarmentsBucket} + .meta; giữ trống ${minioDocumentsBucket} & ${minioPrivateTryonBucket})`,
  );

  const FORBIDDEN_COPY_MINIO_BUCKETS = new Set([
    minioDocumentsBucket,
    minioPrivateTryonBucket,
  ]);

  const minioRestoreSpecs = [
    {
      label: minioPublicBucket,
      src: path.join(backupMinioRoot, minioPublicBucket),
      dest: path.join(LOCAL_MINIO_DIR, minioPublicBucket),
      required: true,
    },
    {
      label: minioGarmentsBucket,
      src: path.join(backupMinioRoot, minioGarmentsBucket),
      dest: path.join(LOCAL_MINIO_DIR, minioGarmentsBucket),
      required: true,
    },
    {
      label: `.meta/${minioPublicBucket}`,
      src: path.join(backupMinioRoot, '.meta', minioPublicBucket),
      dest: path.join(LOCAL_MINIO_DIR, '.meta', minioPublicBucket),
      required: false,
    },
    {
      label: `.meta/${minioGarmentsBucket}`,
      src: path.join(backupMinioRoot, '.meta', minioGarmentsBucket),
      dest: path.join(LOCAL_MINIO_DIR, '.meta', minioGarmentsBucket),
      required: false,
    },
  ];

  const backupDocStats = countFilesRecursive(
    path.join(backupMinioRoot, minioDocumentsBucket),
  );
  const backupPrivateStats = countFilesRecursive(
    path.join(backupMinioRoot, minioPrivateTryonBucket),
  );

  if (flags.dryRun) {
    for (const spec of minioRestoreSpecs) {
      const stats = countFilesRecursive(spec.src);
      logInfo(
        `[DRY-RUN] Sẽ copy ${spec.label}: ${stats.files} tệp (${formatBytes(stats.bytes)}) -> ${spec.dest}`,
      );
    }
    logInfo(
      `[DRY-RUN] Sẽ BỎ QUA ${minioDocumentsBucket} từ backup (${backupDocStats.files} biên lai/hóa đơn cũ bị loại bỏ) -> đảm bảo .local-minio/${minioDocumentsBucket} & .meta/${minioDocumentsBucket} = 0 tệp.`,
    );
    logInfo(
      `[DRY-RUN] Sẽ BỎ QUA ${minioPrivateTryonBucket} từ backup (${backupPrivateStats.files} tệp) -> đảm bảo .local-minio/${minioPrivateTryonBucket} & .meta/${minioPrivateTryonBucket} = 0 tệp.`,
    );
  } else {
    assertNotProtectedWritePath(LOCAL_MINIO_DIR, backupDir);
    fs.mkdirSync(path.join(LOCAL_MINIO_DIR, '.meta'), { recursive: true });

    for (const spec of minioRestoreSpecs) {
      if (FORBIDDEN_COPY_MINIO_BUCKETS.has(spec.label)) {
        throw new Error(`SAFETY ABORT: Refused to restore forbidden bucket ${spec.label}`);
      }
      if (!fs.existsSync(spec.src)) {
        if (spec.required) {
          throw new Error(`Thiếu thư mục MinIO bắt buộc trong backup: ${spec.src}`);
        }
        logWarn(`Không tìm thấy ${spec.label} trong backup — bỏ qua.`);
        continue;
      }
      replaceDirClean(spec.src, spec.dest, backupDir);
      const copied = countFilesRecursive(spec.dest);
      logOk(`Đã khôi phục ${spec.label} (${copied.files} tệp · ${formatBytes(copied.bytes)}).`);
    }

    // Strictly empty `atelier-documents` and `atelier-private-tryon` (and remove their .meta objects)
    ensureEmptyDir(path.join(LOCAL_MINIO_DIR, minioDocumentsBucket), backupDir);
    ensureEmptyDir(path.join(LOCAL_MINIO_DIR, minioPrivateTryonBucket), backupDir);
    removePathIfExists(
      path.join(LOCAL_MINIO_DIR, '.meta', minioDocumentsBucket),
      backupDir,
    );
    removePathIfExists(
      path.join(LOCAL_MINIO_DIR, '.meta', minioPrivateTryonBucket),
      backupDir,
    );
    logOk(
      `Đã khóa rỗng tuyệt đối ${minioDocumentsBucket} (0 tệp), ${minioPrivateTryonBucket} (0 tệp) và xóa sạch .meta tương ứng.`,
    );
  }

  // --------------------------------------------------------------------------
  // BƯỚC 3: Khôi phục chọn lọc 11 DB + Lọc sạch 100% Dòng tiền (= 0₫)
  // --------------------------------------------------------------------------
  logStep(
    3,
    'Khôi phục chọn lọc 6 DB sản phẩm/tồn kho/RAG & lọc sạch 100% bảng dòng tiền trên 11 DB',
  );

  const authDbDir = path.join(LOCAL_PGDATA_DIR, 'auth_db');
  const tryonSqlitePath = path.join(LOCAL_PGDATA_DIR, 'tryon_db.sqlite');

  if (flags.dryRun) {
    logInfo(
      `[DRY-RUN] GIỮ NGUYÊN TUYỆT ĐỐI (không ghi đè từ backup): auth_db (${isExistingDir(authDbDir) ? 'đang tồn tại' : 'chưa có'}) — sẽ xác minh users=1 (${expectedAdminEmail}, 0 điểm, 0₫ chi tiêu), roles=6, permissions>0, 0 non-owner/demo users.`,
    );
    logInfo(
      `[DRY-RUN] GIỮ SẠCH RỖNG (không ghi đè từ backup): order_db, notify_db (chỉ giữ system automation_flows), cart_db, tryon_db (${fs.existsSync(tryonSqlitePath) ? 'tryon_db.sqlite đang tồn tại' : 'chưa có'}) — xác minh 0 dòng kinh doanh/đơn/đánh giá/giỏ/tryon.`,
    );
    for (const dbName of RESTORE_DB_NAMES) {
      const srcDbDir = path.join(backupPgRoot, dbName);
      const destDbDir = path.join(LOCAL_PGDATA_DIR, dbName);
      if (!isExistingDir(srcDbDir)) {
        logWarn(
          `[DRY-RUN] ${dbName}: không có trong backup (sẽ khởi tạo rỗng nếu là DB tùy chọn).`,
        );
        continue;
      }
      const stats = countFilesRecursive(srcDbDir);
      const locks = listStaleLockFiles(srcDbDir);
      logInfo(
        `[DRY-RUN] Sẽ copy ${dbName} (${stats.files} tệp · ${formatBytes(stats.bytes)}) -> ${destDbDir}${locks.length > 0 ? ` | xóa tệp khóa cũ: ${locks.join(', ')}` : ''}`,
      );
    }
    logInfo(
      `[DRY-RUN] SQL Scrub catalog_db  : TRUNCATE [${CATALOG_SCRUB_TABLES.join(', ')}]; chuẩn hóa /media/atelier-hero-poster.webp -> ${minioPublicUrl}/${minioPublicBucket}/seed/atelier-hero-poster.webp; giữ nguyên 16 bảng sản phẩm/lookbook/mùa/gói quà.`,
    );
    logInfo(
      '[DRY-RUN] SQL Scrub media_db    : giữ nguyên media_assets & asset_spatial_metadata.',
    );
    logInfo(
      `[DRY-RUN] SQL Scrub inventory_db: giữ nguyên 5 bảng (warehouses, suppliers, supplier_sku_catalog, supplier_price_tiers, stock_levels với reserved/committed/in_transit/damaged=0); TRUNCATE ${INVENTORY_SCRUB_TABLES.length} bảng dòng tiền/PO/GRN/AP/giá vốn/sổ cái/BI + REFRESH 2 materialized views.`,
    );
    const { bankAccountLabel: sepayEinvoiceBankAccountDry } = resolveSePayFromEnv(envVars);
    logInfo(
      `[DRY-RUN] SQL Scrub payment_db  : giữ nguyên 7 bảng trưng bày/khuyến mãi/sê-ri VAT; xóa sạch ${PAYMENT_SCRUB_TABLES.length} bảng giao dịch/biên lai/VAT/KOL/hoa hồng; reset promotions.used_count=0, marketing_campaigns(budget=0,spent=0), flash_sale_items.flash_sold=0, einvoice_series(current_seq=0, seller_bank_account="${sepayEinvoiceBankAccountDry}"), hero_stage_slots poster URL -> MinIO.`,
    );
    logInfo(
      '[DRY-RUN] SQL Scrub rag_vector_db & rag_vector_db_copilot: giữ nguyên rag_documents; TRUNCATE mọi bảng chat/feedback/telemetry khác về 0.',
    );
  } else {
    assertNotProtectedWritePath(LOCAL_PGDATA_DIR, backupDir);
    if (!isExistingDir(authDbDir)) {
      throw new Error(
        `Không tìm thấy .local-pgdata/auth_db hiện hữu! Hãy chạy \`pnpm db:clean-slate\` trước để khởi tạo auth_db tối giản (1 SUPER_ADMIN).`,
      );
    }

    for (const dbName of RESTORE_DB_NAMES) {
      if (FORBIDDEN_OVERWRITE_DB_NAMES.has(dbName)) {
        throw new Error(`SAFETY ABORT: Refused to overwrite protected DB ${dbName}!`);
      }
      const srcDbDir = path.join(backupPgRoot, dbName);
      const destDbDir = path.join(LOCAL_PGDATA_DIR, dbName);
      if (!isExistingDir(srcDbDir)) {
        if (REQUIRED_BACKUP_DB_NAMES.includes(dbName)) {
          throw new Error(`Thiếu DB bắt buộc trong backup: ${srcDbDir}`);
        }
        logWarn(`Không tìm thấy ${dbName} trong backup — bỏ qua copy.`);
        continue;
      }

      replaceDirClean(srcDbDir, destDbDir, backupDir);
      const removedLocks = removeStaleLockFiles(destDbDir, backupDir);
      const stats = countFilesRecursive(destDbDir);
      logOk(
        `Đã copy ${dbName} (${stats.files} tệp · ${formatBytes(stats.bytes)})${removedLocks.length > 0 ? ` · xóa lock cũ: ${removedLocks.join(', ')}` : ''}.`,
      );
    }

    logOk(
      'Giữ nguyên tuyệt đối .local-pgdata/auth_db và KHÔNG ghi đè order_db, notify_db, cart_db, tryon_db từ backup.',
    );

    // Clean any stale PID/socket lock files left by force-killed local processes on untouched PGlite dirs
    for (const preservedDb of ['auth_db', 'order_db', 'notify_db', 'cart_db']) {
      const preservedDir = path.join(LOCAL_PGDATA_DIR, preservedDb);
      if (isExistingDir(preservedDir)) {
        const cleaned = removeStaleLockFiles(preservedDir, backupDir);
        if (cleaned.length > 0) {
          logInfo(`Đã dọn tệp khóa tiến trình cũ trên ${preservedDb}: ${cleaned.join(', ')}`);
        }
      }
    }
  }

  // --------------------------------------------------------------------------
  // BƯỚC 4: Xóa cache Redis (và Meilisearch nếu đang chạy)
  // --------------------------------------------------------------------------
  logStep(4, 'Xóa cache Redis (nếu đang chạy) & kiểm tra Meilisearch');
  const redisHost = envVars.REDIS_HOST || '127.0.0.1';
  const redisPort = Number(envVars.REDIS_PORT || '6379') || 6379;
  const meiliHost = envVars.MEILISEARCH_HOST || 'http://127.0.0.1:7700';
  const pgHost = envVars.POSTGRES_HOST || '127.0.0.1';
  const pgPort = Number(envVars.POSTGRES_PORT || '5432') || 5432;

  const [redisUp, pgUp] = await Promise.all([
    isTcpReachable(redisHost, redisPort, 500),
    isTcpReachable(pgHost, pgPort, 500),
  ]);

  if (pgUp) {
    logWarn(
      `Phát hiện cổng PostgreSQL ${pgHost}:${pgPort} đang mở — script này thao tác trực tiếp trên PGlite cục bộ (.local-pgdata/) để bảo đảm đồng bộ với bản sao lưu.`,
    );
  }

  if (flags.dryRun) {
    logInfo(
      `[DRY-RUN] Redis (${redisHost}:${redisPort}): ${redisUp ? 'ONLINE -> sẽ gửi FLUSHALL' : 'OFFLINE -> bỏ qua'}`,
    );
    logInfo(
      `[DRY-RUN] Meilisearch (${meiliHost}): nếu đang chạy sẽ dọn index cũ; dịch vụ catalog-lookbook sẽ tự đồng bộ sản phẩm khi khởi động.`,
    );
  } else {
    if (redisUp) {
      const redisRes = await flushRedisIfReachable(
        redisHost,
        redisPort,
        envVars.REDIS_PASSWORD || '',
      );
      if (redisRes.flushed) {
        logOk(`Redis (${redisHost}:${redisPort}) -> FLUSHALL thành công.`);
      } else {
        logWarn(
          `Redis (${redisHost}:${redisPort}) đang chạy nhưng không thể FLUSHALL (${redisRes.reason}).`,
        );
      }
    } else {
      logInfo(`Redis (${redisHost}:${redisPort}) đang tắt — không có cache cũ tồn đọng.`);
    }

    const meiliRes = await flushMeilisearchIfReachable(
      meiliHost,
      envVars.MEILISEARCH_MASTER_KEY || '',
    );
    if (meiliRes.reachable) {
      logOk(
        `Meilisearch (${meiliHost}) -> đã dọn ${meiliRes.clearedIndexes} index cũ (catalog-lookbook sẽ tự đồng bộ sản phẩm khi khởi động).`,
      );
    } else {
      logInfo(
        `Meilisearch (${meiliHost}) đang tắt — catalog-lookbook sẽ tự đồng bộ index khi khởi động.`,
      );
    }
  }

  // --------------------------------------------------------------------------
  // BƯỚC 5: Chạy giao dịch SQL lọc sạch 0₫ & Kiểm toán nghiêm ngặt 11 DB + MinIO
  // --------------------------------------------------------------------------
  logStep(
    5,
    'Chạy giao dịch SQL lọc sạch 0₫ & Kiểm toán nghiêm ngặt 11 DB + MinIO + SePay',
  );

  if (flags.dryRun) {
    logInfo(
      '[DRY-RUN] Bước 5 sẽ thực thi giao dịch SQL lọc dòng tiền qua `tsx` và kiểm toán tự động 11 DB + 4 bucket MinIO:',
    );
    logInfo(
      `  • Bắt buộc > 0 : catalog_db.products, catalog_db.skus, media_db.media_assets, inventory_db.warehouses, inventory_db.stock_levels (available_qty > 0), rag_vector_db.rag_documents, .local-minio/${minioPublicBucket}, .local-minio/${minioGarmentsBucket}`,
    );
    logInfo(
      `  • Bắt buộc = 1 : auth_db.users (${expectedAdminEmail} · SUPER_ADMIN · 0 điểm · 0₫ chi tiêu), roles=6, permissions>0, demoUsers=0`,
    );
    logInfo(
      `  • Bắt buộc = 0 : 100% bảng dòng tiền/đơn hàng/RMA/thanh toán/biên lai/hóa đơn VAT/PO/GRN/công nợ NCC/giá vốn/KOL/đánh giá/giỏ hàng/try-on/chat & .local-minio/${minioDocumentsBucket} & .local-minio/${minioPrivateTryonBucket}`,
    );
    const { accountNo: sepayExpectedAccountNoDry } = resolveSePayFromEnv(envVars);
    logInfo(
      `  • SePay MB Bank: payment_db.einvoice_series.seller_bank_account chứa "${sepayExpectedAccountNoDry}" & current_seq=0`,
    );
    logOk(
      `[DRY-RUN] Bảo vệ AI Models (${AI_MODELS_DIR}) & Backup gốc (${backupDir}) — KHÔNG BAO GIỜ BỊ SỬA/XÓA.`,
    );
    console.log(
      `\n${ANSI.bold}${ANSI.brightGreen}[DRY-RUN COMPLETE]${ANSI.reset} Không có tệp, tiến trình hay cơ sở dữ liệu nào bị thay đổi.\n`,
    );
    return;
  }

  const dbRes = await invokeInternalDbRestoreViaTsx(envVars);
  if (!dbRes.ok) {
    throw new Error(
      `Bước 5 lọc SQL & kiểm toán 11 DB thất bại (exit=${dbRes.code}).`,
    );
  }

  // Final MinIO Bucket Audit Table
  const minioAuditSpecs = [
    {
      name: minioPublicBucket,
      dir: path.join(LOCAL_MINIO_DIR, minioPublicBucket),
      expect: 'NON_EMPTY',
    },
    {
      name: minioGarmentsBucket,
      dir: path.join(LOCAL_MINIO_DIR, minioGarmentsBucket),
      expect: 'NON_EMPTY',
    },
    {
      name: minioDocumentsBucket,
      dir: path.join(LOCAL_MINIO_DIR, minioDocumentsBucket),
      expect: 'EMPTY',
    },
    {
      name: minioPrivateTryonBucket,
      dir: path.join(LOCAL_MINIO_DIR, minioPrivateTryonBucket),
      expect: 'EMPTY',
    },
    {
      name: `.meta/${minioDocumentsBucket}`,
      dir: path.join(LOCAL_MINIO_DIR, '.meta', minioDocumentsBucket),
      expect: 'EMPTY',
    },
    {
      name: `.meta/${minioPrivateTryonBucket}`,
      dir: path.join(LOCAL_MINIO_DIR, '.meta', minioPrivateTryonBucket),
      expect: 'EMPTY',
    },
  ];

  const minioFailures = [];
  console.log(
    `${ANSI.bold}  ${'MINIO BUCKET'.padEnd(28)} | ${'FILES'.padStart(6)} | ${'SIZE'.padStart(10)} | ${'EXPECTED'.padEnd(9)} | STATUS${ANSI.reset}`,
  );
  console.log(
    `  ${'-'.repeat(28)}-+-${'-'.repeat(6)}-+-${'-'.repeat(10)}-+-${'-'.repeat(9)}-+-------`,
  );
  for (const item of minioAuditSpecs) {
    const stats = countFilesRecursive(item.dir);
    const passed =
      item.expect === 'NON_EMPTY' ? stats.files > 0 : stats.files === 0;
    if (!passed) {
      minioFailures.push(
        `MinIO ${item.name}: files=${stats.files} (expected ${item.expect})`,
      );
    }
    const statusColored = passed
      ? `${ANSI.green}PASS${ANSI.reset}`
      : `${ANSI.red}FAIL${ANSI.reset}`;
    console.log(
      `  ${item.name.padEnd(28)} | ${String(stats.files).padStart(6)} | ${formatBytes(stats.bytes).padStart(10)} | ${item.expect.padEnd(9)} | ${statusColored}`,
    );
  }
  console.log('');

  if (minioFailures.length > 0) {
    throw new Error(`Kiểm toán MinIO thất bại: ${minioFailures.join('; ')}`);
  }

  // Final Protected Directories Integrity Guard
  const aiModelsAfter = snapshotTopLevelDir(AI_MODELS_DIR);
  const aiModelsIntact =
    aiModelsBefore.exists === aiModelsAfter.exists &&
    aiModelsBefore.topLevelEntries.length === aiModelsAfter.topLevelEntries.length &&
    aiModelsBefore.topLevelEntries.every((n, i) => n === aiModelsAfter.topLevelEntries[i]);
  if (!aiModelsIntact) {
    throw new Error('CẢNH BÁO: Trạng thái .project-data/ai-models thay đổi bất thường!');
  }

  const backupAfter = snapshotTopLevelDir(backupDir);
  const backupIntact =
    backupBefore.exists === backupAfter.exists &&
    backupBefore.topLevelEntries.length === backupAfter.topLevelEntries.length &&
    backupBefore.topLevelEntries.every((n, i) => n === backupAfter.topLevelEntries[i]);
  if (!backupIntact) {
    throw new Error(`CẢNH BÁO: Thư mục backup gốc ${backupDir} thay đổi bất thường!`);
  }

  logOk(
    `Kiểm toán AI Models (${AI_MODELS_DIR}): NGUYÊN VẸN 100% (${aiModelsAfter.topLevelEntries.length} mục).`,
  );
  logOk(`Kiểm toán Backup gốc (${backupDir}): NGUYÊN VẸN 100% (chỉ đọc).`);

  console.log(
    `\n${ANSI.bold}${ANSI.brightGreen}================================================================================${ANSI.reset}`,
  );
  console.log(
    `${ANSI.bold}${ANSI.brightGreen}  [RESTORE PASS] KHÔI PHỤC SẢN PHẨM DEMO THÀNH CÔNG — 100% DÒNG TIỀN = 0₫${ANSI.reset}`,
  );
  console.log(
    `${ANSI.bold}${ANSI.brightGreen}================================================================================${ANSI.reset}`,
  );
  console.log(`  • Nguồn sao lưu (chỉ đọc) : ${backupDir}`);
  console.log(`  • SUPER_ADMIN giữ nguyên  : ${expectedAdminEmail} (0 điểm · 0₫ chi tiêu)`);
  const { bankAccountLabel: sepayEinvoiceBankAccountFinal } = resolveSePayFromEnv(envVars);
  console.log(`  • Tài khoản SePay / VAT   : ${sepayEinvoiceBankAccountFinal}`);
  console.log(
    '  • Bước tiếp theo          : Chạy `./run --local` để khởi động hệ thống với sản phẩm demo & 0₫ dòng tiền.\n',
  );
}

main().catch((err) => {
  logErr(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
