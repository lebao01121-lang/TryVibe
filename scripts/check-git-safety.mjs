#!/usr/bin/env node
/**
 * TryVibe Git & GitHub Push-Safety Auditor (`pnpm git:check-safe`)
 * =================================================================
 * Verifies BEFORE pushing to GitHub that:
 *   1. `.gitignore` actively blocks `.env`, `.secrets/`, `.local-pgdata/`, `.local-minio/`, `.project-data/`.
 *   2. Zero tracked/staged/untracked-visible files match forbidden secret/key/DB/weight patterns.
 *   3. Zero tracked/staged/unpushed files exceed GitHub's 100 MB hard limit (blocks at >= 95 MB, warns >= 50 MB).
 *   4. Zero high-confidence secrets (GitHub/Google/AWS/HF/Stripe/OpenAI/Slack tokens, PEM private keys)
 *      or private local `.env` bank account numbers leak into tracked files.
 *
 * Security Guarantee: NEVER prints any raw secret value or bank account number.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const WARN_BYTES = 50 * 1024 * 1024;
const FAIL_BYTES = 95 * 1024 * 1024;

const ALLOWED_EXPLICIT_PATHS = new Set([
  '.env.example',
  'infra/secrets/.gitkeep',
  'infra/secrets/README.md',
  'services/ai-tryon/app/preprocessing/models/face_detection_yunet_2023mar.onnx',
]);

const FORBIDDEN_PATH_PATTERNS = [
  { name: 'REAL_DOTENV', re: /(^|\/)\.env(\.(?!example$).+)?$/i },
  { name: 'SECRETS_DIR', re: /(^|\/)\.secrets\//i },
  { name: 'LOCAL_DATA_DIR', re: /(^|\/)(\.local-pgdata|\.local-minio|\.project-data)\//i },
  { name: 'PRIVATE_KEY_OR_CERT', re: /\.(pem|key|p12|pfx|jks|keystore)$/i },
  { name: 'SSH_KEY', re: /(^|\/)(id_rsa|id_ed25519)(\..*)?$/i },
  { name: 'KAGGLE_OR_CREDENTIALS', re: /(^|\/)(kaggle\.json|.*credentials.*\.json|.*service-account.*\.json)$/i },
  { name: 'LOCAL_DB_OR_BACKUP', re: /\.(sqlite|sqlite3|db|db-shm|db-wal|dump|sql\.gz|bak)$/i },
  { name: 'LARGE_MODEL_WEIGHT', re: /\.(safetensors|ckpt|pt|pth|gguf|onnx)$/i },
  { name: 'ARCHIVE_BUNDLE', re: /\.(zip|tar|tar\.gz|tgz|7z)$/i },
  { name: 'PRIVATE_TRYON_PII', re: /(atelier-private-tryon|temp_user_images)/i },
];

const BINARY_SKIP_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.svg',
  '.wasm', '.task', '.onnx', '.woff', '.woff2', '.ttf', '.eot',
  '.mp4', '.webm', '.pdf', '.doc', '.docx', '.xls', '.xlsx',
  '.zip', '.gz', '.tar', '.7z', '.safetensors', '.pt', '.pth', '.bin',
]);

const SECRET_CONTENT_PATTERNS = [
  { name: 'GITHUB_TOKEN', re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/ },
  { name: 'GITHUB_PAT', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: 'GOOGLE_OAUTH_SECRET', re: /\bGOCSPX-[A-Za-z0-9_-]{15,}\b/ },
  { name: 'GOOGLE_API_KEY', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'AWS_ACCESS_KEY', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'PRIVATE_KEY_PEM', re: /-----BEGIN (RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
  { name: 'HF_TOKEN', re: /\bhf_[A-Za-z0-9]{20,}\b/ },
  { name: 'OPENAI_OR_STRIPE_KEY', re: /\b(sk-proj-|sk_live_|rk_live_)[A-Za-z0-9_-]{16,}\b/ },
  { name: 'SLACK_TOKEN', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'TELEGRAM_BOT_TOKEN', re: /\b\d{8,10}:AA[0-9A-Za-z_-]{30,}\b/ },
];

function git(args, allowFail = false) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT_DIR,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowFail) return null;
    throw err;
  }
}

function readLocalEnvPrivateGuards() {
  const envPath = path.join(ROOT_DIR, '.env');
  const guards = [];
  if (!fs.existsSync(envPath)) return guards;
  const raw = fs.readFileSync(envPath, 'utf8');
  const sensitiveKeys = [
    'SEPAY_ACCOUNT_NO',
    'VIETQR_ACCOUNT_NO',
    'SEPAY_API_TOKEN',
    'GOOGLE_OAUTH_CLIENT_SECRET',
    'GITHUB_OAUTH_CLIENT_SECRET',
    'ADMIN_BOOTSTRAP_PASSWORD',
    'SMTP_PASS',
    'DECART_API_KEY',
    'FAL_KEY',
    'HF_TOKEN',
  ];
  const placeholders = new Set([
    '',
    '0000000000',
    'TRYVIBE ATELIER',
    'your_sepay_webhook_api_key_here',
  ]);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!sensitiveKeys.includes(key)) continue;
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (val.length >= 8 && !placeholders.has(val)) {
      guards.push({ key, val });
    }
  }
  return guards;
}

function main() {
  const errors = [];
  const warnings = [];

  // 1. Verify .gitignore actively ignores critical local directories/files
  const mustIgnore = [
    '.env',
    '.env.production',
    '.secrets/jwt/private.pem',
    '.local-pgdata/auth_db/PG_VERSION',
    '.local-minio/atelier-private-tryon/test.webp',
    '.project-data/ai-models/tryvibe-vton-lora/tryvibe_catvton_lora.safetensors',
    'kaggle.json',
  ];
  for (const rel of mustIgnore) {
    const out = git(['check-ignore', rel], true);
    if (!out || !out.trim()) {
      errors.push(`[GITIGNORE_GAP] Duong dan nhay cam KHONG bi .gitignore chan: ${rel}`);
    }
  }

  // 2. Gather tracked + untracked-visible files
  const tracked = (git(['ls-files'], true) || '').split(/\r?\n/).filter(Boolean);
  const untracked = (git(['ls-files', '--others', '--exclude-standard'], true) || '')
    .split(/\r?\n/)
    .filter(Boolean);
  const allVisible = [...new Set([...tracked, ...untracked])];

  // 3. Check forbidden paths & file sizes
  for (const rel of allVisible) {
    const norm = rel.replace(/\\/g, '/');
    if (!ALLOWED_EXPLICIT_PATHS.has(norm)) {
      for (const rule of FORBIDDEN_PATH_PATTERNS) {
        if (rule.re.test(norm)) {
          errors.push(`[FORBIDDEN_FILE:${rule.name}] ${norm}`);
        }
      }
    }
    const abs = path.join(ROOT_DIR, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      const sz = fs.statSync(abs).size;
      if (sz >= FAIL_BYTES) {
        errors.push(`[TOO_LARGE>=95MB] ${norm} (${(sz / 1024 / 1024).toFixed(2)} MB)`);
      } else if (sz >= WARN_BYTES) {
        warnings.push(`[LARGE>=50MB] ${norm} (${(sz / 1024 / 1024).toFixed(2)} MB)`);
      }
    }
  }

  // 4. Scan text file contents for secret patterns + real local .env private values
  const localGuards = readLocalEnvPrivateGuards();
  for (const rel of allVisible) {
    const norm = rel.replace(/\\/g, '/');
    const ext = path.extname(norm).toLowerCase();
    if (BINARY_SKIP_EXTS.has(ext) || norm.endsWith('uv.lock') || norm.endsWith('pnpm-lock.yaml')) {
      continue;
    }
    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const sz = fs.statSync(abs).size;
    if (sz > 5 * 1024 * 1024) continue;

    const buf = fs.readFileSync(abs);
    if (buf.subarray(0, 4096).includes(0)) continue;
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const pat of SECRET_CONTENT_PATTERNS) {
        if (pat.re.test(line)) {
          // Skip self-definition lines inside scripts/check-git-safety.mjs
          if (norm === 'scripts/check-git-safety.mjs') continue;
          errors.push(`[SECRET_PATTERN:${pat.name}] ${norm}:${i + 1}`);
        }
      }
      for (const guard of localGuards) {
        if (line.includes(guard.val)) {
          errors.push(`[LOCAL_ENV_LEAK:${guard.key}] ${norm}:${i + 1}`);
        }
      }
    }
  }

  // 5. Check unpushed commits (if upstream tracking branch exists) for >=95MB blobs
  const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], true)?.trim();
  if (upstream) {
    const unpushedObjs = (git(['rev-list', '--objects', `${upstream}..HEAD`], true) || '')
      .split(/\r?\n/)
      .filter(Boolean);
    const shaPath = new Map();
    for (const line of unpushedObjs) {
      const sp = line.indexOf(' ');
      if (sp > 0) shaPath.set(line.slice(0, sp), line.slice(sp + 1));
    }
    if (shaPath.size > 0) {
      const shas = [...shaPath.keys()].join('\n') + '\n';
      const batch = execFileSync('git', ['cat-file', '--batch-check=%(objecttype) %(objectsize) %(objectname)'], {
        cwd: ROOT_DIR,
        input: shas,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
      for (const line of batch.split(/\r?\n/)) {
        const parts = line.split(' ');
        if (parts[0] !== 'blob') continue;
        const sz = Number(parts[1]);
        const p = shaPath.get(parts[2]) || parts[2];
        if (sz >= FAIL_BYTES) {
          errors.push(`[UNPUSHED_BLOB>=95MB] ${p} (${(sz / 1024 / 1024).toFixed(2)} MB)`);
        }
      }
    }
  }

  console.log('====================================================================');
  console.log('  TryVibe GitHub Push-Safety Audit (`pnpm git:check-safe`)');
  console.log('====================================================================');
  console.log(`  Tracked/Visible files scanned : ${allVisible.length}`);
  console.log(`  Local .env private guards     : ${localGuards.length} keys armed (values redacted)`);
  console.log(`  Warnings                      : ${warnings.length}`);
  console.log(`  Errors                        : ${errors.length}`);

  if (warnings.length > 0) {
    console.log('\n[WARNINGS]');
    for (const w of warnings.slice(0, 30)) console.log(`  - ${w}`);
  }
  if (errors.length > 0) {
    console.error('\n[FAILED — DO NOT PUSH TO GITHUB UNTIL FIXED]');
    for (const e of errors.slice(0, 50)) console.error(`  - ${e}`);
    process.exit(1);
  }

  console.log('\n[PASS] 100% AN TOAN DE DAY LEN GITHUB (0 secret leak, 0 file >= 95 MB, .gitignore chuan).');
  process.exit(0);
}

main();
