/** Shared zero-dependency helpers (`node:*` only) for TryVibe `scripts/*.mjs`. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_IGNORE = new Set(['node_modules', 'dist', '.next', '.next-dev', '.next-check', '__pycache__', '.venv']);

export const FORBIDDEN_PG_IMPORT_REGEX =
  /(?:import\s+[^;]*from\s+['"](?:pg|pg-pool|postgres|@prisma\/client|drizzle-orm|typeorm|sequelize)['"]|require\(\s*['"](?:pg|pg-pool|postgres|@prisma\/client|drizzle-orm|typeorm|sequelize)['"]\s*\)|\bcreatePgPool\b|\bnew\s+Pool\s*\()/;

export const toPosixRel = (absPath, rootDir = ROOT_DIR) => path.relative(rootDir, absPath).replace(/\\/g, '/');

export function readUtf8(relOrAbsPath, { required = false, rootDir = ROOT_DIR } = {}) {
  const full = path.isAbsolute(relOrAbsPath) ? relOrAbsPath : path.join(rootDir, relOrAbsPath);
  return !required && !fs.existsSync(full) ? null : fs.readFileSync(full, 'utf8');
}

export function walkFiles(dirPath, filter = null, { relative = false, rootDir = ROOT_DIR, ignoreDirs = DEFAULT_IGNORE } = {}) {
  const start = path.isAbsolute(dirPath) ? dirPath : path.join(rootDir, dirPath);
  if (!fs.existsSync(start)) return [];
  const matches = (name, full) =>
    !filter ? true : filter instanceof RegExp ? filter.test(name) : typeof filter === 'string' ? name.endsWith(filter) : Array.isArray(filter) ? filter.some((ext) => name.endsWith(ext)) : Boolean(filter(name, full));
  const out = [];
  for (const stack = [start]; stack.length > 0; ) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) { if (!ignoreDirs.has(entry.name)) stack.push(full); }
      else if (entry.isFile() && matches(entry.name, full)) out.push(relative ? toPosixRel(full, rootDir) : full);
    }
  }
  return out;
}

export async function fetchStatus(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return { ok: res.ok, status: res.status, text: await res.text() };
  } catch (err) {
    return { ok: false, status: 0, text: err instanceof Error ? err.message : String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export function parseDotEnv(raw, { stripQuotes = true } = {}) {
  const vars = {};
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    const eq = trimmed && !trimmed.startsWith('#') ? trimmed.indexOf('=') : -1;
    if (eq <= 0) continue;
    let val = trimmed.slice(eq + 1).trim();
    if (stripQuotes && val.length >= 2 && ((val[0] === '"' && val.at(-1) === '"') || (val[0] === "'" && val.at(-1) === "'"))) {
      val = val.slice(1, -1);
    }
    vars[trimmed.slice(0, eq).trim()] = val;
  }
  return vars;
}

export const loadDotEnv = (filePath = path.join(ROOT_DIR, '.env'), options) => {
  const raw = readUtf8(filePath);
  return raw === null ? {} : parseDotEnv(raw, options);
};

export const hasSelfHostedVtonConfig = (pyConfig) =>
  Boolean(
    pyConfig &&
      /tryon_engine_strategy\s*:\s*str\s*=\s*Field\([\s\S]*?default\s*=\s*["']self_hosted["']/.test(pyConfig) &&
      /tryon_allow_zerogpu_fallback\s*:\s*bool\s*=\s*Field\([\s\S]*?default\s*=\s*False\b/.test(pyConfig),
  );

export function recordGate(results, id, title, ok, details = []) {
  results.push({ id, title, ok, details });
  console.log(`\n[${ok ? 'PASS' : 'FAIL'}] ${id} — ${title}`);
  for (const line of details) console.log(`       ${line}`);
}

export function createGateRunner({ title = '', width = 77, summaryLabel = 'SUMMARY' } = {}) {
  const results = [];
  const line = '='.repeat(width);
  return {
    results,
    banner: (t = title) => console.log(`${line}\n${t}\n${line}`),
    record: (id, gateTitle, ok, details = []) => recordGate(results, id, gateTitle, ok, details),
    check: (name, ok, detail) => {
      results.push({ id: name, title: name, ok, details: [detail] });
      console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name} — ${detail}`);
    },
    recordSummaryGate: (gate, passed, summary, details = []) => {
      results.push({ id: gate, title: summary, ok: passed, details });
      console.log(`\n[${passed ? 'PASS' : 'FAIL'}] ${gate}: ${summary}`);
      for (const d of details) console.log(`       - ${d}`);
    },
    summarize({ label = summaryLabel, compact = false, listGates = false, hardExit = false } = {}) {
      const failed = results.filter((r) => !r.ok).length;
      const passed = results.length - failed;
      if (compact) console.log(`${'-'.repeat(width)}\n  ${label}: PASS=${passed}/${results.length} | FAIL=${failed}\n${line}`);
      else {
        console.log(`\n${line}\n${listGates ? `${label}: ${passed}/${results.length} GATES PASSED` : ` ${label}: ${passed}/${results.length} PASS, ${failed} FAIL`}\n${line}`);
        if (listGates) results.forEach((r) => console.log(`  [${r.ok ? 'PASS' : 'FAIL'}] ${r.id} -> ${r.title}`));
      }
      if (failed > 0) { if (hardExit) process.exit(1); process.exitCode = 1; }
      else if (hardExit) process.exit(0);
      return { passed, failed, total: results.length };
    },
  };
}
