#!/usr/bin/env node
/**
 * TryVibe v9.0 — Unified Model Styling 5-Stage Verification Gate (`pnpm verify:model-styling`)
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  createGateRunner,
  FORBIDDEN_PG_IMPORT_REGEX,
  hasSelfHostedVtonConfig,
  readUtf8,
  ROOT_DIR,
  toPosixRel,
  walkFiles,
} from './_lib.mjs';

const gate = createGateRunner({
  title: ' TryVibe v9.0 — Unified Model Styling 5-Stage Verification Gate',
});

function check1SchemaAndSeed() {
  const details = [];
  let ok = true;

  const catalogSchema = readUtf8('services/catalog-lookbook/src/db/schema.sql');
  if (!catalogSchema) {
    ok = false;
    details.push('FAIL: missing services/catalog-lookbook/src/db/schema.sql');
  } else {
    const tables = ['studio_models', 'lookbook_presets', 'model_outfit_combos'];
    const cols = ['outfit_slot', 'gender_affinity', 'fabric_closeup_url', 'fabric_composition_vi', 'accessory_cutout_url', 'physical_width_cm'];
    const missingTables = tables.filter((t) => !new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${t}\\b`, 'i').test(catalogSchema));
    const missingCols = cols.filter((c) => !new RegExp(`ALTER\\s+TABLE\\s+products\\s+ADD\\s+COLUMN\\s+IF\\s+NOT\\s+EXISTS\\s+${c}\\b`, 'i').test(catalogSchema));
    if (missingTables.length || missingCols.length) {
      ok = false;
      details.push(`FAIL [catalog-lookbook/schema.sql]: missingTables=[${missingTables.join(', ')}], missingProductCols=[${missingCols.join(', ')}]`);
    } else {
      details.push(`OK   catalog-lookbook/schema.sql: tables (${tables.join(', ')}) + 6 products columns verified`);
    }
  }

  const seedRel = fs.existsSync(path.join(ROOT_DIR, 'services/catalog-lookbook/src/model-styling/model-styling-seed.ts'))
    ? 'services/catalog-lookbook/src/model-styling/model-styling-seed.ts'
    : 'services/catalog-lookbook/src/db/model-styling-seed.ts';
  const seedSrc = readUtf8(seedRel);
  if (!seedSrc) {
    ok = false;
    details.push('FAIL: missing model-styling-seed.ts in services/catalog-lookbook/src');
  } else if (!seedSrc.includes('ATELIER_MALE_01')) {
    ok = false;
    details.push(`FAIL [${seedRel}]: ATELIER_MALE_01=${seedSrc.includes('ATELIER_MALE_01')}`);
  } else {
    details.push(`OK   ${seedRel}: contains ATELIER_MALE_01 Men's default studio model`);
  }

  const cartSchema = readUtf8('services/cart-outfit/src/db/schema.sql');
  if (!cartSchema || !/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+customer_saved_outfits\b/i.test(cartSchema)) {
    ok = false;
    details.push('FAIL [cart-outfit/schema.sql]: missing CREATE TABLE IF NOT EXISTS customer_saved_outfits');
  } else {
    details.push('OK   cart-outfit/schema.sql: customer_saved_outfits table present');
  }

  const migRel = 'services/ai-tryon/alembic/versions/0005_model_combo_render_queue.py';
  const migSrc = readUtf8(migRel);
  if (!migSrc) {
    ok = false;
    details.push(`FAIL: missing ${migRel}`);
  } else {
    const revOk = /revision\s*(?::\s*str\s*)?=\s*["']0005_model_combo_render_queue["']/.test(migSrc);
    const downOk = /down_revision\s*(?::[^=]+)?=\s*["']0004[^"']*["']/.test(migSrc);
    const tblOk = migSrc.includes('model_combo_render_jobs') && migSrc.includes('admin_prebake_batches');
    if (!revOk || !downOk || !tblOk) {
      ok = false;
      details.push(`FAIL [${migRel}]: rev0005=${revOk}, chainedFrom0004=${downOk}, tables=${tblOk}`);
    } else {
      details.push(`OK   ${migRel}: revision=0005_model_combo_render_queue chained from 0004 (model_combo_render_jobs, admin_prebake_batches)`);
    }
  }

  gate.record('CHECK 1', 'Schema & Seed 5 Giai đoạn (catalog_db, cart_db, tryon_db 0005)', ok, details);
}

function check2AuthGate90sAndAdminRbac() {
  const details = [];
  let ok = true;

  const customerCtrl = readUtf8('apps/bff/src/storefront/customer-model-styling.controller.ts');
  const bffGuards = readUtf8('apps/bff/src/security/guards.ts');
  if (!customerCtrl || !bffGuards) {
    ok = false;
    details.push('FAIL: missing customer-model-styling.controller.ts or guards.ts');
  } else {
    const hasGuard = /@UseGuards\(\s*CustomerAuthGuard\s*\)/.test(customerCtrl);
    const routes = [
      ['render-combo', /@Post\(\s*['"]model-styling\/render-combo['"]\s*\)/],
      ['saved-outfits', /@Post\(\s*['"]saved-outfits['"]\s*\)/],
      ['cart/outfit-bundle', /@Post\(\s*['"]cart\/outfit-bundle['"]\s*\)/],
      ['telemetry', /@Post\(\s*['"]model-styling\/telemetry['"]\s*\)/],
    ];
    const missingRoutes = routes.filter(([, re]) => !re.test(customerCtrl)).map(([n]) => n);
    const has401 = bffGuards.includes('class CustomerAuthGuard') && bffGuards.includes('AUTH_REQUIRED_FOR_SERVICE');
    if (!hasGuard || missingRoutes.length || !has401) {
      ok = false;
      details.push(`FAIL [customer-model-styling]: guard=${hasGuard}, missingRoutes=[${missingRoutes.join(', ')}], guard401Code=${has401}`);
    } else {
      details.push('OK   customer-model-styling.controller.ts: @UseGuards(CustomerAuthGuard) (401 AUTH_REQUIRED_FOR_SERVICE) locks render-combo, saved-outfits, cart/outfit-bundle & telemetry');
    }
  }

  const adminCtrl = readUtf8('apps/bff/src/admin/admin-model-styling.controller.ts');
  if (!adminCtrl) {
    ok = false;
    details.push('FAIL: missing apps/bff/src/admin/admin-model-styling.controller.ts');
  } else {
    const hasAdminGuards = /@UseGuards\(\s*JwtAuthGuard\s*,\s*AdminPortalGuard\s*\)/.test(adminCtrl);
    const hasAllowedSet = ['ALLOWED_MODEL_STYLING_ADMIN_ROLES', 'Role.SUPER_ADMIN', 'Role.CATALOG_AI_OPERATOR', 'ensureAllowedAdminRole'].every((t) => adminCtrl.includes(t));
    if (!hasAdminGuards || !hasAllowedSet) {
      ok = false;
      details.push(`FAIL [admin-model-styling]: guards=${hasAdminGuards}, roleWhitelist=${hasAllowedSet}`);
    } else {
      details.push('OK   admin-model-styling.controller.ts: @UseGuards(JwtAuthGuard, AdminPortalGuard) + SUPER_ADMIN & CATALOG_AI_OPERATOR whitelist');
    }
  }

  const authGate = readUtf8('apps/storefront/src/lib/auth-gate.ts');
  const contractsAuthGate = readUtf8('packages/contracts/src/auth-gate.ts');
  if (!authGate) {
    ok = false;
    details.push('FAIL: missing apps/storefront/src/lib/auth-gate.ts');
  } else {
    const actions = ['MODEL_STYLING_RENDER_COMBO', 'MODEL_STYLING_ADD_BUNDLE_CART', 'MODEL_STYLING_SAVE_OUTFIT', 'MODEL_STYLING_PERSONAL_TRYON'];
    const missingActions = actions.filter((a) => !authGate.includes(a));
    const hasTtlRef = authGate.includes('PENDING_INTENT_TTL_MS');
    const ttl15Min =
      Boolean(contractsAuthGate && /PENDING_INTENT_TTL_MS\s*=\s*(?:15\s*\*\s*60\s*\*\s*1000|900_?000)\b/.test(contractsAuthGate)) ||
      /15\s*\*\s*60\s*\*\s*1000|900_?000/.test(authGate);
    if (missingActions.length || !hasTtlRef || !ttl15Min) {
      ok = false;
      details.push(`FAIL [auth-gate.ts]: missingActions=[${missingActions.join(', ')}], ttlRef=${hasTtlRef}, ttl15Min=${ttl15Min}`);
    } else {
      details.push(`OK   auth-gate.ts: all 4 actions (${actions.join(', ')}) + PENDING_INTENT_TTL_MS (15 minutes) verified`);
    }
  }

  gate.record('CHECK 2', 'Cổng 90s (401 AUTH_REQUIRED_FOR_SERVICE), PendingIntent 15m & Admin RBAC', ok, details);
}

function check3Layer5RedactionAndZeroPiiIsolation() {
  const details = [];
  let ok = true;

  const controllerChecks = [
    ['apps/bff/src/storefront/storefront-model-styling.controller.ts', ['sanitizePublicModelStylingPayload']],
    ['apps/bff/src/storefront/customer-model-styling.controller.ts', ['sanitizePublicModelStylingPayload']],
    ['apps/bff/src/admin/admin-model-styling.controller.ts', ['redactRestrictedFields', 'redactBffLayer5Fields']],
    ['apps/bff/src/storefront/model-styling-inventory.service.ts', ['redactRestrictedFields', 'sanitizePublicModelStylingPayload']],
  ];
  for (const [relPath, tokens] of controllerChecks) {
    const src = readUtf8(relPath);
    const missing = src ? tokens.filter((t) => !src.includes(t)) : null;
    if (!src) {
      ok = false;
      details.push(`FAIL: missing ${relPath}`);
    } else if (missing.length) {
      ok = false;
      details.push(`FAIL [${relPath}]: missing ${missing.join(', ')}`);
    } else {
      details.push(`OK   ${relPath}: invokes ${tokens.join(' + ')}`);
    }
  }

  const mediaSvc = readUtf8('services/media-pipeline/src/media/media.service.ts');
  if (!mediaSvc || !/model-combos\//.test(mediaSvc) || !mediaSvc.includes('atelier-assets') || !mediaSvc.includes('atelier-private-tryon')) {
    ok = false;
    details.push('FAIL [media.service.ts]: missing model-combos/atelier-assets or atelier-private-tryon guard');
  } else {
    details.push('OK   services/media-pipeline: stores model-combos/* into atelier-assets & blocks atelier-private-tryon');
  }

  const schedulerPy = readUtf8('services/ai-tryon/app/services/vton_priority_scheduler.py');
  const demandPy = readUtf8('services/ai-tryon/app/services/demand_signal.py');
  if (!schedulerPy || !demandPy) {
    ok = false;
    details.push('FAIL: missing vton_priority_scheduler.py or demand_signal.py');
  } else {
    const schedOk =
      /MODEL_ASSETS_BUCKET\s*=\s*["']atelier-assets["']/.test(schedulerPy) &&
      /PRIVATE_TRYON_BUCKET\s*=\s*["']atelier-private-tryon["']/.test(schedulerPy) &&
      schedulerPy.includes('/internal/media/model-combos') &&
      schedulerPy.includes('if bucket == PRIVATE_TRYON_BUCKET:');
    const demandOk = ['def assert_zero_pii_payload', 'ZERO_PII_PERSONAL_IMAGE_FORBIDDEN', 'MODEL_STYLING_SOURCE_CHANNEL = "MODEL_STYLING"'].every((t) => demandPy.includes(t));
    if (!schedOk || !demandOk) {
      ok = false;
      details.push(`FAIL [ai-tryon Zero-PII]: schedulerBucketIsolation=${schedOk}, demandZeroPii=${demandOk}`);
    } else {
      details.push('OK   services/ai-tryon: model-combos -> atelier-assets (blocks atelier-private-tryon) + Zero-PII demand telemetry guard');
    }
  }

  gate.record('CHECK 3', 'Layer-5 Cost Redaction & Zero-PII Bucket/Telemetry Isolation', ok, details);
}

function check4StorefrontUiHygiene() {
  const details = [];
  let ok = true;

  const storefrontFiles = walkFiles(
    'apps/storefront/src',
    (name) => (name.endsWith('.ts') || name.endsWith('.tsx')) && !name.endsWith('.spec.ts') && !name.endsWith('.spec.tsx'),
  );
  const forbiddenStrings = ['Lookbook mẫu sẵn', 'Phối trên Người mẫu', '1/5 tầng'];
  const stringHits = storefrontFiles.flatMap((abs) => {
    const content = readUtf8(abs, { required: true });
    const rel = toPosixRel(abs);
    return forbiddenStrings.filter((s) => content.includes(s)).map((s) => `${rel} contains "${s}"`);
  });
  if (stringHits.length) {
    ok = false;
    details.push(`FAIL: legacy 2D UI copy detected: ${stringHits.slice(0, 8).join('; ')}`);
  } else {
    details.push(`OK   Scanned ${storefrontFiles.length} non-spec files in apps/storefront/src: 0 "Lookbook mẫu sẵn", 0 "Phối trên Người mẫu", 0 "1/5 tầng"`);
  }

  const legacyFiles = new Set(['GarmentLayerStage.tsx', 'VellAtelierStage.tsx', 'AutoFittedGarmentCanvas.tsx']);
  const foundLegacy = walkFiles('apps/storefront/src', (name) => legacyFiles.has(name), { relative: true });
  if (foundLegacy.length) {
    ok = false;
    details.push(`FAIL: legacy 2D stage file(s) still present: ${foundLegacy.join(', ')}`);
  } else {
    details.push('OK   Deleted legacy 2D components absent (GarmentLayerStage.tsx, VellAtelierStage.tsx, AutoFittedGarmentCanvas.tsx)');
  }

  gate.record('CHECK 4', 'Storefront UI Hygiene — Zero Legacy 2D Canvas/Labels', ok, details);
}

function check5ZeroDirectDbAndSelfHostedVton() {
  const details = [];
  let ok = true;

  const bffTsFiles = walkFiles('apps/bff/src', '.ts');
  const pgViolations = bffTsFiles.filter((f) => FORBIDDEN_PG_IMPORT_REGEX.test(readUtf8(f, { required: true }))).map((f) => toPosixRel(f));
  if (pgViolations.length) {
    ok = false;
    details.push(`FAIL [apps/bff/src]: direct DB import detected in ${pgViolations.join(', ')}`);
  } else {
    details.push(`OK   apps/bff/src: 0 direct pg/ORM imports across ${bffTsFiles.length} TypeScript files`);
  }

  const mcpServer = readUtf8('apps/mcp-copilot/src/server.ts');
  const mcpPgViolations = walkFiles('apps/mcp-copilot/src', '.ts')
    .filter((f) => FORBIDDEN_PG_IMPORT_REGEX.test(readUtf8(f, { required: true })))
    .map((f) => toPosixRel(f));
  const hasZeroTx = Boolean(mcpServer?.includes('transactionalDbConnections: 0'));
  if (!hasZeroTx || mcpPgViolations.length) {
    ok = false;
    details.push(`FAIL [apps/mcp-copilot]: transactionalDbConnections=0 (${hasZeroTx}), pgViolations=[${mcpPgViolations.join(', ')}]`);
  } else {
    details.push('OK   apps/mcp-copilot: transactionalDbConnections === 0 & 0 direct pg imports');
  }

  const pyFiles = walkFiles('services/ai-tryon/app', '.py');
  const catalogDbHits = [];
  for (const abs of pyFiles) {
    const rel = toPosixRel(abs);
    readUtf8(abs, { required: true }).split(/\r?\n/).forEach((line, idx) => {
      if (!line.trim().startsWith('#') && /\bcatalog_db\b/i.test(line.split('#')[0] ?? '')) {
        catalogDbHits.push(`${rel}:${idx + 1}`);
      }
    });
  }
  const selfHostedOk = hasSelfHostedVtonConfig(readUtf8('services/ai-tryon/app/config.py'));
  if (catalogDbHits.length || !selfHostedOk) {
    ok = false;
    details.push(`FAIL [services/ai-tryon]: catalogDbCodeRefs=[${catalogDbHits.join(', ')}], selfHostedFailClosed=${selfHostedOk}`);
  } else {
    details.push(`OK   services/ai-tryon: 0 catalog_db connections across ${pyFiles.length} Python files & self_hosted fail-closed defaults`);
  }

  gate.record('CHECK 5', 'Zero-Direct-DB Isolation & Self-Hosted VTON 0₫ Fail-Closed', ok, details);
}

gate.banner();
check1SchemaAndSeed();
check2AuthGate90sAndAdminRbac();
check3Layer5RedactionAndZeroPiiIsolation();
check4StorefrontUiHygiene();
check5ZeroDirectDbAndSelfHostedVton();
gate.summarize({ hardExit: true });
