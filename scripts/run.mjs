#!/usr/bin/env node
/**
 * ============================================================================
 * fashion-atelier-ai-platform (v3.1) — Unified One-Command Launcher (`./run`)
 * ============================================================================
 * Zero external npm dependencies (Node.js built-ins `node:*` ONLY) so `./run`
 * works cleanly even BEFORE `pnpm install` on Git Bash, WSL, Linux, macOS,
 * Windows PowerShell (`./run`), and Windows CMD (`run` / `.\run`).
 *
 * Flags:
 *   ./run                 Full 6-step boot + Local Ollama AI + live color logs
 *   ./run --reset         Reset volumes / local DBs & MinIO cleanly (no demo seed), migrate & run
 *   ./run --status        Print live status table for infra + Ollama + ports 3000..4010
 *   ./run --down          Free ports 3000..4010 and run `docker compose down`
 *   ./run --verify        Ensure infra ready, run `pnpm eval:ai` + `pnpm verify:all`
 *   ./run --smoke-test    Full Step 1..6 boot, verify 14/14 200 OK, clean exit 0
 *   ./run --docker        Require Docker Desktop strictly (exit 1 if unavailable)
 *   ./run --ollama-docker Start optional `atelier-ollama` Docker profile (`--profile ollama-docker`)
 *   ./run --local         Explicitly use Local Dev Harness (no Docker required)
 *   ./run --tryon-dev     Lightweight 7-service mode (Storefront + AI Try-On, 16 GB RAM safe)
 *   ./run --dev           Run Next.js & services in hot-reload `dev` mode
 *   ./run --help          Print detailed usage instructions
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';
const COMPOSE_FILE = path.join(ROOT_DIR, 'infra', 'docker-compose.yml');
const PROJECT_DATA_DIR = path.join(ROOT_DIR, '.project-data');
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
};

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

const INFRA_PORTS = [
  { name: 'PostgreSQL 16 (pgvector)', port: 5432, dockerOnly: true },
  { name: 'Redis 7', port: 6379, dockerOnly: false },
  { name: 'Meilisearch', port: 7700, dockerOnly: false },
  { name: 'RabbitMQ AMQP', port: 5672, dockerOnly: true },
  { name: 'RabbitMQ Management/DLQ', port: 15672, dockerOnly: false },
  { name: 'MinIO S3 API', port: 9000, dockerOnly: false },
  { name: 'MinIO Console', port: 9001, dockerOnly: true },
  { name: 'Mailpit SMTP', port: 1025, dockerOnly: false },
  { name: 'Mailpit Webmail (2FA)', port: 8025, dockerOnly: false },
  { name: 'Nginx HTTP / HTTPS', port: 80, dockerOnly: true },
];

// ============================================================================
// Argument Parsing & Help
// ============================================================================
function parseArgs(argv) {
  const flags = new Set(argv.map((a) => a.trim()).filter(Boolean));
  return {
    help: flags.has('--help') || flags.has('-h'),
    reset: flags.has('--reset'),
    status: flags.has('--status'),
    down: flags.has('--down'),
    verify: flags.has('--verify'),
    smokeTest: flags.has('--smoke-test'),
    strictDocker: flags.has('--docker') || flags.has('--strict-docker'),
    ollamaDocker: flags.has('--ollama-docker'),
    forceLocal: flags.has('--local'),
    tryonDev: flags.has('--tryon-dev'),
    devMode: flags.has('--dev'),
    prodMode: flags.has('--prod') || flags.has('--production'),
  };
}

function printHelp() {
  console.log(`
${ANSI.bold}${ANSI.brightYellow}========================================================================${ANSI.reset}
${ANSI.bold}  TryVibe · fashion-atelier-ai-platform (v3.1) — Trình khởi chạy ./run${ANSI.reset}
${ANSI.bold}${ANSI.brightYellow}========================================================================${ANSI.reset}

${ANSI.bold}Cách dùng:${ANSI.reset}
  Git Bash / WSL / Linux / macOS :  ${ANSI.cyan}./run [cờ]${ANSI.reset}
  Windows PowerShell             :  ${ANSI.cyan}./run [cờ]${ANSI.reset}  hoặc  ${ANSI.cyan}.\\run.ps1 [cờ]${ANSI.reset}
  Windows CMD                    :  ${ANSI.cyan}run [cờ]${ANSI.reset}    hoặc  ${ANSI.cyan}.\\run.cmd [cờ]${ANSI.reset}

${ANSI.bold}Các cờ hỗ trợ:${ANSI.reset}
  ${ANSI.green}(không truyền cờ)${ANSI.reset}   Chế độ Hybrid mặc định: Hạ tầng + Local Ollama AI + 12 Backend chạy bản dist
                      nhẹ RAM + 2 Giao diện (:3000 & :3001) chạy ${ANSI.cyan}next dev${ANSI.reset} tự động Hot-Reload khi sửa code!
  ${ANSI.green}--dev${ANSI.reset}               Bật Hot-Reload toàn phần cho cả Backend (tsx watch) lẫn 2 Giao diện (next dev).
  ${ANSI.green}--prod${ANSI.reset}              Ép chạy chế độ Production tĩnh (next build + next start) cho 2 Giao diện.
  ${ANSI.green}--reset${ANSI.reset}             Xóa sạch volume/DB cục bộ (.local-pgdata) & object trong .local-minio,
                      dựng lại 10 DB cô lập sạch (chỉ RBAC + SUPER_ADMIN, không nạp dữ liệu mẫu).
                      (Để sao lưu trước khi làm sạch toàn bộ, dùng: ${ANSI.cyan}pnpm db:clean-slate${ANSI.reset})
  ${ANSI.green}--status${ANSI.reset}            In bảng kiểm tra nhanh trạng thái Hạ tầng, Ollama, VTON & 15 cổng 3000..4019.
  ${ANSI.green}--down${ANSI.reset}              Giải phóng sạch cổng 3000..4019 và tắt cụm Docker (compose down).
  ${ANSI.green}--verify${ANSI.reset}            Đảm bảo hạ tầng sẵn sàng, chạy ${ANSI.cyan}pnpm eval:ai${ANSI.reset} + ${ANSI.cyan}pnpm verify:all${ANSI.reset}.
  ${ANSI.green}--smoke-test${ANSI.reset}        Chạy trọn Bước 1 -> Bước 6, xác minh 15/15 cổng trả ${ANSI.green}200 OK${ANSI.reset},
                      in bảng xanh rồi tự động tắt gọn tiến trình (exit 0).
  ${ANSI.green}--docker${ANSI.reset}            Ép bắt buộc Docker Desktop phải đang bật (thoát mã 1 nếu không có).
  ${ANSI.green}--ollama-docker${ANSI.reset}     Chạy thêm container ${ANSI.cyan}atelier-ollama${ANSI.reset} qua ${ANSI.cyan}--profile ollama-docker${ANSI.reset}.
  ${ANSI.green}--local${ANSI.reset}             Chạy chủ động bằng Local Dev Harness (không cần Docker Desktop).
  ${ANSI.green}--tryon-dev${ANSI.reset}         Chế độ tiết kiệm RAM 16 GB: chỉ bật 8 dịch vụ cốt lõi cho Storefront + AI Try-On
                      (3000, 4000, 4001, 4002, 4003, 4005, 4009, 4019 GPU Worker) + Local Infra Harness.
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

function loadDotEnv(filePath) {
  const vars = {};
  if (!fs.existsSync(filePath)) return vars;
  for (const raw of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1);
    }
    vars[key] = val;
  }
  return vars;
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
    // ignore already-exited pid
  }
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
      const res = spawnSync('lsof', ['-ti', `tcp:${p}`], {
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

function freePorts(ports) {
  const pids = findPidsListeningOnPorts(ports);
  for (const pid of pids) {
    killPidTree(pid);
  }
  return pids.length;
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

async function waitForDockerHealthy(timeoutMs = 90_000, includeOllamaDocker = false) {
  const deadline = Date.now() + timeoutMs;
  let lastSummary = '';
  const targetContainers = includeOllamaDocker
    ? [...DOCKER_PERSISTENT_CONTAINERS, 'atelier-ollama']
    : DOCKER_PERSISTENT_CONTAINERS;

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

async function ensureOllamaReady(envVars, flags, infraMode) {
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
    if (flags.ollamaDocker && infraMode === 'DOCKER_COMPOSE') {
      logInfo(`Đang chờ container atelier-ollama sẵn sàng tại ${baseUrl}/api/tags...`);
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && !probe.reachable) {
        await new Promise((r) => setTimeout(r, 500));
        probe = await probeOllamaTags(baseUrl, 2000);
      }
    } else if (ollamaCli) {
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
// Service Process Definitions (14 processes: 4001..4010, 4019, 4000, 3000..3001)
// ============================================================================
function buildProcessSpecs(devMode, tryonDev = false, envVars = {}, portalDev = devMode) {
  const pyBin = resolvePythonBin();
  const localWorker = resolveLocalVtonWorker();
  const vtonWorkerPort = Number.parseInt(String(envVars.LOCAL_VTON_WORKER_PORT || '4019'), 10) || 4019;
  const pnpmCmd = IS_WIN ? 'cmd.exe' : 'pnpm';
  const pnpmArgs = (...args) => (IS_WIN ? ['/d', '/c', 'pnpm', ...args] : args);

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
      env: extraEnv,
      kind: 'backend',
    };
  };

  const portalApp = (tag, color, port, filterPkg, nextDir) => ({
    tag,
    color,
    port,
    filterPkg,
    workspaceDir: path.join(ROOT_DIR, nextDir),
    healthUrl: `http://127.0.0.1:${port}/`,
    readyUrl: `http://127.0.0.1:${port}/`,
    cmd: pnpmCmd,
    args: pnpmArgs('--filter', filterPkg, portalDev ? 'dev' : 'start'),
    nextBuildMarker: portalDev ? null : path.join(ROOT_DIR, nextDir, '.next', 'BUILD_ID'),
    cwd: ROOT_DIR,
    env: {
      PORT: String(port),
      NEXT_PUBLIC_BFF_URL: 'http://localhost:4000',
      NODE_ENV: portalDev ? 'development' : 'production',
    },
    kind: 'portal',
  });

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
      env: { AI_TRYON_PORT: '4009' },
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

  return tryonDev ? allSpecs.filter((s) => TRYON_DEV_PORTS.has(s.port)) : allSpecs;
}

// ============================================================================
// Stale Build Detection & Live Video VTON Status Helpers
// ============================================================================
function getNewestMtimeMs(targetPath, ignoreDirs = new Set(['node_modules', '.next', 'dist', '.turbo', '__pycache__', '.venv'])) {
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
  if (!fs.existsSync(markerPath)) {
    return { needsBuild: true, reason: 'missing' };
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

function formatVtonLiveVideoLine(envVars) {
  const liveProviderPref = String(envVars.TRYON_LIVE_VIDEO_PROVIDER || 'auto').trim().toLowerCase();
  const hasDecartKey = Boolean(String(envVars.DECART_API_KEY || '').trim());
  const hasFalKey = Boolean(String(envVars.FAL_KEY || '').trim());
  const decartModel = String(envVars.DECART_VTON_MODEL || 'lucy-vton-latest').trim();
  const falRealtimeModel = String(envVars.FAL_REALTIME_VTON_MODEL || 'decart/lucy2-vton/realtime').trim();
  const remoteUrl = String(envVars.REMOTE_STREAM_VTON_URL || '').trim();
  const maxSecs = Number.parseInt(String(envVars.TRYON_STREAM_MAX_SECONDS || '40'), 10) || 40;

  if (liveProviderPref === 'fal_lucy' && hasFalKey) {
    return `${ANSI.green}ONLINE${ANSI.reset} (fal.ai ${falRealtimeModel} WebRTC 25-30 FPS · Cầu dao 0:${String(maxSecs).padStart(2, '0')} · Cần số dư fal.ai/dashboard/billing)`;
  }
  if (liveProviderPref !== 'disabled' && liveProviderPref !== 'remote_gpu' && liveProviderPref !== 'fal_lucy' && hasDecartKey) {
    return `${ANSI.green}ONLINE${ANSI.reset} (Decart ${decartModel} WebRTC 25-30 FPS · Cầu dao 0:${String(maxSecs).padStart(2, '0')} Free-Credit Saver)`;
  }
  if (liveProviderPref !== 'disabled' && remoteUrl) {
    return `${ANSI.green}ONLINE${ANSI.reset} (Self-Hosted Remote GPU WebRTC -> ${remoteUrl} · Cầu dao 0:${String(maxSecs).padStart(2, '0')})`;
  }
  return `${ANSI.yellow}STANDBY${ANSI.reset} (Dán DECART_API_KEY hoặc FAL_KEY + TRYON_LIVE_VIDEO_PROVIDER=fal_lucy vào .env · Dự phòng 0₫: RTX 3050 Ti :4019)`;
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

  console.log(`\n${ANSI.bold}${ANSI.cyan}=== TRẠNG THÁI HỆ THỐNG fashion-atelier-ai-platform (v3.1 · Local Ollama AI) ===${ANSI.reset}`);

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
      const open = await isTcpOpen(item.port);
      const badge = open
        ? `${ANSI.green}UP${ANSI.reset}`
        : item.dockerOnly
          ? `${ANSI.dim}N/A (Docker-only)${ANSI.reset}`
          : `${ANSI.red}DOWN${ANSI.reset}`;
      console.log(`  :${String(item.port).padEnd(5)} ${item.name.padEnd(28)} : ${badge}`);
    }
  }

  console.log(`\n${ANSI.bold}[2] Local AI Engine (100% Ollama — 0₫ / Offline Privacy)${ANSI.reset}`);
  const ollamaBadge = ollamaProbe.reachable
    ? `${ANSI.green}ONLINE${ANSI.reset} (${ollamaProbe.latencyMs}ms · ${ollamaProbe.models.length} model(s): ${ollamaProbe.models.join(', ')})`
    : `${ANSI.red}OFFLINE${ANSI.reset} (RuleBasedMcpOrchestrator fallback)`;
  console.log(
    `  Ollama Engine (${ollamaUrl} — Main: ${ollamaMain} | Embed: ${ollamaEmbed} ${ollamaEmbedDim}-dim) : ${ollamaBadge}`,
  );
  console.log(`  Live Video VTON (WebRTC 25-30 FPS) : ${formatVtonLiveVideoLine(envVars)}`);

  const specs = buildProcessSpecs(false, Boolean(flags.tryonDev), envVars);
  const sectionTitle = flags.tryonDev
    ? `[3] 8 Dịch vụ Cốt lõi TRYON-DEV (3000, 4000, 4001, 4002, 4003, 4005, 4009, 4019)`
    : `[3] 14 Ứng dụng & Microservices (Cổng 3000..3001, 4000..4010 & 4019 GPU Worker)`;
  console.log(`\n${ANSI.bold}${sectionTitle}${ANSI.reset}`);
  for (const s of specs) {
    const res = await probeHttp(s.healthUrl, 1200);
    const badge = res.status === 200
      ? `${ANSI.green}200 OK${ANSI.reset} (${res.latencyMs}ms)`
      : res.status > 0
        ? `${ANSI.yellow}HTTP ${res.status}${ANSI.reset}`
        : s.optionalMissing
          ? `${ANSI.yellow}OFFLINE (chưa cài venv ổ D:)${ANSI.reset}`
          : `${ANSI.red}OFFLINE${ANSI.reset}`;
    console.log(`  [${s.tag}]  ${s.healthUrl.padEnd(32)} -> ${badge}`);
  }
  console.log('');
}

async function handleDown() {
  console.log(`\n${ANSI.bold}${ANSI.yellow}[DOWN] Đang dừng toàn bộ ứng dụng & giải phóng cổng 3000..4010 & 4019...${ANSI.reset}`);
  const appKilled = freePorts(MANAGED_APP_PORTS);
  const localInfraKilled = freePorts([6379, 7700, 9000, 1025, 8025, 15672]);
  cleanStalePgliteLocks();
  logOk(`Đã giải phóng tiến trình ứng dụng (${appKilled} PID) và hạ tầng cục bộ (${localInfraKilled} PID; giữ nguyên host Ollama daemon :11434 nếu có).`);

  const docker = inspectDockerStatus();
  if (docker.running && fs.existsSync(COMPOSE_FILE)) {
    logInfo('Đang tắt cụm Docker Compose (docker compose --profile ollama-docker down)...');
    const res = await runForeground('docker', ['compose', '-f', COMPOSE_FILE, '--profile', 'ollama-docker', 'down']);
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

async function handleVerify(flags) {
  console.log(`\n${ANSI.bold}${ANSI.cyan}[VERIFY] Khởi chạy cổng kiểm định AI Harness (pnpm eval:ai) & Tổng kiểm toán (pnpm verify:all)...${ANSI.reset}`);
  const docker = inspectDockerStatus();
  if (flags.strictDocker && !docker.running) {
    printDockerRequiredGuide(docker.installed);
    process.exit(1);
  }
  if (docker.running && !flags.forceLocal) {
    logInfo('Docker đang chạy — đảm bảo cụm hạ tầng online trước khi kiểm định...');
    await runForeground('docker', ['compose', '-f', COMPOSE_FILE, 'up', '-d']);
    await waitForDockerHealthy(90_000);
  } else {
    logWarn('Chạy kiểm định ở chế độ INFRA_MODE=LOCAL_DEV_HARNESS (verify:all sẽ tự bật/dọn sạch hạ tầng).');
  }

  const evalRes = await runForeground('pnpm', ['eval:ai']);
  if (!evalRes.ok) process.exit(evalRes.code || 1);

  const allRes = await runForeground('pnpm', ['verify:all']);
  process.exit(allRes.ok ? 0 : allRes.code || 1);
}

// ============================================================================
// Dashboard Banner (Step 6)
// ============================================================================
function printDashboard(infraMode, probeResults, ollamaInfo, tryonDev = false, envVars = {}) {
  const httpsNote = infraMode === 'DOCKER_COMPOSE'
    ? 'HTTPS Nginx sẵn sàng'
    : 'HTTP cục bộ (HTTPS qua Nginx khi chạy Docker)';
  const totalCount = probeResults.length;
  const modeSuffix = tryonDev
    ? `TRYON-DEV TIẾT KIỆM RAM (${totalCount}/${totalCount} · 200 OK)`
    : `SẴN SÀNG ${totalCount}/${totalCount} (200 OK)`;
  const ollamaStatusText = tryonDev
    ? `${ANSI.cyan}SKIPPED (--tryon-dev tiết kiệm RAM 16 GB)${ANSI.reset}`
    : ollamaInfo?.reachable
      ? `${ANSI.green}ONLINE${ANSI.reset} (${ollamaInfo.installedModels.length} model(s) · 0₫ Offline Privacy)`
      : `${ANSI.yellow}OFFLINE${ANSI.reset} (RuleBasedMcpOrchestrator dự phòng)`;
  const ollamaLine = ollamaInfo
    ? `Ollama Engine (${ollamaInfo.baseUrl} — Main: ${ollamaInfo.activeMainModel} | Embed: ${ollamaInfo.activeEmbedModel} ${ollamaInfo.embedDim}-dim) : ${ollamaStatusText}`
    : `Ollama Engine (http://127.0.0.1:11434) : ${ollamaStatusText}`;
  const liveVideoLine = formatVtonLiveVideoLine(envVars);
  const superAdminEmail = String(envVars.ADMIN_BOOTSTRAP_EMAIL || 'lebao01121@gmail.com').trim();

  console.log(`
${ANSI.bold}${ANSI.brightGreen}================================================================================${ANSI.reset}
${ANSI.bold}${ANSI.brightGreen}  TRYVIBE · FASHION ATELIER AI PLATFORM (v3.1) — ${modeSuffix}${ANSI.reset}
${ANSI.bold}${ANSI.brightGreen}================================================================================${ANSI.reset}
  Chế độ hạ tầng : ${ANSI.bold}${ANSI.yellow}${infraMode}${ANSI.reset}  (${httpsNote})
  Cache/Temp D:  : ${ANSI.cyan}${PROJECT_DATA_DIR}${ANSI.reset}
  Local AI       : ${ollamaLine}
  Live Video AI  : ${liveVideoLine}
  Chế độ dữ liệu : ${ANSI.green}100% Dữ liệu thật (RBAC + SUPER_ADMIN bootstrap · 0 dữ liệu mẫu)${ANSI.reset}

${ANSI.bold}  [1] CỔNG GIAO DIỆN ĐANG CHẠY${ANSI.reset}
      • Trang chủ Mua sắm & AI Try-On : ${ANSI.cyan}http://localhost:3000${ANSI.reset}  |  ${ANSI.dim}http://localhost:3000/thu-do-ai${ANSI.reset}${tryonDev ? '' : `
      • Cổng Quản trị & MCP Copilot   : ${ANSI.magenta}http://localhost:3001${ANSI.reset}  |  ${ANSI.dim}https://admin.localhost${ANSI.reset}`}

${ANSI.bold}  [2] CÔNG CỤ VẬN HÀNH & GIÁM SÁT${ANSI.reset}
      • BFF Gateway & Socket.io     : ${ANSI.yellow}http://localhost:4000/health${ANSI.reset}
      • AI Try-On Service (Python)  : ${ANSI.yellow}http://localhost:4009/health${ANSI.reset}
      • Self-Hosted VTON GPU Worker : ${ANSI.magenta}http://localhost:4019/health${ANSI.reset} (100% Offline · RTX 3050 Ti 4GB)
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
    await handleDown();
    process.exit(0);
  }
  if (flags.verify) {
    await handleVerify(flags);
    process.exit(0);
  }

  console.log(
    `\n${ANSI.bold}${ANSI.brightYellow}>>> TRYVIBE · FASHION ATELIER AI PLATFORM (v3.1) — ${flags.tryonDev ? 'TRYON-DEV LIGHTWEIGHT LAUNCHER (8 DỊCH VỤ + GPU :4019)' : 'ONE-COMMAND LAUNCHER'} <<<${ANSI.reset}`,
  );
  logOk(
    `Cô lập Cache/Temp 100% ổ D: (${PROJECT_DATA_DIR} | TEMP/TMP, UV_CACHE_DIR, PIP_CACHE_DIR, HF_HOME, GRADIO_TEMP_DIR, TURBO_CACHE_DIR)`,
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
  const envVars = {
    ...dotEnvVars,
    ...nonEmptyProcessEnv,
    ...projectStorageEnv,
    NODE_ENV: 'development',
  };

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
  const killedCount = freePorts(MANAGED_APP_PORTS);
  if (killedCount > 0) {
    logOk(`Đã giải phóng ${killedCount} tiến trình mồ côi trên các cổng 3000..3001 & 4000..4010.`);
    await new Promise((r) => setTimeout(r, 400));
  } else {
    logOk('Toàn bộ cổng ứng dụng 3000..3001 & 4000..4010 đã sạch (không có EADDRINUSE).');
  }
  cleanStalePgliteLocks();

  // --------------------------------------------------------------------------
  // BƯỚC 2: Khởi động Hạ tầng (Docker Compose hoặc Local Dev Harness) + Ollama AI
  // --------------------------------------------------------------------------
  logStep(2, `Khởi động cụm hạ tầng (${infraMode}) & Local Ollama AI Engine`);

  let localInfraHandle = null;

  if (infraMode === 'DOCKER_COMPOSE') {
    const composeBaseArgs = ['compose', '-f', COMPOSE_FILE];
    if (flags.ollamaDocker) {
      composeBaseArgs.push('--profile', 'ollama-docker');
    }
    if (flags.reset) {
      logWarn('Cờ --reset: đang xóa sạch volume Docker cũ (docker compose down -v) — không nạp dữ liệu mẫu...');
      await runForeground('docker', [...composeBaseArgs, 'down', '-v'], { env: envVars });
    }
    const upRes = await runForeground('docker', [...composeBaseArgs, 'up', '-d'], { env: envVars });
    if (!upRes.ok) {
      logErr('docker compose up -d thất bại.');
      process.exit(1);
    }
    await waitForDockerHealthy(90_000, flags.ollamaDocker);
    logOk(
      flags.ollamaDocker
        ? 'Toàn bộ 7 container nền + atelier-ollama đã healthy và atelier-minio-mc hoàn tất (exit 0).'
        : 'Toàn bộ 7 container nền đã healthy và atelier-minio-mc hoàn tất (exit 0).',
    );
  } else {
    if (flags.reset) {
      logWarn('Cờ --reset: đang xóa sạch dữ liệu cục bộ (.local-pgdata & object trong .local-minio) — không nạp dữ liệu mẫu...');
      const localPgDir = path.join(ROOT_DIR, '.local-pgdata');
      const localMinioDir = path.join(ROOT_DIR, '.local-minio');
      if (fs.existsSync(localPgDir)) fs.rmSync(localPgDir, { recursive: true, force: true });
      if (fs.existsSync(localMinioDir)) fs.rmSync(localMinioDir, { recursive: true, force: true });
      for (const bucket of [
        envVars.MINIO_BUCKET_PUBLIC || 'atelier-public',
        envVars.MINIO_BUCKET_GARMENTS || 'atelier-garments',
        envVars.MINIO_BUCKET_PRIVATE_TRYON || 'atelier-private-tryon',
        envVars.MINIO_BUCKET_DOCUMENTS || 'atelier-documents',
      ]) {
        fs.mkdirSync(path.join(localMinioDir, bucket), { recursive: true });
      }
    }
    const { startLocalInfraIfNeeded } = await import('./local-infra-dev.mjs');
    localInfraHandle = await startLocalInfraIfNeeded(envVars);
    logOk('Local Dev Harness đã sẵn sàng: Redis :6379 | Meilisearch :7700 | MinIO :9000 | Mailpit :1025/:8025 | RabbitMQ DLQ :15672.');
  }

  // Ensure Local Ollama Engine & RAM-aware model auto-selection / auto-pull
  // In --tryon-dev mode, skip spawning/pulling Ollama to preserve 16 GB laptop RAM for Storefront + AI Try-On!
  let ollamaInfo;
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
      `Chế độ --tryon-dev (tiết kiệm RAM 16 GB): bỏ qua tự khởi chạy Ollama/Admin/Partner/MCP (RAM khả dụng ${ollamaInfo.freeRamGb}/${ollamaInfo.totalRamGb} GB).`,
    );
  } else {
    ollamaInfo = await ensureOllamaReady(envVars, flags, infraMode);
  }

  const spawnedChildren = [];
  const earlyFailures = [];
  let shuttingDown = false;

  async function cleanupAll(reason, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${ANSI.yellow}[CLEANUP] (${reason}) Đang tắt gọn toàn bộ tiến trình con...${ANSI.reset}`);
    for (const child of spawnedChildren) {
      killPidTree(child.pid);
    }
    // ONLY stop `ollama serve` if scripts/run.mjs itself spawned it (preserve user's pre-existing system Ollama daemon!)
    if (ollamaInfo?.spawnedChild?.pid) {
      killPidTree(ollamaInfo.spawnedChild.pid);
    }
    if (localInfraHandle) {
      await localInfraHandle.stop();
    }
    // Verify no lingering IPv4 or IPv6 app ports remain
    let totalCleaned = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await new Promise((r) => setTimeout(r, 350));
      const lingering = freePorts(MANAGED_APP_PORTS);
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

    const hasLiveVideoSdks =
      fs.existsSync(path.join(ROOT_DIR, 'apps', 'bff', 'node_modules', '@decartai', 'sdk')) &&
      fs.existsSync(path.join(ROOT_DIR, 'apps', 'storefront', 'node_modules', '@decartai', 'sdk')) &&
      fs.existsSync(path.join(ROOT_DIR, 'apps', 'storefront', 'node_modules', '@fal-ai', 'client'));
    if (!fs.existsSync(path.join(ROOT_DIR, 'node_modules')) || !hasLiveVideoSdks) {
      logInfo('Phát hiện thiếu gói phụ thuộc (node_modules / @decartai/sdk / @fal-ai/client) -> đang chạy `pnpm install`...');
      const inst = await runForeground('pnpm', ['install'], { env: envVars });
      if (!inst.ok) throw new Error('pnpm install thất bại');
    } else {
      logOk('Thư mục node_modules, @decartai/sdk & @fal-ai/client đã sẵn sàng.');
    }

    const pyDir = path.join(ROOT_DIR, 'services', 'ai-tryon');
    const pyVenv = path.join(pyDir, '.venv');
    if (fs.existsSync(path.join(pyDir, 'pyproject.toml')) && !fs.existsSync(pyVenv)) {
      if (!uvInfo) {
        throw new Error('Không tìm thấy `uv` để khởi tạo services/ai-tryon/.venv. Cài `pip install uv`.');
      }
      logInfo('Chưa có services/ai-tryon/.venv -> đang chạy `uv sync`...');
      const syncRes = await runForeground(uvInfo.bin, ['sync'], { cwd: pyDir, env: envVars });
      if (!syncRes.ok) throw new Error('uv sync tại services/ai-tryon thất bại');
      logOk('Đã khởi tạo môi trường Python 3.12 (uv sync).');
    } else {
      logOk('Môi trường Python services/ai-tryon/.venv đã sẵn sàng.');
    }

    // Next.js 15 `next build` requires NODE_ENV=production (passing NODE_ENV=development breaks /_error /404 prerendering!)
    const buildEnv = { ...envVars, NODE_ENV: 'production' };
    if (areSharedPackagesStale()) {
      logInfo('Đang build cụm shared packages (`pnpm --filter "./packages/*" build`)...');
      const pkgBuild = await runForeground('pnpm', ['--filter', './packages/*', 'build'], { env: buildEnv });
      if (!pkgBuild.ok) throw new Error('Build cụm packages/* thất bại');
      logOk('Đã build xanh @atelier/{contracts,observability,ai-harness,ui-tokens,motion-kit,db-client}.');
    } else {
      logOk('Cụm shared packages/* đã là bản build mới nhất.');
    }

    // Default `./run` enables Fast Refresh (`next dev`) for both UI portals (:3000 & :3001)
    // while keeping 12 backend services on lightweight compiled `dist` (16 GB RAM safe).
    const portalHotReload =
      flags.devMode || (!flags.prodMode && !flags.smokeTest && !flags.verify);
    const allSelectedSpecs = buildProcessSpecs(
      flags.devMode,
      flags.tryonDev,
      envVars,
      portalHotReload,
    );
    const missingOptionalSpecs = allSelectedSpecs.filter((s) => s.optionalMissing);
    for (const ms of missingOptionalSpecs) {
      logWarn(
        `Chưa tìm thấy môi trường GPU Worker cục bộ tại ${ms.missingVenvDir} — bỏ qua tự khởi chạy ${ms.tag} (hệ thống vẫn chạy bình thường, không crash). Cài đặt 100% trên ổ D: bằng lệnh: powershell -ExecutionPolicy Bypass -File scripts/setup-local-vton-worker.ps1 -Install`,
      );
    }
    const specs = allSelectedSpecs.filter((s) => !s.optionalMissing);
    if (specs.some((s) => s.port === 4019)) {
      logOk('Self-Hosted VTON GPU Worker (:4019 · RTX 3050 Ti 4 GB Offline trên ổ D:) đã được gộp tự chạy trong `./run`.');
    }
    logInfo(`Live Video VTON: ${formatVtonLiveVideoLine(envVars)}`);

    if (!flags.devMode) {
      const sharedPkgNewestMtime = getSharedPackagesNewestMtimeMs();
      const staleSpecs = specs
        .map((s) => ({ spec: s, check: isSpecBuildMissingOrStale(s, sharedPkgNewestMtime) }))
        .filter((entry) => entry.check.needsBuild);

      if (staleSpecs.length > 0) {
        const filterPkgs = [...new Set(staleSpecs.map((e) => e.spec.filterPkg).filter(Boolean))];
        const filterArgs = filterPkgs.flatMap((pkg) => ['--filter', pkg]);
        logInfo(
          `Phát hiện ${staleSpecs.length} dịch vụ/cổng chưa build hoặc có mã nguồn mới hơn bản build cũ -> tự động build lại (${filterPkgs.join(', ')})...`,
        );
        const partialBuild = await runForeground('pnpm', [...filterArgs, 'build'], { env: buildEnv });
        if (!partialBuild.ok) throw new Error(`Build lại cụm dịch vụ thất bại (${filterPkgs.join(', ')})`);
        logOk(`Đã build mới nhất cho ${filterPkgs.length} workspace (${filterPkgs.join(', ')}).`);
      } else {
        logOk(
          flags.tryonDev
            ? `Bản build mới nhất cho ${specs.length} dịch vụ cốt lõi --tryon-dev đã sẵn sàng.`
            : `Bản build mới nhất cho toàn bộ ${specs.length} dịch vụ & 3 cổng Next.js đã sẵn sàng.`,
        );
      }
    }

    // ------------------------------------------------------------------------
    // BƯỚC 4: Chạy Database Migrations (Python Alembic + 10 DB · Chế độ Dữ liệu thật)
    // ------------------------------------------------------------------------
    logStep(4, 'Chạy Database Migrations (Alembic + 10 DB cô lập · 100% Dữ liệu thật)');

    const pyBin = resolvePythonBin();
    const alembicCmd = uvInfo ? uvInfo.bin : pyBin;
    const alembicPrefix = uvInfo ? ['run', 'alembic'] : ['-m', 'alembic'];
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
      `Khởi chạy ${backendSpecs.length} dịch vụ nền (${backendPortsLabel}) trước khi mở ${portalSpecs.length} Portal (${portalPortsLabel}) · chế độ ${flags.tryonDev ? 'TRYON-DEV' : flags.devMode ? 'FULL-DEV' : portalHotReload ? 'HYBRID (Backend dist + UI Hot-Reload)' : 'PROD-START'}`,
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
    printDashboard(infraMode, allResults, ollamaInfo, flags.tryonDev, envVars);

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
