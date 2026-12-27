#!/usr/bin/env node
/**
 * TryVibe Stage 9B (P2) — Real Chromium Playwright E2E Runner (v9.0: 2 Portals :3000 & :3001 + BFF :4000)
 *
 * Usage:
 *   node scripts/verify-stage9b-e2e.mjs --syntax-check
 *   node scripts/verify-stage9b-e2e.mjs --dry-run [--json]
 *   node scripts/verify-stage9b-e2e.mjs --live [--portal=all|storefront|admin] [--screenshots] [--json]
 *   node scripts/verify-stage9b-e2e.mjs   (auto-runs --live if :3000/:3001/:4000 are UP, else --dry-run)
 *
 * Hard Invariants:
 *   - 0 bytes written to C: drive — TEMP/TMP & QA logs strictly inside `<repo>/.project-data/tmp/stage9b-qa/`.
 *   - Uses `playwright-core` already installed in root `devDependencies`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_URLS, runStage9bFullPlatformE2E } from '../e2e/stage9b-full-platform.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PROJECT_TMP_ROOT = path.join(ROOT_DIR, '.project-data', 'tmp');
const QA_OUT_DIR = path.join(PROJECT_TMP_ROOT, 'stage9b-qa');
fs.mkdirSync(PROJECT_TMP_ROOT, { recursive: true });
fs.mkdirSync(QA_OUT_DIR, { recursive: true });
process.env.TEMP = PROJECT_TMP_ROOT;
process.env.TMP = PROJECT_TMP_ROOT;

function probeUrl(urlStr, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const parsed = new URL(urlStr);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 500);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function main() {
  const args = process.argv.slice(2);
  const syntaxCheck = args.includes('--syntax-check');
  const dryRunFlag = args.includes('--dry-run');
  const liveFlag = args.includes('--live');
  const screenshots = args.includes('--screenshots');
  const quiet = args.includes('--json');
  const portalArg = args.find((a) => a.startsWith('--portal='));
  const portal = portalArg ? portalArg.slice('--portal='.length) : 'all';

  // Always verify e2e suite file syntax with `node --check`
  const suitePath = path.join(ROOT_DIR, 'e2e', 'stage9b-full-platform.mjs');
  const syntaxRes = spawnSync(process.execPath, ['--check', suitePath], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, TEMP: PROJECT_TMP_ROOT, TMP: PROJECT_TMP_ROOT },
  });
  if (syntaxRes.status !== 0) {
    throw new Error(`node --check failed for e2e/stage9b-full-platform.mjs:\n${syntaxRes.stderr}`);
  }

  let effectiveDryRun = dryRunFlag;
  if (!syntaxCheck && !dryRunFlag && !liveFlag) {
    // Auto-detect whether live stack is online
    const requiredUrls = [`${DEFAULT_URLS.bff}/health`];
    if (portal === 'all' || portal === 'storefront') requiredUrls.push(`${DEFAULT_URLS.storefront}/`);
    if (portal === 'all' || portal === 'admin') requiredUrls.push(`${DEFAULT_URLS.admin}/`);

    const states = await Promise.all(requiredUrls.map((u) => probeUrl(u)));
    const allLive = states.every(Boolean);
    if (!allLive) {
      effectiveDryRun = true;
      if (!quiet) {
        console.log('[INFO] Live stack (:3000/:3001/:4000) not fully running — executing --dry-run offline validation (pass --live to enforce live execution).');
      }
    }
  }

  const report = await runStage9bFullPlatformE2E({
    urls: DEFAULT_URLS,
    portal,
    dryRun: effectiveDryRun,
    syntaxCheck,
    screenshots,
    quiet,
  });

  if (quiet) {
    console.log(JSON.stringify(report, null, 2));
  }
}

main().catch((err) => {
  console.error('\n[FAIL] verify-stage9b-e2e.mjs:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});
