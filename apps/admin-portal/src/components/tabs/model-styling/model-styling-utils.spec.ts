import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
  GenderAffinity,
  ModelGender,
  OutfitSlot,
  Role,
  computeModelComboHash,
} from '@atelier/contracts';
import { canAccessAdminTab } from '@/lib/admin-navigation';
import {
  STUDIO_PREBAKE_POLL_INTERVAL_MS,
  applyPresetSlotSelection,
  canAccessModelStylingStudio,
  clampPercent,
  computePointerPercent,
  computePrebakeMatrixPreview,
  createEmptyPresetSlotsDraft,
  filterGenderCompatibleProducts,
  formatPublishGateErrorVi,
} from './model-styling-utils';

describe('model-styling-utils (Chặng 3.3 Admin Model Styling Studio)', () => {
  it('canAccessModelStylingStudio & navigation RBAC: chỉ cho SUPER_ADMIN và CATALOG_AI_OPERATOR, chặn ORDER_STAFF, WAREHOUSE_MANAGER, CUSTOMER', () => {
    assert.equal(canAccessModelStylingStudio([Role.SUPER_ADMIN]), true);
    assert.equal(canAccessModelStylingStudio([Role.CATALOG_AI_OPERATOR]), true);
    assert.equal(canAccessModelStylingStudio([Role.ORDER_STAFF]), false);
    assert.equal(canAccessModelStylingStudio([Role.WAREHOUSE_MANAGER]), false);
    assert.equal(canAccessModelStylingStudio([Role.CUSTOMER]), false);
    assert.equal(canAccessModelStylingStudio([]), false);

    // Đồng bộ kiểm tra với admin-navigation.ts
    assert.equal(
      canAccessAdminTab([Role.SUPER_ADMIN], 'model-styling-studio'),
      true,
    );
    assert.equal(
      canAccessAdminTab([Role.CATALOG_AI_OPERATOR], 'model-styling-studio'),
      true,
    );
    assert.equal(
      canAccessAdminTab([Role.ORDER_STAFF], 'model-styling-studio'),
      false,
    );
    assert.equal(
      canAccessAdminTab([Role.WAREHOUSE_MANAGER], 'model-styling-studio'),
      false,
    );
    assert.equal(
      canAccessAdminTab([Role.CUSTOMER], 'model-styling-studio'),
      false,
    );

    // Guardrail verify:ui: chu kỳ poll Pre-bake luôn >= 5000ms
    assert.ok(STUDIO_PREBAKE_POLL_INTERVAL_MS >= 5000);
  });

  it('clampPercent & computePointerPercent: kẹp tọa độ kéo-thả Hotspot / Anchor chính xác trong [2, 98]', () => {
    assert.equal(clampPercent(-15), 2);
    assert.equal(clampPercent(1.5), 2);
    assert.equal(clampPercent(50.126), 50.13);
    assert.equal(clampPercent(99.9), 98);
    assert.equal(clampPercent(Number.NaN), 50);

    const rect = { left: 100, top: 200, width: 300, height: 400 };
    assert.deepEqual(computePointerPercent(250, 400, rect), {
      xPct: 50,
      yPct: 50,
    });
    assert.deepEqual(computePointerPercent(0, 1000, rect), {
      xPct: 2,
      yPct: 98,
    });
    assert.deepEqual(computePointerPercent(450, 150, rect), {
      xPct: 98,
      yPct: 2,
    });
    assert.deepEqual(
      computePointerPercent(175, 300, { left: 0, top: 0, width: 0, height: 0 }),
      { xPct: 50, yPct: 50 },
    );
  });

  it('applyPresetSlotSelection: chọn ONE_PIECE tự gỡ TOP+BOTTOM; chọn TOP hoặc BOTTOM tự gỡ ONE_PIECE; OUTERWEAR & ACCESSORY giữ nguyên', () => {
    const start = {
      ...createEmptyPresetSlotsDraft(),
      topProductId: 'prod-top-01',
      bottomProductId: 'prod-bottom-01',
      outerwearProductId: 'prod-blazer-01',
      accessoryProductId: 'prod-clutch-01',
    };

    // Chọn ONE_PIECE -> tự gỡ TOP + BOTTOM, giữ OUTERWEAR + ACCESSORY
    const withOnePiece = applyPresetSlotSelection(
      start,
      OutfitSlot.ONE_PIECE,
      'prod-dress-01',
    );
    assert.equal(withOnePiece.onePieceProductId, 'prod-dress-01');
    assert.equal(withOnePiece.topProductId, null);
    assert.equal(withOnePiece.bottomProductId, null);
    assert.equal(withOnePiece.outerwearProductId, 'prod-blazer-01');
    assert.equal(withOnePiece.accessoryProductId, 'prod-clutch-01');

    // Chọn TOP -> tự gỡ ONE_PIECE
    const backToTop = applyPresetSlotSelection(
      withOnePiece,
      OutfitSlot.TOP,
      'prod-shirt-02',
    );
    assert.equal(backToTop.topProductId, 'prod-shirt-02');
    assert.equal(backToTop.onePieceProductId, null);
    assert.equal(backToTop.outerwearProductId, 'prod-blazer-01');

    // Chọn BOTTOM khi đang mặc ONE_PIECE -> tự gỡ ONE_PIECE
    const backToBottom = applyPresetSlotSelection(
      withOnePiece,
      OutfitSlot.BOTTOM,
      'prod-trouser-02',
    );
    assert.equal(backToBottom.bottomProductId, 'prod-trouser-02');
    assert.equal(backToBottom.onePieceProductId, null);
    assert.equal(backToBottom.accessoryProductId, 'prod-clutch-01');
    // Chọn FOOTWEAR -> giữ nguyên các khe trang phục khác
    const withFootwear = applyPresetSlotSelection(
      backToBottom,
      OutfitSlot.FOOTWEAR,
      'prod-loafer-42',
    );
    assert.equal(withFootwear.footwearProductId, 'prod-loafer-42');
    assert.equal(withFootwear.bottomProductId, 'prod-trouser-02');
    assert.equal(withFootwear.accessoryProductId, 'prod-clutch-01');
  });

  it('filterGenderCompatibleProducts: giữ sản phẩm Nam (MALE) & UNISEX cho Người mẫu Nam Studio', () => {
    const products = [
      { id: 'p-m1', title: 'Áo Polo Nam Pique', genderAffinity: GenderAffinity.MALE },
      { id: 'p-m2', title: 'Sơ mi Nam Oxford', genderAffinity: GenderAffinity.MALE },
      {
        id: 'p-u',
        title: 'Balo Nam Chống Nước',
        genderAffinity: GenderAffinity.UNISEX,
      },
    ];

    const maleCompatible = filterGenderCompatibleProducts(
      products,
      ModelGender.MALE,
    );
    assert.deepEqual(
      maleCompatible.map((p) => p.id),
      ['p-m1', 'p-m2', 'p-u'],
    );
  });

  it('computePrebakeMatrixPreview: đếm chính xác tổ hợp hợp lệ, bỏ qua comboHash đã có trong existingComboHashes (0 GPU) và tuân thủ giới hạn 60', () => {
    const studioModelId = '11111111-1111-4111-8111-111111111111';
    const existingHash = computeModelComboHash({
      studioModelId,
      topProductId: 'top-1',
      bottomProductId: 'bot-1',
      onePieceProductId: null,
      outerwearProductId: null,
    });

    // Base: top-1 + bot-1; thêm 2 áo (top-2, top-3) + 1 quần (bot-2) + 1 áo khoác (out-1)
    // => 3 tops * 2 bottoms * 2 outerwears (null, out-1) = 12 tổ hợp hợp lệ
    const preview = computePrebakeMatrixPreview({
      studioModelId,
      baseSlots: {
        topProductId: 'top-1',
        bottomProductId: 'bot-1',
      },
      candidateTopIds: ['top-2', 'top-3'],
      candidateBottomIds: ['bot-2'],
      candidateOuterwearIds: ['out-1'],
      existingComboHashes: new Set([existingHash]),
    });

    assert.equal(preview.rawTotalCombos, 12);
    assert.equal(preview.totalValidCombos, 12);
    assert.equal(preview.alreadyCachedCount, 1);
    assert.equal(preview.newQueueCount, 11);
    assert.equal(preview.cappedByLimit, false);
    assert.equal(preview.truncatedCount, 0);

    // Kiểm tra giới hạn cứng 60 tổ hợp (ADMIN_PREBAKE_MAX_COMBOS_LIMIT)
    const manyTops = Array.from({ length: 10 }, (_, idx) => `top-${idx + 1}`);
    const manyBottoms = Array.from({ length: 10 }, (_, idx) => `bot-${idx + 1}`);
    const capped = computePrebakeMatrixPreview({
      studioModelId,
      candidateTopIds: manyTops,
      candidateBottomIds: manyBottoms,
      maxCombos: 999,
    });

    assert.equal(capped.rawTotalCombos, 100);
    assert.equal(capped.maxCombosLimit, ADMIN_PREBAKE_MAX_COMBOS_LIMIT);
    assert.equal(capped.totalValidCombos, 60);
    assert.equal(capped.cappedByLimit, true);
    assert.equal(capped.truncatedCount, 40);
    assert.equal(capped.newQueueCount, 60);
  });

  it('formatPublishGateErrorVi: dịch chuẩn 3 mã lỗi Publish Gate sang tiếng Việt rõ ràng', () => {
    const expiredMsg = formatPublishGateErrorVi({
      code: 'LICENSE_EXPIRED_IN_PRESET',
      details: { expiredProductIds: ['prod-dress-01'] },
    });
    assert.match(expiredMsg, /Bản quyền hết hạn/i);
    assert.match(expiredMsg, /prod-dress-01/);

    const genderMsg = formatPublishGateErrorVi({
      code: 'MODEL_GARMENT_GENDER_MISMATCH',
    });
    assert.match(genderMsg, /trái giới tính/i);
    assert.match(genderMsg, /UNISEX/);

    const unpublishedMsg = formatPublishGateErrorVi({
      code: 'PRESET_PRODUCT_NOT_PUBLISHED',
      details: { unpublishedProductIds: ['prod-draft-99'] },
    });
    assert.match(unpublishedMsg, /chưa ở trạng thái Đã xuất bản/i);
    assert.match(unpublishedMsg, /prod-draft-99/);
  });
});
