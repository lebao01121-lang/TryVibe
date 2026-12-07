#!/usr/bin/env node
/**
 * TryVibe Fashion Atelier — 100% Self-Hosted VTON Automated Verification Suite (5 Gates)
 *
 * Wired to `pnpm verify:vton-selfhosted` in root `package.json`.
 *
 * SAFETY & DISK HYGIENE:
 *   - NEVER modifies or resets PostgreSQL (`.local-pgdata`), MinIO (`.local-minio`), or Redis.
 *   - Forces ALL temp/pytest/cache/report outputs onto `D:\github\TryVibe\.project-data\verify-selfhosted\`.
 *   - ZERO bytes written to `C:`.
 *
 * 5 Automated Verification Gates:
 *   Gate 1 — Config, Roadmap & Zero 3rd-Party Default (`lotrinh.md`, `.env`, `.env.example`, `package.json`, `setup-local-vton-worker.ps1`)
 *   Gate 2 — Training Suite (`ml/vton-train/`) Syntax, Notebook JSON, Zero-PII Negative Tests & 4/4 `--dry-run`
 *   Gate 3 — Local 4GB GPU Worker (`services/ai-tryon-worker/`) `py_compile`, Contract Pytest, 4GB Optimizations & Zero External URLs
 *   Gate 4 — `services/ai-tryon` 5 Zero-Trust Shields + Full Pytest & Zero-Torch Web Venv Isolation
 *   Gate 5 — TypeScript Typecheck (4 Workspaces, 0 Errors) & Hardware / C: Drive / Data Hygiene
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

const PROJECT_DATA_DIR = path.join(ROOT_DIR, '.project-data');
const VERIFY_DIR = path.join(PROJECT_DATA_DIR, 'verify-selfhosted');
const VERIFY_TMP_DIR = path.join(VERIFY_DIR, 'tmp');
const VERIFY_PYTEST_TMP_DIR = path.join(VERIFY_DIR, 'pytest-tmp');
const VERIFY_REPORT_PATH = path.join(VERIFY_DIR, 'verify-report.json');

const TRYON_SERVICE_DIR = path.join(ROOT_DIR, 'services', 'ai-tryon');
const WORKER_SERVICE_DIR = path.join(ROOT_DIR, 'services', 'ai-tryon-worker');
const TRAIN_DIR = path.join(ROOT_DIR, 'ml', 'vton-train');

const PYTHON_EXE = IS_WIN
  ? path.join(TRYON_SERVICE_DIR, '.venv', 'Scripts', 'python.exe')
  : path.join(TRYON_SERVICE_DIR, '.venv', 'bin', 'python');

const ORIGINAL_C_TEMP_DIR =
  IS_WIN && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp')
    : os.tmpdir();

// Ensure D:-drive verification directories exist BEFORE spawning any subprocess
for (const dir of [
  PROJECT_DATA_DIR,
  VERIFY_DIR,
  VERIFY_TMP_DIR,
  VERIFY_PYTEST_TMP_DIR,
  path.join(PROJECT_DATA_DIR, 'tmp'),
  path.join(PROJECT_DATA_DIR, 'uv-cache'),
  path.join(PROJECT_DATA_DIR, 'pip-cache'),
  path.join(PROJECT_DATA_DIR, 'hf-home'),
  path.join(PROJECT_DATA_DIR, 'ai-models', 'torch'),
]) {
  fs.mkdirSync(dir, { recursive: true });
}

// Enforce D:-drive TEMP/TMP on the current process as well
process.env.TEMP = VERIFY_TMP_DIR;
process.env.TMP = VERIFY_TMP_DIR;
process.env.TMPDIR = VERIFY_TMP_DIR;

/**
 * Build child-process environment strictly isolated to D:\github\TryVibe\.project-data\
 */
function buildIsolatedEnv(extra = {}) {
  return {
    ...process.env,
    TEMP: VERIFY_TMP_DIR,
    TMP: VERIFY_TMP_DIR,
    TMPDIR: VERIFY_TMP_DIR,
    TRYON_TMP_DIR: VERIFY_TMP_DIR,
    UV_CACHE_DIR: path.join(PROJECT_DATA_DIR, 'uv-cache'),
    PIP_CACHE_DIR: path.join(PROJECT_DATA_DIR, 'pip-cache'),
    HF_HOME: path.join(PROJECT_DATA_DIR, 'hf-home'),
    HUGGINGFACE_HUB_CACHE: path.join(PROJECT_DATA_DIR, 'hf-home', 'hub'),
    TORCH_HOME: path.join(PROJECT_DATA_DIR, 'ai-models', 'torch'),
    XDG_CACHE_HOME: path.join(PROJECT_DATA_DIR, 'ai-models', 'cache'),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    ...extra,
  };
}

/** @type {Array<{ id: string, title: string, status: 'PASS'|'FAIL', durationMs: number, checks: Array<{ ok: boolean, message: string }>, error?: string }>} */
const gateResults = [];

function parseDotEnv(filePath) {
  const map = {};
  if (!fs.existsSync(filePath)) return map;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    map[key] = val;
  }
  return map;
}

function collectPyFiles(rootDir) {
  const results = [];
  if (!fs.existsSync(rootDir)) return results;
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (
        entry.name === '__pycache__' ||
        entry.name === '.venv' ||
        entry.name === '.pytest_cache' ||
        entry.name === 'node_modules'
      ) {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.py')) {
        results.push(fullPath);
      }
    }
  }
  walk(rootDir);
  results.sort();
  return results;
}

function runCommand(cmd, args, options = {}) {
  const { cwd = ROOT_DIR, env = buildIsolatedEnv(), timeoutMs = 300_000 } = options;
  return new Promise((resolve) => {
    const isPnpm = cmd === 'pnpm';
    const execCmd = IS_WIN && isPnpm ? 'cmd.exe' : cmd;
    const execArgs = IS_WIN && isPnpm ? ['/d', '/c', 'pnpm', ...args] : args;

    const started = Date.now();
    const child = spawn(execCmd, execArgs, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        code: -1,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        durationMs: Date.now() - started,
        timedOut,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code: code ?? -1,
        stdout,
        stderr,
        durationMs: Date.now() - started,
        timedOut,
      });
    });
  });
}

function snapshotCTempArtifacts() {
  const snapshot = new Map();
  if (!IS_WIN || !ORIGINAL_C_TEMP_DIR || !ORIGINAL_C_TEMP_DIR.toUpperCase().startsWith('C:')) {
    return snapshot;
  }
  if (!fs.existsSync(ORIGINAL_C_TEMP_DIR)) return snapshot;
  const pattern = /(tryvibe|tryon|vton|catvton|pytest-of-|gradio)/i;
  try {
    for (const entry of fs.readdirSync(ORIGINAL_C_TEMP_DIR)) {
      if (!pattern.test(entry)) continue;
      const fullPath = path.join(ORIGINAL_C_TEMP_DIR, entry);
      try {
        const st = fs.statSync(fullPath);
        snapshot.set(entry, { size: st.size, mtimeMs: Math.floor(st.mtimeMs) });
      } catch {
        // ignore transient OS-locked files
      }
    }
  } catch {
    // ignore read errors on system temp
  }
  return snapshot;
}

function snapshotDataDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return { exists: false, entries: [], count: 0 };
  }
  const entries = fs.readdirSync(dirPath).sort();
  return { exists: true, entries, count: entries.length };
}

function tailLines(text, maxLines = 12) {
  const lines = String(text || '')
    .trim()
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  return lines.slice(-maxLines).join('\n');
}

async function runGate(id, title, fn) {
  const started = Date.now();
  /** @type {Array<{ ok: boolean, message: string }>} */
  const checks = [];
  const check = (condition, okMsg, failMsg) => {
    if (condition) {
      checks.push({ ok: true, message: okMsg });
    } else {
      checks.push({ ok: false, message: failMsg || `FAILED: ${okMsg}` });
    }
  };

  let fatalError = null;
  try {
    await fn({ check });
  } catch (err) {
    fatalError = err instanceof Error ? err.message : String(err);
    checks.push({ ok: false, message: `Unhandled exception: ${fatalError}` });
  }

  const failedChecks = checks.filter((c) => !c.ok);
  const status = failedChecks.length === 0 ? 'PASS' : 'FAIL';
  const durationMs = Date.now() - started;

  gateResults.push({
    id,
    title,
    status,
    durationMs,
    checks,
    ...(fatalError ? { error: fatalError } : {}),
  });

  const badge = status === 'PASS' ? '[PASS]' : '[FAIL]';
  console.log(`\n${badge} ${id} — ${title} (${(durationMs / 1000).toFixed(2)}s)`);
  for (const c of checks) {
    const icon = c.ok ? '  [ok]  ' : '  [ERR] ';
    console.log(`${icon}${c.message}`);
  }
}

// =============================================================================
// GATE 1 — Config, Roadmap & Zero 3rd-Party Default
// =============================================================================
async function gate1ConfigRoadmap({ check }) {
  // 1.1 lotrinh.md
  const roadmapPath = path.join(ROOT_DIR, 'lotrinh.md');
  check(fs.existsSync(roadmapPath), 'lotrinh.md exists', 'Missing lotrinh.md');
  if (fs.existsSync(roadmapPath)) {
    const md = fs.readFileSync(roadmapPath, 'utf8');
    const requiredSnippets = [
      ['RTX 3050 Ti', /RTX\s*3050\s*Ti/i],
      ['4 GB VRAM', /4\s*GB/i],
      ['Colab/Kaggle T4 LoRA', /Colab.*T4/i],
      ['CatVTON', /CatVTON/i],
      ['SegFormer', /SegFormer/i],
      ['ml/vton-train/', /ml\/vton-train\//i],
      ['services/ai-tryon-worker', /services\/ai-tryon-worker/i],
      ['5-stage structure (Giai đoạn 0 -> 4)', /Giai đoạn 0[\s\S]*Giai đoạn 1[\s\S]*Giai đoạn 2[\s\S]*Giai đoạn 3[\s\S]*Giai đoạn 4/i],
      ['TRYON_ENGINE_STRATEGY=self_hosted', /TRYON_ENGINE_STRATEGY=self_hosted/],
      ['TRYON_ALLOW_ZEROGPU_FALLBACK=false', /TRYON_ALLOW_ZEROGPU_FALLBACK=false/],
      ['Zero-PII rule (atelier-private-tryon & temp_user_images)', /atelier-private-tryon[\s\S]*temp_user_images/i],
    ];
    for (const [label, regex] of requiredSnippets) {
      check(
        regex.test(md),
        `lotrinh.md documents ${label}`,
        `lotrinh.md is missing required documentation for: ${label}`,
      );
    }
  }

  // 1.2 .env
  const envPath = path.join(ROOT_DIR, '.env');
  const envExamplePath = path.join(ROOT_DIR, '.env.example');
  check(fs.existsSync(envPath), '.env exists', 'Missing root .env');
  check(fs.existsSync(envExamplePath), '.env.example exists', 'Missing root .env.example');

  const envMap = parseDotEnv(envPath);
  const exampleMap = parseDotEnv(envExamplePath);

  check(
    envMap.TRYON_ENGINE_STRATEGY === 'self_hosted',
    '.env TRYON_ENGINE_STRATEGY=self_hosted (100% self-hosted default)',
    `.env TRYON_ENGINE_STRATEGY expected "self_hosted", got "${envMap.TRYON_ENGINE_STRATEGY ?? ''}"`,
  );
  check(
    String(envMap.TRYON_ALLOW_ZEROGPU_FALLBACK || '').toLowerCase() === 'false',
    '.env TRYON_ALLOW_ZEROGPU_FALLBACK=false (zero 3rd-party fallback)',
    `.env TRYON_ALLOW_ZEROGPU_FALLBACK expected "false", got "${envMap.TRYON_ALLOW_ZEROGPU_FALLBACK ?? ''}"`,
  );
  check(
    envMap.LOCAL_VTON_ENDPOINT === 'http://127.0.0.1:4019',
    '.env LOCAL_VTON_ENDPOINT=http://127.0.0.1:4019',
    `.env LOCAL_VTON_ENDPOINT expected "http://127.0.0.1:4019", got "${envMap.LOCAL_VTON_ENDPOINT ?? ''}"`,
  );
  check(
    /^D:[\\/]/i.test(envMap.LOCAL_VTON_MODELS_DIR || ''),
    `.env LOCAL_VTON_MODELS_DIR is on D: (${envMap.LOCAL_VTON_MODELS_DIR})`,
    `.env LOCAL_VTON_MODELS_DIR must be on D:, got "${envMap.LOCAL_VTON_MODELS_DIR ?? ''}"`,
  );
  check(
    /^D:[\\/]/i.test(envMap.LOCAL_VTON_LORA_PATH || '') &&
      /^D:[\\/]/i.test(envMap.LOCAL_VTON_SEGFORMER_ONNX || '') &&
      /^D:[\\/]/i.test(envMap.TRYON_TMP_DIR || ''),
    '.env LOCAL_VTON_LORA_PATH, LOCAL_VTON_SEGFORMER_ONNX & TRYON_TMP_DIR all reside on D:',
    '.env has non-D: path in LOCAL_VTON_LORA_PATH / LOCAL_VTON_SEGFORMER_ONNX / TRYON_TMP_DIR',
  );
  check(
    ['60', '300'].includes(String(envMap.LOCAL_VTON_IDLE_UNLOAD_SECONDS)) &&
      envMap.LOCAL_VTON_INFER_WIDTH === '512' &&
      envMap.LOCAL_VTON_INFER_HEIGHT === '680',
    `.env 4GB VRAM profile locked (${envMap.LOCAL_VTON_IDLE_UNLOAD_SECONDS}s idle unload, 512x680 infer)`,
    `.env 4GB VRAM profile mismatch: idle=${envMap.LOCAL_VTON_IDLE_UNLOAD_SECONDS}, size=${envMap.LOCAL_VTON_INFER_WIDTH}x${envMap.LOCAL_VTON_INFER_HEIGHT}`,
  );

  // 1.3 .env.example parity & ZERO secret leaks
  check(
    exampleMap.TRYON_ENGINE_STRATEGY === 'self_hosted' &&
      String(exampleMap.TRYON_ALLOW_ZEROGPU_FALLBACK || '').toLowerCase() === 'false' &&
      exampleMap.LOCAL_VTON_ENDPOINT === 'http://127.0.0.1:4019' &&
      /^D:[\\/]/i.test(exampleMap.LOCAL_VTON_MODELS_DIR || ''),
    '.env.example mirrors self-hosted VTON defaults on D:',
    '.env.example missing self-hosted VTON default keys',
  );

  const exampleRaw = fs.existsSync(envExamplePath) ? fs.readFileSync(envExamplePath, 'utf8') : '';
  const mustBeEmptySecretKeys = [
    'GOOGLE_OAUTH_CLIENT_ID',
    'GOOGLE_OAUTH_CLIENT_SECRET',
    'GITHUB_OAUTH_CLIENT_ID',
    'GITHUB_OAUTH_CLIENT_SECRET',
    'SEPAY_API_TOKEN',
    'SMTP_USER',
    'SMTP_PASS',
    'HF_TOKEN',
    'FASHN_API_KEY',
    'FAL_KEY',
    'DECART_API_KEY',
    'PAYOS_CLIENT_ID',
    'PAYOS_API_KEY',
    'PAYOS_CHECKSUM_KEY',
    'VNPAY_TMN_CODE',
    'VNPAY_HASH_SECRET',
    'MOMO_ACCESS_KEY',
    'MOMO_SECRET_KEY',
    'GHN_TOKEN',
    'GHTK_TOKEN',
    'AHAMOVE_TOKEN',
    'ZALO_OA_SECRET_KEY',
    'ZALO_ZNS_ACCESS_TOKEN',
  ];
  const nonEmptyExampleSecrets = mustBeEmptySecretKeys.filter(
    (k) => (exampleMap[k] || '').trim().length > 0,
  );
  check(
    nonEmptyExampleSecrets.length === 0,
    `.env.example keeps all ${mustBeEmptySecretKeys.length} sensitive secret keys empty`,
    `.env.example leaked values in keys: ${nonEmptyExampleSecrets.join(', ')}`,
  );

  const secretTokenRegexes = [
    ['Google OAuth Secret', /GOCSPX-[A-Za-z0-9_-]{12,}/],
    ['Google OAuth Client ID', /\d{10,}-[a-z0-9]{16,}\.apps\.googleusercontent\.com/i],
    ['GitHub PAT/OAuth', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/],
    ['GitHub Fine-Grained PAT', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
    ['HuggingFace Token', /\bhf_[A-Za-z0-9]{20,}\b/],
    ['OpenAI/API Key', /\bsk-[A-Za-z0-9]{20,}\b/],
    ['Google API Key', /\bAIza[0-9A-Za-z\-_]{30,}\b/],
    ['AWS Key', /\bAKIA[0-9A-Z]{16}\b/],
    ['Private Key PEM', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ];
  const leakedPatterns = secretTokenRegexes
    .filter(([, re]) => re.test(exampleRaw))
    .map(([name]) => name);
  check(
    leakedPatterns.length === 0,
    '.env.example passed regex secret scan (0 real credentials/tokens)',
    `.env.example matched secret patterns: ${leakedPatterns.join(', ')}`,
  );

  // Cross-check that no non-empty real credential/secret value from `.env` appears anywhere in `.env.example`
  // (Excludes `SMTP_USER`, which is a public admin email already documented in OAUTH_ADMIN_EXCEPTION_EMAILS,
  // while `SMTP_USER=` itself is strictly verified empty above.)
  const crossCheckSecretKeys = mustBeEmptySecretKeys.filter((k) => k !== 'SMTP_USER');
  const crossLeakedKeys = [];
  for (const key of crossCheckSecretKeys) {
    const realVal = (envMap[key] || '').trim();
    if (realVal.length >= 8 && exampleRaw.includes(realVal)) {
      crossLeakedKeys.push(key);
    }
  }
  check(
    crossLeakedKeys.length === 0,
    '.env.example contains 0 cross-leaked credential values from .env',
    `.env.example cross-leaked real .env secret value for key(s): ${crossLeakedKeys.join(', ')}`,
  );

  // 1.4 Root package.json scripts
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
  check(
    pkg.scripts?.['verify:vton-selfhosted'] === 'node scripts/verify-self-hosted-vton.mjs',
    'package.json wires "verify:vton-selfhosted" -> "node scripts/verify-self-hosted-vton.mjs"',
    `package.json "verify:vton-selfhosted" mismatch: ${pkg.scripts?.['verify:vton-selfhosted']}`,
  );
  check(
    typeof pkg.scripts?.['vton:worker'] === 'string' &&
      pkg.scripts['vton:worker'].includes('scripts/setup-local-vton-worker.ps1'),
    'package.json wires "vton:worker" -> scripts/setup-local-vton-worker.ps1',
    `package.json "vton:worker" missing or invalid: ${pkg.scripts?.['vton:worker']}`,
  );

  // 1.5 scripts/setup-local-vton-worker.ps1
  const ps1Path = path.join(ROOT_DIR, 'scripts', 'setup-local-vton-worker.ps1');
  check(
    fs.existsSync(ps1Path),
    'scripts/setup-local-vton-worker.ps1 exists',
    'Missing scripts/setup-local-vton-worker.ps1',
  );
  if (fs.existsSync(ps1Path)) {
    const ps1 = fs.readFileSync(ps1Path, 'utf8');
    const ps1Checks = [
      ['.project-data isolation', /\.project-data/i],
      ['vton-worker-venv on D:', /vton-worker-venv/i],
      ['UV_CACHE_DIR & PIP_CACHE_DIR', /UV_CACHE_DIR[\s\S]*PIP_CACHE_DIR/],
      ['HF_HOME & TORCH_HOME', /HF_HOME[\s\S]*TORCH_HOME/],
      ['TEMP & TMP override', /\$env:TEMP[\s\S]*\$env:TMP/],
      ['HF_HUB_OFFLINE=1 on -Run', /HF_HUB_OFFLINE\s*=\s*"1"/],
    ];
    for (const [label, re] of ps1Checks) {
      check(
        re.test(ps1),
        `setup-local-vton-worker.ps1 enforces ${label}`,
        `setup-local-vton-worker.ps1 missing: ${label}`,
      );
    }
    check(
      !/["']C:\\/i.test(ps1),
      'setup-local-vton-worker.ps1 contains 0 hardcoded C:\\ storage paths',
      'setup-local-vton-worker.ps1 contains a hardcoded C:\\ path',
    );

    if (IS_WIN) {
      const astCmd = await runCommand('powershell', [
        '-NoProfile',
        '-Command',
        `$tokens=$null; $errs=$null; [System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}', [ref]$tokens, [ref]$errs) | Out-Null; if ($errs.Count -gt 0) { $errs | ForEach-Object { Write-Error $_.Message }; exit 1 } else { Write-Output 'AST_OK' }`,
      ]);
      check(
        astCmd.code === 0 && astCmd.stdout.includes('AST_OK'),
        'setup-local-vton-worker.ps1 passed PowerShell AST parse (0 syntax errors)',
        `setup-local-vton-worker.ps1 syntax error: ${tailLines(astCmd.stderr || astCmd.stdout, 5)}`,
      );
    }
  }
}

// =============================================================================
// GATE 2 — Training Suite (`ml/vton-train/`) Syntax, Zero-PII & 4/4 Dry-Runs
// =============================================================================
async function gate2TrainingSuite({ check }) {
  check(fs.existsSync(PYTHON_EXE), `Python interpreter found: ${PYTHON_EXE}`, `Missing venv Python: ${PYTHON_EXE}`);

  // 2.1 py_compile all .py files in ml/vton-train/
  const trainPyFiles = collectPyFiles(TRAIN_DIR);
  const expectedTrainFiles = [
    'zero_pii_guard.py',
    'prepare_tryvibe_vton_dataset.py',
    'train_segformer_local_4gb.py',
    'train_catvton_lora.py',
    'evaluate_vton_metrics.py',
  ];
  const foundBasenames = new Set(trainPyFiles.map((f) => path.basename(f)));
  const missingTrainFiles = expectedTrainFiles.filter((f) => !foundBasenames.has(f));
  check(
    missingTrainFiles.length === 0,
    `All ${expectedTrainFiles.length} core Python scripts present in ml/vton-train/ (${trainPyFiles.length} total .py files)`,
    `Missing scripts in ml/vton-train/: ${missingTrainFiles.join(', ')}`,
  );

  const compileRes = await runCommand(PYTHON_EXE, ['-m', 'py_compile', ...trainPyFiles]);
  check(
    compileRes.code === 0,
    `py_compile passed on all ${trainPyFiles.length} ml/vton-train/*.py files`,
    `py_compile failed in ml/vton-train/: ${tailLines(compileRes.stderr || compileRes.stdout, 8)}`,
  );

  // 2.2 Validate Colab T4 notebook JSON (nbformat 4)
  const nbPath = path.join(TRAIN_DIR, 'notebooks', 'TryVibe_VTON_Train_Colab_T4.ipynb');
  check(fs.existsSync(nbPath), 'Colab T4 notebook exists', `Missing notebook: ${nbPath}`);
  if (fs.existsSync(nbPath)) {
    const nb = JSON.parse(fs.readFileSync(nbPath, 'utf8'));
    const cells = Array.isArray(nb.cells) ? nb.cells : [];
    const codeCells = cells.filter((c) => c.cell_type === 'code');
    const fullSource = cells
      .map((c) => (Array.isArray(c.source) ? c.source.join('') : String(c.source || '')))
      .join('\n');
    check(
      nb.nbformat === 4 && cells.length >= 4 && codeCells.length >= 3,
      `TryVibe_VTON_Train_Colab_T4.ipynb valid JSON (nbformat=${nb.nbformat}, ${cells.length} cells, ${codeCells.length} code cells)`,
      `Invalid notebook structure: nbformat=${nb.nbformat}, cells=${cells.length}`,
    );
    check(
      fullSource.includes('train_catvton_lora.py') &&
        fullSource.includes('tryvibe_catvton_lora.safetensors') &&
        fullSource.includes('zero_pii_guard.py'),
      'Colab T4 notebook wires zero_pii_guard.py, train_catvton_lora.py & tryvibe_catvton_lora.safetensors',
      'Colab T4 notebook missing expected training/Zero-PII references',
    );
  }

  // 2.3 Verify Zero-PII Gate actively blocks/forbids `atelier-private-tryon` and `temp_user_images`
  const piiGuardPath = path.join(TRAIN_DIR, 'zero_pii_guard.py');
  const piiSelfTest = await runCommand(PYTHON_EXE, [piiGuardPath, '--self-test']);
  check(
    piiSelfTest.code === 0,
    'zero_pii_guard.py --self-test passed (exit 0)',
    `zero_pii_guard.py --self-test failed (exit ${piiSelfTest.code}): ${tailLines(piiSelfTest.stderr || piiSelfTest.stdout, 6)}`,
  );

  const blockPrivateBucket = await runCommand(PYTHON_EXE, [
    piiGuardPath,
    '--check-path',
    's3://atelier-private-tryon/customer_001/portrait.webp',
  ]);
  check(
    blockPrivateBucket.code !== 0,
    `Zero-PII Gate actively BLOCKED "atelier-private-tryon" (exit ${blockPrivateBucket.code})`,
    'Zero-PII Gate FAILED to block "atelier-private-tryon"!',
  );

  const blockTempUserImages = await runCommand(PYTHON_EXE, [
    piiGuardPath,
    '--check-path',
    'D:/github/TryVibe/temp_user_images/upload_01.jpg',
  ]);
  check(
    blockTempUserImages.code !== 0,
    `Zero-PII Gate actively BLOCKED "temp_user_images" (exit ${blockTempUserImages.code})`,
    'Zero-PII Gate FAILED to block "temp_user_images"!',
  );

  // Also test that prepare_tryvibe_vton_dataset.py itself aborts non-zero on forbidden bucket input
  const blockDatasetBuilder = await runCommand(PYTHON_EXE, [
    path.join(TRAIN_DIR, 'prepare_tryvibe_vton_dataset.py'),
    '--dry-run',
    '--viton-hd-dir',
    'D:/github/TryVibe/atelier-private-tryon',
  ]);
  check(
    blockDatasetBuilder.code !== 0,
    `prepare_tryvibe_vton_dataset.py actively ABORTED on forbidden "atelier-private-tryon" input (exit ${blockDatasetBuilder.code})`,
    'prepare_tryvibe_vton_dataset.py FAILED to abort on forbidden "atelier-private-tryon" input!',
  );

  // 2.4 Run all 4 `--dry-run` commands -> ALL 4 exit code 0!
  const dryRunScripts = [
    'prepare_tryvibe_vton_dataset.py',
    'train_segformer_local_4gb.py',
    'train_catvton_lora.py',
    'evaluate_vton_metrics.py',
  ];
  for (const scriptName of dryRunScripts) {
    const scriptPath = path.join(TRAIN_DIR, scriptName);
    const res = await runCommand(PYTHON_EXE, [scriptPath, '--dry-run']);
    check(
      res.code === 0,
      `${scriptName} --dry-run PASSED (exit 0, ${(res.durationMs / 1000).toFixed(2)}s)`,
      `${scriptName} --dry-run FAILED (exit ${res.code}): ${tailLines(res.stderr || res.stdout, 8)}`,
    );
  }
}

// =============================================================================
// GATE 3 — Local 4GB GPU Worker (`services/ai-tryon-worker/`) Contract & 4GB Optimizations
// =============================================================================
async function gate3LocalWorker({ check }) {
  // 3.1 py_compile all .py files in services/ai-tryon-worker/
  const workerPyFiles = collectPyFiles(WORKER_SERVICE_DIR);
  check(
    workerPyFiles.length >= 5,
    `Discovered ${workerPyFiles.length} Python files in services/ai-tryon-worker/`,
    `Expected >= 5 Python files in services/ai-tryon-worker/, found ${workerPyFiles.length}`,
  );

  const compileRes = await runCommand(PYTHON_EXE, ['-m', 'py_compile', ...workerPyFiles]);
  check(
    compileRes.code === 0,
    `py_compile passed on all ${workerPyFiles.length} services/ai-tryon-worker/*.py files`,
    `py_compile failed in services/ai-tryon-worker/: ${tailLines(compileRes.stderr || compileRes.stdout, 8)}`,
  );

  // 3.2 Run pytest on services/ai-tryon-worker/tests/test_worker_contract.py
  const workerContractTest = path.join(WORKER_SERVICE_DIR, 'tests', 'test_worker_contract.py');
  const workerBasetemp = path.join(VERIFY_PYTEST_TMP_DIR, 'worker-contract');
  fs.rmSync(workerBasetemp, { recursive: true, force: true });

  const pytestRes = await runCommand(
    PYTHON_EXE,
    ['-m', 'pytest', workerContractTest, '-v', `--basetemp=${workerBasetemp}`],
    { cwd: ROOT_DIR },
  );
  const summaryLine =
    (pytestRes.stdout || '')
      .split(/\r?\n/)
      .reverse()
      .find((l) => /passed|failed|error/i.test(l)) || '';
  check(
    pytestRes.code === 0 && /\b\d+\s+passed\b/i.test(pytestRes.stdout),
    `pytest test_worker_contract.py 100% PASS (${summaryLine.trim()})`,
    `pytest test_worker_contract.py FAILED (exit ${pytestRes.code}): ${tailLines(pytestRes.stdout + '\n' + pytestRes.stderr, 12)}`,
  );

  // 3.3 Audit catvton_engine.py for mandatory 4GB VRAM optimizations & 60s idle auto-unload
  const enginePath = path.join(WORKER_SERVICE_DIR, 'app', 'catvton_engine.py');
  check(fs.existsSync(enginePath), 'catvton_engine.py exists', `Missing ${enginePath}`);
  if (fs.existsSync(enginePath)) {
    const src = fs.readFileSync(enginePath, 'utf8');
    const optimizations = [
      ['torch.float16', /torch\.float16/],
      ['cpu_offload (model & sequential)', /enable_model_cpu_offload[\s\S]*enable_sequential_cpu_offload|enable_sequential_cpu_offload[\s\S]*enable_model_cpu_offload/],
      ['vae_tiling', /enable_vae_tiling\s*\(/],
      ['vae_slicing', /enable_vae_slicing\s*\(/],
      ['attention_slicing', /enable_attention_slicing\s*\(/],
      ['torch.inference_mode()', /torch\.inference_mode\s*\(/],
      ['local_files_only=True', /local_files_only\s*=\s*True/],
      ['60s idle VRAM auto-unload watchdog (gc.collect + empty_cache)', /local_vton_idle_unload_seconds[\s\S]*maybe_unload_if_idle[\s\S]*_watchdog_loop|maybe_unload_if_idle[\s\S]*local_vton_idle_unload_seconds/],
      ['VRAM release calls gc.collect() + torch.cuda.empty_cache()', /gc\.collect\s*\([\s\S]*torch\.cuda\.empty_cache\s*\(/],
      ['Honest 503 LOCAL_VTON_WEIGHTS_NOT_INSTALLED (zero fake overlay)', /LOCAL_VTON_WEIGHTS_NOT_INSTALLED/],
    ];
    for (const [label, re] of optimizations) {
      check(
        re.test(src),
        `catvton_engine.py implements ${label}`,
        `catvton_engine.py MISSING required 4GB optimization: ${label}`,
      );
    }
  }

  // 3.4 Audit ZERO 3rd-party external inference URLs across all worker app/*.py files
  const workerAppFiles = collectPyFiles(path.join(WORKER_SERVICE_DIR, 'app'));
  const externalUrlHits = [];
  const forbiddenDomains = [
    'huggingface.co',
    'hf.space',
    'gradio.live',
    'fashn.ai',
    'fal.run',
    'fal.ai',
    'replicate.com',
    'decart.ai',
    'openai.com',
  ];
  const urlRegex = /https?:\/\/[^\s"'`<>)]+/gi;

  for (const file of workerAppFiles) {
    const content = fs.readFileSync(file, 'utf8');
    const rel = path.relative(ROOT_DIR, file);
    const urls = content.match(urlRegex) || [];
    for (const u of urls) {
      if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(u)) {
        externalUrlHits.push(`${rel}: ${u}`);
      }
    }
    for (const dom of forbiddenDomains) {
      if (content.toLowerCase().includes(dom)) {
        externalUrlHits.push(`${rel}: forbidden domain "${dom}"`);
      }
    }
  }
  check(
    externalUrlHits.length === 0,
    `External URL audit across ${workerAppFiles.length} worker app/*.py files: ZERO 3rd-party inference URLs`,
    `Found external/3rd-party URLs in ai-tryon-worker: ${externalUrlHits.join('; ')}`,
  );
}

// =============================================================================
// GATE 4 — `services/ai-tryon` 5 Zero-Trust Shields & Self-Hosted Isolation
// =============================================================================
async function gate4AiTryonShields({ check }) {
  const shieldTestPath = path.join(TRYON_SERVICE_DIR, 'tests', 'test_vton_security_shield.py');
  check(
    fs.existsSync(shieldTestPath),
    'services/ai-tryon/tests/test_vton_security_shield.py exists',
    'Missing services/ai-tryon/tests/test_vton_security_shield.py',
  );

  // 4.1 Run full pytest suite in services/ai-tryon
  const aiTryonBasetemp = path.join(VERIFY_PYTEST_TMP_DIR, 'ai-tryon');
  fs.rmSync(aiTryonBasetemp, { recursive: true, force: true });

  const pytestRes = await runCommand(
    PYTHON_EXE,
    ['-m', 'pytest', '-o', 'addopts=--tb=short', '-v', `--basetemp=${aiTryonBasetemp}`],
    { cwd: TRYON_SERVICE_DIR },
  );
  const summaryLine =
    (pytestRes.stdout || '')
      .split(/\r?\n/)
      .reverse()
      .find((l) => /passed|failed|error/i.test(l)) || '';
  const shieldPassedCount = (
    (pytestRes.stdout || '').match(/test_vton_security_shield\.py::[^\r\n]+PASSED/g) || []
  ).length;

  check(
    pytestRes.code === 0 && /\b\d+\s+passed\b/i.test(pytestRes.stdout) && !/\bfailed\b/i.test(summaryLine),
    `services/ai-tryon full pytest 100% PASS (${summaryLine.trim()})`,
    `services/ai-tryon pytest FAILED (exit ${pytestRes.code}): ${tailLines(pytestRes.stdout + '\n' + pytestRes.stderr, 15)}`,
  );
  check(
    shieldPassedCount >= 10,
    `test_vton_security_shield.py executed & passed ${shieldPassedCount} security/isolation tests`,
    `Expected >= 10 passing tests in test_vton_security_shield.py, saw ${shieldPassedCount}`,
  );

  // 4.2 Confirm `torch` is NOT installed in services/ai-tryon/.venv (keeps laptop web backend < 160 MB RAM)
  const torchProbe = await runCommand(PYTHON_EXE, [
    '-c',
    "import importlib.util, json; print(json.dumps({'torch': importlib.util.find_spec('torch') is not None, 'torchvision': importlib.util.find_spec('torchvision') is not None, 'diffusers': importlib.util.find_spec('diffusers') is not None}))",
  ]);
  let probeObj = null;
  try {
    probeObj = JSON.parse((torchProbe.stdout || '').trim());
  } catch {
    probeObj = null;
  }
  check(
    torchProbe.code === 0 &&
      probeObj !== null &&
      probeObj.torch === false &&
      probeObj.torchvision === false &&
      probeObj.diffusers === false,
    'services/ai-tryon/.venv has ZERO heavy GPU packages (torch=false, torchvision=false, diffusers=false -> web backend < 160 MB RAM)',
    `Unexpected heavy GPU package in services/ai-tryon/.venv: ${torchProbe.stdout || torchProbe.stderr}`,
  );
}

// =============================================================================
// GATE 5 — TypeScript Typecheck (0 Errors) & Hardware / C: Drive Hygiene
// =============================================================================
async function gate5TypecheckAndHygiene({ check }, context) {
  // 5.1 Run 4 workspace TypeScript typechecks -> 0 errors
  const workspaces = [
    '@atelier/contracts',
    '@atelier/bff',
    '@atelier/storefront',
    '@atelier/admin-portal',
  ];
  for (const ws of workspaces) {
    const res = await runCommand('pnpm', ['--filter', ws, 'typecheck']);
    check(
      res.code === 0,
      `pnpm --filter ${ws} typecheck -> 0 errors (${(res.durationMs / 1000).toFixed(2)}s)`,
      `pnpm --filter ${ws} typecheck FAILED (exit ${res.code}): ${tailLines(res.stdout + '\n' + res.stderr, 12)}`,
    );
  }

  // 5.2 Confirm 0 temp bytes written to C: drive
  check(
    /^D:[\\/]/i.test(process.env.TEMP || '') && /^D:[\\/]/i.test(process.env.TMP || ''),
    `Verification TEMP/TMP strictly isolated on D: (${VERIFY_TMP_DIR})`,
    `TEMP/TMP not isolated on D:: TEMP=${process.env.TEMP}, TMP=${process.env.TMP}`,
  );

  const cTempAfter = snapshotCTempArtifacts();
  const newOrModifiedCEntries = [];
  for (const [name, meta] of cTempAfter.entries()) {
    const prev = context.cTempBefore.get(name);
    if (!prev || prev.mtimeMs !== meta.mtimeMs || prev.size !== meta.size) {
      newOrModifiedCEntries.push(`${name} (${meta.size} B)`);
    }
  }
  check(
    newOrModifiedCEntries.length === 0,
    'C: drive temp hygiene verified: 0 new/modified TryVibe/VTON/pytest temp bytes on C:',
    `Detected new/modified temp entries on C:: ${newOrModifiedCEntries.join(', ')}`,
  );

  // 5.3 Confirm .local-pgdata & .local-minio exist and are 100% untouched
  const pgAfter = snapshotDataDir(path.join(ROOT_DIR, '.local-pgdata'));
  const minioAfter = snapshotDataDir(path.join(ROOT_DIR, '.local-minio'));

  const pgUnchanged =
    context.pgBefore.exists &&
    pgAfter.exists &&
    pgAfter.count > 0 &&
    JSON.stringify(context.pgBefore.entries) === JSON.stringify(pgAfter.entries);
  const minioUnchanged =
    context.minioBefore.exists &&
    minioAfter.exists &&
    minioAfter.count > 0 &&
    JSON.stringify(context.minioBefore.entries) === JSON.stringify(minioAfter.entries);

  check(
    pgUnchanged,
    `.local-pgdata intact & untouched (${pgAfter.count} DB directories preserved)`,
    `.local-pgdata missing or altered! before=${context.pgBefore.count}, after=${pgAfter.count}`,
  );
  check(
    minioUnchanged,
    `.local-minio intact & untouched (${minioAfter.entries.join(', ')})`,
    `.local-minio missing or altered! before=${context.minioBefore.count}, after=${minioAfter.count}`,
  );

  // 5.4 Query & report current Laptop RAM, RTX 3050 Ti VRAM & D: free disk space
  const totalRamGb = os.totalmem() / 1024 ** 3;
  const freeRamGb = os.freemem() / 1024 ** 3;
  const usedRamGb = totalRamGb - freeRamGb;
  context.hardware.ram = {
    totalGb: Number(totalRamGb.toFixed(2)),
    usedGb: Number(usedRamGb.toFixed(2)),
    freeGb: Number(freeRamGb.toFixed(2)),
  };
  check(
    totalRamGb > 0,
    `Laptop RAM status: ${usedRamGb.toFixed(2)} GB used / ${totalRamGb.toFixed(2)} GB total (${freeRamGb.toFixed(2)} GB free)`,
    'Unable to read system RAM telemetry',
  );

  const gpuCmd = await runCommand('nvidia-smi', [
    '--query-gpu=name,driver_version,memory.total,memory.used,memory.free,temperature.gpu',
    '--format=csv,noheader',
  ]);
  if (gpuCmd.code === 0 && gpuCmd.stdout.trim()) {
    const gpuLine = gpuCmd.stdout.trim().split(/\r?\n/)[0].trim();
    context.hardware.gpu = gpuLine;
    check(true, `GPU / VRAM status: ${gpuLine}`, '');
  } else {
    context.hardware.gpu = 'unavailable';
    check(
      false,
      'GPU / VRAM status reported via nvidia-smi',
      `nvidia-smi failed (exit ${gpuCmd.code}): ${tailLines(gpuCmd.stderr || gpuCmd.stdout, 4)}`,
    );
  }

  if (IS_WIN) {
    const diskCmd = await runCommand('powershell', [
      '-NoProfile',
      '-Command',
      "$d = Get-PSDrive -Name D; $c = Get-PSDrive -Name C; Write-Output ([string]::Format('D_FREE_GB={0:N2};C_FREE_GB={1:N2}', $d.Free/1GB, $c.Free/1GB))",
    ]);
    if (diskCmd.code === 0 && diskCmd.stdout.trim()) {
      const diskInfo = diskCmd.stdout.trim();
      context.hardware.disk = diskInfo;
      check(true, `Disk free space: ${diskInfo}`, '');
    }
  }
}

async function main() {
  const suiteStarted = Date.now();
  console.log('==============================================================================');
  console.log(' TryVibe Fashion Atelier — 100% Self-Hosted VTON Verification Suite (5 Gates)');
  console.log('==============================================================================');
  console.log(`Repo Root  : ${ROOT_DIR}`);
  console.log(`Verify Dir : ${VERIFY_DIR}`);
  console.log(`TEMP / TMP : ${VERIFY_TMP_DIR}`);

  const context = {
    cTempBefore: snapshotCTempArtifacts(),
    pgBefore: snapshotDataDir(path.join(ROOT_DIR, '.local-pgdata')),
    minioBefore: snapshotDataDir(path.join(ROOT_DIR, '.local-minio')),
    hardware: {},
  };

  await runGate('GATE 1', 'Config, Roadmap & Zero 3rd-Party Default', gate1ConfigRoadmap);
  await runGate('GATE 2', 'Training Suite (ml/vton-train/) Syntax, Zero-PII & 4/4 Dry-Runs', gate2TrainingSuite);
  await runGate('GATE 3', 'Local 4GB GPU Worker (services/ai-tryon-worker/) Contract & 4GB Optimizations', gate3LocalWorker);
  await runGate('GATE 4', 'services/ai-tryon 5 Zero-Trust Shields & Self-Hosted Isolation', gate4AiTryonShields);
  await runGate('GATE 5', 'TypeScript Typecheck (0 Errors) & Hardware / C: Drive Hygiene', (helpers) =>
    gate5TypecheckAndHygiene(helpers, context),
  );

  const passedGates = gateResults.filter((g) => g.status === 'PASS').length;
  const totalGates = gateResults.length;
  const allPassed = passedGates === totalGates;
  const totalDurationMs = Date.now() - suiteStarted;

  const report = {
    timestamp: new Date().toISOString(),
    allPassed,
    passedGates,
    totalGates,
    totalDurationMs,
    verifyTempDir: VERIFY_TMP_DIR,
    hardware: context.hardware,
    gates: gateResults,
  };
  fs.writeFileSync(VERIFY_REPORT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log('\n==============================================================================');
  console.log(
    ` SUMMARY: ${passedGates}/${totalGates} GATES PASSED in ${(totalDurationMs / 1000).toFixed(2)}s -> ${allPassed ? '100% PASS' : 'FAILED'}`,
  );
  console.log(` Report : ${VERIFY_REPORT_PATH}`);
  console.log('==============================================================================');

  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('[FATAL] verify-self-hosted-vton.mjs crashed:', err);
  process.exit(1);
});
