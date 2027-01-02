#!/usr/bin/env node
/**
 * Atelier UI Design Token, Isolation & CWV Guardrail Verifier (`pnpm verify:ui`)
 * fashion-atelier-ai-platform (v3.0)
 */

import fs from 'node:fs';
import path from 'node:path';
import { createGateRunner, readUtf8, ROOT_DIR, toPosixRel, walkFiles } from './_lib.mjs';

const CODE_REGEX = /\.(ts|tsx|js|jsx|mjs|css|scss)$/;
const readAllText = (relDir) =>
  walkFiles(relDir, CODE_REGEX).map((f) => ({ file: f, rel: toPosixRel(f), text: readUtf8(f, { required: true }) }));

const gate = createGateRunner({
  title: ' fashion-atelier-ai-platform (v3.0) — Atelier UI & Isolation Gate',
  width: 72,
  summaryLabel: 'UI & Isolation Gate Summary',
});
gate.banner();

const tokenFiles = readAllText('packages/ui-tokens/src');
const storefrontFiles = readAllText('apps/storefront/src');
const combinedTokensAndStorefront = [...tokenFiles, ...storefrontFiles].map((f) => f.text).join('\n');
const combinedStorefront = storefrontFiles.map((f) => f.text).join('\n');

// 1. Minimalist D2C Retail color tokens
const requiredHexTokens = ['#FFFFFF', '#F6F6F5', '#E5E5E3', '#111111', '#666660', '#C81E1E', '#15803D'];
const missingColors = requiredHexTokens.filter((hex) => !new RegExp(hex, 'i').test(combinedTokensAndStorefront));
gate.check(
  'Minimalist Retail Palette Tokens',
  missingColors.length === 0,
  missingColors.length === 0
    ? `All ${requiredHexTokens.length} exact hex tokens present (${requiredHexTokens.join(', ')})`
    : `Missing tokens: ${missingColors.join(', ')}`,
);

// 2. Self-hosted Vietnamese Retail Typography (Be Vietnam Pro primary, zero external Google Fonts in non-test source)
const requiredFonts = ['Be Vietnam Pro'];
const nonSpecFiles = [...tokenFiles, ...storefrontFiles].filter((f) => !/\.spec\.|\.test\./i.test(f.rel));
const hasExternalGoogleFonts = nonSpecFiles.some((f) => /https?:\/\/fonts\.(?:googleapis|gstatic)\.com/i.test(f.text));
const missingFonts = requiredFonts.filter(
  (font) => !combinedTokensAndStorefront.includes(font) && !combinedTokensAndStorefront.includes(font.replace(/\s+/g, '_')),
);
gate.check(
  'Self-Hosted Minimalist Retail Typography (Be Vietnam Pro)',
  missingFonts.length === 0 && !hasExternalGoogleFonts,
  missingFonts.length === 0 && !hasExternalGoogleFonts
    ? `Verified offline self-hosted font (${requiredFonts.join(', ')}) with 0 external Google Fonts calls`
    : `Missing font families: ${missingFonts.join(', ')}; externalGoogleFonts=${hasExternalGoogleFonts}`,
);

// 3. Strict Storefront physical isolation & zero fake size %
const forbiddenPatterns = [
  { label: '/admin route', regex: /['"`]\/admin(?:\/|['"`?])/ },
  { label: '/partner route', regex: /['"`]\/partner(?:\/|['"`?])/ },
  { label: 'admin-portal ref', regex: /admin-portal/i },
  { label: 'partner-portal ref', regex: /partner-portal/i },
  { label: 'McpCopilot ref', regex: /McpCopilot/ },
  { label: 'costPriceVnd ref', regex: /\bcostPriceVnd\b|\bcost_price_vnd\b|\bcost_price\b/ },
  { label: 'hardcoded fake size match %', regex: /\b(?:8[5-9]|9\d)%\s*(?:phù hợp|hợp với|match|fit)/i },
];
const isolationViolations = storefrontFiles.flatMap((entry) =>
  forbiddenPatterns.filter(({ regex }) => regex.test(entry.text)).map(({ label }) => `${entry.rel}: ${label}`),
);
gate.check(
  'Storefront Physical Isolation & Honest Size Advisor Scan',
  isolationViolations.length === 0,
  isolationViolations.length === 0
    ? `Scanned ${storefrontFiles.length} files in apps/storefront/src — 0 violations`
    : `${isolationViolations.length} violation(s): ${isolationViolations.slice(0, 5).join('; ')}`,
);

// 4. Vietnamese NFC normalization on split-letter editorial headings
const hasNfc = /\.normalize\(\s*['"]NFC['"]\s*\)/.test(combinedStorefront);
gate.check(
  'Vietnamese NFC Heading Normalization',
  hasNfc,
  hasNfc ? '.normalize("NFC") present on split-letter headings' : 'Missing .normalize("NFC") in apps/storefront/src',
);

// 5. HeroEditorial LCP fetchPriority="high" + webm/mp4 video sources
const heroCombined = storefrontFiles.filter((f) => /HeroEditorial|hero/i.test(f.rel)).map((f) => f.text).join('\n');
const hasFetchPriority = /fetchPriority\s*=\s*(?:["']high["']|\{\s*["']high["']\s*\})/i.test(heroCombined);
const hasWebm = /video\/webm|\.webm/i.test(heroCombined);
const hasMp4 = /video\/mp4|\.mp4/i.test(heroCombined);
gate.check(
  'HeroEditorial LCP Poster & Video Sources',
  hasFetchPriority && hasWebm && hasMp4,
  `fetchPriority="high"=${hasFetchPriority}, video/webm=${hasWebm}, video/mp4=${hasMp4}`,
);

// 6. Mobile viewport (100svh / 100dvh) + ScrollTrigger ignoreMobileResize
const hasMobileVh = /100[sd]vh/i.test(combinedStorefront);
const hasIgnoreMobileResize = /ignoreMobileResize\s*:\s*true/.test(combinedStorefront);
gate.check(
  'Mobile Viewport (svh/dvh) & ScrollTrigger ignoreMobileResize',
  hasMobileVh && hasIgnoreMobileResize,
  `100svh/100dvh=${hasMobileVh}, ignoreMobileResize:true=${hasIgnoreMobileResize}`,
);

// 7. Explicit CSS aspect-ratio tokens (CLS < 0.05 guard)
const hasAspectRatio = /aspect-ratio|aspect-\[\d+\/\d+\]|aspect-\d+\/\d+/i.test(combinedStorefront);
gate.check(
  'Explicit CSS Aspect-Ratio CLS Guards',
  hasAspectRatio,
  hasAspectRatio ? 'Explicit aspect-ratio declarations found across storefront components/styles' : 'Missing aspect-ratio rules',
);

// 8. GPU / Web Worker / Camera cleanup hooks
const hasDispose = /\.dispose\s*\(\s*\)/.test(combinedStorefront);
const usesWebWorker = /\bnew\s+(?:Shared)?Worker\s*\(/.test(combinedStorefront);
const hasTerminate = /\.terminate\s*\(\s*\)/.test(combinedStorefront);
const hasTrackStop = /\.stop\s*\(\s*\)/.test(combinedStorefront);
gate.check(
  'GPU / Worker / Camera Cleanup Lifecycle',
  hasDispose && (!usesWebWorker || hasTerminate) && hasTrackStop,
  `dispose()=${hasDispose}, worker.terminate()=${usesWebWorker ? hasTerminate : 'n/a (0 Web Workers)'}, track.stop()=${hasTrackStop}`,
);

// 9. W3C traceparent header propagation on storefront api-client
const hasTraceparent = /traceparent/i.test(combinedStorefront);
gate.check(
  'Storefront W3C traceparent Propagation',
  hasTraceparent,
  hasTraceparent ? 'traceparent header propagation detected in apps/storefront/src' : 'Missing traceparent in storefront API client',
);

// 10. Error Boundary (error.tsx) across ALL 2 Next.js portals (Architecture v9.0)
const portalErrorFiles = ['apps/storefront/src/app/error.tsx', 'apps/admin-portal/src/app/error.tsx'];
const missingErrorFiles = portalErrorFiles.filter((rel) => !fs.existsSync(path.join(ROOT_DIR, rel)));
gate.check(
  'Error Boundary (error.tsx) Across All 2 Portals',
  missingErrorFiles.length === 0,
  missingErrorFiles.length === 0
    ? 'Verified error.tsx in storefront & admin-portal (2-Portal Architecture v9.0)'
    : `Missing error.tsx: ${missingErrorFiles.join(', ')}`,
);

// 11. Vietnamese-First UI & Zero External Demo Image Gate (.agent/rules/vietnamese-first-ui.md)
const TSX_UI_REGEX = /\.tsx$/;
const uiComponentFiles = [
  ...walkFiles('apps/admin-portal/src/components', TSX_UI_REGEX),
  ...walkFiles('apps/storefront/src/components', TSX_UI_REGEX),
]
  .map((f) => ({ rel: toPosixRel(f), text: readUtf8(f, { required: true }) }))
  .filter((entry) => !/\.(?:spec|test)\.tsx$/i.test(entry.rel));

const LEAKED_VAR_LABEL_RE =
  /(?<![A-Za-z0-9_$])(?<!\b(?:if|while|switch|catch)\s)\(\s*(?:packQty|volumeMl|warrantyPolicy|exchangePolicy|outfitSlot|genderAffinity|fabricCompositionVi|openingHoursVi|streetAddress|isPublicShowroom|isTryonEnabled|costPriceVnd|tagsIntact|unwashed|noStainsOrOdor)\s*\)/;
const EXTERNAL_DEMO_IMAGE_RE =
  /\b(?:images\.unsplash\.com|picsum\.photos|placehold\.co|via\.placeholder\.com|pravatar\.cc)\b/i;

const viUiViolations = [];
for (const entry of uiComponentFiles) {
  const demoMatch = EXTERNAL_DEMO_IMAGE_RE.exec(entry.text);
  if (demoMatch) {
    viUiViolations.push(`${entry.rel}: external demo image domain "${demoMatch[0]}"`);
  }

  const lines = entry.text.split(/\r?\n/);
  let inBlockComment = false;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }
    if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;

    const varMatch = LEAKED_VAR_LABEL_RE.exec(rawLine);
    if (varMatch) {
      viUiViolations.push(`${entry.rel}:${i + 1}: leaked variable label "${varMatch[0]}"`);
    }

    if (
      rawLine.includes('@atelier/contracts') &&
      !/^\s*(?:import|export)\b/.test(rawLine) &&
      !/\bimport\s*\(\s*['"]@atelier\/contracts['"]\s*\)/.test(rawLine) &&
      !/\bfrom\s+['"]@atelier\/contracts['"]/.test(rawLine)
    ) {
      viUiViolations.push(`${entry.rel}:${i + 1}: leaked "@atelier/contracts" in JSX text`);
    }
  }
}

gate.check(
  'Vietnamese-First UI Labels & Zero External Demo Image URLs',
  viUiViolations.length === 0,
  viUiViolations.length === 0
    ? `Scanned ${uiComponentFiles.length} TSX components across admin-portal & storefront — 0 leaked variable labels, 0 external demo image URLs`
    : `${viUiViolations.length} violation(s): ${viUiViolations.slice(0, 6).join('; ')}`,
);

gate.summarize({ compact: true, hardExit: true });
