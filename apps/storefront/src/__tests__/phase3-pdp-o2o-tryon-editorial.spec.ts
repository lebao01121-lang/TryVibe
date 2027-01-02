import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { sanitizeCallbackPath } from '../lib/auth-gate';

const STOREFRONT_ROOT = path.resolve(__dirname, '..', '..');

function resolveStorefrontPath(relPath: string): string {
  return path.join(STOREFRONT_ROOT, relPath);
}

function readStorefrontFile(relPath: string): string {
  return fs.readFileSync(resolveStorefrontPath(relPath), 'utf8');
}

const LEGACY_ANTIQUE_HEX_RE =
  /#(?:EBCF8F|B08A4A|8A672C|FBF7EF|F4EBDA|1C1410)\b/i;
const FORBIDDEN_BRAND_RE =
  /TryVibe Atelier|Atelier Luxury|Fashion Atelier/i;

describe('Phase 3 Minimalist Retail Storefront (Editorial Style Guide, PDP O2O & 3D Try-On)', () => {
  it('redesigns EditorialListClient.tsx & /cam-hung into Minimalist Retail "Mặc Sao Cho Đúng Gu" with [12, 24, 48] pagination', () => {
    const listSrc = readStorefrontFile('src/components/EditorialListClient.tsx');
    const indexPageSrc = readStorefrontFile('src/app/cam-hung/page.tsx');

    for (const [name, src] of [
      ['EditorialListClient.tsx', listSrc],
      ['cam-hung/page.tsx', indexPageSrc],
    ] as const) {
      assert.equal(
        LEGACY_ANTIQUE_HEX_RE.test(src),
        false,
        `${name} must not contain legacy antique gold/cream/espresso hex tokens`,
      );
      assert.equal(
        FORBIDDEN_BRAND_RE.test(src),
        false,
        `${name} must not contain legacy Atelier brand copy`,
      );
      assert.equal(
        /\bMath\.random\s*\(/.test(src),
        false,
        `${name} must not call Math.random()`,
      );
    }

    assert.ok(listSrc.includes('#FFFFFF'));
    assert.ok(listSrc.includes('#F6F6F5'));
    assert.ok(listSrc.includes('#E5E5E3'));
    assert.ok(listSrc.includes('#111111'));
    assert.ok(listSrc.includes('#666660'));
    assert.ok(listSrc.includes('Mặc Sao Cho Đúng Gu'));
    assert.ok(listSrc.includes('Cẩm Nang Phối Đồ'));
    assert.ok(listSrc.includes('usePagination'));
    assert.ok(listSrc.includes('PaginationBar'));
    assert.ok(listSrc.includes('pageSizeOptions={[12, 24, 48]}'));
    assert.ok(listSrc.includes('resetDeps: [searchQuery, filterMode, sortBy]'));
    assert.ok(listSrc.includes('testId="editorial-list-pagination"'));
    assert.ok(indexPageSrc.includes('TryVibe Fashion Store'));
    assert.ok(indexPageSrc.includes('Mặc Sao Cho Đúng Gu'));
  });

  it('redesigns EditorialDetailClient.tsx & /cam-hung/[slug] while preserving InteractiveHotspotStage, SafeEditorialVideo, pagination & URL security guard', () => {
    const detailSrc = readStorefrontFile(
      'src/components/EditorialDetailClient.tsx',
    );
    const detailPageSrc = readStorefrontFile(
      'src/app/cam-hung/[slug]/page.tsx',
    );

    for (const [name, src] of [
      ['EditorialDetailClient.tsx', detailSrc],
      ['cam-hung/[slug]/page.tsx', detailPageSrc],
    ] as const) {
      assert.equal(
        LEGACY_ANTIQUE_HEX_RE.test(src),
        false,
        `${name} must not contain legacy antique gold/cream/espresso hex tokens`,
      );
      assert.equal(
        FORBIDDEN_BRAND_RE.test(src),
        false,
        `${name} must not contain legacy Atelier brand copy`,
      );
      assert.equal(
        /\bMath\.random\s*\(/.test(src),
        false,
        `${name} must not call Math.random()`,
      );
    }

    // Minimalist Retail tokens & YaMe Style Guide actions
    assert.ok(detailSrc.includes('#FFFFFF'));
    assert.ok(detailSrc.includes('#F6F6F5'));
    assert.ok(detailSrc.includes('#E5E5E3'));
    assert.ok(detailSrc.includes('#111111'));
    assert.ok(detailSrc.includes('#666660'));
    assert.ok(detailSrc.includes('Mặc Sao Cho Đúng Gu'));
    assert.ok(detailSrc.includes('[{idx + 1}]'));
    assert.ok(detailSrc.includes('Thử 3D'));
    assert.ok(detailSrc.includes('Xem sản phẩm'));

    // Critical invariants
    assert.ok(detailPageSrc.includes('TryVibe Fashion Store'));
    assert.ok(detailSrc.includes('InteractiveHotspotStage'));
    assert.ok(detailSrc.includes('SafeEditorialVideo'));
    assert.ok(detailSrc.includes('testId="editorial-products-pagination"'));
    assert.ok(detailSrc.includes('pageSizeOptions={[12, 24, 48]}'));
    assert.ok(detailSrc.includes('sanitizeCallbackPath(block.ctaUrl'));

    // Runtime verification of strict CTA URL sanitizer
    for (const badUrl of [
      '//evil.com',
      '/\\evil.com',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://evil.com/phish',
    ]) {
      assert.equal(
        sanitizeCallbackPath(badUrl, '/bo-suu-tap'),
        '/bo-suu-tap',
        `Editorial CTA URL sanitizer must reject ${badUrl}`,
      );
    }
  });

  it('verifies ProductDetailClient.tsx O2O showroom stock, reservation & 365-day warranty strip invariants unconditionally', () => {
    const pdpSrc = readStorefrontFile('src/components/ProductDetailClient.tsx');

    assert.equal(
      LEGACY_ANTIQUE_HEX_RE.test(pdpSrc),
      false,
      'ProductDetailClient.tsx must not retain legacy antique gold/cream/espresso hex tokens',
    );
    assert.equal(
      FORBIDDEN_BRAND_RE.test(pdpSrc),
      false,
      'ProductDetailClient.tsx must not contain legacy Atelier brand copy',
    );

    for (const expectedToken of [
      'data-testid="pdp-o2o-showroom-stock"',
      '/showrooms/availability',
      'submitInStoreReservation',
      'data-testid="pdp-retail-warranty-strip"',
      'Bảo hành 365 ngày',
    ]) {
      assert.ok(
        pdpSrc.includes(expectedToken),
        `ProductDetailClient.tsx must include Phase 3 PDP invariant: ${expectedToken}`,
      );
    }
  });

  it('verifies TryOnPageClient.tsx Minimalist Retail Studio skeleton tokens unconditionally', () => {
    const tryOnSrc = readStorefrontFile('src/components/TryOnPageClient.tsx');

    assert.ok(tryOnSrc.includes('TryOnStudioSkeleton'));
    assert.ok(tryOnSrc.includes('#FFFFFF'));
    assert.ok(tryOnSrc.includes('#111111'));
    assert.equal(
      LEGACY_ANTIQUE_HEX_RE.test(tryOnSrc),
      false,
      'TryOnPageClient.tsx must not retain legacy antique gold/cream/espresso hex tokens',
    );
  });
});
