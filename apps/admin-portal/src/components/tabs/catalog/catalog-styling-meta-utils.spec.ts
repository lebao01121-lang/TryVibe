import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GenderAffinity, MediaAssetType, OutfitSlot } from '@atelier/contracts';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  formatMediaReferenceLockErrorVi,
  formatStylingMetaErrorVi,
  getGenderAffinityBadgeVi,
  getOutfitSlotBadgeVi,
  getProductMissingStylingReasonsVi,
  isAtelierAssetsBucket,
  isProductMissingStylingOrFabric,
  suggestProductStylingMeta,
} from './catalog-styling-meta-utils';
import {
  extractGlbPreviewMesh,
  type DracoDecoderModule,
  type ExtractedGlbPreviewMesh,
} from './GlbMiniOrbitPreview';
import { isPerfumeCategorySlug } from './CatalogProductEditAndVariantDrawers';

describe('catalog-styling-meta-utils', () => {
  describe('suggestProductStylingMeta', () => {
    it('gợi ý BOTTOM + MALE khi chọn Quần Jeans / Quần Tây Nam và FOOTWEAR khi chọn Giày Nam', () => {
      const fromJeans = suggestProductStylingMeta({
        categorySlug: 'quan-jeans',
        categoryName: 'Quần Jeans Nam',
        productName: 'Quần Jeans Nam Slim Fit F2 Xanh Đậm',
      });
      assert.equal(fromJeans.outfitSlot, OutfitSlot.BOTTOM);
      assert.equal(fromJeans.genderAffinity, GenderAffinity.MALE);
      assert.equal(fromJeans.suggestedPhysicalWidthCm, null);

      const fromShoes = suggestProductStylingMeta({
        categorySlug: 'giay-dep',
        categoryName: 'Giày & Dép Nam',
        productName: 'Giày Loafer Da Nam Đen Size 41',
      });
      assert.equal(fromShoes.outfitSlot, OutfitSlot.FOOTWEAR);
      assert.equal(fromShoes.suggestedPhysicalWidthCm, 25);
    });

    it('gợi ý TOP + MALE khi chọn Sơ mi Nam', () => {
      const result = suggestProductStylingMeta({
        categorySlug: 'ao-so-mi',
        categoryName: 'Áo Sơ Mi Nam',
        productName: 'Sơ mi Nam Oxford Cổ Đức F2',
      });
      assert.equal(result.outfitSlot, OutfitSlot.TOP);
      assert.equal(result.genderAffinity, GenderAffinity.MALE);
      assert.equal(result.suggestedPhysicalWidthCm, null);
    });

    it('gợi ý ACCESSORY / COMPANION + physicalWidthCm phù hợp khi chọn Ví da nam, Ví Cardholder, Túi đeo chéo hoặc Thắt lưng', () => {
      const wallet = suggestProductStylingMeta({
        categorySlug: 'phu-kien',
        categoryName: 'Phụ kiện Nam',
        productName: 'Ví da nam RFID Minimal Bifold',
      });
      assert.equal(wallet.outfitSlot, OutfitSlot.ACCESSORY);
      assert.equal(wallet.genderAffinity, GenderAffinity.MALE);
      assert.equal(wallet.suggestedPhysicalWidthCm, 24);

      const cardholder = suggestProductStylingMeta({
        categorySlug: 'phu-kien',
        categoryName: 'Phụ kiện',
        productName: 'Ví Cardholder Nhôm RFID Y2010',
      });
      assert.equal(cardholder.outfitSlot, OutfitSlot.COMPANION);
      assert.equal(cardholder.genderAffinity, GenderAffinity.UNISEX);
      assert.equal(cardholder.suggestedPhysicalWidthCm, null);

      const crossbody = suggestProductStylingMeta({
        categorySlug: 'phu-kien',
        productName: 'Túi đeo chéo nam Crossbody Cordura',
      });
      assert.equal(crossbody.outfitSlot, OutfitSlot.ACCESSORY);
      assert.equal(crossbody.suggestedPhysicalWidthCm, 28);

      const belt = suggestProductStylingMeta({
        categorySlug: 'phu-kien',
        productName: 'Thắt lưng da khóa đồng thau',
      });
      assert.equal(belt.outfitSlot, OutfitSlot.ACCESSORY);
      assert.equal(belt.suggestedPhysicalWidthCm, 32);
    });
  });

  describe('isProductMissingStylingOrFabric', () => {
    it('lọc chính xác sản phẩm thiếu outfitSlot hoặc thiếu fabricCloseupUrl', () => {
      assert.equal(
        isProductMissingStylingOrFabric({
          outfitSlot: null,
          fabricCloseupUrl: 'https://cdn.atelier.vn/atelier-assets/fabric.webp',
        }),
        true,
      );

      assert.equal(
        isProductMissingStylingOrFabric({
          outfitSlot: OutfitSlot.TOP,
          fabricCloseupUrl: null,
        }),
        true,
      );

      assert.equal(
        isProductMissingStylingOrFabric({
          outfitSlot: OutfitSlot.TOP,
          fabricCloseupUrl: '   ',
        }),
        true,
      );

      assert.equal(
        isProductMissingStylingOrFabric({
          outfitSlot: OutfitSlot.ONE_PIECE,
          genderAffinity: GenderAffinity.MALE,
          fabricCloseupUrl:
            'https://cdn.atelier.vn/atelier-assets/studio-assets/fabric_closeup/cotton-1234.webp',
        }),
        false,
      );
    });

    it('lọc chính xác sản phẩm ACCESSORY thiếu accessoryCutoutUrl hoặc physicalWidthCm', () => {
      assert.equal(
        isProductMissingStylingOrFabric({
          outfitSlot: OutfitSlot.ACCESSORY,
          fabricCloseupUrl: 'https://cdn.atelier.vn/atelier-assets/fabric.webp',
          accessoryCutoutUrl: null,
          physicalWidthCm: 24,
        }),
        true,
      );

      assert.equal(
        isProductMissingStylingOrFabric({
          outfitSlot: OutfitSlot.ACCESSORY,
          fabricCloseupUrl: '/products/vi-da-nam-rfid-minimal-bifold-2.webp',
          accessoryCutoutUrl:
            '/products/vi-da-nam-rfid-minimal-bifold-1.webp',
          physicalWidthCm: null,
        }),
        true,
      );

      assert.equal(
        isProductMissingStylingOrFabric({
          outfitSlot: OutfitSlot.ACCESSORY,
          fabricCloseupUrl: '/products/vi-da-nam-rfid-minimal-bifold-2.webp',
          accessoryCutoutUrl:
            '/products/vi-da-nam-rfid-minimal-bifold-1.webp',
          physicalWidthCm: 0,
        }),
        true,
      );

      const completeAccessory = {
        outfitSlot: OutfitSlot.ACCESSORY,
        genderAffinity: GenderAffinity.UNISEX,
        fabricCloseupUrl: '/products/vi-da-nam-rfid-minimal-bifold-2.webp',
        accessoryCutoutUrl:
          '/products/vi-da-nam-rfid-minimal-bifold-1.webp',
        physicalWidthCm: 24,
      };
      assert.equal(isProductMissingStylingOrFabric(completeAccessory), false);
      assert.deepEqual(
        getProductMissingStylingReasonsVi(completeAccessory),
        [],
      );
    });
  });

  describe('getOutfitSlotBadgeVi & getGenderAffinityBadgeVi', () => {
    it('trả về nhãn tiếng Việt chuẩn cho 6 khe trang phục Nam (gồm FOOTWEAR) và trạng thái chưa gán', () => {
      assert.equal(getOutfitSlotBadgeVi(OutfitSlot.TOP).labelVi, 'Áo Nam');
      assert.equal(getOutfitSlotBadgeVi(OutfitSlot.BOTTOM).labelVi, 'Quần Nam');
      assert.equal(
        getOutfitSlotBadgeVi(OutfitSlot.ONE_PIECE).labelVi,
        'Bộ phối Nam',
      );
      assert.equal(
        getOutfitSlotBadgeVi(OutfitSlot.OUTERWEAR).labelVi,
        'Áo khoác Nam',
      );
      assert.equal(
        getOutfitSlotBadgeVi(OutfitSlot.FOOTWEAR).labelVi,
        'Giày & Dép Nam',
      );
      assert.equal(
        getOutfitSlotBadgeVi(OutfitSlot.ACCESSORY).labelVi,
        'Phụ kiện Nam',
      );
      assert.equal(getOutfitSlotBadgeVi(null).isConfigured, false);
    });

    it('trả về nhãn tiếng Việt chuẩn cho giới tính Người mẫu Nam & Unisex', () => {
      assert.equal(
        getGenderAffinityBadgeVi(GenderAffinity.MALE).labelVi,
        '♂ Nam',
      );
      assert.equal(
        getGenderAffinityBadgeVi(GenderAffinity.UNISEX).labelVi,
        '⚥ Unisex',
      );
      assert.equal(getGenderAffinityBadgeVi(undefined).isConfigured, false);
    });
  });

  describe('formatMediaReferenceLockErrorVi & formatStylingMetaErrorVi', () => {
    it('phân tích chuẩn payload 409 Conflict MEDIA_ASSET_IN_USE kèm danh sách studio_models và lookbook_presets PUBLISHED', () => {
      const parsed = formatMediaReferenceLockErrorVi(409, {
        code: 'CONFLICT',
        message:
          'Không thể xóa tệp media vì đang được sử dụng bởi Hồ sơ Người mẫu Minh Khôi.',
        details: {
          code: 'MEDIA_ASSET_IN_USE',
          assetId: 'asset-001',
          objectKey: 'studio-assets/studio_model_front/model-male-base.webp',
          references: [
            {
              entityType: 'STUDIO_MODEL',
              entityId: 'model-001',
              labelVi: 'Minh Khôi (ATELIER_MALE_01)',
              field: 'base_front_image_url',
            },
            {
              entityType: 'LOOKBOOK_PRESET',
              entityId: 'preset-001',
              labelVi: 'Set Công Sở Polo & Quần Tây Nam (PUBLISHED)',
              field: 'front_image_url',
            },
          ],
        },
      });

      assert.ok(parsed);
      assert.equal(parsed.code, 'MEDIA_ASSET_IN_USE');
      assert.equal(parsed.assetId, 'asset-001');
      assert.equal(parsed.references.length, 2);
      assert.equal(parsed.references[0]?.entityTypeLabelVi, 'Hồ sơ Người mẫu');
      assert.equal(
        parsed.references[0]?.fieldLabelVi,
        'Ảnh mặt trước người mẫu',
      );
      assert.equal(
        parsed.references[1]?.entityTypeLabelVi,
        'Bộ Lookbook đang xuất bản (PUBLISHED)',
      );
      assert.ok(parsed.summaryVi.includes('Minh Khôi (ATELIER_MALE_01)'));
      assert.ok(parsed.summaryVi.includes('Set Công Sở Polo & Quần Tây Nam (PUBLISHED)'));

      // Kiểm chứng khóa field dạng camelCase trả về trực tiếp từ catalog-lookbook checkMediaLock
      const parsedCamel = formatMediaReferenceLockErrorVi(409, {
        code: 'CONFLICT',
        details: {
          code: 'MEDIA_ASSET_IN_USE',
          references: [
            {
              entityType: 'STUDIO_MODEL',
              entityId: 'model-001',
              labelVi: 'Minh Khôi (ATELIER_MALE_01)',
              field: 'baseFrontImageUrl',
            },
            {
              entityType: 'LOOKBOOK_PRESET',
              entityId: 'preset-001',
              labelVi: 'Set Công Sở Polo & Quần Tây Nam (LB-01)',
              field: 'frontImageUrl',
            },
            {
              entityType: 'PRODUCT',
              entityId: 'prod-001',
              labelVi: 'Áo Polo Nam Pique Đen',
              field: 'fabricCloseupUrl',
            },
            {
              entityType: 'PRODUCT',
              entityId: 'prod-002',
              labelVi: 'Ví Da Nam RFID',
              field: 'accessoryCutoutUrl',
            },
          ],
        },
      });
      assert.ok(parsedCamel);
      assert.equal(
        parsedCamel.references[0]?.fieldLabelVi,
        'Ảnh mặt trước người mẫu',
      );
      assert.equal(
        parsedCamel.references[1]?.fieldLabelVi,
        'Ảnh Lookbook mặt trước',
      );
      assert.equal(
        parsedCamel.references[2]?.fieldLabelVi,
        'Ảnh cận cảnh thớ vải (Soi vải)',
      );
      assert.equal(
        parsedCamel.references[3]?.fieldLabelVi,
        'Ảnh phụ kiện tách nền',
      );
    });

    it('không nhầm lẫn lỗi 409 ASSET_IN_ACTIVE_CAMPAIGN với MEDIA_ASSET_IN_USE', () => {
      const campaignLock = formatMediaReferenceLockErrorVi(409, {
        code: 'ASSET_IN_ACTIVE_CAMPAIGN',
        message: 'Tài nguyên đang gắn Hero Video chiến dịch',
        details: {
          code: 'ASSET_IN_ACTIVE_CAMPAIGN',
          campaignName: 'Flash Sale Mùa Hè',
        },
      });
      assert.equal(campaignLock, null);
    });

    it('định dạng rõ lỗi 422 MODEL_GARMENT_GENDER_MISMATCH bằng tiếng Việt', () => {
      const msg = formatStylingMetaErrorVi(422, {
        code: 'MODEL_GARMENT_GENDER_MISMATCH',
        message: 'Sản phẩm chưa khớp giới tính Người mẫu Nam (MALE).',
      });
      assert.ok(msg.includes('MODEL_GARMENT_GENDER_MISMATCH'));
      assert.ok(msg.includes('Nam (MALE)'));
    });

    it('nhận diện chính xác tệp thuộc bucket công khai atelier-assets', () => {
      assert.equal(
        isAtelierAssetsBucket({
          bucketName: 'atelier-assets',
          originalKey: 'studio-assets/fabric_closeup/cotton-compact-240gsm.webp',
          publicUrl:
            'http://localhost:4003/v1/media/public/atelier-assets/studio-assets/fabric_closeup/cotton-compact-240gsm.webp',
        }),
        true,
      );
      assert.equal(
        isAtelierAssetsBucket({
          bucketName: 'atelier-public',
          originalKey: 'hero/trailer.mp4',
          publicUrl: 'http://localhost:4003/v1/media/public/atelier-public/hero/trailer.mp4',
        }),
        false,
      );
    });
  });

  describe('GlbMiniOrbitPreview — extractGlbPreviewMesh & Admin .glb wiring', () => {
    function buildMinimalGlbV2Triangle(opts?: {
      externalUri?: string;
      corruptIndex?: number;
      indexByteStride?: unknown;
      posByteLength?: unknown;
      posCount?: unknown;
    }): Uint8Array {
      const binPayload = new ArrayBuffer(44);
      const binView = new DataView(binPayload);
      // 3 off-center vertices in XY plane at z = 4: (10, 0, 4), (30, 0, 4), (20, 40, 4)
      const coords = [10, 0, 4, 30, 0, 4, 20, 40, 4];
      coords.forEach((val, idx) => binView.setFloat32(idx * 4, val, true));
      // 3 UNSIGNED_SHORT indices at byteOffset 36
      binView.setUint16(36, 0, true);
      binView.setUint16(38, 1, true);
      binView.setUint16(40, opts?.corruptIndex ?? 2, true);
      binView.setUint16(42, 0, true);

      const gltfJson = {
        asset: { version: '2.0' },
        buffers: [
          {
            byteLength: 44,
            ...(opts?.externalUri ? { uri: opts.externalUri } : {}),
          },
        ],
        bufferViews: [
          {
            buffer: 0,
            byteOffset: 0,
            byteLength: opts?.posByteLength ?? 36,
          },
          {
            buffer: 0,
            byteOffset: 36,
            byteLength: 6,
            ...(opts?.indexByteStride !== undefined
              ? { byteStride: opts.indexByteStride }
              : {}),
          },
        ],
        accessors: [
          {
            bufferView: 0,
            componentType: 5126,
            count: opts?.posCount ?? 3,
            type: 'VEC3',
          },
          {
            bufferView: 1,
            componentType: 5123,
            count: 3,
            type: 'SCALAR',
          },
        ],
        meshes: [
          {
            primitives: [
              {
                attributes: { POSITION: 0 },
                indices: 1,
              },
            ],
          },
        ],
      };

      const rawJsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson));
      const jsonPad = (4 - (rawJsonBytes.byteLength % 4)) % 4;
      const jsonChunkLen = rawJsonBytes.byteLength + jsonPad;
      const totalLen = 12 + 8 + jsonChunkLen + 8 + 44;

      const out = new Uint8Array(totalLen);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, 0x46546c67, true); // "glTF"
      dv.setUint32(4, 2, true); // version 2
      dv.setUint32(8, totalLen, true);
      dv.setUint32(12, jsonChunkLen, true);
      dv.setUint32(16, 0x4e4f534a, true); // "JSON"
      out.set(rawJsonBytes, 20);
      for (let i = 0; i < jsonPad; i += 1) {
        out[20 + rawJsonBytes.byteLength + i] = 0x20;
      }
      const binHeaderOff = 20 + jsonChunkLen;
      dv.setUint32(binHeaderOff, 44, true);
      dv.setUint32(binHeaderOff + 4, 0x004e4942, true); // "BIN\0"
      out.set(new Uint8Array(binPayload), binHeaderOff + 8);
      return out;
    }

    it('extracts centered normalized VEC3 positions, UNSIGNED_SHORT indices, and unit face normals from valid binary GLB v2', () => {
      const glb = buildMinimalGlbV2Triangle();
      const mesh = extractGlbPreviewMesh(glb);
      assert.ok(mesh, 'Expected valid GLB v2 triangle mesh extraction');
      assert.equal(mesh.vertexCount, 3);
      assert.equal(mesh.triangleCount, 1);
      assert.equal(mesh.positions.length, 9);
      assert.equal(mesh.normals.length, 9);
      assert.deepEqual(Array.from(mesh.indices), [0, 1, 2]);

      // Bounding box must be centered at (0, 0, 0) and normalized to max half-extent 1.0
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < 3; i += 1) {
        const x = mesh.positions[i * 3]!;
        const y = mesh.positions[i * 3 + 1]!;
        const z = mesh.positions[i * 3 + 2]!;
        assert.ok(x >= -1.0001 && x <= 1.0001);
        assert.ok(y >= -1.0001 && y <= 1.0001);
        assert.ok(Math.abs(z) < 1e-5, `Expected centered z=0, got ${z}`);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);

        // Computed face normal for counter-clockwise XY triangle points along +Z (0, 0, 1)
        const nx = mesh.normals[i * 3]!;
        const ny = mesh.normals[i * 3 + 1]!;
        const nz = mesh.normals[i * 3 + 2]!;
        assert.ok(Math.abs(Math.hypot(nx, ny, nz) - 1) < 1e-4);
        assert.ok(nz > 0.99, `Expected +Z normal, got (${nx}, ${ny}, ${nz})`);
      }
      assert.ok(Math.abs(minY - -1) < 1e-4 && Math.abs(maxY - 1) < 1e-4);

      // Rejects external SSRF URI in GLB JSON, corrupt vertex index, and non-GLB bytes
      assert.equal(
        extractGlbPreviewMesh(
          buildMinimalGlbV2Triangle({
            externalUri: 'https://evil.example/exfil.bin',
          }),
        ),
        null,
      );
      assert.equal(
        extractGlbPreviewMesh(buildMinimalGlbV2Triangle({ corruptIndex: 9 })),
        null,
      );
      assert.equal(
        extractGlbPreviewMesh(
          buildMinimalGlbV2Triangle({ indexByteStride: -4 }),
        ),
        null,
      );
      assert.equal(
        extractGlbPreviewMesh(
          buildMinimalGlbV2Triangle({ posByteLength: 'evil' }),
        ),
        null,
      );
      assert.equal(
        extractGlbPreviewMesh(buildMinimalGlbV2Triangle({ posCount: 3.5 })),
        null,
      );
      assert.equal(extractGlbPreviewMesh(new Uint8Array([1, 2, 3, 4])), null);
    });

    it('decodes a Draco-compressed GLB with the self-hosted decoder and rejects it without one or when corrupt', async () => {
      const createDecoder = createRequire(__filename)(
        path.resolve(__dirname, '../../../../public/draco/draco_wasm_wrapper.js'),
      ) as () => Promise<DracoDecoderModule>;
      const draco = await createDecoder();
      // Same triangle as buildMinimalGlbV2Triangle, encoded with three's draco_encoder.js
      const payload = Buffer.from(
        'RFJBQ08CAgEBAAAAAwEAAQAAAQf/AREB/wAAAQAJAwAAAAAA8EEAAAAAAACAQAAAoEEAACBCAACAQAAAIEEAAAAAAACAQA==',
        'base64',
      );
      const buildDracoGlb = (data: Uint8Array): Uint8Array => {
        const json = Buffer.from(
          JSON.stringify({
            asset: { version: '2.0' },
            extensionsUsed: ['KHR_draco_mesh_compression'],
            extensionsRequired: ['KHR_draco_mesh_compression'],
            buffers: [{ byteLength: data.byteLength }],
            bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: data.byteLength }],
            accessors: [
              { componentType: 5126, count: 3, type: 'VEC3' },
              { componentType: 5123, count: 3, type: 'SCALAR' },
            ],
            meshes: [
              {
                primitives: [
                  {
                    attributes: { POSITION: 0 },
                    indices: 1,
                    extensions: {
                      KHR_draco_mesh_compression: {
                        bufferView: 0,
                        attributes: { POSITION: 0 },
                      },
                    },
                  },
                ],
              },
            ],
          }),
        );
        const jsonLen = Math.ceil(json.byteLength / 4) * 4;
        const binLen = Math.ceil(data.byteLength / 4) * 4;
        const out = Buffer.alloc(28 + jsonLen + binLen);
        out.write('glTF', 0, 'ascii');
        out.writeUInt32LE(2, 4);
        out.writeUInt32LE(out.byteLength, 8);
        out.writeUInt32LE(jsonLen, 12);
        out.write('JSON', 16, 'ascii');
        out.fill(0x20, 20, 20 + jsonLen);
        json.copy(out, 20);
        out.writeUInt32LE(binLen, 20 + jsonLen);
        out.write('BIN', 24 + jsonLen, 'ascii');
        out.set(data, 28 + jsonLen);
        return new Uint8Array(out);
      };

      const mesh = extractGlbPreviewMesh(buildDracoGlb(payload), draco);
      const plain = extractGlbPreviewMesh(buildMinimalGlbV2Triangle());
      assert.ok(mesh && plain);
      assert.equal(mesh.triangleCount, 1);
      const corners = (m: ExtractedGlbPreviewMesh) =>
        Array.from(m.indices, (i) =>
          Array.from(m.positions.slice(i * 3, i * 3 + 3), (v) => v.toFixed(3)).join(),
        ).sort();
      assert.deepEqual(corners(mesh), corners(plain));

      assert.equal(extractGlbPreviewMesh(buildDracoGlb(payload)), null);
      assert.equal(
        extractGlbPreviewMesh(buildDracoGlb(payload.subarray(0, 30)), draco),
        null,
      );
    });

    it('wires GARMENT_MODEL_3D_GLB and pure-WebGL2 GlbMiniOrbitPreview in CatalogMatrixTab', () => {
      assert.equal(MediaAssetType.GARMENT_MODEL_3D_GLB, 'GARMENT_MODEL_3D_GLB');
      const tabsDir = path.resolve(__dirname, '..');
      const previewSrc = fs.readFileSync(
        path.join(tabsDir, 'catalog/GlbMiniOrbitPreview.tsx'),
        'utf8',
      );
      const catalogSrc = fs.readFileSync(
        path.join(tabsDir, 'CatalogMatrixTab.tsx'),
        'utf8',
      );

      // Zero `three` import in admin-portal GlbMiniOrbitPreview
      assert.equal(/\bfrom\s+['"]three/.test(previewSrc), false);
      assert.ok(previewSrc.includes('inspectGlbBinaryHeaderAndJson'));
      assert.ok(previewSrc.includes("getContext('webgl2'"));

      // CatalogMatrixTab wires model3dUrl, <= 15 MB check, GARMENT_MODEL_3D_GLB upload, and GlbMiniOrbitPreview
      assert.ok(catalogSrc.includes('MediaAssetType.GARMENT_MODEL_3D_GLB'));
      assert.ok(catalogSrc.includes('GARMENT_MODEL_3D_MAX_SIZE_BYTES'));
      assert.ok(catalogSrc.includes('accept=".glb,model/gltf-binary"'));
      assert.ok(catalogSrc.includes("'/api/v1/admin/media/upload'"));
      assert.ok(catalogSrc.includes('<GlbMiniOrbitPreview'));
      assert.ok(catalogSrc.includes('model3dUrl'));
    });

    it('orders 10 parent + 29 child categories with parentSlug & productCount, sorts all 7 YAME_DESIGN_LINES canonically, and avoids 20/30/50 SPU fetch truncation', async () => {
      const { YAME_CATEGORY_HIERARCHY, YAME_DESIGN_LINES } = await import(
        '@atelier/contracts'
      );
      const { buildOrderedCategoryHierarchy, sortDesignLinesCanonically } =
        await import('./catalog-styling-meta-utils');

      const mockCategories = YAME_CATEGORY_HIERARCHY.flatMap((parent, pIdx) => {
        const parentId = `cat-parent-${parent.slug}`;
        const childRows = parent.children.map((child, cIdx) => ({
          id: `cat-child-${child.slug}`,
          parentId,
          parentSlug: parent.slug,
          slug: child.slug,
          name: child.name,
          sortOrder: (pIdx + 1) * 100 + cIdx,
          isActive: true,
          productCount: 3,
        }));
        return [
          {
            id: parentId,
            parentId: null,
            parentSlug: null,
            slug: parent.slug,
            name: parent.name,
            sortOrder: (pIdx + 1) * 10,
            isActive: true,
            productCount: childRows.length * 3,
          },
          ...childRows,
        ];
      });

      const hierarchy = buildOrderedCategoryHierarchy(mockCategories);
      assert.equal(hierarchy.rootCount, 10);
      assert.equal(hierarchy.childCount, 29);
      assert.equal(hierarchy.rows.length, 39);
      assert.equal(hierarchy.totalProductCount, 29 * 3);

      const teeChild = hierarchy.bySlug.get('ao-thun-co-tron');
      assert.ok(teeChild);
      assert.equal(teeChild.depth, 1);
      assert.equal(teeChild.parentSlug, 'ao-thun');
      assert.ok(teeChild.selectLabel.includes('↳'));
      assert.ok(teeChild.selectLabel.includes('/ao-thun-co-tron'));
      assert.ok(teeChild.selectLabel.includes('3 SPU'));

      const shuffledLines = [...YAME_DESIGN_LINES]
        .reverse()
        .map((line) => ({
          slug: line.slug === 'the-ceo' ? 'the-ceo-lich-lam' : line.slug,
          nameVi: line.nameVi,
        }));
      const sortedLines = sortDesignLinesCanonically(shuffledLines);
      assert.equal(sortedLines.length, 7);
      assert.deepEqual(
        sortedLines.map((l) => l.nameVi),
        YAME_DESIGN_LINES.map((l) => l.nameVi),
      );

      const tabsDir = path.resolve(__dirname, '..');
      const catalogTabSrc = fs.readFileSync(
        path.join(tabsDir, 'CatalogMatrixTab.tsx'),
        'utf8',
      );
      const categoryTabSrc = fs.readFileSync(
        path.join(tabsDir, 'CategorySizeChartTab.tsx'),
        'utf8',
      );
      assert.ok(catalogTabSrc.includes('pageSizeOptions={[10, 20, 50, 100]}'));
      assert.ok(categoryTabSrc.includes('pageSizeOptions: [10, 20, 50, 100]'));
      assert.equal(
        catalogTabSrc.includes('pageSize=20') ||
          catalogTabSrc.includes('pageSize=30') ||
          catalogTabSrc.includes('pageSize=50'),
        false,
      );

      // Wave 1 Phase 3: :3001 <-> :3000 3-photo sync (rackBackUrl), Slide-Over Drawers, focusedPage split & pure Vietnamese labels
      assert.ok(catalogTabSrc.includes('data-testid="catalog-open-create-drawer-btn"'));
      assert.ok(catalogTabSrc.includes('rackBackUrl'));
      assert.ok(catalogTabSrc.includes('focusedPage'));
      assert.equal(isPerfumeCategorySlug('nuoc-hoa-nam'), true);
      assert.equal(isPerfumeCategorySlug('ao-thun-co-tron'), false);

      const drawersSrc = fs.readFileSync(
        path.join(__dirname, 'CatalogProductEditAndVariantDrawers.tsx'),
        'utf8',
      );
      const mediaPanelsSrc = fs.readFileSync(
        path.join(__dirname, 'ProductSkuMatrixAndReviewsPanels.tsx'),
        'utf8',
      );
      const stylingSectionSrc = fs.readFileSync(
        path.join(__dirname, 'ModelStylingFabricSection.tsx'),
        'utf8',
      );
      const sizeSectionSrc = fs.readFileSync(
        path.join(__dirname, 'ProductSizeMeasurementsSection.tsx'),
        'utf8',
      );
      for (const leakedToken of [
        '(packQty)',
        '(volumeMl)',
        '(physicalWidthCm)',
        '(warrantyDays)',
        '(warrantyPolicy)',
        '(exchangePolicy)',
        '(outfitSlot)',
        '(genderAffinity)',
        '(fabricCompositionVi)',
        '(isTryonEnabled)',
        '(costPriceVnd)',
        '(sizeMeasurementsOverride)',
        '(lengthCm)',
        '(shoulderCm)',
        '(chestCm)',
        '(bustCm)',
        '(waistCm)',
        '(hipCm)',
        '(footLengthCm)',
      ]) {
        assert.equal(catalogTabSrc.includes(leakedToken), false);
        assert.equal(drawersSrc.includes(leakedToken), false);
        assert.equal(mediaPanelsSrc.includes(leakedToken), false);
        assert.equal(stylingSectionSrc.includes(leakedToken), false);
        assert.equal(sizeSectionSrc.includes(leakedToken), false);
      }
    });
  });

  describe('ProductSizeMeasurementsSection — khởi tạo thứ tự tự nhiên, chỉnh sửa ghi đè & khôi phục Bảng Size chuẩn', () => {
    it('khởi tạo bảng thông số từng Size theo đúng thứ tự tự nhiên S -> M -> L -> XL -> XXL, hiệu chỉnh phom F1..F5 và chuyển bustCm -> chestCm', async () => {
      const { FitType, SizeCode } = await import('@atelier/contracts');
      const {
        parseSizeChartOptionRows,
        resolveEffectiveProductSizeRows,
        serializeSizeMeasurementsOverridePayload,
      } = await import('./ProductSizeMeasurementsSection');

      const mockMensTopsChart = {
        id: 'chart-mens-tops',
        code: 'CHART_MENS_TOPS',
        name: 'Bảng Size Áo Nam Chuẩn',
        garmentCategory: 'TOPS',
        rows: parseSizeChartOptionRows({
          rows: [
            {
              sizeCode: 'XL',
              heightMinCm: 175,
              heightMaxCm: 183,
              weightMinKg: 75,
              weightMaxKg: 84,
              bustCm: 108,
              shoulderCm: 47,
              lengthCm: 73,
            },
            {
              sizeCode: 'S',
              heightMinCm: 162,
              heightMaxCm: 168,
              weightMinKg: 53,
              weightMaxKg: 60,
              bustCm: 96,
              shoulderCm: 43,
              lengthCm: 67,
            },
            {
              sizeCode: 'XXL',
              heightMinCm: 178,
              heightMaxCm: 188,
              weightMinKg: 84,
              weightMaxKg: 94,
              bustCm: 112,
              shoulderCm: 48.5,
              lengthCm: 75,
            },
            {
              sizeCode: 'L',
              heightMinCm: 172,
              heightMaxCm: 179,
              weightMinKg: 68,
              weightMaxKg: 75,
              bustCm: 104,
              shoulderCm: 45.5,
              lengthCm: 71,
            },
            {
              sizeCode: 'M',
              heightMinCm: 167,
              heightMaxCm: 174,
              weightMinKg: 60,
              weightMaxKg: 68,
              bustCm: 100,
              shoulderCm: 44,
              lengthCm: 69,
            },
          ],
        }),
      };

      const inherited = resolveEffectiveProductSizeRows({
        draftOverrideRows: null,
        selectedSizeChartId: 'chart-mens-tops',
        sizeCharts: [mockMensTopsChart],
        fitType: FitType.F5_BOXY_BAGGY,
        categorySlug: 'ao-thun-co-tron',
        productName: 'Áo Thun Nam Boxy F5 Cotton 240gsm',
        activeSizeCodes: ['L', 'M', 'S', 'XXL', 'XL'],
      });

      assert.equal(inherited.isCustomOverride, false);
      assert.equal(inherited.kind, 'TOP');
      assert.deepEqual(
        inherited.rows.map((r) => r.sizeCode),
        ['S', 'M', 'L', 'XL', 'XXL'],
      );
      // F5 Boxy adds +8 cm chest, +3 cm shoulder, +2 cm length to S (96 -> 104, 43 -> 46, 67 -> 69)
      assert.equal(inherited.rows[0]?.chestCm, 104);
      assert.equal(inherited.rows[0]?.shoulderCm, 46);
      assert.equal(inherited.rows[0]?.lengthCm, 69);

      // Chỉnh sửa 1 dòng tạo payload sizeMeasurementsOverride hợp lệ, sắp xếp chuẩn S -> XXL
      const customDraft = [...inherited.rows]
        .reverse()
        .map((row) =>
          row.sizeCode === SizeCode.S ? { ...row, lengthCm: 68.5 } : row,
        );
      const overriddenState = resolveEffectiveProductSizeRows({
        draftOverrideRows: customDraft,
        selectedSizeChartId: 'chart-mens-tops',
        sizeCharts: [mockMensTopsChart],
        fitType: FitType.F5_BOXY_BAGGY,
        categorySlug: 'ao-thun-co-tron',
        productName: 'Áo Thun Nam Boxy F5 Cotton 240gsm',
        activeSizeCodes: ['S', 'M', 'L', 'XL', 'XXL'],
      });
      assert.equal(overriddenState.isCustomOverride, true);

      const payload = serializeSizeMeasurementsOverridePayload(customDraft);
      assert.ok(Array.isArray(payload));
      assert.deepEqual(
        payload.map((r) => r.sizeCode),
        ['S', 'M', 'L', 'XL', 'XXL'],
      );
      assert.equal(payload[0]?.lengthCm, 68.5);
      assert.equal(payload[0]?.chestCm, 104);

      // Nút "Khôi phục theo Bảng Size chuẩn" đặt override = null -> payload = null & quay về kế thừa
      assert.equal(serializeSizeMeasurementsOverridePayload(null), null);
      assert.equal(serializeSizeMeasurementsOverridePayload([]), null);

      // Source UI guard: đủ testid, bọc overflow-x-auto w-full, nhãn 100% tiếng Việt tự nhiên
      const sizeSectionSrc = fs.readFileSync(
        path.join(__dirname, 'ProductSizeMeasurementsSection.tsx'),
        'utf8',
      );
      assert.ok(
        sizeSectionSrc.includes(
          'data-testid="admin-product-size-measurements-section"',
        ),
      );
      assert.ok(
        sizeSectionSrc.includes(
          'data-testid="admin-reset-size-override-btn"',
        ),
      );
      assert.ok(sizeSectionSrc.includes('overflow-x-auto w-full'));
      assert.ok(
        sizeSectionSrc.includes('Thông số kích thước theo từng Size (cm / kg)'),
      );
      assert.ok(sizeSectionSrc.includes('Đang kế thừa Bảng Size chuẩn'));
      assert.ok(sizeSectionSrc.includes('Đang áp dụng thông số riêng của mẫu'));
      assert.ok(sizeSectionSrc.includes('Khôi phục theo Bảng Size chuẩn'));
    });
  });
});
