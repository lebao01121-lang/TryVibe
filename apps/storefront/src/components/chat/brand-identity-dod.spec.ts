import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BRAND_IDENTITY,
  DEFAULT_ATELIER_BRAND_SLUG,
  isPrimaryStoreBrandSlug,
  resolveCanonicalBrandSlug,
} from '@atelier/contracts';
import { createWelcomeMessage } from './storefront-chat-api';

const REPO_ROOT = path.resolve(process.cwd(), '..', '..');

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

describe('TryVibe Fashion Store — Brand Identity & Chatbot 6-DoD Acceptance Gate', () => {
  it('DoD 1: Storefront (:3000) & Admin Portal (:3001) surfaces display TryVibe Fashion Store with zero TryVibe Atelier / TryVibe Copilot leftovers', () => {
    const storefrontSurfaces = [
      'apps/storefront/src/app/layout.tsx',
      'apps/storefront/src/components/layout/SiteFooter.tsx',
      'apps/storefront/src/components/auth/AtelierAuthGateModal.tsx',
      'apps/storefront/src/app/dang-nhap/page.tsx',
      'apps/storefront/src/app/dang-ky/page.tsx',
      'apps/storefront/src/app/phoi-do/page.tsx',
      'apps/storefront/src/features/outfit-studio/OutfitStudio.tsx',
      'apps/storefront/src/features/model-styling/LeftWardrobeExplorer.tsx',
      'apps/storefront/src/features/model-styling/ModelScanStageCanvas.tsx',
    ];

    for (const rel of storefrontSurfaces) {
      const src = readRepoFile(rel);
      assert.equal(
        src.includes('TryVibe Atelier'),
        false,
        `${rel} must not contain legacy "TryVibe Atelier"`,
      );
      assert.equal(
        src.includes('TRYVIBE ATELIER'),
        false,
        `${rel} must not contain legacy "TRYVIBE ATELIER"`,
      );
    }

    const footerSrc = readRepoFile('apps/storefront/src/components/layout/SiteFooter.tsx');
    assert.ok(footerSrc.includes('TryVibe'));
    assert.ok(footerSrc.includes('FASHION STORE'));
    assert.ok(footerSrc.includes('TryVibe Fashion Store'));
  });

  it('DoD 2: Storefront Chat Drawer identifies as TryVibe Fashion Store AI with zero legacy brand or tech leaks', () => {
    const welcome = createWelcomeMessage();
    assert.ok(welcome.content.includes(BRAND_IDENTITY.aiAssistantName));
    assert.ok(welcome.content.includes(BRAND_IDENTITY.fullName));
    assert.equal(welcome.content.includes('TryVibe Atelier'), false);

    const sfDrawer = readRepoFile(
      'apps/storefront/src/components/chat/StorefrontChatDrawer.tsx',
    );
    assert.ok(sfDrawer.includes('BRAND_IDENTITY.aiAssistantName'));
    assert.ok(sfDrawer.includes('Đang trực tuyến · Tư vấn Thời trang & Phối đồ'));
    assert.equal(sfDrawer.includes('TryVibe Atelier'), false);
    assert.equal(sfDrawer.includes('Riêng tư Atelier'), false);
  });

  it('DoD 4: Catalog brand identity, Zero-404 legacy slug alias redirect, Social Product Feeds & RAG idempotent sync', () => {
    assert.equal(DEFAULT_ATELIER_BRAND_SLUG, 'tryvibe-fashion-store');
    assert.equal(resolveCanonicalBrandSlug('tryvibe-atelier'), 'tryvibe-fashion-store');
    assert.equal(isPrimaryStoreBrandSlug('tryvibe-atelier'), true);
    assert.equal(isPrimaryStoreBrandSlug('tryvibe-fashion-store'), true);

    const brandLinesSvc = readRepoFile(
      'services/catalog-lookbook/src/brand-lines/brand-lines.service.ts',
    );
    assert.ok(
      brandLinesSvc.includes('expandBrandSlugAliases'),
      'brand-lines.service.ts must resolve legacy slug aliases without 404',
    );

    const brandPage = readRepoFile(
      'apps/storefront/src/app/thuong-hieu/[brandSlug]/page.tsx',
    );
    const linePage = readRepoFile(
      'apps/storefront/src/app/thuong-hieu/[brandSlug]/[lineSlug]/page.tsx',
    );
    assert.ok(brandPage.includes('BRAND_IDENTITY.legacyBrandSlugs'));
    assert.ok(linePage.includes('BRAND_IDENTITY.legacyBrandSlugs'));

    const feedsController = readRepoFile(
      'apps/bff/src/storefront/storefront-stage8-growth.controller.ts',
    );
    assert.ok(feedsController.includes('TryVibe Fashion Store'));
    assert.equal(feedsController.includes("'TryVibe Atelier'"), false);

    const ragStore = readRepoFile(
      'packages/ai-harness/src/layer3-rag/pgvector-rag-store.ts',
    );
    assert.ok(
      ragStore.includes("REPLACE(title, 'TryVibe Atelier', 'TryVibe Fashion Store')"),
      'RAG migration must idempotently standardize legacy TryVibe Atelier docs',
    );
  });

  it('DoD 5: Receipts, E-Invoice schema, Promo Posters & Auth/Notification Emails use TryVibe Fashion Store', () => {
    const receiptClient = readRepoFile(
      'apps/storefront/src/app/bien-lai/[token]/ReceiptVerifyClient.tsx',
    );
    assert.ok(receiptClient.includes('TryVibe Fashion Store'));
    assert.ok(receiptClient.includes('FASHION STORE'));
    assert.equal(receiptClient.includes('TryVibe Atelier'), false);
    assert.equal(receiptClient.includes('TryVibe Fashion Atelier'), false);

    const paymentSchema = readRepoFile('services/payment-promo/src/db/schema.sql');
    assert.ok(paymentSchema.includes('CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE'));
    assert.ok(paymentSchema.includes('TRYVIBE FASHION STORE'));

    const posterSrc = readRepoFile(
      'services/media-pipeline/src/pipeline/promo-poster.ts',
    );
    assert.ok(posterSrc.includes('TRYVIBE FASHION STORE'));
    assert.equal(posterSrc.includes('TRYVIBE ATELIER'), false);

    const mailSrc = readRepoFile('services/auth-customer/src/infra/mail.service.ts');
    assert.ok(mailSrc.includes('TryVibe Fashion Store'));
    assert.equal(mailSrc.includes('Fashion Atelier'), false);
  });
});
