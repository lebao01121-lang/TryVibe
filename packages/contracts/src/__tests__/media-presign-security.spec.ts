import { describe, expect, it } from 'vitest';
import {
  GARMENT_MODEL_3D_ALLOWED_MIME_TYPES,
  GARMENT_MODEL_3D_MAX_SIZE_BYTES,
  inspectGlbBinaryHeaderAndJson,
  MediaAssetType,
  PresignUploadRequestSchema,
} from '../media';
import { ProductLineMerchandisingProductItemSchema, ProductSpuDtoSchema } from '../catalog';
import { PromotedBrandLineItemSchema } from '../marketing-growth';
import { parseTT78Xml, validateTT78Xml } from '../vietnam-tax';

describe('SEC-COM-02: PresignUploadRequestSchema strict MIME allowlist', () => {
  it('accepts safe raster image MIME types (jpeg, png, webp, avif) for photo/layer assets', () => {
    for (const mimeType of ['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'IMAGE/PNG']) {
      const parsed = PresignUploadRequestSchema.parse({
        assetType: MediaAssetType.LOOKBOOK_PHOTO,
        fileName: 'sample.webp',
        mimeType,
        sizeBytes: 1024,
      });
      expect(parsed.mimeType).toBe(mimeType.toLowerCase());
    }
  });

  it('accepts video/mp4 and video/webm ONLY for HERO_VIDEO', () => {
    for (const mimeType of ['video/mp4', 'video/webm']) {
      const parsed = PresignUploadRequestSchema.parse({
        assetType: MediaAssetType.HERO_VIDEO,
        fileName: 'campaign.mp4',
        mimeType,
        sizeBytes: 1024 * 1024,
      });
      expect(parsed.mimeType).toBe(mimeType);

      const nonVideo = PresignUploadRequestSchema.safeParse({
        assetType: MediaAssetType.LOOKBOOK_PHOTO,
        fileName: 'campaign.mp4',
        mimeType,
        sizeBytes: 1024,
      });
      expect(nonVideo.success).toBe(false);
    }
  });

  it('accepts application/pdf ONLY for document asset types (PAYMENT_ADVICE)', () => {
    const allowed = PresignUploadRequestSchema.safeParse({
      assetType: MediaAssetType.PAYMENT_ADVICE,
      fileName: 'unc-2026.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 64_000,
    });
    expect(allowed.success).toBe(true);

    const disallowed = PresignUploadRequestSchema.safeParse({
      assetType: MediaAssetType.LOOKBOOK_PHOTO,
      fileName: 'malicious.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 64_000,
    });
    expect(disallowed.success).toBe(false);
  });

  it('rejects active/scriptable MIME types (text/html, image/svg+xml, application/xhtml+xml, text/javascript)', () => {
    const dangerousMimes = [
      'text/html',
      'text/html; charset=utf-8',
      'image/svg+xml',
      'application/xhtml+xml',
      'text/javascript',
      'application/javascript',
      'text/xml',
      'application/octet-stream',
    ];
    for (const mimeType of dangerousMimes) {
      for (const assetType of [MediaAssetType.LOOKBOOK_PHOTO, MediaAssetType.PAYMENT_ADVICE]) {
        const res = PresignUploadRequestSchema.safeParse({
          assetType,
          fileName: 'payload.html',
          mimeType,
          sizeBytes: 512,
        });
        expect(res.success).toBe(false);
      }
    }
  });
});

describe('SEC-COM-13: TT78 XML parser ReDoS & invalid Unicode code point protection', () => {
  it('completes linear-time check on malicious unclosed attribute payload in < 50ms', () => {
    const evilPayload = `<HDon ${'""'.repeat(40)}<`;
    const start = performance.now();
    const result = validateTT78Xml(evilPayload);
    const elapsedMs = performance.now() - start;

    expect(result.valid).toBe(false);
    expect(elapsedMs).toBeLessThan(50);
  });

  it('does not throw RangeError on out-of-range or surrogate numeric XML entities', () => {
    const xmlWithBadEntities = `<HDon><DLHDon><TTChung><THDon>Test &#99999999; &#x110000; &#xD800; &#xDFFF; &#x999999999999999999; &#65;</THDon></TTChung></DLHDon></HDon>`;
    expect(() => parseTT78Xml(xmlWithBadEntities)).not.toThrow();
    const parsed = parseTT78Xml(xmlWithBadEntities);
    expect(parsed.invoiceName).toContain('A');
    expect(parsed.invoiceName).toContain('&#99999999;');
    expect(parsed.invoiceName).toContain('&#xD800;');
  });
});

function buildTestGlb(
  gltfJson: Record<string, unknown>,
  binPayload?: Uint8Array,
  opts?: { magic?: number; version?: number; trailingBytes?: number },
): Uint8Array {
  let jsonStr = JSON.stringify(gltfJson);
  while (jsonStr.length % 4 !== 0) jsonStr += ' ';
  const jsonBytes = new TextEncoder().encode(jsonStr);
  const hasBin = Boolean(binPayload && binPayload.byteLength > 0);
  const binLen = hasBin ? Math.ceil(binPayload!.byteLength / 4) * 4 : 0;
  const declaredLen = 12 + 8 + jsonBytes.byteLength + (hasBin ? 8 + binLen : 0);
  const totalAlloc = declaredLen + (opts?.trailingBytes ?? 0);
  const out = new Uint8Array(totalAlloc);
  const view = new DataView(out.buffer);
  view.setUint32(0, opts?.magic ?? 0x46546c67, true);
  view.setUint32(4, opts?.version ?? 2, true);
  view.setUint32(8, declaredLen, true);
  view.setUint32(12, jsonBytes.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  if (hasBin && binPayload) {
    const binHeaderOff = 20 + jsonBytes.byteLength;
    view.setUint32(binHeaderOff, binLen, true);
    view.setUint32(binHeaderOff + 4, 0x004e4942, true);
    out.set(binPayload, binHeaderOff + 8);
  }
  return out;
}

describe('GARMENT_MODEL_3D_GLB contracts, inspectGlbBinaryHeaderAndJson & model3dUrl schemas', () => {
  it('accepts GARMENT_MODEL_3D_GLB presign up to 15MB and rejects >15MB or non-GLB MIME types', () => {
    expect(GARMENT_MODEL_3D_MAX_SIZE_BYTES).toBe(15 * 1024 * 1024);
    expect(GARMENT_MODEL_3D_ALLOWED_MIME_TYPES).toEqual([
      'model/gltf-binary',
      'application/octet-stream',
    ]);

    for (const mimeType of GARMENT_MODEL_3D_ALLOWED_MIME_TYPES) {
      const ok = PresignUploadRequestSchema.safeParse({
        assetType: MediaAssetType.GARMENT_MODEL_3D_GLB,
        fileName: 'gown.glb',
        mimeType,
        sizeBytes: GARMENT_MODEL_3D_MAX_SIZE_BYTES,
      });
      expect(ok.success).toBe(true);
    }

    expect(
      PresignUploadRequestSchema.safeParse({
        assetType: MediaAssetType.GARMENT_MODEL_3D_GLB,
        fileName: 'too-large.glb',
        mimeType: 'model/gltf-binary',
        sizeBytes: GARMENT_MODEL_3D_MAX_SIZE_BYTES + 1,
      }).success,
    ).toBe(false);

    expect(
      PresignUploadRequestSchema.safeParse({
        assetType: MediaAssetType.GARMENT_MODEL_3D_GLB,
        fileName: 'wrong.png',
        mimeType: 'image/png',
        sizeBytes: 1024,
      }).success,
    ).toBe(false);

    expect(
      PresignUploadRequestSchema.safeParse({
        assetType: MediaAssetType.LOOKBOOK_PHOTO,
        fileName: 'sneaky.glb',
        mimeType: 'model/gltf-binary',
        sizeBytes: 1024,
      }).success,
    ).toBe(false);
  });

  it('validates Binary glTF 2.0 header, BIN chunk bounds, data: URIs, and blocks external SSRF URIs', () => {
    const triFloats = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const binBytes = new Uint8Array(triFloats.buffer);
    const validGlb = buildTestGlb(
      {
        asset: { version: '2.0', generator: 'TryVibe Test' },
        buffers: [{ byteLength: binBytes.byteLength }],
        images: [{ uri: 'data:image/png;base64,iVBORw0KGgo=' }],
      },
      binBytes,
    );

    const ok = inspectGlbBinaryHeaderAndJson(validGlb);
    expect(ok.valid).toBe(true);
    expect(ok.version).toBe(2);
    expect(ok.byteLength).toBe(validGlb.byteLength);
    expect(ok.binChunkLength).toBe(binBytes.byteLength);
    expect(ok.binChunkOffset).toBe(validGlb.byteLength - binBytes.byteLength);

    // Non-zero byteOffset slice (simulates Node pooled Buffer)
    const pooled = new Uint8Array(validGlb.byteLength + 16);
    pooled.set(validGlb, 7);
    expect(inspectGlbBinaryHeaderAndJson(pooled.subarray(7, 7 + validGlb.byteLength)).valid).toBe(
      true,
    );

    // External URIs in images, buffers, extensions, extras -> EXTERNAL_GLB_URI_FORBIDDEN
    for (const forbiddenJson of [
      { asset: { version: '2.0' }, images: [{ uri: 'https://evil.tld/tex.png' }] },
      { asset: { version: '2.0' }, buffers: [{ byteLength: 16, uri: 'http://169.254.169.254/bin' }] },
      { asset: { version: '2.0' }, images: [{ uri: '../secret.png' }] },
      { asset: { version: '2.0' }, extensions: { EXT_tex: { source: { uri: '//evil.tld/x' } } } },
      { asset: { version: '2.0' }, extras: { nested: [{ uri: 'file:///etc/passwd' }] } },
    ]) {
      const bad = inspectGlbBinaryHeaderAndJson(buildTestGlb(forbiddenJson));
      expect(bad.valid).toBe(false);
      expect(bad.reason).toBe('EXTERNAL_GLB_URI_FORBIDDEN');
    }

    // Wrong magic, wrong version, trailing polyglot, oversized
    expect(
      inspectGlbBinaryHeaderAndJson(buildTestGlb({ asset: { version: '2.0' } }, undefined, { magic: 0x12345678 })).valid,
    ).toBe(false);
    expect(
      inspectGlbBinaryHeaderAndJson(buildTestGlb({ asset: { version: '2.0' } }, undefined, { version: 1 })).valid,
    ).toBe(false);
    expect(
      inspectGlbBinaryHeaderAndJson(buildTestGlb({ asset: { version: '2.0' } }, undefined, { trailingBytes: 4 })).valid,
    ).toBe(false);
    expect(inspectGlbBinaryHeaderAndJson(validGlb, 16).reason).toBe('FILE_SIZE_EXCEEDED');
  });

  it('exposes optional model3dUrl on catalog and brand-line product schemas while keeping existing fixtures valid', () => {
    const item = ProductLineMerchandisingProductItemSchema.parse({
      productId: 'prod-1',
      slug: 'ao-khoac-gio-nam-seventy-seven',
      name: 'Áo Khoác Gió Nam Seventy Seven',
      minPriceVnd: 497_000,
      primaryImageUrl: null,
      model3dUrl: '/storage/atelier-public/models3d/123/ao-khoac-gio-nam.glb',
      availableQty: 4,
      inStock: true,
      isTryonEnabled: true,
    });
    expect(item.model3dUrl).toBe('/storage/atelier-public/models3d/123/ao-khoac-gio-nam.glb');

    const promoted = PromotedBrandLineItemSchema.parse({
      productId: 'prod-1',
      slug: 'ao-khoac-gio-nam-seventy-seven',
      name: 'Áo Khoác Gió Nam Seventy Seven',
      minPriceVnd: 497_000,
      model3dUrl: null,
    });
    expect(promoted.model3dUrl).toBeNull();
    expect(ProductSpuDtoSchema.shape.model3dUrl).toBeDefined();
  });
});
