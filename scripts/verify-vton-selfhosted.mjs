#!/usr/bin/env node
/**
 * TryVibe Wave 2 — Self-Hosted VTON, Zero-PII Gate (`Exit Code 2`) & 15-Min Hard Auto-Purge Verifier
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createGateRunner, readUtf8, ROOT_DIR } from './_lib.mjs';

const PROJECT_TMP_DIR = path.join(ROOT_DIR, '.project-data', 'tmp');
fs.mkdirSync(PROJECT_TMP_DIR, { recursive: true });

const CHILD_ENV = {
  ...process.env,
  TEMP: PROJECT_TMP_DIR,
  TMP: PROJECT_TMP_DIR,
  TMPDIR: PROJECT_TMP_DIR,
  PYTHONIOENCODING: 'utf-8',
};

const gate = createGateRunner({
  title: ' TryVibe Wave 2 — Self-Hosted VTON, Zero-PII Gate & 15-Min Purge Verification',
  summaryLabel: 'VTON SELF-HOSTED SUMMARY',
});

function resolvePythonExecutable() {
  for (const rel of ['services/ai-tryon/.venv/Scripts/python.exe', 'services/ai-tryon/.venv/bin/python']) {
    const abs = path.join(ROOT_DIR, rel);
    if (fs.existsSync(abs)) return abs;
  }
  return 'python';
}

function checkStageABffLocalAiGates() {
  const targetScript = path.join(ROOT_DIR, 'scripts', 'verify-bff-local-ai.mjs');
  if (!fs.existsSync(targetScript)) {
    return gate.record('VTON GATE 1', 'BFF (:4000) & Local AI 0đ Architecture Gates (A..E)', false, [
      `FAIL: missing ${path.relative(ROOT_DIR, targetScript)}`,
    ]);
  }
  const run = spawnSync(process.execPath, [targetScript], {
    cwd: ROOT_DIR,
    env: CHILD_ENV,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (run.stdout) process.stdout.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  const ok = run.status === 0 && /SUMMARY:\s+5\/5\s+PASS,\s+0\s+FAIL/.test(run.stdout ?? '');
  gate.record('VTON GATE 1', 'BFF (:4000) & Local AI 0đ Architecture Gates (A..E)', ok, [
    ok
      ? 'OK   scripts/verify-bff-local-ai.mjs passed all 5/5 gates (GATE A..GATE E)'
      : `FAIL: scripts/verify-bff-local-ai.mjs exited with status=${String(run.status)}`,
  ]);
}

function checkStageBZeroPiiGuardExitCodes() {
  const details = [];
  let ok = true;
  const guardRelPath = path.join('ml', 'vton-train', 'zero_pii_guard.py');
  const guardAbsPath = path.join(ROOT_DIR, guardRelPath);
  if (!fs.existsSync(guardAbsPath)) {
    return gate.record('VTON GATE 2', 'Zero-PII Training Guard (`Exit Code 2` on Private Try-On Bucket)', false, [
      `FAIL: missing ${guardRelPath}`,
    ]);
  }
  details.push(`OK   ${guardRelPath} present on disk`);
  const pythonBin = resolvePythonExecutable();
  details.push(`OK   Python interpreter: ${pythonBin}`);

  const runGuard = (bucket) =>
    spawnSync(pythonBin, [guardAbsPath, '--bucket', bucket], {
      cwd: ROOT_DIR,
      env: CHILD_ENV,
      encoding: 'utf8',
      timeout: 30_000,
    });

  const blocked = runGuard('atelier-private-tryon');
  const blockedStderr = (blocked.stderr ?? '').trim();
  if (blocked.status !== 2) {
    ok = false;
    details.push(`FAIL: expected exit code 2 for --bucket atelier-private-tryon, got status=${String(blocked.status)} (error=${blocked.error ? blocked.error.message : 'none'})`);
  } else if (!blockedStderr.includes('ZERO_PII_GUARD_BLOCKED')) {
    ok = false;
    details.push(`FAIL: exit code 2 returned, but stderr missing [ZERO_PII_GUARD_BLOCKED]: ${blockedStderr}`);
  } else {
    details.push('OK   --bucket atelier-private-tryon rejected with status === 2 ([ZERO_PII_GUARD_BLOCKED])');
  }

  const allowed = runGuard('atelier-garments');
  if (allowed.status !== 0) {
    ok = false;
    details.push(`FAIL: expected exit code 0 for --bucket atelier-garments, got status=${String(allowed.status)} (stderr=${(allowed.stderr ?? '').trim()})`);
  } else {
    details.push('OK   --bucket atelier-garments approved with status === 0');
  }
  gate.record('VTON GATE 2', 'Zero-PII Training Guard (`Exit Code 2` on Private Try-On Bucket)', ok, details);
}

function checkStageCAutoPurgeHardDeleteAndZeroPii() {
  const autoPurgeRel = 'services/ai-tryon/app/tasks/auto_purge.py';
  const title = '15-Min Auto-Purge Hard DELETE & PII Scrubbing (`temp_user_images` + `atelier-private-tryon`)';
  const src = readUtf8(autoPurgeRel);
  if (!src) return gate.record('VTON GATE 3', title, false, [`FAIL: missing ${autoPurgeRel}`]);

  const checks = [
    [
      'PII column zeroing (`_scrub_temp_user_image_pii`: ip_address, sha256_hash, minio_object_key, user_id, guest_session_id)',
      ['def _scrub_temp_user_image_pii', 'img.ip_address = "0.0.0.0"', 'img.sha256_hash = "0" * 64', 'img.minio_object_key = ""', 'img.user_id = None', 'img.guest_session_id = None'].every((t) => src.includes(t)),
    ],
    [
      'Hard SQL DELETE on expired `temp_user_images` (`await db_sess.delete(...)` + `hard_deleted_images` / `hardDeletedImages`)',
      ['await db_sess.delete(', 'hard_deleted_images', '"hardDeletedImages"'].every((t) => src.includes(t)),
    ],
    [
      'MinIO `atelier-private-tryon` object deletion + `StrictAutoPurge15Min` 15-minute retention sweep',
      ['private_bucket: str = "atelier-private-tryon"', 'ttl_minutes: int = 15', 'await self.minio.delete_object(', 'StrictAutoPurge15Min.purge_expired_private_tryon_objects'].every((t) => src.includes(t)),
    ],
  ];
  const details = checks.map(([label, passed]) => `${passed ? 'OK  ' : 'FAIL:'} ${label}`);
  gate.record('VTON GATE 3', title, checks.every(([, passed]) => passed), details);
}

gate.banner();
checkStageABffLocalAiGates();
checkStageBZeroPiiGuardExitCodes();
checkStageCAutoPurgeHardDeleteAndZeroPii();
gate.summarize();
