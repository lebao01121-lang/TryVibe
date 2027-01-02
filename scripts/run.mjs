#!/usr/bin/env node
/**
 * ============================================================================
 * TryVibe · fashion-atelier-ai-platform (v9.0) — Unified Launcher (`./run`)
 * ============================================================================
 * Zero external npm dependencies (Node.js built-ins `node:*` ONLY) so `./run`
 * works cleanly even BEFORE `pnpm install` on Git Bash, WSL, Linux, macOS,
 * Windows PowerShell (`./run` / `.\run.ps1`), Windows CMD (`run` / `.\run`),
 * and Antigravity chat slash command (`/run`).
 *
 * Flags:
 *   ./run                 Full 6-step boot + Local Ollama AI + live color logs
 *   ./run --reset         Reset volumes / local DBs & MinIO cleanly (no demo seed), migrate & run
 *   ./run --status        Print live status table for infra + Ollama + ports 3000..4019
 *   ./run --down          Free ports 3000..4019 and run `docker compose down`
 *   ./run --verify        Run full TryVibe v9.0 gates (`eval:ai`, `verify:ui`, `verify:db`, `verify:arch`, `git:check-safe`)
 *   ./run --smoke-test    Full Step 1..6 boot, verify 100% endpoints 200 OK, clean exit 0
 *   ./run --docker        Require Docker Desktop strictly (exit 1 if unavailable)
 *   ./run --local         Explicitly use Local Dev Harness (no Docker required)
 *   ./run --tryon-dev     Lightweight 8-service mode (Storefront + AI Try-On, 16 GB RAM safe)
 *   ./run --no-vton-worker Skip spawning ai-tryon-worker :4019 (~540 MB RAM saved for web/commerce dev)
 *   ./run --turbopack     Explicitly use Turbopack for Next.js dev portals (default in dev/hybrid mode)
 *   ./run --webpack       Force Webpack bundler for Next.js dev portals (or set TRYVIBE_NEXT_WEBPACK=1)
 *   ./run --dev           Run Next.js & services in hot-reload `dev` mode
 *   ./run --prod          Run built Next.js portals (`next start`) + built backend `dist`
 *   ./run --tunnel        Production fast-start for Internet / VS Code Dev Tunnels (`next start` + BFF/MinIO proxy env)
 *   ./run --build         Force rebuild `.next` portals & backend `dist` before starting
 *   ./run --help          Print detailed usage instructions
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { loadDotEnv, ROOT_DIR } from './_lib.mjs';

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';
const COMPOSE_FILE = path.join(ROOT_DIR, 'infra', 'docker-compose.yml');
const PROJECT_DATA_DIR = path.join(ROOT_DIR, '.project-data');
const NODE_MODULES_PLATFORM_MARKER = path.join(PROJECT_DATA_DIR, 'node-modules-platform.json');
const PROJECT_STORAGE_DIRS = {
  tmp: path.join(PROJECT_DATA_DIR, 'tmp'),
  uvCache: path.join(PROJECT_DATA_DIR, 'uv-cache'),
  pipCache: path.join(PROJECT_DATA_DIR, 'pip-cache'),
  hfHome: path.join(PROJECT_DATA_DIR, 'hf-home'),
  gradioTemp: path.join(PROJECT_DATA_DIR, 'gradio-tmp'),
  aiModels: path.join(PROJECT_DATA_DIR, 'ai-models'),
  torchHome: path.join(PROJECT_DATA_DIR, 'ai-models', 'torch'),
  u2netHome: path.join(PROJECT_DATA_DIR, 'ai-models', 'u2net'),
  u2netModels: path.join(PROJECT_DATA_DIR, 'ai-models', 'u2net', 'models'),
  turboCache: path.join(PROJECT_DATA_DIR, 'turbo-cache'),
  pnpmStore: path.join(PROJECT_DATA_DIR, 'pnpm', 'store'),
  pnpmCache: path.join(PROJECT_DATA_DIR, 'pnpm', 'cache'),
  secrets: path.join(PROJECT_DATA_DIR, 'secrets'),
};

const CHAT_CRYPTO_LOCAL_SECRETS_FILE = path.join(
  PROJECT_STORAGE_DIRS.secrets,
  'chat-crypto.local.json',
);
const LOCAL_PG16_BIN_DIR = path.join(
  PROJECT_DATA_DIR,
  'postgres16-app',
  'Postgres.app',
  'Contents',
  'Versions',
  '16',
  'bin',
);
const LOCAL_PG16_DATA_DIR = path.join(PROJECT_DATA_DIR, 'postgres16-data');

function hasEnvSecretConfigured(envVars, keyName) {
  const direct = String(envVars?.[keyName] ?? '').trim();
  if (direct.length > 0) return true;
  const filePath = String(envVars?.[`${keyName}_FILE`] ?? '').trim();
  return filePath.length > 0;
}

/**
 * Ensures `CHAT_STORAGE_MASTER_KEY`, `CHAT_INTEGRITY_HMAC_SECRET`, and
 * `CHAT_BLIND_INDEX_SECRET` are available in `envVars` for `mcp-copilot` (:4010)
 * across default `/run`, `--prod`, and `--tunnel` boots (including if
 * `NODE_ENV=production` is active). Any key already set in `.env` / `process.env`
 * is preserved; missing keys are loaded from or atomically generated into
 * `.project-data/secrets/chat-crypto.local.json` (gitignored, identical schema
 * to `@atelier/ai-harness` `resolveChatCryptoKeyring`).
 */
function ensureLocalChatCryptoKeys(envVars) {
  const keyNames = [
    'CHAT_STORAGE_MASTER_KEY',
    'CHAT_INTEGRITY_HMAC_SECRET',
    'CHAT_BLIND_INDEX_SECRET',
  ];
  const missingKeys = keyNames.filter((k) => !hasEnvSecretConfigured(envVars, k));
  if (missingKeys.length === 0) {
    return { source: 'env', created: false, filePath: null };
  }

  const targetPath =
    String(envVars.CHAT_CRYPTO_LOCAL_SECRETS_PATH ?? '').trim() ||
    CHAT_CRYPTO_LOCAL_SECRETS_FILE;
  const resolvedPath = path.resolve(targetPath);

  let existing = {};
  if (fs.existsSync(resolvedPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        existing = parsed;
      }
    } catch {
      existing = {};
    }
  }

  const readExistingKey = (upperKey, camelKey) => {
    const u = typeof existing[upperKey] === 'string' ? existing[upperKey].trim() : '';
    if (u) return u;
    const c = typeof existing[camelKey] === 'string' ? existing[camelKey].trim() : '';
    return c || '';
  };

  let masterHex = readExistingKey('CHAT_STORAGE_MASTER_KEY', 'storageMasterKey');
  let integrityHex = readExistingKey('CHAT_INTEGRITY_HMAC_SECRET', 'integrityHmacSecret');
  let blindHex = readExistingKey('CHAT_BLIND_INDEX_SECRET', 'blindIndexSecret');
  let created = false;

  if (!masterHex || !integrityHex || !blindHex) {
    const parsedVersion = Number.parseInt(
      String(envVars.CHAT_CRYPTO_KEY_VERSION ?? '1').trim(),
      10,
    );
    const activeKeyVersion =
      Number.isInteger(parsedVersion) && parsedVersion >= 1 ? parsedVersion : 1;
    masterHex = masterHex || crypto.randomBytes(32).toString('hex');
    integrityHex = integrityHex || crypto.randomBytes(32).toString('hex');
    blindHex = blindHex || crypto.randomBytes(32).toString('hex');

    const payload = {
      version: 1,
      CHAT_CRYPTO_KEY_VERSION: activeKeyVersion,
      CHAT_STORAGE_MASTER_KEY: masterHex,
      CHAT_INTEGRITY_HMAC_SECRET: integrityHex,
      CHAT_BLIND_INDEX_SECRET: blindHex,
      createdAt: new Date().toISOString(),
    };

    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    const tmpFile = `${resolvedPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      fs.renameSync(tmpFile, resolvedPath);
      created = true;
    } catch {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore cleanup failure
      }
      if (fs.existsSync(resolvedPath)) {
        const raced = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
        masterHex = String(raced?.CHAT_STORAGE_MASTER_KEY || masterHex).trim();
        integrityHex = String(raced?.CHAT_INTEGRITY_HMAC_SECRET || integrityHex).trim();
        blindHex = String(raced?.CHAT_BLIND_INDEX_SECRET || blindHex).trim();
      }
    }
  }

  const resolvedMap = {
    CHAT_STORAGE_MASTER_KEY: masterHex,
    CHAT_INTEGRITY_HMAC_SECRET: integrityHex,
    CHAT_BLIND_INDEX_SECRET: blindHex,
  };
  for (const keyName of missingKeys) {
    envVars[keyName] = resolvedMap[keyName];
  }
  if (!String(envVars.CHAT_CRYPTO_KEY_VERSION ?? '').trim()) {
    envVars.CHAT_CRYPTO_KEY_VERSION = String(
      existing.CHAT_CRYPTO_KEY_VERSION || 1,
    );
  }
  return { source: 'local-file', created, filePath: resolvedPath };
}

function configureProjectLocalStorageEnv() {
  for (const dir of Object.values(PROJECT_STORAGE_DIRS)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const overrides = {
    TEMP: PROJECT_STORAGE_DIRS.tmp,
    TMP: PROJECT_STORAGE_DIRS.tmp,
    TMPDIR: PROJECT_STORAGE_DIRS.tmp,
    UV_CACHE_DIR: PROJECT_STORAGE_DIRS.uvCache,
    PIP_CACHE_DIR: PROJECT_STORAGE_DIRS.pipCache,
    HF_HOME: PROJECT_STORAGE_DIRS.hfHome,
    TORCH_HOME: PROJECT_STORAGE_DIRS.torchHome,
    GRADIO_TEMP_DIR: PROJECT_STORAGE_DIRS.gradioTemp,
    U2NET_HOME: PROJECT_STORAGE_DIRS.u2netHome,
    REMBG_HOME: PROJECT_STORAGE_DIRS.u2netHome,
    TURBO_CACHE_DIR: PROJECT_STORAGE_DIRS.turboCache,
  };
  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }
  return overrides;
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  brightRed: '\x1b[91m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
  brightBlue: '\x1b[94m',
  brightMagenta: '\x1b[95m',
  brightCyan: '\x1b[96m',
};

const DOCKER_PERSISTENT_CONTAINERS = [
  'atelier-postgres',
  'atelier-redis',
  'atelier-meilisearch',
  'atelier-rabbitmq',
  'atelier-minio',
  'atelier-mailpit',
  'atelier-nginx',
];
const DOCKER_INIT_CONTAINER = 'atelier-minio-mc';

const MANAGED_APP_PORTS = [
  3000, 3001,
  4000, 4001, 4002, 4003, 4004, 4005, 4006, 4007, 4008, 4009, 4010, 4019,
];

const TRYON_DEV_PORTS = new Set([3000, 4000, 4001, 4002, 4003, 4005, 4009, 4019]);

function resolveMailpitSmtpPort(envVars = {}) {
  const parsed = Number.parseInt(String(envVars?.MAILPIT_SMTP_PORT ?? '').trim() || '1025', 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 1025;
}

function resolveMailpitUiPort(envVars = {}) {
  const parsed = Number.parseInt(String(envVars?.MAILPIT_UI_PORT ?? '').trim() || '8025', 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 8025;
}

const INFRA_PORTS = [
  { name: 'PostgreSQL 16 (pgvector)', port: 5432, dockerOnly: false },
  { name: 'Redis 7', port: 6379, dockerOnly: false },
  { name: 'Meilisearch', port: 7700, dockerOnly: false },
  { name: 'RabbitMQ AMQP', port: 5672, dockerOnly: true },
  { name: 'RabbitMQ Management/DLQ', port: 15672, dockerOnly: false },
  { name: 'MinIO S3 API', port: 9000, dockerOnly: false },
  { name: 'MinIO Console', port: 9001, dockerOnly: true },
  { name: 'Mailpit SMTP', port: 1025, envKey: 'MAILPIT_SMTP_PORT', dockerOnly: false },
  { name: 'Mailpit Webmail (2FA)', port: 8025, envKey: 'MAILPIT_UI_PORT', dockerOnly: false },
  { name: 'Nginx HTTP / HTTPS', port: 80, dockerOnly: true },
];

// ============================================================================
// Argument Parsing & Help
// ============================================================================
function parseArgs(argv) {
  const flags = new Set(argv.map((a) => a.trim()).filter(Boolean));
  const tunnelMode = flags.has('--tunnel');
  return {
    help: flags.has('--help') || flags.has('-h'),
    setup: flags.has('--setup') || flags.has('--install-deps'),
    reset: flags.has('--reset'),
    status: flags.has('--status'),
    down: flags.has('--down') || flags.has('--stop'),
    stopPg: flags.has('--stop-pg'),
    verify: flags.has('--verify'),
    smokeTest: flags.has('--smoke-test'),
    strictDocker: flags.has('--docker') || flags.has('--strict-docker'),
    forceLocal: flags.has('--local'),
    tryonDev: flags.has('--tryon-dev'),
    noVtonWorker: flags.has('--no-vton-worker'),
    turbopack: flags.has('--turbopack'),
    webpack: flags.has('--webpack'),
    devMode: flags.has('--dev') && !tunnelMode,
    prodMode: flags.has('--prod') || flags.has('--production') || tunnelMode,
    tunnel: tunnelMode,
    lan: flags.has('--lan'),
    forceBuild: flags.has('--build'),
  };
}

function printHelp() {
  console.log(`
${ANSI.bold}${ANSI.brightYellow}========================================================================${ANSI.reset}
${ANSI.bold}  TryVibe · fashion-atelier-ai-platform (v9.0) — Trình khởi chạy ./run${ANSI.reset}
${ANSI.bold}${ANSI.brightYellow}========================================================================${ANSI.reset}

${ANSI.bold}Cách dùng:${ANSI.reset}
  Git Bash / WSL / Linux / macOS :  ${ANSI.cyan}./run [cờ]${ANSI.reset}
  Windows PowerShell             :  ${ANSI.cyan}./run [cờ]${ANSI.reset}  hoặc  ${ANSI.cyan}.\\run.ps1 [cờ]${ANSI.reset}
  Windows CMD                    :  ${ANSI.cyan}run [cờ]${ANSI.reset}    hoặc  ${ANSI.cyan}.\\run.cmd [cờ]${ANSI.reset}

${ANSI.bold}Các cờ hỗ trợ:${ANSI.reset}
  ${ANSI.green}(không truyền cờ)${ANSI.reset}   Chế độ Hybrid mặc định: Hạ tầng + Local Ollama AI + 12 Backend chạy bản dist
                      nhẹ RAM + 2 Giao diện (:3000 & :3001) chạy ${ANSI.cyan}next dev --turbopack${ANSI.reset} Hot-Reload nhanh!
  ${ANSI.green}--dev${ANSI.reset}               Bật Hot-Reload toàn phần cho cả Backend (tsx watch) lẫn 2 Giao diện (next dev).
  ${ANSI.green}--turbopack${ANSI.reset}         Bật Turbopack cho 2 cổng Next.js dev (mặc định; ghi đè TRYVIBE_NEXT_WEBPACK=1).
  ${ANSI.green}--webpack${ANSI.reset}           Chuyển 2 cổng Next.js dev về Webpack (hoặc đặt biến ${ANSI.cyan}TRYVIBE_NEXT_WEBPACK=1${ANSI.reset}).
  ${ANSI.green}--prod${ANSI.reset}              Ép chạy chế độ Production tĩnh (next build + next start) cho 2 Giao diện.
  ${ANSI.green}--tunnel${ANSI.reset}            Chế độ Production Fast-Start tối ưu chia sẻ Internet qua ${ANSI.cyan}VS Code Dev Tunnels${ANSI.reset}:
                      bật ${ANSI.cyan}next start${ANSI.reset} cho cả :3000 & :3001 (tự build ${ANSI.cyan}.next${ANSI.reset} nếu thiếu/cũ), bơm sẵn
                      ${ANSI.cyan}BFF_INTERNAL_URL=http://127.0.0.1:4000${ANSI.reset} & ${ANSI.cyan}MINIO_INTERNAL_URL=http://127.0.0.1:9000${ANSI.reset}
                      — chỉ cần forward đúng 2 cổng ${ANSI.bold}3000 & 3001${ANSI.reset} trong tab Ports của VS Code!
  ${ANSI.green}--build${ANSI.reset}             Ép build lại toàn bộ ${ANSI.cyan}packages/*${ANSI.reset}, backend ${ANSI.cyan}dist${ANSI.reset} và ${ANSI.cyan}.next${ANSI.reset} (kết hợp tốt với ${ANSI.cyan}--tunnel${ANSI.reset}/${ANSI.cyan}--prod${ANSI.reset}).
  ${ANSI.green}--no-vton-worker${ANSI.reset}    Bỏ qua khởi chạy ${ANSI.cyan}ai-tryon-worker :4019${ANSI.reset} (tiết kiệm ~540 MB RAM khi code web/CSKH/commerce).
  ${ANSI.green}--reset${ANSI.reset}             Xóa sạch volume/DB cục bộ (.local-pgdata) & object trong .local-minio,
                      dựng lại 10 DB cô lập sạch (chỉ RBAC + SUPER_ADMIN, không nạp dữ liệu mẫu).
                      (Để sao lưu trước khi làm sạch toàn bộ, dùng: ${ANSI.cyan}pnpm db:clean-slate${ANSI.reset})
  ${ANSI.green}--status${ANSI.reset}            In bảng kiểm tra nhanh trạng thái Hạ tầng, Ollama, VTON & 14 cổng 3000..4019.
  ${ANSI.green}--down / --stop${ANSI.reset}     Giải phóng sạch cổng 3000..4019 và tắt cụm Docker (giữ PostgreSQL :5432 & Ollama :11434; thêm ${ANSI.cyan}--stop-pg${ANSI.reset} để dừng cả :5432).
  ${ANSI.green}--verify${ANSI.reset}            Chạy trọn bộ 5 cổng kiểm định v9.0 (${ANSI.cyan}eval:ai, verify:ui, verify:db, verify:arch, git:check-safe${ANSI.reset}).
  ${ANSI.green}--smoke-test${ANSI.reset}        Chạy trọn Bước 1 -> Bước 6, xác minh toàn bộ cổng trả ${ANSI.green}200 OK${ANSI.reset},
                      in bảng xanh rồi tự động tắt gọn tiến trình (exit 0).
  ${ANSI.green}--docker${ANSI.reset}            Ép bắt buộc Docker Desktop phải đang bật (thoát mã 1 nếu không có).
  ${ANSI.green}--local${ANSI.reset}             Chạy chủ động bằng Local Dev Harness (không cần Docker Desktop).
  ${ANSI.green}--tryon-dev${ANSI.reset}         Chế độ tiết kiệm RAM 16 GB: chỉ bật 8 dịch vụ cốt lõi cho Storefront + AI Try-On
                      (3000, 4000, 4001, 4002, 4003, 4005, 4009, 4019 GPU Worker) + Local Infra Harness.
  ${ANSI.green}--setup${ANSI.reset}             Kiểm tra & tự cài đặt môi trường thiếu (Node, pnpm, uv, Python 3.12, Ollama),
                      đồng bộ \`node_modules\`, Python \`.venv\`, build \`packages/*\` và chạy migration rồi thoát.
  ${ANSI.green}--help, -h${ANSI.reset}          Hiển thị hướng dẫn chi tiết này.

${ANSI.bold}Bản đồ 14 Cổng Ứng Dụng (Kiến trúc v9.0 · 2 Portals):${ANSI.reset}
  3000  Storefront (Khách hàng · 3D Rack · Outfit Studio · AI Try-On)
  3001  Admin Portal (Quản trị nội bộ · Thu mua nội bộ · MCP Copilot · AI Ops & *.dlq)
  4000  Fashion BFF, API Gateway & Socket.io /realtime Hub
  4001  auth-customer       (auth_db)     | 4006  order-rma       (order_db)
  4002  catalog-lookbook    (catalog_db)  | 4007  payment-promo   (payment_db)
  4003  media-pipeline      (media_db)    | 4008  notify-review   (notify_db)
  4004  inventory           (inventory_db)| 4009  ai-tryon Python (tryon_db)
  4005  cart-outfit         (cart_db)     | 4010  mcp-copilot     (rag_vector_db)
  4019  ai-tryon-worker     (100% Offline CatVTON 4GB GPU Worker trên ổ D:)
`);
}

// ============================================================================
// Low-level Shell, Env, Port & HTTP Helpers (Zero external deps)
// ============================================================================
function logStep(stepNo, title) {
  console.log(`\n${ANSI.bold}${ANSI.cyan}[BƯỚC ${stepNo}/6]${ANSI.reset} ${ANSI.bold}${title}${ANSI.reset}`);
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

function probeCommand(cmd, args = ['--version'], timeout = 5000) {
  try {
    const isWinCmd = IS_WIN && (cmd === 'pnpm' || cmd === 'npm');
    const execCmd = isWinCmd ? 'cmd.exe' : cmd;
    const execArgs = isWinCmd ? ['/d', '/c', cmd, ...args] : args;
    const res = spawnSync(execCmd, execArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      windowsHide: true,
    });
    if (res.error) return { found: false, ok: false, output: res.error.message };
    return {
      found: true,
      ok: res.status === 0,
      status: res.status,
      output: (res.stdout || res.stderr || '').trim(),
    };
  } catch (err) {
    return { found: false, ok: false, output: err instanceof Error ? err.message : String(err) };
  }
}

function sanitizeCrossPlatformEnvPaths(envVars) {
  if (IS_WIN) return [];
  const winDriveRe = /^[A-Za-z]:[\\/]/;
  const fallbacks = {
    TRYON_TMP_DIR: PROJECT_STORAGE_DIRS.tmp,
    TRYON_MODELS_DIR: PROJECT_STORAGE_DIRS.aiModels,
    GRADIO_TEMP_DIR: PROJECT_STORAGE_DIRS.gradioTemp,
    LOCAL_VTON_MODELS_DIR: PROJECT_STORAGE_DIRS.aiModels,
    LOCAL_VTON_LORA_PATH: path.join(
      PROJECT_STORAGE_DIRS.aiModels,
      'tryvibe-vton-lora',
      'tryvibe_catvton_lora.safetensors',
    ),
    LOCAL_VTON_SEGFORMER_ONNX: path.join(
      PROJECT_STORAGE_DIRS.aiModels,
      'segformer-clothes',
      'segformer_b2_clothes.onnx',
    ),
    HF_HOME: PROJECT_STORAGE_DIRS.hfHome,
    TORCH_HOME: PROJECT_STORAGE_DIRS.torchHome,
    UV_CACHE_DIR: PROJECT_STORAGE_DIRS.uvCache,
    PIP_CACHE_DIR: PROJECT_STORAGE_DIRS.pipCache,
  };
  const remapped = [];
  for (const [key, fallbackPath] of Object.entries(fallbacks)) {
    const val = String(envVars[key] ?? '').trim();
    if (val && winDriveRe.test(val)) {
      envVars[key] = fallbackPath;
      remapped.push(key);
    }
  }
  return remapped;
}

function getCurrentPlatformKey() {
  return `${process.platform}-${process.arch}`;
}

function inspectNodeModulesState() {
  const nmDir = path.join(ROOT_DIR, 'node_modules');
  if (!fs.existsSync(nmDir)) {
    return { needsInstall: true, reason: 'missing' };
  }

  let recordedPlatform = null;
  if (fs.existsSync(NODE_MODULES_PLATFORM_MARKER)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(NODE_MODULES_PLATFORM_MARKER, 'utf8'));
      if (parsed && typeof parsed.platformKey === 'string') {
        recordedPlatform = parsed.platformKey;
      }
    } catch {
      recordedPlatform = null;
    }
  }

  const currentKey = getCurrentPlatformKey();
  if (recordedPlatform && recordedPlatform !== currentKey) {
    return {
      needsInstall: true,
      reason: `platform-changed (${recordedPlatform} -> ${currentKey})`,
      crossOs: true,
    };
  }

  if (!IS_WIN) {
    const binDir = path.join(nmDir, '.bin');
    const turboBin = path.join(binDir, 'turbo');
    const turboCmd = path.join(binDir, 'turbo.CMD');
    const turboCmdLower = path.join(binDir, 'turbo.cmd');
    if (fs.existsSync(turboCmd) || fs.existsSync(turboCmdLower)) {
      return {
        needsInstall: true,
        reason: `windows-node-modules-on-${currentKey}`,
        crossOs: true,
      };
    }
    if (!fs.existsSync(turboBin)) {
      return { needsInstall: true, reason: 'missing-bin-shims', crossOs: false };
    }
    try {
      fs.accessSync(turboBin, fs.constants.X_OK);
    } catch {
      return {
        needsInstall: true,
        reason: `non-executable-bin-shims-on-${currentKey}`,
        crossOs: true,
      };
    }
  }

  return { needsInstall: false, reason: null, crossOs: false };
}

function cleanCrossOsNodeModules() {
  const dirsToClean = [path.join(ROOT_DIR, 'node_modules')];
  for (const parent of ['apps', 'packages', 'services']) {
    const parentDir = path.join(ROOT_DIR, parent);
    if (!fs.existsSync(parentDir)) continue;
    for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const wsDir = path.join(parentDir, entry.name);
      if (fs.existsSync(path.join(wsDir, 'package.json'))) {
        const wsNm = path.join(wsDir, 'node_modules');
        if (fs.existsSync(wsNm)) dirsToClean.push(wsNm);
      }
    }
  }
  for (const staleDir of [
    path.join(ROOT_DIR, 'apps', 'storefront', '.next'),
    path.join(ROOT_DIR, 'apps', 'storefront', '.next-dev'),
    path.join(ROOT_DIR, 'apps', 'admin-portal', '.next'),
    path.join(ROOT_DIR, 'apps', 'admin-portal', '.next-dev'),
  ]) {
    if (fs.existsSync(staleDir)) dirsToClean.push(staleDir);
  }
  for (const dir of dirsToClean) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors; pnpm install will handle
    }
  }
}
function writeNodeModulesPlatformMarker() {
  try {
    fs.mkdirSync(PROJECT_DATA_DIR, { recursive: true });
    fs.writeFileSync(
      NODE_MODULES_PLATFORM_MARKER,
      `${JSON.stringify(
        {
          platformKey: getCurrentPlatformKey(),
          platform: process.platform,
          arch: process.arch,
          node: process.version,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  } catch {
    // ignore non-critical marker write failure
  }
}

function resolveUvBinary() {
  const direct = probeCommand('uv', ['--version']);
  if (direct.ok) return { bin: 'uv', version: direct.output };

  if (IS_WIN && process.env.APPDATA) {
    const pyRoot = path.join(process.env.APPDATA, 'Python');
    if (fs.existsSync(pyRoot)) {
      for (const entry of fs.readdirSync(pyRoot)) {
        const candidate = path.join(pyRoot, entry, 'Scripts', 'uv.exe');
        if (fs.existsSync(candidate)) {
          const check = probeCommand(candidate, ['--version']);
          if (check.ok) return { bin: candidate, version: check.output };
        }
      }
    }
  } else {
    const home = os.homedir();
    const unixCandidates = [
      path.join(home, '.local', 'bin', 'uv'),
      '/opt/homebrew/bin/uv',
      '/usr/local/bin/uv',
      path.join(home, '.cargo', 'bin', 'uv'),
    ];
    for (const candidate of unixCandidates) {
      if (fs.existsSync(candidate)) {
        const check = probeCommand(candidate, ['--version']);
        if (check.ok) return { bin: candidate, version: check.output };
      }
    }
  }
  return null;
}

function resolvePythonBin() {
  const candidates = IS_WIN
    ? [path.join(ROOT_DIR, 'services', 'ai-tryon', '.venv', 'Scripts', 'python.exe'), 'python']
    : [path.join(ROOT_DIR, 'services', 'ai-tryon', '.venv', 'bin', 'python'), 'python3'];
  for (const c of candidates) {
    if (!c.includes(path.sep) || fs.existsSync(c)) return c;
  }
  return candidates[0];
}

function resolveLocalVtonWorker() {
  const venvDir = path.join(PROJECT_DATA_DIR, 'vton-worker-venv');
  const pythonBin = IS_WIN
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
  const workerDir = path.join(ROOT_DIR, 'services', 'ai-tryon-worker');
  const appEntry = path.join(workerDir, 'app', 'main.py');
  return {
    venvDir,
    pythonBin,
    workerDir,
    exists: fs.existsSync(pythonBin),
    appExists: fs.existsSync(appEntry),
  };
}

function runForeground(cmd, args, opts = {}) {
  const { cwd = ROOT_DIR, env = process.env, silent = false } = opts;
  return new Promise((resolve) => {
    const isWinCmd = IS_WIN && (cmd === 'pnpm' || cmd === 'npm');
    const execCmd = isWinCmd ? 'cmd.exe' : cmd;
    const execArgs = isWinCmd ? ['/d', '/c', cmd, ...args] : args;

    const child = spawn(execCmd, execArgs, {
      cwd,
      env,
      shell: false,
      stdio: silent ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      windowsHide: true,
    });
    let out = '';
    if (silent && child.stdout) child.stdout.on('data', (d) => (out += d.toString('utf8')));
    if (silent && child.stderr) child.stderr.on('data', (d) => (out += d.toString('utf8')));
    child.on('error', (err) => resolve({ ok: false, code: -1, output: err.message }));
    child.on('close', (code) => resolve({ ok: code === 0, code: code ?? -1, output: out.trim() }));
  });
}

function isPidRunning(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

function requestGentleTermination(pid) {
  if (!pid || pid === process.pid) return;
  try {
    if (IS_WIN) {
      // Gentle termination WITHOUT /F first so Node/NestJS/Fastify shutdown hooks flush PGlite base/1/* cleanly
      spawnSync('taskkill', ['/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 2000,
      });
      spawnSync('taskkill', ['/PID', String(pid), '/T'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 2000,
      });
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        process.kill(pid, 'SIGTERM');
      }
    }
  } catch {
    // ignore already-exited pid
  }
}

function forceKillPidTree(pid) {
  if (!pid || pid === process.pid) return;
  try {
    if (IS_WIN) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000,
      });
    } else {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    // ignore already-exited pid
  }
}

const DEFAULT_GRACEFUL_SHUTDOWN_MS = 2500;
const GRACEFUL_EXIT_POLL_TICK_MS = 150;

async function waitForPidsExit(pids, graceMs = DEFAULT_GRACEFUL_SHUTDOWN_MS) {
  let active = pids.filter((pid) => pid && pid !== process.pid && isPidRunning(pid));
  if (active.length === 0) return [];
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    await new Promise((r) =>
      setTimeout(r, Math.min(GRACEFUL_EXIT_POLL_TICK_MS, remainingMs)),
    );
    active = active.filter((pid) => isPidRunning(pid));
    if (active.length === 0) {
      return [];
    }
  }
  return active.filter((pid) => isPidRunning(pid));
}

async function terminatePidsGracefully(pids, graceMs = DEFAULT_GRACEFUL_SHUTDOWN_MS) {
  const uniquePids = [
    ...new Set(
      pids.filter((pid) => Number.isFinite(pid) && pid > 0 && pid !== process.pid),
    ),
  ];
  if (uniquePids.length === 0) return 0;

  for (const pid of uniquePids) {
    requestGentleTermination(pid);
  }

  const survivors = await waitForPidsExit(uniquePids, graceMs);
  for (const pid of survivors) {
    forceKillPidTree(pid);
  }
  return uniquePids.length;
}

function findPidsListeningOnPorts(ports) {
  const pidSet = new Set();
  const portSet = new Set(ports.map(Number));

  if (IS_WIN) {
    // IMPORTANT: omit `-p TCP` so Windows `netstat -ano` returns BOTH IPv4 (0.0.0.0) AND IPv6 ([::]) listeners!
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
        pidSet.add(pid);
      }
    }
  } else {
    for (const p of ports) {
      const res = spawnSync('lsof', ['-nP', `-tiTCP:${p}`, '-sTCP:LISTEN'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      for (const tok of (res.stdout || '').split(/\s+/)) {
        const pid = Number(tok);
        if (Number.isFinite(pid) && pid > 0 && pid !== process.pid) pidSet.add(pid);
      }
    }
  }
  return [...pidSet];
}

async function freePorts(ports, graceMs = DEFAULT_GRACEFUL_SHUTDOWN_MS) {
  const pids = findPidsListeningOnPorts(ports);
  if (pids.length === 0) return 0;
  return terminatePidsGracefully(pids, graceMs);
}

function cleanStalePgliteLocks() {
  const localPgDir = path.join(ROOT_DIR, '.local-pgdata');
  if (!fs.existsSync(localPgDir)) return 0;
  let removed = 0;
  try {
    for (const entry of fs.readdirSync(localPgDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pidFile = path.join(localPgDir, entry.name, 'postmaster.pid');
      if (fs.existsSync(pidFile)) {
        try {
          fs.rmSync(pidFile, { force: true });
          removed += 1;
        } catch {
          // ignore locked file
        }
      }
    }
  } catch {
    // ignore
  }
  return removed;
}

/**
 * Self-heals broken NTFS junctions / symlinks inside prebuilt-dist-only services
 * (`services/*` containing `dist/main.js` + `node_modules` without `package.json`).
 * When `pnpm install` upgrades/prunes virtual-store entries in `node_modules/.pnpm`,
 * this helper idempotently relinks any dangling package pointers to the live target
 * from active workspace donors, root `node_modules`, or `node_modules/.pnpm`.
 */
function repairPrebuiltServiceNodeModules() {
  const servicesRoot = path.join(ROOT_DIR, 'services');
  if (!fs.existsSync(servicesRoot)) {
    return { repaired: [], missing: [] };
  }

  const pnpmStoreDir = path.join(ROOT_DIR, 'node_modules', '.pnpm');
  const donorNodeModulesDirs = [
    path.join(ROOT_DIR, 'services', 'auth-customer', 'node_modules'),
    path.join(ROOT_DIR, 'services', 'media-pipeline', 'node_modules'),
    path.join(ROOT_DIR, 'services', 'catalog-lookbook', 'node_modules'),
    path.join(ROOT_DIR, 'apps', 'bff', 'node_modules'),
    path.join(ROOT_DIR, 'node_modules'),
  ].filter((dir) => fs.existsSync(dir));

  let pnpmStoreEntries = null;
  const getPnpmStoreEntries = () => {
    if (pnpmStoreEntries !== null) return pnpmStoreEntries;
    try {
      pnpmStoreEntries = fs.existsSync(pnpmStoreDir) ? fs.readdirSync(pnpmStoreDir) : [];
    } catch {
      pnpmStoreEntries = [];
    }
    return pnpmStoreEntries;
  };

  const resolveLivePackageTarget = (pkgName) => {
    const pkgParts = pkgName.split('/');

    // 1. Prefer local workspace packages under packages/* for @atelier/*
    if (pkgName.startsWith('@atelier/') && pkgParts.length === 2) {
      const wsPkgDir = path.join(ROOT_DIR, 'packages', pkgParts[1]);
      if (fs.existsSync(path.join(wsPkgDir, 'package.json'))) {
        return wsPkgDir;
      }
    }

    // 2. Prefer exact resolved targets from active workspace donors or root node_modules
    //    (guarantees identical peer-dependency resolution for @nestjs/*, amqplib, qrcode, etc.)
    for (const donorDir of donorNodeModulesDirs) {
      const candidate = path.join(donorDir, ...pkgParts);
      if (fs.existsSync(candidate)) {
        try {
          const resolved = fs.realpathSync(candidate);
          if (fs.existsSync(resolved)) {
            return resolved;
          }
        } catch {
          // try next donor
        }
      }
    }

    // 3. Fallback: scan node_modules/.pnpm/<encodedPkg>@* virtual store entries
    const encodedPrefix = `${pkgName.replace('/', '+')}@`;
    const matches = getPnpmStoreEntries()
      .filter((entry) => entry.startsWith(encodedPrefix))
      .sort()
      .reverse();

    for (const entry of matches) {
      const candidate = path.join(pnpmStoreDir, entry, 'node_modules', ...pkgParts);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }

    return null;
  };

  const repaired = [];
  const missing = [];

  for (const svcEntry of fs.readdirSync(servicesRoot, { withFileTypes: true })) {
    if (!svcEntry.isDirectory()) continue;
    const svcDir = path.join(servicesRoot, svcEntry.name);
    const hasDistEntry = fs.existsSync(path.join(svcDir, 'dist', 'main.js'));
    const hasManifest = fs.existsSync(path.join(svcDir, 'package.json'));
    const svcNodeModules = path.join(svcDir, 'node_modules');
    if (!hasDistEntry || hasManifest || !fs.existsSync(svcNodeModules)) {
      continue;
    }

    const inspectAndRepairDir = (dir, scopePrefix) => {
      let entries;
      try {
        entries = fs.readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        if (name.startsWith('.')) continue;
        const fullPath = path.join(dir, name);
        if (!scopePrefix && name.startsWith('@')) {
          inspectAndRepairDir(fullPath, `${name}/`);
          continue;
        }

        let isBroken = false;
        try {
          const lstat = fs.lstatSync(fullPath);
          if (lstat.isSymbolicLink()) {
            isBroken = !fs.existsSync(fullPath);
          } else {
            fs.statSync(fullPath);
          }
        } catch {
          isBroken = true;
        }

        if (!isBroken) continue;

        const pkgName = `${scopePrefix}${name}`;
        const liveTarget = resolveLivePackageTarget(pkgName);
        if (!liveTarget) {
          missing.push({ service: svcEntry.name, pkgName });
          continue;
        }

        try {
          try {
            fs.unlinkSync(fullPath);
          } catch {
            fs.rmSync(fullPath, { recursive: true, force: true });
          }
          fs.symlinkSync(liveTarget, fullPath, IS_WIN ? 'junction' : 'dir');
          repaired.push({ service: svcEntry.name, pkgName, target: liveTarget });
        } catch (err) {
          missing.push({
            service: svcEntry.name,
            pkgName,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };

    inspectAndRepairDir(svcNodeModules, '');
  }

  return { repaired, missing };
}

function isTcpOpen(port, host = '127.0.0.1', timeoutMs = 600) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (open) => {
      if (done) return;
      done = true;
      sock.removeAllListeners();
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

function probeHttp(urlStr, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const u = new URL(urlStr);
    const req = http.get(
      {
        hostname: u.hostname,
        port: u.port || 80,
        path: `${u.pathname}${u.search}`,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve({
          status: res.statusCode ?? 0,
          latencyMs: Number((performance.now() - t0).toFixed(1)),
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, latencyMs: timeoutMs });
    });
    req.on('error', () => resolve({ status: 0, latencyMs: 0 }));
  });
}

async function waitForHttp200(label, urlStr, timeoutMs = 65_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await probeHttp(urlStr, 2500);
    if (res.status === 200) {
      return res;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  const last = await probeHttp(urlStr, 2000);
  throw new Error(`Hết thời gian chờ ${label} (${urlStr}) — HTTP gần nhất: ${last.status}`);
}

// ============================================================================
// Docker Inspect & Healthy Poller
// ============================================================================
function inspectDockerStatus() {
  const cli = probeCommand('docker', ['--version'], 4000);
  if (!cli.found || !cli.ok) {
    return { installed: false, running: false, version: null };
  }
  const daemon = probeCommand('docker', ['info', '--format', '{{.ServerVersion}}'], 6000);
  return {
    installed: true,
    running: daemon.ok,
    version: daemon.ok ? daemon.output : null,
    cliVersion: cli.output,
  };
}

function inspectContainer(name) {
  const res = spawnSync(
    'docker',
    ['inspect', '--format', '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|{{.State.ExitCode}}', name],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4000 },
  );
  if (res.status !== 0) return { exists: false, status: 'missing', health: 'none', exitCode: -1 };
  const [status = 'unknown', health = 'none', exitCodeStr = '0'] = (res.stdout || '').trim().split('|');
  return { exists: true, status, health, exitCode: Number(exitCodeStr) };
}

async function waitForDockerHealthy(timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastSummary = '';
  const targetContainers = DOCKER_PERSISTENT_CONTAINERS;

  while (Date.now() < deadline) {
    let allReady = true;
    const parts = [];

    for (const name of targetContainers) {
      const st = inspectContainer(name);
      const ok = st.status === 'running' && (st.health === 'healthy' || st.health === 'none');
      if (!ok) allReady = false;
      parts.push(`${name.replace('atelier-', '')}:${st.health !== 'none' ? st.health : st.status}`);
    }

    const mc = inspectContainer(DOCKER_INIT_CONTAINER);
    const mcOk = mc.exists && mc.status === 'exited' && mc.exitCode === 0;
    if (!mcOk) allReady = false;
    parts.push(`minio-mc:${mc.status}(${mc.exitCode})`);

    const summary = parts.join(' | ');
    if (summary !== lastSummary) {
      logInfo(`Docker health: ${summary}`);
      lastSummary = summary;
    }
    if (allReady) return true;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`Hạ tầng Docker chưa đạt healthy sau ${timeoutMs / 1000}s: ${lastSummary}`);
}

// ============================================================================
// Local Ollama AI Engine Detection, Smart RAM Auto-Selection & Auto-Pull
// ============================================================================
function resolveOllamaBinary() {
  const direct = probeCommand('ollama', ['--version'], 3500);
  if (direct.ok) return { bin: 'ollama', version: direct.output };

  if (IS_WIN && process.env.LOCALAPPDATA) {
    const winCandidate = path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe');
    if (fs.existsSync(winCandidate)) {
      const check = probeCommand(winCandidate, ['--version'], 3500);
      if (check.ok) return { bin: winCandidate, version: check.output };
    }
  } else {
    const home = os.homedir();
    const unixCandidates = [
      path.join(home, '.local', 'bin', 'ollama'),
      '/opt/homebrew/bin/ollama',
      '/usr/local/bin/ollama',
      '/Applications/Ollama.app/Contents/Resources/ollama',
      path.join(home, 'Applications', 'Ollama.app', 'Contents', 'Resources', 'ollama'),
    ];
    for (const candidate of unixCandidates) {
      if (fs.existsSync(candidate)) {
        const check = probeCommand(candidate, ['--version'], 3500);
        if (check.ok) return { bin: candidate, version: check.output };
      }
    }
  }
  return null;
}

function normalizeOllamaModel(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/:latest$/, '');
}

function isOllamaModelInstalled(installedNames, requiredModel) {
  const reqRaw = String(requiredModel || '').trim().toLowerCase();
  const reqNorm = normalizeOllamaModel(requiredModel);
  if (!reqRaw) return false;
  return installedNames.some((m) => {
    const mRaw = String(m || '').trim().toLowerCase();
    return mRaw === reqRaw || normalizeOllamaModel(mRaw) === reqNorm;
  });
}

async function probeOllamaTags(baseUrl, timeoutMs = 2000) {
  const cleanUrl = String(baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const t0 = performance.now();
  try {
    const res = await fetch(`${cleanUrl}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Number((performance.now() - t0).toFixed(1));
    if (!res.ok) {
      return { reachable: false, status: res.status, latencyMs, models: [] };
    }
    const json = await res.json();
    const models = Array.isArray(json?.models)
      ? json.models.map((m) => String(m?.name || m?.model || '').trim()).filter(Boolean)
      : [];
    return { reachable: true, status: res.status, latencyMs, models };
  } catch {
    return { reachable: false, status: 0, latencyMs: Number((performance.now() - t0).toFixed(1)), models: [] };
  }
}

async function ensureOllamaReady(envVars, _flags, _infraMode) {
  const baseUrl = String(envVars.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const configuredMain = String(envVars.OLLAMA_MAIN_MODEL || 'qwen3.5:4b').trim();
  const fastModel = String(envVars.OLLAMA_FAST_MODEL || 'qwen3.5:4b').trim();
  const embedModel = String(envVars.OLLAMA_EMBED_MODEL || 'nomic-embed-text').trim();
  const embedDim = Number.parseInt(String(envVars.OLLAMA_EMBED_DIM || '768'), 10) || 768;
  const totalRamGb = Number((os.totalmem() / 1024 ** 3).toFixed(2));
  const freeRamGb = Number((os.freemem() / 1024 ** 3).toFixed(2));

  let spawnedOllamaChild = null;
  const ollamaCli = resolveOllamaBinary();
  let probe = await probeOllamaTags(baseUrl, 2000);

  if (!probe.reachable) {
    if (ollamaCli) {
      logInfo(`Ollama chưa chạy tại ${baseUrl} -> tự động khởi chạy nền \`ollama serve\`...`);
      const child = spawn(ollamaCli.bin, ['serve'], {
        cwd: ROOT_DIR,
        env: envVars,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.unref();
      spawnedOllamaChild = child;

      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        probe = await probeOllamaTags(baseUrl, 2000);
        if (probe.reachable) break;
      }
    }
  }

  if (!probe.reachable) {
    logWarn('Ollama chưa cài trên máy (hoặc daemon không phản hồi) -> MCP Copilot sẽ tự dùng RuleBasedMcpOrchestrator dự phòng.');
    return {
      reachable: false,
      baseUrl,
      activeMainModel: configuredMain,
      activeEmbedModel: embedModel,
      embedDim,
      installedModels: [],
      latencyMs: probe.latencyMs,
      totalRamGb,
      freeRamGb,
      spawnedChild: spawnedOllamaChild,
    };
  }

  let installedModels = probe.models;
  let activeMainModel = configuredMain;

  if (
    normalizeOllamaModel(configuredMain) === 'qwen2.5:7b' &&
    !isOllamaModelInstalled(installedModels, 'qwen2.5:7b') &&
    (totalRamGb <= 16 || freeRamGb < 6)
  ) {
    logWarn(
      `Máy có tổng RAM ${totalRamGb} GB (khả dụng ${freeRamGb} GB) -> tự động chọn ${fastModel} thay cho ${configuredMain} để tối ưu tốc độ và tránh tràn RAM!`,
    );
    activeMainModel = fastModel;
    envVars.OLLAMA_MAIN_MODEL = activeMainModel;
  }

  // Auto-pull any missing required model (main or embedding) when ollama CLI is available
  const requiredModels = [...new Set([activeMainModel, embedModel])];
  for (const model of requiredModels) {
    if (!isOllamaModelInstalled(installedModels, model)) {
      if (ollamaCli) {
        logInfo(`Chưa thấy model "${model}" trong Ollama -> đang tự động tải (\`ollama pull ${model}\`)...`);
        const pullRes = await runForeground(ollamaCli.bin, ['pull', model], { env: envVars });
        if (!pullRes.ok) {
          logWarn(`Không thể tải model "${model}" (exit ${pullRes.code}) — hệ thống sẽ fallback an toàn nếu cần.`);
        } else {
          logOk(`Đã tải xong model "${model}".`);
        }
      } else {
        logWarn(`Model "${model}" chưa có trên Ollama (${baseUrl}) và máy không có CLI \`ollama\` để auto-pull.`);
      }
    }
  }

  // Refresh installed models list after any pull
  const refreshed = await probeOllamaTags(baseUrl, 2000);
  if (refreshed.reachable) {
    installedModels = refreshed.models;
  }

  logOk(
    `Ollama Engine ONLINE tại ${baseUrl} (${probe.latencyMs}ms · RAM ${totalRamGb} GB) — Main: ${activeMainModel} | Embed: ${embedModel} (${embedDim}-dim) | ${installedModels.length} model(s) sẵn sàng.`,
  );

  return {
    reachable: true,
    baseUrl,
    activeMainModel,
    activeEmbedModel: embedModel,
    embedDim,
    installedModels,
    latencyMs: probe.latencyMs,
    totalRamGb,
    freeRamGb,
    spawnedChild: spawnedOllamaChild,
  };
}

function printDockerRequiredGuide(installed) {
  console.error(`
${ANSI.bold}${ANSI.red}========================================================================${ANSI.reset}
${ANSI.bold}${ANSI.red}  KHÔNG THỂ KẾT NỐI DOCKER DESKTOP / DOCKER DAEMON${ANSI.reset}
${ANSI.bold}${ANSI.red}========================================================================${ANSI.reset}`);
  if (installed) {
    console.error(`  • Đã tìm thấy lệnh ${ANSI.cyan}docker${ANSI.reset}, nhưng ${ANSI.yellow}Docker Desktop hiện chưa được bật${ANSI.reset}.`);
    console.error(`  • Cách 1 (Khuyến nghị Full Docker): Mở ứng dụng ${ANSI.bold}Docker Desktop${ANSI.reset}, chờ biểu tượng xanh rồi chạy lại ${ANSI.cyan}./run${ANSI.reset}.`);
  } else {
    console.error(`  • Máy hiện chưa cài đặt ${ANSI.yellow}Docker Desktop / WSL2${ANSI.reset}.`);
    console.error(`  • Cách 1 (Full Docker 10 DB PostgreSQL 16): Cài Docker Desktop tại https://www.docker.com/products/docker-desktop/ rồi chạy ${ANSI.cyan}./run${ANSI.reset}.`);
  }
  console.error(`  • Cách 2 (Chạy ngay không cần Docker): Dùng ${ANSI.green}./run --local${ANSI.reset} để khởi động toàn bộ 14 dịch vụ với Local Dev Harness.\n`);
}

// ============================================================================
// Memory / Disk Health, Safe .next/cache Maintenance & Bundler Helpers
// ============================================================================
function withNodeHeapCap(existingNodeOptions, maxOldSpaceMb) {
  const current = String(existingNodeOptions || '').trim();
  if (current.includes('--max-old-space-size')) {
    return current;
  }
  return current
    ? `${current} --max-old-space-size=${maxOldSpaceMb}`
    : `--max-old-space-size=${maxOldSpaceMb}`;
}

function hasPortalScript(nextDir, scriptName) {
  try {
    const pkgPath = path.join(ROOT_DIR, nextDir, 'package.json');
    if (!fs.existsSync(pkgPath)) return false;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return Boolean(pkg?.scripts && typeof pkg.scripts[scriptName] === 'string');
  } catch {
    return false;
  }
}

function resolvePortalBundler(portalDev, flags = {}, envVars = {}) {
  if (!portalDev) return 'Production';
  if (flags.webpack) return 'Webpack';
  if (!flags.turbopack && String(envVars.TRYVIBE_NEXT_WEBPACK || '').trim() === '1') {
    return 'Webpack';
  }
  return 'Turbopack';
}

function getDirectorySizeBytes(targetDir) {
  if (!targetDir || !fs.existsSync(targetDir)) return 0;
  let total = 0;
  const stack = [targetDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // ignore transient files
        }
      }
    }
  }
  return total;
}

/**
 * Safely prunes ONLY bloated Next.js `.next/cache` directories (> thresholdMb).
 * NEVER touches `.local-pgdata`, `.local-minio`, `.next/server`, or `.next/static`.
 */
function pruneBloatedNextCaches(thresholdMb = 500) {
  const thresholdBytes = thresholdMb * 1024 * 1024;
  const cacheTargets = [
    { label: 'apps/storefront/.next/cache', dir: path.join(ROOT_DIR, 'apps', 'storefront', '.next', 'cache') },
    { label: 'apps/admin-portal/.next/cache', dir: path.join(ROOT_DIR, 'apps', 'admin-portal', '.next', 'cache') },
  ];
  const expectedSuffix = `${path.sep}.next${path.sep}cache`;
  const pruned = [];

  for (const target of cacheTargets) {
    const resolved = path.resolve(target.dir);
    if (!resolved.startsWith(ROOT_DIR) || !resolved.endsWith(expectedSuffix)) {
      continue;
    }
    if (!fs.existsSync(resolved)) continue;
    const sizeBytes = getDirectorySizeBytes(resolved);
    if (sizeBytes > thresholdBytes) {
      try {
        fs.rmSync(resolved, { recursive: true, force: true });
        pruned.push({
          label: target.label,
          reclaimedMb: Number((sizeBytes / (1024 * 1024)).toFixed(1)),
        });
      } catch (err) {
        logWarn(
          `Không thể dọn cache ${target.label}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return pruned;
}

function getSystemResourceHealth() {
  const totalRamGb = os.totalmem() / 1024 ** 3;
  const freeRamGb = os.freemem() / 1024 ** 3;
  const usedRamGb = Math.max(0, totalRamGb - freeRamGb);
  const ramUsedPct = totalRamGb > 0 ? (usedRamGb / totalRamGb) * 100 : 0;

  const parsedRoot = path.parse(ROOT_DIR).root || ROOT_DIR;
  const driveLabel = IS_WIN ? parsedRoot.replace(/\\+$/, '') : parsedRoot;
  let diskFreeGb = null;
  let diskTotalGb = null;

  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(ROOT_DIR);
      diskFreeGb = (Number(st.bavail) * Number(st.bsize)) / 1024 ** 3;
      diskTotalGb = (Number(st.blocks) * Number(st.bsize)) / 1024 ** 3;
    }
  } catch {
    // ignore statfs errors on unsupported filesystems
  }

  return {
    totalRamGb: Number(totalRamGb.toFixed(2)),
    freeRamGb: Number(freeRamGb.toFixed(2)),
    usedRamGb: Number(usedRamGb.toFixed(2)),
    ramUsedPct: Number(ramUsedPct.toFixed(1)),
    ramWarn: ramUsedPct > 80,
    driveLabel,
    diskFreeGb: diskFreeGb !== null ? Number(diskFreeGb.toFixed(2)) : null,
    diskTotalGb: diskTotalGb !== null ? Number(diskTotalGb.toFixed(2)) : null,
    diskWarn: diskFreeGb !== null && diskFreeGb < 12,
  };
}

function formatSystemResourceHealthLine(health) {
  const ramColor = health.ramWarn ? ANSI.yellow : ANSI.green;
  const ramSuffix = health.ramWarn ? ' [WARN >80%]' : '';
  const ramPart = `RAM ${ramColor}${health.usedRamGb}/${health.totalRamGb} GB (${health.ramUsedPct}%${ramSuffix})${ANSI.reset}`;

  let diskPart = `Ổ đĩa ${health.driveLabel} N/A`;
  if (health.diskFreeGb !== null && health.diskTotalGb !== null) {
    const diskColor = health.diskWarn ? ANSI.yellow : ANSI.green;
    const diskSuffix = health.diskWarn ? ' [WARN <12 GB trống]' : '';
    diskPart = `Ổ đĩa ${health.driveLabel} trống ${diskColor}${health.diskFreeGb}/${health.diskTotalGb} GB${diskSuffix}${ANSI.reset}`;
  }

  return `${ramPart}  |  ${diskPart}`;
}

// ============================================================================
// Service Process Definitions (14 processes: 4001..4010, 4019, 4000, 3000..3001)
// ============================================================================
function buildProcessSpecs(
  devMode,
  tryonDev = false,
  envVars = {},
  portalDev = devMode,
  options = {},
) {
  const {
    useTurbopack = true,
    noVtonWorker = false,
    tunnelMode = false,
    prodMode = false,
    lanMode = false,
  } = options;
  const isProdBackend = prodMode || tunnelMode;
  const backendRuntimeEnv = isProdBackend
    ? { NODE_ENV: 'production', APP_ENV: 'production' }
    : {};
  const pyBin = resolvePythonBin();
  const localWorker = resolveLocalVtonWorker();
  const vtonWorkerPort = Number.parseInt(String(envVars.LOCAL_VTON_WORKER_PORT || '4019'), 10) || 4019;
  const pnpmCmd = IS_WIN ? 'cmd.exe' : 'pnpm';
  const pnpmArgs = (...args) => (IS_WIN ? ['/d', '/c', 'pnpm', ...args] : args);
  const internalProxyEnv =
    tunnelMode || !portalDev
      ? {
          BFF_INTERNAL_URL:
            String(envVars.BFF_INTERNAL_URL || '').trim() || 'http://127.0.0.1:4000',
          MINIO_INTERNAL_URL:
            String(envVars.MINIO_INTERNAL_URL || '').trim() || 'http://127.0.0.1:9000',
        }
      : {};

  const nodeSvc = (tag, color, port, filterPkg, distEntry, extraEnv = {}) => {
    const workspaceDir = path.dirname(path.dirname(path.join(ROOT_DIR, distEntry)));
    return {
      tag,
      color,
      port,
      filterPkg,
      workspaceDir,
      healthUrl: `http://127.0.0.1:${port}/health`,
      readyUrl: `http://127.0.0.1:${port}/ready`,
      cmd: devMode ? pnpmCmd : process.execPath,
      args: devMode ? pnpmArgs('--filter', filterPkg, 'dev') : [distEntry],
      distEntry: devMode ? null : distEntry,
      cwd: ROOT_DIR,
      env: {
        ...backendRuntimeEnv,
        ...extraEnv,
        NODE_OPTIONS: withNodeHeapCap(extraEnv.NODE_OPTIONS ?? envVars.NODE_OPTIONS, 512),
      },
      kind: 'backend',
    };
  };

  const portalApp = (tag, color, port, filterPkg, nextDir) => {
    const portalBindHost =
      prodMode && !lanMode
        ? String(envVars.BIND_HOST || '').trim() || '127.0.0.1'
        : '0.0.0.0';
    const portalArgs = !portalDev
      ? pnpmArgs('--filter', filterPkg, 'exec', 'next', 'start', '-H', portalBindHost, '-p', String(port))
      : useTurbopack
        ? hasPortalScript(nextDir, 'dev:turbo')
          ? pnpmArgs('--filter', filterPkg, 'dev:turbo')
          : pnpmArgs('--filter', filterPkg, 'exec', 'next', 'dev', '--turbopack', '-H', '0.0.0.0', '-p', String(port))
        : pnpmArgs('--filter', filterPkg, 'dev');

    return {
      tag,
      color,
      port,
      filterPkg,
      workspaceDir: path.join(ROOT_DIR, nextDir),
      healthUrl: `http://127.0.0.1:${port}/`,
      readyUrl: `http://127.0.0.1:${port}/`,
      cmd: pnpmCmd,
      args: portalArgs,
      nextBuildMarker: portalDev ? null : path.join(ROOT_DIR, nextDir, '.next', 'BUILD_ID'),
      cwd: ROOT_DIR,
      env: {
        PORT: String(port),
        NEXT_PUBLIC_BFF_URL: 'http://localhost:4000',
        ...internalProxyEnv,
        NODE_ENV: portalDev ? 'development' : 'production',
        NODE_OPTIONS: withNodeHeapCap(envVars.NODE_OPTIONS, 1024),
      },
      kind: 'portal',
    };
  };

  const allSpecs = [
    nodeSvc('AUTH     :4001', ANSI.cyan, 4001, '@atelier/auth-customer', 'services/auth-customer/dist/main.js', { AUTH_SERVICE_PORT: '4001' }),
    nodeSvc('CATALOG  :4002', ANSI.brightCyan, 4002, '@atelier/catalog-lookbook', 'services/catalog-lookbook/dist/main.js', { CATALOG_SERVICE_PORT: '4002' }),
    nodeSvc('MEDIA    :4003', ANSI.blue, 4003, '@atelier/media-pipeline', 'services/media-pipeline/dist/main.js', { MEDIA_SERVICE_PORT: '4003' }),
    nodeSvc('INVENT   :4004', ANSI.yellow, 4004, '@atelier/inventory', 'services/inventory/dist/main.js', { INVENTORY_SERVICE_PORT: '4004' }),
    nodeSvc('CART     :4005', ANSI.brightYellow, 4005, '@atelier/cart-outfit', 'services/cart-outfit/dist/main.js', { CART_SERVICE_PORT: '4005' }),
    nodeSvc('ORDER    :4006', ANSI.magenta, 4006, '@atelier/order-rma', 'services/order-rma/dist/main.js', { ORDER_SERVICE_PORT: '4006' }),
    nodeSvc('PAYMENT  :4007', ANSI.brightMagenta, 4007, '@atelier/payment-promo', 'services/payment-promo/dist/main.js', { PAYMENT_SERVICE_PORT: '4007' }),
    nodeSvc('NOTIFY   :4008', ANSI.brightBlue, 4008, '@atelier/notify-review', 'services/notify-review/dist/main.js', { NOTIFY_SERVICE_PORT: '4008' }),
    {
      tag: 'AI-TRYON :4009',
      color: ANSI.green,
      port: 4009,
      filterPkg: null,
      healthUrl: 'http://127.0.0.1:4009/health',
      readyUrl: 'http://127.0.0.1:4009/ready',
      cmd: pyBin,
      args: ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '4009'],
      cwd: path.join(ROOT_DIR, 'services', 'ai-tryon'),
      env: { ...backendRuntimeEnv, AI_TRYON_PORT: '4009' },
      kind: 'backend',
    },
    {
      tag: `VTON-GPU :${vtonWorkerPort}`,
      color: ANSI.brightMagenta,
      port: vtonWorkerPort,
      filterPkg: null,
      healthUrl: `http://127.0.0.1:${vtonWorkerPort}/health`,
      readyUrl: `http://127.0.0.1:${vtonWorkerPort}/health`,
      cmd: localWorker.pythonBin,
      args: [
        '-m',
        'uvicorn',
        'app.main:app',
        '--host',
        '127.0.0.1',
        '--port',
        String(vtonWorkerPort),
        '--workers',
        '1',
      ],
      cwd: localWorker.workerDir,
      env: {
        ...backendRuntimeEnv,
        LOCAL_VTON_WORKER_HOST: '127.0.0.1',
        LOCAL_VTON_WORKER_PORT: String(vtonWorkerPort),
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        DIFFUSERS_OFFLINE: '1',
        LOCAL_VTON_OFFLINE_ONLY: 'true',
        TEMP: PROJECT_STORAGE_DIRS.tmp,
        TMP: PROJECT_STORAGE_DIRS.tmp,
        TMPDIR: PROJECT_STORAGE_DIRS.tmp,
        TRYON_TMP_DIR: PROJECT_STORAGE_DIRS.tmp,
        HF_HOME: PROJECT_STORAGE_DIRS.hfHome,
        HUGGINGFACE_HUB_CACHE: path.join(PROJECT_STORAGE_DIRS.hfHome, 'hub'),
        TORCH_HOME: PROJECT_STORAGE_DIRS.torchHome,
        XDG_CACHE_HOME: path.join(PROJECT_STORAGE_DIRS.aiModels, 'cache'),
        LOCAL_VTON_MODELS_DIR: envVars.LOCAL_VTON_MODELS_DIR || PROJECT_STORAGE_DIRS.aiModels,
        LOCAL_VTON_LORA_PATH:
          envVars.LOCAL_VTON_LORA_PATH ||
          path.join(PROJECT_STORAGE_DIRS.aiModels, 'tryvibe-vton-lora', 'tryvibe_catvton_lora.safetensors'),
        LOCAL_VTON_SEGFORMER_ONNX:
          envVars.LOCAL_VTON_SEGFORMER_ONNX ||
          path.join(PROJECT_STORAGE_DIRS.aiModels, 'segformer-clothes', 'segformer_b2_clothes.onnx'),
        ...(IS_MAC
          ? {
              PYTORCH_ENABLE_MPS_FALLBACK: '1',
              LOCAL_VTON_DEVICE: envVars.LOCAL_VTON_DEVICE || 'auto',
            }
          : {}),
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
      },
      kind: 'backend',
      optionalMissing: !(localWorker.exists && localWorker.appExists),
      missingVenvDir: localWorker.venvDir,
    },
    nodeSvc('MCP-AI   :4010', ANSI.brightGreen, 4010, '@atelier/mcp-copilot', 'apps/mcp-copilot/dist/main.js', { MCP_COPILOT_PORT: '4010' }),
    nodeSvc('BFF-GW   :4000', ANSI.bold + ANSI.brightYellow, 4000, '@atelier/bff', 'apps/bff/dist/main.js', { BFF_PORT: '4000' }),
    portalApp('STORE    :3000', ANSI.bold + ANSI.cyan, 3000, '@atelier/storefront', 'apps/storefront'),
    portalApp('ADMIN    :3001', ANSI.bold + ANSI.magenta, 3001, '@atelier/admin-portal', 'apps/admin-portal'),
  ];

  let selectedSpecs = tryonDev ? allSpecs.filter((s) => TRYON_DEV_PORTS.has(s.port)) : allSpecs;
  if (noVtonWorker) {
    selectedSpecs = selectedSpecs.filter((s) => s.port !== vtonWorkerPort);
  }
  return selectedSpecs;
}

// ============================================================================
// Stale Build Detection & Live Video VTON Status Helpers
// ============================================================================
function getNewestMtimeMs(targetPath, ignoreDirs = new Set(['node_modules', '.next', '.next-dev', '.next-check', 'dist', '.turbo', '__pycache__', '.venv'])) {
  if (!targetPath || !fs.existsSync(targetPath)) return 0;
  let newest = 0;
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    return 0;
  }
  if (stat.isFile()) return stat.mtimeMs;
  if (!stat.isDirectory()) return 0;

  const stack = [targetPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (ignoreDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          const mt = fs.statSync(full).mtimeMs;
          if (mt > newest) newest = mt;
        } catch {
          // ignore transient files
        }
      }
    }
  }
  return newest;
}

function areSharedPackagesStale() {
  const pkgRoot = path.join(ROOT_DIR, 'packages');
  if (!fs.existsSync(pkgRoot)) return false;
  for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgDir = path.join(pkgRoot, entry.name);
    const srcDir = path.join(pkgDir, 'src');
    if (!fs.existsSync(srcDir)) continue;
    const distDir = path.join(pkgDir, 'dist');
    if (!fs.existsSync(distDir)) return true;
    const distMtime = getNewestMtimeMs(distDir, new Set(['node_modules']));
    const srcMtime = Math.max(
      getNewestMtimeMs(srcDir),
      getNewestMtimeMs(path.join(pkgDir, 'package.json')),
    );
    if (distMtime <= 0 || srcMtime > distMtime + 500) {
      return true;
    }
  }
  return false;
}

function getSharedPackagesNewestMtimeMs() {
  const pkgRoot = path.join(ROOT_DIR, 'packages');
  if (!fs.existsSync(pkgRoot)) return 0;
  let newest = 0;
  for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const distDir = path.join(pkgRoot, entry.name, 'dist');
    const mt = getNewestMtimeMs(distDir, new Set(['node_modules']));
    if (mt > newest) newest = mt;
  }
  return newest;
}

function isSpecBuildMissingOrStale(spec, sharedPkgNewestMtime) {
  const markerPath = spec.nextBuildMarker
    ? spec.nextBuildMarker
    : spec.distEntry
      ? path.join(ROOT_DIR, spec.distEntry)
      : null;
  if (!markerPath) return { needsBuild: false, reason: null };
  // Precompiled-only workspaces (e.g., dist/main.js tracked without package.json) cannot be rebuilt via pnpm --filter.
  const hasWorkspaceManifest = Boolean(
    spec.workspaceDir && fs.existsSync(path.join(spec.workspaceDir, 'package.json')),
  );
  if (!fs.existsSync(markerPath)) {
    return hasWorkspaceManifest ? { needsBuild: true, reason: 'missing' } : { needsBuild: false, reason: null };
  }
  if (spec.nextBuildMarker) {
    const routesManifestPath = path.join(path.dirname(spec.nextBuildMarker), 'routes-manifest.json');
    if (!fs.existsSync(routesManifestPath)) {
      return hasWorkspaceManifest
        ? { needsBuild: true, reason: 'incomplete-next-build' }
        : { needsBuild: false, reason: null };
    }
  }
  if (!hasWorkspaceManifest) {
    return { needsBuild: false, reason: null };
  }
  let builtMtime = 0;
  try {
    builtMtime = fs.statSync(markerPath).mtimeMs;
  } catch {
    return { needsBuild: true, reason: 'missing' };
  }
  if (sharedPkgNewestMtime > builtMtime + 500) {
    return { needsBuild: true, reason: 'shared-packages-updated' };
  }
  if (spec.workspaceDir && fs.existsSync(spec.workspaceDir)) {
    const srcMtime = getNewestMtimeMs(path.join(spec.workspaceDir, 'src'));
    const pkgJsonMtime = getNewestMtimeMs(path.join(spec.workspaceDir, 'package.json'));
    const nextCfgMtime = Math.max(
      getNewestMtimeMs(path.join(spec.workspaceDir, 'next.config.ts')),
      getNewestMtimeMs(path.join(spec.workspaceDir, 'next.config.mjs')),
      getNewestMtimeMs(path.join(spec.workspaceDir, 'next.config.js')),
    );
    const newestSource = Math.max(srcMtime, pkgJsonMtime, nextCfgMtime);
    if (newestSource > builtMtime + 500) {
      return { needsBuild: true, reason: 'source-updated' };
    }
  }
  return { needsBuild: false, reason: null };
}

function formatVtonLocalAiLine(envVars) {
  const provider = String(envVars.TRYON_PROVIDER || 'self_hosted').trim().toLowerCase();
  const worker = resolveLocalVtonWorker();
  if (worker.exists && worker.appExists) {
    const accelLabel = IS_MAC
      ? 'CatVTON Apple Silicon MPS Worker :4019'
      : 'CatVTON GPU Worker :4019';
    return `${ANSI.green}LOCAL AI 0₫ READY${ANSI.reset} (Provider: ${provider} · ${accelLabel})`;
  }
  if (IS_MAC) {
    return `${ANSI.cyan}LOCAL AI 0₫ (macOS)${ANSI.reset} (Provider: ${provider} · ai-tryon :4009 sẵn sàng · chạy ./scripts/setup-macos-vton-worker.sh để bật CatVTON MPS :4019)`;
  }
  return `${ANSI.cyan}LOCAL AI 0₫ FAIL-CLOSED${ANSI.reset} (Provider: ${provider} · ai-tryon :4009 · cài GPU Worker :4019 khi cần CatVTON)`;
}

// ============================================================================
// Subcommands: --status, --down, --verify
// ============================================================================
async function handleStatus(flags = {}) {
  const docker = inspectDockerStatus();
  const envVars = { ...loadDotEnv(path.join(ROOT_DIR, '.env')), ...process.env };
  const ollamaUrl = String(envVars.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const ollamaMain = String(envVars.OLLAMA_MAIN_MODEL || 'qwen3.5:4b').trim();
  const ollamaEmbed = String(envVars.OLLAMA_EMBED_MODEL || 'nomic-embed-text').trim();
  const ollamaEmbedDim = Number.parseInt(String(envVars.OLLAMA_EMBED_DIM || '768'), 10) || 768;
  const ollamaProbe = await probeOllamaTags(ollamaUrl, 2000);

  console.log(`\n${ANSI.bold}${ANSI.cyan}=== TRẠNG THÁI HỆ THỐNG TryVibe · fashion-atelier-ai-platform (v9.0 · Local AI 0₫) ===${ANSI.reset}`);
  const resourceHealth = getSystemResourceHealth();
  console.log(`  ${ANSI.bold}Tài nguyên máy${ANSI.reset} : ${formatSystemResourceHealthLine(resourceHealth)}`);

  if (docker.running) {
    console.log(`\n${ANSI.bold}[1] Cụm Container Docker (INFRA_MODE=DOCKER_COMPOSE, Docker ${docker.version})${ANSI.reset}`);
    for (const name of [...DOCKER_PERSISTENT_CONTAINERS, DOCKER_INIT_CONTAINER]) {
      const st = inspectContainer(name);
      const ok = name === DOCKER_INIT_CONTAINER
        ? st.status === 'exited' && st.exitCode === 0
        : st.status === 'running' && (st.health === 'healthy' || st.health === 'none');
      const badge = ok ? `${ANSI.green}HEALTHY${ANSI.reset}` : `${ANSI.red}${st.status}/${st.health}${ANSI.reset}`;
      console.log(`  ${name.padEnd(22)} : ${badge}`);
    }
  } else {
    console.log(`\n${ANSI.bold}[1] Hạ tầng Cục bộ (INFRA_MODE=LOCAL_DEV_HARNESS — Docker ${docker.installed ? 'chưa bật' : 'chưa cài đặt'})${ANSI.reset}`);
    for (const item of INFRA_PORTS) {
      const port =
        item.envKey === 'MAILPIT_SMTP_PORT'
          ? resolveMailpitSmtpPort(envVars)
          : item.envKey === 'MAILPIT_UI_PORT'
            ? resolveMailpitUiPort(envVars)
            : item.port;
      const open = await isTcpOpen(port);
      const badge = open
        ? `${ANSI.green}UP${ANSI.reset}`
        : item.dockerOnly
          ? `${ANSI.dim}N/A (Docker-only)${ANSI.reset}`
          : `${ANSI.red}DOWN${ANSI.reset}`;
      console.log(`  :${String(port).padEnd(5)} ${item.name.padEnd(28)} : ${badge}`);
    }
  }

  console.log(`\n${ANSI.bold}[2] Local AI Engine (100% Ollama — 0₫ / Offline Privacy)${ANSI.reset}`);
  const ollamaBadge = ollamaProbe.reachable
    ? `${ANSI.green}ONLINE${ANSI.reset} (${ollamaProbe.latencyMs}ms · ${ollamaProbe.models.length} model(s): ${ollamaProbe.models.join(', ')})`
    : `${ANSI.red}OFFLINE${ANSI.reset} (RuleBasedMcpOrchestrator fallback)`;
  console.log(
    `  Ollama Engine (${ollamaUrl} — Main: ${ollamaMain} | Embed: ${ollamaEmbed} ${ollamaEmbedDim}-dim) : ${ollamaBadge}`,
  );
  console.log(`  Local AI Try-On (0₫ Self-Hosted)  : ${formatVtonLocalAiLine(envVars)}`);

  const specs = buildProcessSpecs(false, Boolean(flags.tryonDev), envVars, false, {
    noVtonWorker: Boolean(flags.noVtonWorker),
  });
  const sectionTitle = flags.tryonDev
    ? `[3] ${specs.length} Dịch vụ Cốt lõi TRYON-DEV${flags.noVtonWorker ? ' (--no-vton-worker)' : ''}`
    : `[3] ${specs.length} Ứng dụng & Microservices${flags.noVtonWorker ? ' (--no-vton-worker · bỏ qua GPU :4019)' : ' (Cổng 3000..3001, 4000..4010 & 4019 GPU Worker)'}`;
  console.log(`\n${ANSI.bold}${sectionTitle}${ANSI.reset}`);
  if (flags.noVtonWorker) {
    console.log(`  [VTON-GPU :4019]  ${'http://127.0.0.1:4019/health'.padEnd(32)} -> ${ANSI.cyan}SKIPPED (--no-vton-worker)${ANSI.reset}`);
  }
  for (const s of specs) {
    const res = await probeHttp(s.healthUrl, 1200);
    const badge = res.status === 200
      ? `${ANSI.green}200 OK${ANSI.reset} (${res.latencyMs}ms)`
      : res.status > 0
        ? `${ANSI.yellow}HTTP ${res.status}${ANSI.reset}`
        : s.optionalMissing
          ? IS_MAC
            ? `${ANSI.cyan}SKIPPED (chạy ./scripts/setup-macos-vton-worker.sh để bật Apple Silicon MPS :4019)${ANSI.reset}`
            : `${ANSI.yellow}OFFLINE (chưa cài venv cục bộ)${ANSI.reset}`
          : `${ANSI.red}OFFLINE${ANSI.reset}`;
    console.log(`  [${s.tag}]  ${s.healthUrl.padEnd(32)} -> ${badge}`);
  }
  console.log('');
}

async function ensureLocalPostgres16Started(envVars = {}) {
  const pgPort = Number.parseInt(String(envVars.POSTGRES_PORT || '5432').trim(), 10) || 5432;
  if (await isTcpOpen(pgPort)) {
    logOk(`Native PostgreSQL 16 + pgvector đang chạy sẵn trên 127.0.0.1:${pgPort}.`);
    return true;
  }
  const pgCtl = path.join(LOCAL_PG16_BIN_DIR, 'pg_ctl');
  const pgVerFile = path.join(LOCAL_PG16_DATA_DIR, 'PG_VERSION');
  if (!fs.existsSync(pgVerFile) || !fs.existsSync(pgCtl)) {
    return false;
  }
  logInfo(`Đang khởi động Native PostgreSQL 16 (${LOCAL_PG16_DATA_DIR}) trên cổng :${pgPort}...`);
  const res = spawnSync(
    pgCtl,
    ['-D', LOCAL_PG16_DATA_DIR, '-l', path.join(LOCAL_PG16_DATA_DIR, 'postgres.log'), '-w', 'start'],
    { cwd: ROOT_DIR, env: { ...process.env, ...envVars }, encoding: 'utf8' },
  );
  if (res.status !== 0 && !(await isTcpOpen(pgPort))) {
    logWarn(`Không thể khởi động PostgreSQL 16 cục bộ (exit=${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
    return false;
  }
  logOk(`Native PostgreSQL 16 + pgvector đã sẵn sàng trên 127.0.0.1:${pgPort} (10 CSDL độc lập).`);
  return true;
}

async function handleDown(flags = {}) {
  console.log(`\n${ANSI.bold}${ANSI.yellow}[DOWN] Đang dừng toàn bộ ứng dụng & giải phóng cổng 3000..4010 & 4019...${ANSI.reset}`);
  const envVars = { ...loadDotEnv(path.join(ROOT_DIR, '.env')), ...process.env };
  const mailpitSmtpPort = resolveMailpitSmtpPort(envVars);
  const mailpitUiPort = resolveMailpitUiPort(envVars);
  const appKilled = await freePorts(MANAGED_APP_PORTS);
  const localInfraKilled = await freePorts(
    Array.from(new Set([6379, 7700, 9000, 1025, mailpitSmtpPort, 8025, mailpitUiPort, 15672])),
  );
  cleanStalePgliteLocks();
  if (flags.stopPg && fs.existsSync(path.join(LOCAL_PG16_DATA_DIR, 'PG_VERSION'))) {
    const pgCtl = path.join(LOCAL_PG16_BIN_DIR, 'pg_ctl');
    if (fs.existsSync(pgCtl)) {
      spawnSync(pgCtl, ['-D', LOCAL_PG16_DATA_DIR, 'stop', '-m', 'fast'], { cwd: ROOT_DIR, stdio: 'ignore' });
      logOk('Đã dừng PostgreSQL 16 cục bộ (:5432) theo cờ --stop-pg.');
    }
  }
  logOk(`Đã giải phóng tiến trình ứng dụng (${appKilled} PID) và hạ tầng cục bộ (${localInfraKilled} PID; giữ nguyên PostgreSQL :5432 & Ollama :11434 nếu đang chạy).`);

  const docker = inspectDockerStatus();
  if (docker.running && fs.existsSync(COMPOSE_FILE)) {
    logInfo('Đang tắt cụm Docker Compose (docker compose down)...');
    const res = await runForeground('docker', ['compose', '-f', COMPOSE_FILE, 'down']);
    if (!res.ok) {
      logErr('docker compose down trả mã lỗi.');
      process.exit(1);
    }
    logOk('Đã tắt cụm Docker Compose thành công.');
  } else {
    logInfo('Không phát hiện Docker daemon đang chạy — bỏ qua docker compose down.');
  }
  console.log('');
}

async function handleVerify() {
  const gates = [
    ['eval:ai', 'AI Harness Eval (62 cases)'],
    ['verify:ui', 'Quiet Luxury UI & Pagination Gates'],
    ['verify:db', '10 Isolated DBs & Outbox Gates'],
    ['verify:arch', 'BFF Zero-DB & Local AI 0₫ Gates'],
    ['verify:model-styling', 'Unified Model Styling 5-Stage Gates'],
    ['git:check-safe', 'Git & Secret Push-Safety Audit'],
  ];
  console.log(`\n${ANSI.bold}${ANSI.cyan}[VERIFY] Khởi chạy trọn bộ ${gates.length} cổng kiểm định TryVibe v9.0 (100% Offline)...${ANSI.reset}`);
  for (const [scriptName, label] of gates) {
    logInfo(`Đang chạy \`pnpm ${scriptName}\` (${label})...`);
    const res = await runForeground('pnpm', [scriptName]);
    if (!res.ok) {
      logErr(`Cổng \`pnpm ${scriptName}\` thất bại (exit ${res.code}).`);
      process.exit(res.code || 1);
    }
    logOk(`\`pnpm ${scriptName}\` PASS.`);
  }
  console.log(`\n${ANSI.bold}${ANSI.brightGreen}[VERIFY PASS] Toàn bộ ${gates.length}/${gates.length} cổng kiểm định TryVibe v9.0 đều XANH!${ANSI.reset}\n`);
  process.exit(0);
}

// ============================================================================
// Dashboard Banner (Step 6)
// ============================================================================
function printDashboard(
  infraMode,
  probeResults,
  ollamaInfo,
  tryonDev = false,
  envVars = {},
  runtimeMeta = {},
) {
  const { portalBundler = 'Turbopack', noVtonWorker = false, tunnelMode = false } = runtimeMeta;
  const httpsNote = infraMode === 'DOCKER_COMPOSE'
    ? 'HTTPS Nginx sẵn sàng'
    : 'HTTP cục bộ (HTTPS qua Nginx khi chạy Docker)';
  const totalCount = probeResults.length;
  const modeSuffix = tunnelMode
    ? `TUNNEL PROD FAST-START (${totalCount}/${totalCount} · 200 OK · next start)`
    : tryonDev
      ? `TRYON-DEV TIẾT KIỆM RAM (${totalCount}/${totalCount} · 200 OK)`
      : noVtonWorker
        ? `SẴN SÀNG ${totalCount}/${totalCount} (200 OK · --no-vton-worker)`
        : `SẴN SÀNG ${totalCount}/${totalCount} (200 OK)`;
  const ollamaStatusText = tryonDev
    ? `${ANSI.cyan}SKIPPED (--tryon-dev tiết kiệm RAM 16 GB)${ANSI.reset}`
    : ollamaInfo?.reachable
      ? `${ANSI.green}ONLINE${ANSI.reset} (${ollamaInfo.installedModels.length} model(s) · 0₫ Offline Privacy)`
      : `${ANSI.yellow}OFFLINE${ANSI.reset} (RuleBasedMcpOrchestrator dự phòng)`;
  const ollamaLine = ollamaInfo
    ? `Ollama Engine (${ollamaInfo.baseUrl} — Main: ${ollamaInfo.activeMainModel} | Embed: ${ollamaInfo.activeEmbedModel} ${ollamaInfo.embedDim}-dim) : ${ollamaStatusText}`
    : `Ollama Engine (http://127.0.0.1:11434) : ${ollamaStatusText}`;
  const localVtonLine = noVtonWorker
    ? `${ANSI.cyan}SKIPPED (--no-vton-worker · tiết kiệm ~540 MB RAM)${ANSI.reset}`
    : formatVtonLocalAiLine(envVars);
  const superAdminEmail = String(envVars.ADMIN_BOOTSTRAP_EMAIL || 'lebao01121@gmail.com').trim();

  console.log(`
${ANSI.bold}${ANSI.brightGreen}================================================================================${ANSI.reset}
${ANSI.bold}${ANSI.brightGreen}  TRYVIBE · FASHION ATELIER AI PLATFORM (v9.0) — ${modeSuffix}${ANSI.reset}
${ANSI.bold}${ANSI.brightGreen}================================================================================${ANSI.reset}
  Chế độ hạ tầng : ${ANSI.bold}${ANSI.yellow}${infraMode}${ANSI.reset}  (${httpsNote})
  Next.js Bundler: ${ANSI.bold}${ANSI.cyan}${portalBundler}${ANSI.reset}
  Cache/Temp     : ${ANSI.cyan}${PROJECT_DATA_DIR}${ANSI.reset}
  Local AI       : ${ollamaLine}
  VTON Local 0₫  : ${localVtonLine}
  Chế độ dữ liệu : ${ANSI.green}100% Dữ liệu thật (RBAC + SUPER_ADMIN bootstrap · 0 dữ liệu mẫu)${ANSI.reset}

${ANSI.bold}  [1] CỔNG GIAO DIỆN ĐANG CHẠY${ANSI.reset}
      • Trang chủ & Phòng Phối Đồ     : ${ANSI.cyan}http://localhost:3000${ANSI.reset}  |  ${ANSI.dim}http://localhost:3000/#build${ANSI.reset}  |  ${ANSI.dim}http://localhost:3000/phoi-do${ANSI.reset}${tryonDev ? '' : `
      • Cổng Quản trị & MCP Copilot   : ${ANSI.magenta}http://localhost:3001${ANSI.reset}  |  ${ANSI.dim}https://admin.localhost${ANSI.reset}`}${tunnelMode ? `

${ANSI.bold}${ANSI.brightCyan}  [VS CODE DEV TUNNELS — TRUY CẬP INTERNET SIÊU NHANH (--tunnel · next start)]${ANSI.reset}
      • ${ANSI.green}CHỈ CẦN forward đúng 2 cổng ${ANSI.bold}3000${ANSI.reset}${ANSI.green} (Storefront) & ${ANSI.bold}3001${ANSI.reset}${ANSI.green} (Admin Portal)${ANSI.reset} trong tab ${ANSI.bold}Ports${ANSI.reset} của VS Code!
      • ${ANSI.dim}KHÔNG cần forward cổng 4000 (BFF) hay 9000 (MinIO): 2 cổng Next.js Production đã gắn sẵn proxy nội bộ${ANSI.reset}
        ${ANSI.cyan}BFF_INTERNAL_URL=${String(envVars.BFF_INTERNAL_URL || '').trim() || 'http://127.0.0.1:4000'}${ANSI.reset}  |  ${ANSI.cyan}MINIO_INTERNAL_URL=${String(envVars.MINIO_INTERNAL_URL || '').trim() || 'http://127.0.0.1:9000'}${ANSI.reset}
      • ${ANSI.dim}Bản Production (next start) bật nén Gzip/Brotli + tối ưu ảnh AVIF/WebP; BFF :4000 đã bật nén HTTP Gzip.${ANSI.reset}` : ''}

${ANSI.bold}  [2] CÔNG CỤ VẬN HÀNH & GIÁM SÁT${ANSI.reset}
      • BFF Gateway & Socket.io     : ${ANSI.yellow}http://localhost:4000/health${ANSI.reset}
      • AI Try-On Service (Python)  : ${ANSI.yellow}http://localhost:4009/health${ANSI.reset}${noVtonWorker ? `
      • Self-Hosted VTON GPU Worker : ${ANSI.cyan}SKIPPED (--no-vton-worker)${ANSI.reset}` : !probeResults.some((r) => r.url.includes(':4019')) && IS_MAC ? `
      • Self-Hosted VTON GPU Worker : ${ANSI.cyan}SKIPPED (chạy ./scripts/setup-macos-vton-worker.sh để bật Apple Silicon MPS :4019)${ANSI.reset}` : `
      • Self-Hosted VTON GPU Worker : ${ANSI.magenta}http://localhost:4019/health${ANSI.reset} (100% Offline · ${IS_MAC ? 'Apple Silicon MPS' : 'Local GPU'})`}
      • ${ollamaLine}
      • Mailpit Webmail (OTP 2FA)   : ${ANSI.yellow}http://localhost:8025${ANSI.reset}
      • MinIO Object Storage        : ${ANSI.yellow}http://localhost:9001${ANSI.reset}  (API :9000 · atelier_minio / Atelier_Minio2026!)
      • RabbitMQ Management & *.dlq : ${ANSI.yellow}http://localhost:15672${ANSI.reset} (atelier_mq / Atelier_Mq2026!)

${ANSI.bold}  [3] TÀI KHOẢN CHÍNH CHỦ HỆ THỐNG (100% Dữ liệu thật · Không nạp dữ liệu mẫu)${ANSI.reset}
      Vai trò              | Email đăng nhập                | Mật khẩu / 2FA                  | Cổng
      ---------------------+--------------------------------+---------------------------------+-----------------
      Quản trị tối cao     | ${superAdminEmail.padEnd(30)} | Cấu hình trong .env (2FA)       | :3001 Admin
      Khách hàng / NV khác | Đăng ký email thật / IAM / OAuth| Tự thiết lập khi đăng ký        | :3000 / :3001
      ${ANSI.dim}(Mật khẩu khởi tạo SUPER_ADMIN được cấu hình qua ADMIN_BOOTSTRAP_PASSWORD trong tệp .env)${ANSI.reset}

${ANSI.bold}  [4] KẾT QUẢ KIỂM TRA SỨC KHỎE ${totalCount}/${totalCount} ENDPOINTS${ANSI.reset}`);

  for (const r of probeResults) {
    console.log(
      `      ${r.color}[${r.tag}]${ANSI.reset}  ${r.url.padEnd(32)} -> ${ANSI.green}${r.status} OK${ANSI.reset} (${r.latencyMs}ms)`,
    );
  }
  console.log(`${ANSI.bold}${ANSI.brightGreen}================================================================================${ANSI.reset}\n`);
}

// ============================================================================
// Main 6-Step Orchestrator
// ============================================================================
async function main() {
  const flags = parseArgs(process.argv.slice(2));

  if (flags.help) {
    printHelp();
    process.exit(0);
  }
  const projectStorageEnv = configureProjectLocalStorageEnv();
  if (flags.status) {
    await handleStatus(flags);
    process.exit(0);
  }
  if (flags.down) {
    await handleDown(flags);
    process.exit(0);
  }
  if (flags.verify) {
    await handleVerify(flags);
    process.exit(0);
  }

  const launcherModeTitle = flags.setup
    ? 'ENVIRONMENT & DEPENDENCY SETUP (--setup)'
    : flags.tunnel
      ? 'TUNNEL PRODUCTION FAST-START (next start · Internet & Low-End Ready)'
      : flags.tryonDev
        ? 'TRYON-DEV LIGHTWEIGHT LAUNCHER (8 DỊCH VỤ + GPU :4019)'
        : 'ONE-COMMAND LAUNCHER';
  console.log(
    `\n${ANSI.bold}${ANSI.brightYellow}>>> TRYVIBE · FASHION ATELIER AI PLATFORM (v9.0) — ${launcherModeTitle} <<<${ANSI.reset}`,
  );
  if (flags.tunnel) {
    console.log(
      `${ANSI.bold}${ANSI.brightCyan}  [TUNNEL FAST-START]${ANSI.reset} Chế độ Production (${ANSI.cyan}next start${ANSI.reset}) cho :3000 & :3001 · CHỈ CẦN forward cổng ${ANSI.bold}3000 & 3001${ANSI.reset} trong tab Ports của VS Code!`,
    );
  }
  logOk(
    `Cô lập Cache/Temp 100% ${IS_WIN ? 'ổ D:' : 'trong dự án'} (${PROJECT_DATA_DIR} | TEMP/TMP, UV_CACHE_DIR, PIP_CACHE_DIR, HF_HOME, GRADIO_TEMP_DIR, TURBO_CACHE_DIR)`,
  );

  // --------------------------------------------------------------------------
  // BƯỚC 1: Kiểm tra Môi trường, .env, Chứng chỉ HTTPS & Giải phóng Cổng
  // --------------------------------------------------------------------------
  logStep(1, 'Kiểm tra môi trường, tệp .env, chứng chỉ HTTPS & giải phóng cổng');

  const nodeVer = process.version;
  const pnpmCheck = probeCommand('pnpm', ['--version']);
  if (!pnpmCheck.ok) {
    logErr('Không tìm thấy `pnpm`. Cài đặt bằng: corepack enable && corepack prepare pnpm@9.15.4 --activate');
    process.exit(1);
  }
  const uvInfo = resolveUvBinary();
  const uvLabel = uvInfo ? uvInfo.version.replace(/^uv\s+/i, '') : '(chưa cài, dùng .venv trực tiếp)';
  logOk(`Node ${nodeVer} | pnpm ${pnpmCheck.output} | uv ${uvLabel}`);

  const docker = inspectDockerStatus();
  let infraMode = 'DOCKER_COMPOSE';

  if (flags.forceLocal) {
    infraMode = 'LOCAL_DEV_HARNESS';
    logWarn('Đã bật cờ --local -> vận hành ở chế độ INFRA_MODE=LOCAL_DEV_HARNESS.');
  } else if (docker.running) {
    infraMode = 'DOCKER_COMPOSE';
    logOk(`Docker daemon sẵn sàng (Server ${docker.version}) -> INFRA_MODE=DOCKER_COMPOSE`);
  } else if (flags.strictDocker) {
    printDockerRequiredGuide(docker.installed);
    process.exit(1);
  } else if (docker.installed && !docker.running) {
    // Docker Desktop is installed but not opened — auto-fallback cleanly to LOCAL_DEV_HARNESS
    // so a single `./run` command ALWAYS boots everything out of the box (use `./run --docker` to require Docker).
    infraMode = 'LOCAL_DEV_HARNESS';
    logWarn('Docker Desktop đã cài nhưng hiện chưa mở -> tự động chuyển sang INFRA_MODE=LOCAL_DEV_HARNESS (không cần bật Docker).');
    logInfo('Gợi ý: Mở Docker Desktop hoặc chạy `./run --docker` nếu muốn ép chạy qua Docker Compose.');
  } else {
    // Docker is NOT installed on this host -> honestly report & auto-switch to LOCAL_DEV_HARNESS so `./run` works out of the box!
    infraMode = 'LOCAL_DEV_HARNESS';
    logWarn('Docker Desktop / WSL2 chưa được cài đặt trên máy này.');
    logWarn('Tự động chuyển sang chế độ dự phòng INFRA_MODE=LOCAL_DEV_HARNESS (Redis/Meilisearch/MinIO/Mailpit/RabbitMQ DLQ + 10 DB cô lập).');
    logInfo('Gợi ý: Truyền `./run --docker` nếu muốn ép bắt buộc Docker Desktop (thoát mã lỗi 1 khi thiếu Docker).');
  }

  // Ensure .env exists
  const envPath = path.join(ROOT_DIR, '.env');
  const envExamplePath = path.join(ROOT_DIR, '.env.example');
  if (!fs.existsSync(envPath)) {
    if (!fs.existsSync(envExamplePath)) {
      logErr('Không tìm thấy .env hoặc .env.example tại thư mục gốc.');
      process.exit(1);
    }
    fs.copyFileSync(envExamplePath, envPath);
    logOk('Đã tự động sao chép .env.example -> .env');
  } else {
    logOk('Đã tìm thấy tệp .env');
  }

  const dotEnvVars = loadDotEnv(envPath);
  const nonEmptyProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => v !== undefined && String(v).trim() !== ''),
  );
  const isProdRun = flags.prodMode || flags.tunnel;
  const envVars = {
    ...dotEnvVars,
    ...nonEmptyProcessEnv,
    ...projectStorageEnv,
    NODE_ENV: isProdRun ? 'production' : 'development',
    ...(isProdRun ? { APP_ENV: 'production' } : {}),
  };
  const remappedWinKeys = sanitizeCrossPlatformEnvPaths(envVars);
  if (remappedWinKeys.length > 0) {
    logInfo(
      `Đã tự động chuẩn hóa ${remappedWinKeys.length} đường dẫn Windows trong .env sang thư mục cục bộ dự án (${remappedWinKeys.join(', ')}).`,
    );
  }

  // Ensure local AES-256-GCM / HMAC / Blind-Index keys exist for mcp-copilot (:4010)
  // in both default dev and --tunnel / --prod startup modes (never fail closed on local boot).
  const chatCryptoBootstrap = ensureLocalChatCryptoKeys(envVars);
  if (chatCryptoBootstrap.source === 'env') {
    logOk('Khóa mã hóa hội thoại (AES-256-GCM / HMAC / Blind Index): đã cấu hình qua .env.');
  } else if (chatCryptoBootstrap.created) {
    logOk(
      `Khóa mã hóa hội thoại local: đã khởi tạo mới tại ${chatCryptoBootstrap.filePath} (gitignored · tái sử dụng qua các lần khởi chạy).`,
    );
  } else {
    logOk(
      `Khóa mã hóa hội thoại local: đã nạp từ ${chatCryptoBootstrap.filePath}.`,
    );
  }

  // Ensure TLS certs exist for Nginx / Camera API
  const certCrt = path.join(ROOT_DIR, 'infra', 'nginx', 'certs', 'atelier.crt');
  const certKey = path.join(ROOT_DIR, 'infra', 'nginx', 'certs', 'atelier.key');
  if (!fs.existsSync(certCrt) || !fs.existsSync(certKey)) {
    logInfo('Chưa có chứng chỉ HTTPS local -> đang chạy `pnpm infra:certs`...');
    const certRes = await runForeground('pnpm', ['infra:certs'], { env: envVars });
    if (!certRes.ok) {
      logErr('Không thể tạo chứng chỉ HTTPS tại infra/nginx/certs/.');
      process.exit(1);
    }
    logOk('Đã khởi tạo chứng chỉ HTTPS local thành công.');
  } else {
    logOk('Chứng chỉ HTTPS local đã tồn tại (infra/nginx/certs/atelier.crt).');
  }

  // Clean stale processes occupying 3000..3001 & 4000..4010
  const killedCount = await freePorts(MANAGED_APP_PORTS);
  if (killedCount > 0) {
    logOk(`Đã giải phóng ${killedCount} tiến trình mồ côi trên các cổng 3000..3001 & 4000..4010.`);
    await new Promise((r) => setTimeout(r, 400));
  } else {
    logOk('Toàn bộ cổng ứng dụng 3000..3001 & 4000..4010 đã sạch (không có EADDRINUSE).');
  }
  cleanStalePgliteLocks();

  // Prune ONLY bloated `.next/cache` (> 500 MB) to keep Drive D healthy (never touches DBs or MinIO)
  const prunedCaches = pruneBloatedNextCaches(500);
  if (prunedCaches.length > 0) {
    const totalReclaimedMb = prunedCaches.reduce((sum, item) => sum + item.reclaimedMb, 0);
    const details = prunedCaches.map((item) => `${item.label} (${item.reclaimedMb} MB)`).join(', ');
    logOk(`Đã tự động dọn cache Next.js phình to (> 500 MB): giải phóng ${totalReclaimedMb.toFixed(1)} MB [${details}].`);
  }

  // --------------------------------------------------------------------------
  // BƯỚC 2: Khởi động Hạ tầng (Docker Compose hoặc Local Dev Harness) + Ollama AI
  // --------------------------------------------------------------------------
  let localInfraHandle = null;
  let ollamaInfo = null;

  if (flags.setup) {
    logStep(2, 'Kiểm tra Local Ollama AI Engine (chế độ --setup)');
    ollamaInfo = await ensureOllamaReady(envVars, flags, infraMode);
  } else {
    logStep(2, `Khởi động cụm hạ tầng (${infraMode}) & Local Ollama AI Engine`);

    if (infraMode === 'DOCKER_COMPOSE') {
      const composeBaseArgs = ['compose', '-f', COMPOSE_FILE];
      if (flags.reset) {
        logWarn('Cờ --reset: đang xóa sạch volume Docker cũ (docker compose down -v) — không nạp dữ liệu mẫu...');
        await runForeground('docker', [...composeBaseArgs, 'down', '-v'], { env: envVars });
      }
      const upRes = await runForeground('docker', [...composeBaseArgs, 'up', '-d'], { env: envVars });
      if (!upRes.ok) {
        logErr('docker compose up -d thất bại.');
        process.exit(1);
      }
      await waitForDockerHealthy(90_000);
      logOk('Toàn bộ 7 container nền đã healthy và atelier-minio-mc hoàn tất (exit 0).');
    } else {
      if (flags.reset) {
        logWarn('Cờ --reset: đang xóa sạch dữ liệu cục bộ (.local-pgdata & object trong .local-minio) — không nạp dữ liệu mẫu...');
        const localPgDir = path.join(ROOT_DIR, '.local-pgdata');
        const localMinioDir = path.join(ROOT_DIR, '.local-minio');
        if (fs.existsSync(localPgDir)) fs.rmSync(localPgDir, { recursive: true, force: true });
        if (fs.existsSync(localMinioDir)) fs.rmSync(localMinioDir, { recursive: true, force: true });
        for (const bucket of [
          envVars.MINIO_BUCKET_PUBLIC || 'atelier-public',
          envVars.MINIO_BUCKET_ASSETS || 'atelier-assets',
          envVars.MINIO_BUCKET_GARMENTS || 'atelier-garments',
          envVars.MINIO_BUCKET_PRIVATE_TRYON || 'atelier-private-tryon',
          envVars.MINIO_BUCKET_DOCUMENTS || 'atelier-documents',
        ]) {
          fs.mkdirSync(path.join(localMinioDir, bucket), { recursive: true });
        }
      }
      await ensureLocalPostgres16Started(envVars);
      const { startLocalInfraIfNeeded } = await import('./local-infra-dev.mjs');
      localInfraHandle = await startLocalInfraIfNeeded(envVars);
      const activeMailpitSmtp = localInfraHandle?.services?.mailpitSmtp?.port ?? resolveMailpitSmtpPort(envVars);
      const activeMailpitHttp = localInfraHandle?.services?.mailpitHttp?.port ?? resolveMailpitUiPort(envVars);
      logOk(`Local Dev Harness đã sẵn sàng: Redis :6379 | Meilisearch :7700 | MinIO :9000 | Mailpit :${activeMailpitSmtp}/:${activeMailpitHttp} | RabbitMQ DLQ :15672.`);
    }

    // Ensure Local Ollama Engine & RAM-aware model auto-selection / auto-pull
    // In --tryon-dev mode, skip spawning/pulling Ollama to preserve 16 GB laptop RAM for Storefront + AI Try-On!
    if (flags.tryonDev) {
      const baseUrl = String(envVars.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
      const probe = await probeOllamaTags(baseUrl, 1200);
      ollamaInfo = {
        reachable: probe.reachable,
        baseUrl,
        activeMainModel: String(envVars.OLLAMA_FAST_MODEL || 'qwen3.5:4b').trim(),
        activeEmbedModel: String(envVars.OLLAMA_EMBED_MODEL || 'nomic-embed-text').trim(),
        embedDim: Number.parseInt(String(envVars.OLLAMA_EMBED_DIM || '768'), 10) || 768,
        installedModels: probe.models,
        latencyMs: probe.latencyMs,
        totalRamGb: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
        freeRamGb: Number((os.freemem() / 1024 ** 3).toFixed(2)),
        spawnedChild: null,
      };
      logInfo(
        `Chế độ --tryon-dev (tiết kiệm RAM 16 GB): bỏ qua tự khởi chạy Ollama/Admin/MCP (RAM khả dụng ${ollamaInfo.freeRamGb}/${ollamaInfo.totalRamGb} GB).`,
      );
    } else {
      ollamaInfo = await ensureOllamaReady(envVars, flags, infraMode);
    }
  }

  const spawnedChildren = [];
  const earlyFailures = [];
  let shuttingDown = false;

  async function cleanupAll(reason, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${ANSI.yellow}[CLEANUP] (${reason}) Đang tắt gọn toàn bộ tiến trình con...${ANSI.reset}`);
    const childPids = [];
    for (const child of spawnedChildren) {
      if (child?.pid) {
        childPids.push(child.pid);
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore already-exited child
        }
      }
    }
    // ONLY stop `ollama serve` if scripts/run.mjs itself spawned it (preserve user's pre-existing system Ollama daemon!)
    if (ollamaInfo?.spawnedChild?.pid) {
      childPids.push(ollamaInfo.spawnedChild.pid);
    }
    await terminatePidsGracefully(childPids, DEFAULT_GRACEFUL_SHUTDOWN_MS);
    if (localInfraHandle) {
      await localInfraHandle.stop();
    }
    // Verify no lingering IPv4 or IPv6 app ports remain
    let totalCleaned = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Promise((r) => setTimeout(r, 350));
      const lingering = await freePorts(MANAGED_APP_PORTS, DEFAULT_GRACEFUL_SHUTDOWN_MS);
      totalCleaned += lingering;
      if (lingering === 0) break;
    }
    if (totalCleaned > 0) {
      logInfo(`Đã dọn thêm ${totalCleaned} tiến trình phụ còn sót (IPv4/IPv6).`);
    }
    cleanStalePgliteLocks();
    logOk('Đã đóng gọn toàn bộ tiến trình — không kẹt cổng (STRAY_PORTS=NONE).');
    process.exit(exitCode);
  }

  process.once('SIGINT', () => void cleanupAll('SIGINT / Ctrl+C', 0));
  process.once('SIGTERM', () => void cleanupAll('SIGTERM', 0));

  try {
    // ------------------------------------------------------------------------
    // BƯỚC 3: Cài đặt Gói Thiếu & Build Cụm packages/* (+ workspace nếu thiếu)
    // ------------------------------------------------------------------------
    logStep(3, 'Kiểm tra phụ thuộc (pnpm / Python uv) & build cụm packages/*');

    const nmState = inspectNodeModulesState();
    if (nmState.needsInstall) {
      if (nmState.crossOs) {
        logWarn(
          `Phát hiện \`node_modules\` từ hệ điều hành/kiến trúc khác (${nmState.reason}) -> đang dọn bản cũ & cài lại sạch cho ${getCurrentPlatformKey()}...`,
        );
        // Remove stale cross-OS node_modules & Next.js build caches (NEVER touches .local-pgdata or .local-minio)
        cleanCrossOsNodeModules();
      } else {
        logInfo(`Phát hiện cần cài đặt \`node_modules\` (${nmState.reason}) -> đang chạy \`pnpm install\`...`);
      }
      const inst = await runForeground('pnpm', ['install'], { env: envVars });
      if (!inst.ok) throw new Error('pnpm install thất bại');
      writeNodeModulesPlatformMarker();
      logOk(`Đã cài đặt xong \`node_modules\` cho ${getCurrentPlatformKey()}.`);
    } else {
      if (!fs.existsSync(NODE_MODULES_PLATFORM_MARKER)) {
        writeNodeModulesPlatformMarker();
      }
      logOk(`Thư mục \`node_modules\` đã sẵn sàng cho ${getCurrentPlatformKey()} (100% Local AI 0₫, 0 Cloud SDK).`);
    }

    const prebuiltRepair = repairPrebuiltServiceNodeModules();
    if (prebuiltRepair.repaired.length > 0) {
      const affectedServices = [...new Set(prebuiltRepair.repaired.map((r) => r.service))];
      logOk(
        `Đã tự động đồng bộ ${prebuiltRepair.repaired.length} liên kết phụ thuộc cho ${affectedServices.length} dịch vụ prebuilt (${affectedServices.join(', ')}).`,
      );
    }
    if (prebuiltRepair.missing.length > 0) {
      const details = prebuiltRepair.missing
        .map((m) => `${m.service}:${m.pkgName}${m.error ? ` (${m.error})` : ''}`)
        .join(', ');
      logWarn(`Phát hiện phụ thuộc chưa tìm thấy trong virtual store cho dịch vụ prebuilt: ${details}`);
    }

    const pyDir = path.join(ROOT_DIR, 'services', 'ai-tryon');
    const pyVenv = path.join(pyDir, '.venv');
    const pyVenvExe = IS_WIN
      ? path.join(pyVenv, 'Scripts', 'python.exe')
      : path.join(pyVenv, 'bin', 'python');
    if (fs.existsSync(path.join(pyDir, 'pyproject.toml')) && !fs.existsSync(pyVenvExe)) {
      if (!uvInfo) {
        throw new Error('Không tìm thấy `uv` để khởi tạo services/ai-tryon/.venv. Hãy chạy `./run --setup` hoặc cài `uv`.');
      }
      if (fs.existsSync(pyVenv)) {
        logWarn(
          `Phát hiện services/ai-tryon/.venv từ hệ điều hành khác (thiếu ${path.relative(pyDir, pyVenvExe)}) -> đang tạo lại cho ${getCurrentPlatformKey()}...`,
        );
        fs.rmSync(pyVenv, { recursive: true, force: true });
      } else {
        logInfo('Chưa có services/ai-tryon/.venv -> đang chạy `uv sync`...');
      }
      const syncRes = await runForeground(
        uvInfo.bin,
        ['sync', '--python', '3.12', '--extra', 'forensics'],
        {
          cwd: pyDir,
          env: envVars,
        },
      );
      if (!syncRes.ok) throw new Error('uv sync tại services/ai-tryon thất bại');
      logOk(`Đã khởi tạo môi trường Python 3.12 (uv sync) cho ${getCurrentPlatformKey()}.`);
    } else {
      logOk('Môi trường Python services/ai-tryon/.venv đã sẵn sàng.');
    }

    // Next.js 15 `next build` requires NODE_ENV=production (passing NODE_ENV=development breaks /_error /404 prerendering!)
    const buildEnv = {
      ...envVars,
      ...(flags.tunnel || flags.prodMode
        ? {
            BFF_INTERNAL_URL:
              String(envVars.BFF_INTERNAL_URL || '').trim() || 'http://127.0.0.1:4000',
            MINIO_INTERNAL_URL:
              String(envVars.MINIO_INTERNAL_URL || '').trim() || 'http://127.0.0.1:9000',
          }
        : {}),
      NODE_ENV: 'production',
    };
    if (flags.forceBuild || areSharedPackagesStale()) {
      logInfo(
        flags.forceBuild
          ? 'Cờ --build: đang ép build lại cụm shared packages (`pnpm --filter "./packages/*" build`)...'
          : 'Đang build cụm shared packages (`pnpm --filter "./packages/*" build`)...',
      );
      const pkgBuild = await runForeground('pnpm', ['--filter', './packages/*', 'build'], { env: buildEnv });
      if (!pkgBuild.ok) throw new Error('Build cụm packages/* thất bại');
      logOk('Đã build xanh @atelier/{contracts,observability,ai-harness,ui-tokens,motion-kit,db-client}.');
    } else {
      logOk('Cụm shared packages/* đã là bản build mới nhất.');
    }

    // Default `./run` enables Fast Refresh (`next dev --turbopack`) for both UI portals (:3000 & :3001)
    // while keeping 12 backend services on lightweight compiled `dist` (16 GB RAM safe).
    const portalHotReload =
      flags.devMode || (!flags.prodMode && !flags.smokeTest && !flags.verify);
    const portalBundler = resolvePortalBundler(portalHotReload, flags, envVars);
    const useTurbopack = portalBundler === 'Turbopack';
    logOk(
      `Next.js Portals Bundler: ${portalBundler}${portalBundler === 'Turbopack' ? ' (nhanh · nhẹ RAM — truyền --webpack hoặc TRYVIBE_NEXT_WEBPACK=1 để quay về Webpack)' : portalBundler === 'Webpack' ? ' (chế độ tương thích Webpack)' : flags.tunnel ? ' (next start · --tunnel Internet Fast-Start · BFF/MinIO proxy nội bộ)' : ' (next start tĩnh)'}.`,
    );

    const allSelectedSpecs = buildProcessSpecs(
      flags.devMode,
      flags.tryonDev,
      envVars,
      portalHotReload,
      {
        useTurbopack,
        noVtonWorker: flags.noVtonWorker,
        tunnelMode: flags.tunnel,
        prodMode: flags.prodMode,
        lanMode: flags.lan,
      },
    );
    const missingOptionalSpecs = allSelectedSpecs.filter((s) => s.optionalMissing);
    for (const ms of missingOptionalSpecs) {
      if (IS_MAC) {
        logInfo(
          `macOS Apple Silicon: chưa cài .project-data/vton-worker-venv — bỏ qua ${ms.tag} (chạy ./scripts/setup-macos-vton-worker.sh để bật CatVTON MPS 0₫; ai-tryon :4009 và toàn bộ hệ thống vẫn hoạt động bình thường).`,
        );
      } else {
        logWarn(
          `Chưa tìm thấy môi trường GPU Worker cục bộ tại ${ms.missingVenvDir} — bỏ qua tự khởi chạy ${ms.tag} (hệ thống vẫn chạy bình thường, không crash).${IS_WIN ? ' Cài đặt 100% trên ổ D: bằng lệnh: powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -Install' : ''}`,
        );
      }
    }
    const specs = allSelectedSpecs.filter((s) => !s.optionalMissing);
    if (flags.noVtonWorker) {
      logInfo('Cờ --no-vton-worker: bỏ qua khởi chạy ai-tryon-worker :4019 (tiết kiệm ~540 MB RAM cho phát triển web/CSKH/commerce).');
    } else if (specs.some((s) => s.port === 4019)) {
      logOk(
        IS_MAC
          ? 'Self-Hosted VTON GPU Worker (:4019 · Apple Silicon MPS 0₫ Offline) đã được gộp tự chạy trong `./run`.'
          : 'Self-Hosted VTON GPU Worker (:4019 · RTX 3050 Ti 4 GB Offline trên ổ D:) đã được gộp tự chạy trong `./run`.',
      );
    }
    logInfo(`Local AI Try-On: ${flags.noVtonWorker ? 'SKIPPED GPU Worker :4019 (--no-vton-worker)' : formatVtonLocalAiLine(envVars)}`);

    if (!flags.devMode) {
      const sharedPkgNewestMtime = getSharedPackagesNewestMtimeMs();
      const staleSpecs = specs
        .map((s) => {
          const hasWorkspaceManifest = Boolean(
            s.workspaceDir && fs.existsSync(path.join(s.workspaceDir, 'package.json')),
          );
          if (flags.forceBuild && hasWorkspaceManifest && (s.nextBuildMarker || s.distEntry)) {
            return { spec: s, check: { needsBuild: true, reason: 'force-build' } };
          }
          return { spec: s, check: isSpecBuildMissingOrStale(s, sharedPkgNewestMtime) };
        })
        .filter((entry) => entry.check.needsBuild);

      if (staleSpecs.length > 0) {
        const filterPkgs = [...new Set(staleSpecs.map((e) => e.spec.filterPkg).filter(Boolean))];
        const filterArgs = filterPkgs.flatMap((pkg) => ['--filter', pkg]);
        logInfo(
          flags.forceBuild
            ? `Cờ --build: đang ép build lại ${staleSpecs.length} dịch vụ/cổng (${filterPkgs.join(', ')})...`
            : `Phát hiện ${staleSpecs.length} dịch vụ/cổng chưa build hoặc có mã nguồn mới hơn bản build cũ -> tự động build lại (${filterPkgs.join(', ')})...`,
        );
        const partialBuild = await runForeground('pnpm', [...filterArgs, 'build'], { env: buildEnv });
        if (!partialBuild.ok) throw new Error(`Build lại cụm dịch vụ thất bại (${filterPkgs.join(', ')})`);
        logOk(`Đã build mới nhất cho ${filterPkgs.length} workspace (${filterPkgs.join(', ')}).`);
      } else {
        logOk(
          flags.tunnel
            ? `Bản build Production (.next + backend dist) cho toàn bộ ${specs.length} dịch vụ đã sẵn sàng (--tunnel).`
            : flags.tryonDev
              ? `Bản build mới nhất cho ${specs.length} dịch vụ cốt lõi --tryon-dev đã sẵn sàng.`
              : `Bản build mới nhất cho toàn bộ ${specs.length} dịch vụ & 2 cổng Next.js đã sẵn sàng.`,
        );
      }
    }

    // ------------------------------------------------------------------------
    // BƯỚC 4: Chạy Database Migrations (Python Alembic + 10 DB · Chế độ Dữ liệu thật)
    // ------------------------------------------------------------------------
    logStep(4, 'Chạy Database Migrations (Alembic + 10 DB cô lập · 100% Dữ liệu thật)');

    const pyBin = resolvePythonBin();
    const useVenvPythonDirect = fs.existsSync(pyVenvExe);
    const alembicCmd = useVenvPythonDirect ? pyVenvExe : uvInfo ? uvInfo.bin : pyBin;
    const alembicPrefix = useVenvPythonDirect
      ? ['-m', 'alembic']
      : uvInfo
        ? ['run', 'alembic']
        : ['-m', 'alembic'];
    let alembicRes = await runForeground(alembicCmd, [...alembicPrefix, 'upgrade', 'head'], {
      cwd: pyDir,
      env: envVars,
      silent: true,
    });
    if (!alembicRes.ok && /already exists/i.test(alembicRes.output)) {
      logWarn('Phát hiện tryon_db đã có bảng (chưa gắn dấu alembic_version) -> tự động `alembic stamp head`...');
      const stampRes = await runForeground(alembicCmd, [...alembicPrefix, 'stamp', 'head'], {
        cwd: pyDir,
        env: envVars,
        silent: true,
      });
      if (stampRes.ok) {
        alembicRes = await runForeground(alembicCmd, [...alembicPrefix, 'upgrade', 'head'], {
          cwd: pyDir,
          env: envVars,
          silent: true,
        });
      }
    }
    if (!alembicRes.ok) {
      throw new Error(`Alembic upgrade head thất bại: ${alembicRes.output}`);
    }
    logOk('Python services/ai-tryon: `alembic upgrade head` thành công (tryon_db).');
    logOk('8 Dịch vụ DDD TypeScript & rag_vector_db sẽ tự chạy idempotent DDL migration + RBAC/SUPER_ADMIN bootstrap khi boot (0 dữ liệu mẫu).');

    if (flags.setup) {
      console.log(
        `\n${ANSI.bold}${ANSI.brightGreen}[SETUP PASS] Môi trường & phụ thuộc TryVibe v9.0 (${getCurrentPlatformKey()}) đã sẵn sàng!${ANSI.reset}`,
      );
      console.log(
        `  Chạy ${ANSI.cyan}./run${ANSI.reset} để khởi động toàn bộ nền tảng, hoặc ${ANSI.cyan}./run --smoke-test${ANSI.reset} để kiểm định nhanh.\n`,
      );
      await cleanupAll('SETUP_DONE', 0);
      return;
    }

    // ------------------------------------------------------------------------
    // BƯỚC 5: Khởi chạy theo tầng (12 Backend TRƯỚC, 2 Portals SAU)
    // ------------------------------------------------------------------------
    const backendSpecs = specs.filter((s) => s.kind === 'backend');
    const portalSpecs = specs.filter((s) => s.kind === 'portal');

    function spawnServiceProcess(spec) {
      const prefix = `${spec.color}[${spec.tag}]${ANSI.reset}`;
      const child = spawn(spec.cmd, spec.args, {
        cwd: spec.cwd,
        env: { ...envVars, ...(spec.env || {}) },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      spawnedChildren.push(child);
      child.once('exit', (code, signal) => {
        if (!shuttingDown) {
          earlyFailures.push(`${spec.tag} exited prematurely (code=${code}, signal=${signal})`);
        }
      });

      const attachPipe = (stream, isErr) => {
        if (!stream) return;
        let buffer = '';
        stream.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (!line.trim()) continue;
            // Keep smoke-test output crisp; stream everything in live mode
            if (!flags.smokeTest || isErr) {
              const out = isErr ? process.stderr : process.stdout;
              out.write(`${prefix} ${line}\n`);
            }
          }
        });
      };

      attachPipe(child.stdout, false);
      attachPipe(child.stderr, true);
    }

    const backendPortsLabel = backendSpecs.map((s) => s.port).join(', ');
    const portalPortsLabel = portalSpecs.map((s) => s.port).join(', ');

    logStep(
      5,
      `Khởi chạy ${backendSpecs.length} dịch vụ nền (${backendPortsLabel}) trước khi mở ${portalSpecs.length} Portal (${portalPortsLabel}) · chế độ ${flags.tunnel ? 'TUNNEL-PROD (next start · Internet Fast-Start)' : flags.tryonDev ? 'TRYON-DEV' : flags.devMode ? 'FULL-DEV' : portalHotReload ? 'HYBRID (Backend dist + UI Hot-Reload)' : 'PROD-START'} · Bundler: ${portalBundler}`,
    );

    for (const spec of backendSpecs) {
      spawnServiceProcess(spec);
    }

    // ------------------------------------------------------------------------
    // BƯỚC 6: Poll Backend 200 OK -> Khởi chạy Portals -> In Dashboard
    // ------------------------------------------------------------------------
    logStep(6, `Chờ ${backendSpecs.length}/${backendSpecs.length} Backend (${backendPortsLabel} /health) sẵn sàng rồi mới mở ${portalSpecs.length} Portal (${portalPortsLabel})`);

    const backendResults = await Promise.all(
      backendSpecs.map(async (s) => {
        const res = await waitForHttp200(s.tag, s.healthUrl, 65_000);
        return { tag: s.tag, color: s.color, url: s.healthUrl, status: res.status, latencyMs: res.latencyMs };
      }),
    );

    if (earlyFailures.length > 0) {
      throw new Error(`Phát hiện tiến trình nền thoát sớm khi khởi chạy: ${earlyFailures.join('; ')}`);
    }

    logInfo(`Toàn bộ ${backendSpecs.length} Backend đã sẵn sàng -> khởi chạy ${portalSpecs.length} cổng Next.js (${portalPortsLabel})...`);
    for (const spec of portalSpecs) {
      spawnServiceProcess(spec);
    }

    const portalResults = await Promise.all(
      portalSpecs.map(async (s) => {
        const res = await waitForHttp200(s.tag, s.healthUrl, 90_000);
        return { tag: s.tag, color: s.color, url: s.healthUrl, status: res.status, latencyMs: res.latencyMs };
      }),
    );

    if (flags.reset) {
      try {
        const revalidateSecret = String(envVars.REVALIDATE_SECRET || 'Atelier_Isr_Revalidate_2026!').trim();
        const revRes = await fetch('http://127.0.0.1:3000/api/revalidate', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-revalidate-secret': revalidateSecret,
          },
          body: '{}',
          signal: AbortSignal.timeout(5000),
        });
        if (revRes.ok) {
          logOk('Đã làm mới ISR Storefront (`POST http://127.0.0.1:3000/api/revalidate` -> 200 OK).');
        } else {
          logWarn(`ISR Storefront revalidate trả về HTTP ${revRes.status} (không ảnh hưởng khởi chạy).`);
        }
      } catch (revErr) {
        logWarn(
          `Không thể gọi ISR Storefront revalidate (${revErr instanceof Error ? revErr.message : String(revErr)}) — bỏ qua an toàn.`,
        );
      }
    }

    const allResults = [...portalResults, ...backendResults];
    if (earlyFailures.length > 0) {
      throw new Error(`Phát hiện tiến trình thoát sớm khi khởi chạy: ${earlyFailures.join('; ')}`);
    }
    printDashboard(infraMode, allResults, ollamaInfo, flags.tryonDev, envVars, {
      portalBundler,
      noVtonWorker: flags.noVtonWorker,
      tunnelMode: flags.tunnel,
    });

    if (flags.smokeTest) {
      console.log(
        `${ANSI.bold}${ANSI.brightGreen}[SMOKE-TEST PASS]${ANSI.reset} Tất cả ${allResults.length}/${specs.length} cổng (${portalPortsLabel} & ${backendPortsLabel} /health) đều trả về 200 OK!`,
      );
      await cleanupAll('SMOKE_TEST_DONE', 0);
      return;
    }

    console.log(`${ANSI.dim}Đang giữ phiên log trực tiếp. Nhấn Ctrl + C để dừng toàn bộ hệ thống sạch sẽ.${ANSI.reset}\n`);
    // Keep event loop alive until SIGINT / SIGTERM
    await new Promise(() => {});
  } catch (err) {
    logErr(err instanceof Error ? err.message : String(err));
    await cleanupAll('ERROR', 1);
  }
}

main().catch((err) => {
  console.error('[FATAL] scripts/run.mjs:', err);
  process.exit(1);
});
