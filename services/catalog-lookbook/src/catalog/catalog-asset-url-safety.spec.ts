import { describe, expect, it } from 'vitest';
import { isSafeCatalogAssetUrl } from './catalog.controller';

describe('R2-L04b Catalog asset URL scheme & internal path validation', () => {
  it('allows safe internal asset paths (/storage/..., /products/..., /models/...) and public https URLs', () => {
    expect(isSafeCatalogAssetUrl('', true)).toBe(true);
    expect(isSafeCatalogAssetUrl('/storage/atelier-public/products/polo.webp', true)).toBe(true);
    expect(isSafeCatalogAssetUrl('/products/ao-polo-nam.webp', true)).toBe(true);
    expect(isSafeCatalogAssetUrl('/models/products/polo.glb', true)).toBe(true);
    expect(isSafeCatalogAssetUrl('https://cdn.tryvibe.vn/lookbook/hero.webp', true)).toBe(true);
    expect(isSafeCatalogAssetUrl('http://127.0.0.1:9000/atelier-public/dev.webp', false)).toBe(true);
  });

  it('rejects javascript:, data:, protocol-relative, path traversal, embedded credentials, and SSRF targets', () => {
    expect(isSafeCatalogAssetUrl('javascript:alert(1)', false)).toBe(false);
    expect(isSafeCatalogAssetUrl('data:text/html,<script>alert(1)</script>', false)).toBe(false);
    expect(isSafeCatalogAssetUrl('//evil.example/x.webp', false)).toBe(false);
    expect(isSafeCatalogAssetUrl('/storage/../etc/passwd', false)).toBe(false);
    expect(isSafeCatalogAssetUrl('/api/v1/admin/users', false)).toBe(false);
    expect(isSafeCatalogAssetUrl('https://user:pass@cdn.tryvibe.vn/a.webp', false)).toBe(false);
    expect(isSafeCatalogAssetUrl('http://169.254.169.254/latest/meta-data/', false)).toBe(false);
    expect(isSafeCatalogAssetUrl('http://127.0.0.1:9000/atelier-public/dev.webp', true)).toBe(false);
  });
});
