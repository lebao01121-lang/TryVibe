import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RMA_CUSTOMER_NOTE_MAX_LEN,
  RmaExchangeMode,
  RmaReasonCode,
  RmaType,
} from '@atelier/contracts';
import {
  buildCreateRmaPayload,
  filterEligibleExchangeSkus,
  formatExchangePriceDiffVi,
  formatExchangeSkuOptionLabel,
  formatExchangeStockVi,
  pickDefaultTargetSkuId,
  requiresTargetSku,
  type ExchangeSkuInput,
} from './rma-payload';

const SKU_BLACK_M = '11111111-1111-4111-8111-111111111111';
const SKU_BLACK_L = '22222222-2222-4222-8222-222222222222';
const SKU_BLACK_S = '33333333-3333-4333-8333-333333333333';
const SKU_CREAM_M = '44444444-4444-4444-8444-444444444444';
const SKU_CREAM_L = '55555555-5555-4555-8555-555555555555';
const SKU_INACTIVE = '66666666-6666-4666-8666-666666666666';

const SAMPLE_SKUS: ExchangeSkuInput[] = [
  {
    id: SKU_BLACK_S,
    skuCode: 'TV-BLZ-BLK-S',
    sizeCode: 'S',
    sizeName: 'S',
    colorName: 'Đen Tuyền',
    variantId: 'var-black',
    salePriceVnd: 1_850_000,
    inStock: false,
    availableQty: 0,
    isActive: true,
  },
  {
    id: SKU_BLACK_M,
    skuCode: 'TV-BLZ-BLK-M',
    sizeCode: 'M',
    sizeName: 'M',
    colorName: 'Đen Tuyền',
    variantId: 'var-black',
    salePriceVnd: 1_850_000,
    inStock: true,
    availableQty: 6,
    isActive: true,
  },
  {
    id: SKU_BLACK_L,
    skuCode: 'TV-BLZ-BLK-L',
    sizeCode: 'L',
    sizeName: 'L',
    colorName: 'Đen Tuyền',
    variantId: 'var-black',
    salePriceVnd: 1_950_000,
    inStock: true,
    availableQty: 4,
    isActive: true,
  },
  {
    id: SKU_CREAM_M,
    skuCode: 'TV-BLZ-CRM-M',
    sizeCode: 'M',
    sizeName: 'M',
    colorName: 'Kem Ngà',
    variantId: 'var-cream',
    salePriceVnd: 1_850_000,
    inStock: true,
    availableQty: 3,
    isActive: true,
  },
  {
    id: SKU_CREAM_L,
    skuCode: 'TV-BLZ-CRM-L',
    sizeCode: 'L',
    sizeName: 'L',
    colorName: 'Kem Ngà',
    variantId: 'var-cream',
    salePriceVnd: 1_750_000,
    inStock: true,
    availableQty: 2,
    isActive: true,
  },
  {
    id: SKU_INACTIVE,
    skuCode: 'TV-BLZ-OLD-XL',
    sizeCode: 'XL',
    sizeName: 'XL',
    colorName: 'Đen Tuyền',
    variantId: 'var-black',
    salePriceVnd: 1_850_000,
    inStock: true,
    availableQty: 5,
    isActive: false,
  },
  {
    id: 'not-a-valid-uuid',
    skuCode: 'TV-BLZ-BAD-XL',
    sizeCode: 'XL',
    sizeName: 'XL',
    colorName: 'Đen Tuyền',
    variantId: 'var-black',
    salePriceVnd: 1_850_000,
    inStock: true,
    availableQty: 5,
    isActive: true,
  },
];

describe('requiresTargetSku', () => {
  it('returns true for SIZE_EXCHANGE and COLOR_EXCHANGE, false for RETURN_REFUND and WARRANTY_REPAIR', () => {
    assert.equal(requiresTargetSku(RmaType.SIZE_EXCHANGE), true);
    assert.equal(requiresTargetSku(RmaType.COLOR_EXCHANGE), true);
    assert.equal(requiresTargetSku(RmaType.RETURN_REFUND), false);
    assert.equal(requiresTargetSku(RmaType.WARRANTY_REPAIR), false);
  });
});

describe('filterEligibleExchangeSkus', () => {
  it('excludes currentSkuId, inactive SKUs, and invalid UUIDs, and prefers same color for SIZE_EXCHANGE', () => {
    const eligible = filterEligibleExchangeSkus(
      SAMPLE_SKUS,
      SKU_BLACK_M,
      RmaType.SIZE_EXCHANGE,
    );

    assert.deepEqual(
      eligible.map((s) => s.id),
      [SKU_BLACK_L, SKU_BLACK_S],
    );
    assert.equal(eligible[0].availableQty, 4);
    assert.equal(eligible[0].priceDiffVnd, 100_000);
    assert.equal(eligible[0].inStock, true);
    assert.equal(eligible[0].matchesStrictPreference, true);

    assert.equal(eligible[1].availableQty, 0);
    assert.equal(eligible[1].priceDiffVnd, 0);
    assert.equal(eligible[1].inStock, false);

    assert.equal(pickDefaultTargetSkuId(eligible), SKU_BLACK_L);
  });

  it('prefers different color (and matching size first) for COLOR_EXCHANGE', () => {
    const eligible = filterEligibleExchangeSkus(
      SAMPLE_SKUS,
      SKU_BLACK_M,
      RmaType.COLOR_EXCHANGE,
    );

    assert.deepEqual(
      eligible.map((s) => s.id),
      [SKU_CREAM_M, SKU_CREAM_L],
    );
    assert.equal(eligible[0].priceDiffVnd, 0);
    assert.equal(eligible[1].priceDiffVnd, -100_000);
    assert.equal(eligible[0].matchesStrictPreference, true);
    assert.equal(pickDefaultTargetSkuId(eligible), SKU_CREAM_M);
  });

  it('falls back to other active SKUs of the product when strict color filter is empty', () => {
    const onlyOtherColor: ExchangeSkuInput[] = [
      SAMPLE_SKUS[1], // current: Black M
      SAMPLE_SKUS[3], // Cream M
    ];
    const sizeFallback = filterEligibleExchangeSkus(
      onlyOtherColor,
      SKU_BLACK_M,
      RmaType.SIZE_EXCHANGE,
    );
    assert.equal(sizeFallback.length, 1);
    assert.equal(sizeFallback[0].id, SKU_CREAM_M);
    assert.equal(sizeFallback[0].matchesStrictPreference, false);

    const onlySameColor: ExchangeSkuInput[] = [
      SAMPLE_SKUS[1], // current: Black M
      SAMPLE_SKUS[2], // Black L
    ];
    const colorFallback = filterEligibleExchangeSkus(
      onlySameColor,
      SKU_BLACK_M,
      RmaType.COLOR_EXCHANGE,
    );
    assert.equal(colorFallback.length, 1);
    assert.equal(colorFallback[0].id, SKU_BLACK_L);
    assert.equal(colorFallback[0].matchesStrictPreference, false);
  });

  it('returns empty list for RETURN_REFUND and formats stock/price labels accurately', () => {
    const none = filterEligibleExchangeSkus(
      SAMPLE_SKUS,
      SKU_BLACK_M,
      RmaType.RETURN_REFUND,
    );
    assert.deepEqual(none, []);

    const [skuL, skuS] = filterEligibleExchangeSkus(
      SAMPLE_SKUS,
      SKU_BLACK_M,
      RmaType.SIZE_EXCHANGE,
    );
    assert.equal(formatExchangeStockVi(skuL), 'Còn 4 sp');
    assert.equal(formatExchangeStockVi(skuS), 'Hết hàng');
    assert.equal(formatExchangePriceDiffVi(0), 'Không đổi giá');
    assert.match(formatExchangePriceDiffVi(100_000), /^\+100[.,]000₫$/);
    assert.match(formatExchangePriceDiffVi(-100_000), /^-100[.,]000₫$/);
    assert.match(
      formatExchangeSkuOptionLabel(skuL),
      /Size L · Đen Tuyền · TV-BLZ-BLK-L · Còn 4 sp/,
    );
  });
});

describe('buildCreateRmaPayload', () => {
  it('rejects missing or invalid targetSkuId for SIZE_EXCHANGE and COLOR_EXCHANGE', () => {
    const missingSize = buildCreateRmaPayload({
      orderItemId: 'oi-1',
      qty: 1,
      type: RmaType.SIZE_EXCHANGE,
      exchangeMode: RmaExchangeMode.INSTANT_2WAY,
      reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
      targetSkuId: '',
      customerNote: 'Mặc hơi chật',
    });
    assert.equal(missingSize.ok, false);
    if (!missingSize.ok) {
      assert.match(missingSize.error, /size \/ màu/i);
    }

    const invalidColor = buildCreateRmaPayload({
      orderItemId: 'oi-1',
      qty: 1,
      type: RmaType.COLOR_EXCHANGE,
      exchangeMode: RmaExchangeMode.STANDARD_QC,
      reasonCode: RmaReasonCode.SAI_MAU_MO_TA,
      targetSkuId: 'sku-not-a-uuid',
      customerNote: 'Muốn đổi sang màu kem',
    });
    assert.equal(invalidColor.ok, false);
    if (!invalidColor.ok) {
      assert.match(invalidColor.error, /không hợp lệ/i);
    }
  });

  it('includes valid UUID targetSkuId for SIZE_EXCHANGE and COLOR_EXCHANGE and clamps note to 300 chars', () => {
    const longNote = `   ${'a'.repeat(RMA_CUSTOMER_NOTE_MAX_LEN + 45)}   `;
    const res = buildCreateRmaPayload({
      orderItemId: 'oi-123',
      qty: 1,
      type: RmaType.SIZE_EXCHANGE,
      exchangeMode: RmaExchangeMode.INSTANT_2WAY,
      reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
      targetSkuId: `  ${SKU_BLACK_L}  `,
      customerNote: longNote,
      evidencePhotoUrls: [
        'https://cdn.example.com/a.jpg',
        'https://cdn.example.com/a.jpg',
        '  ',
      ],
    });

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.payload.orderItemId, 'oi-123');
      assert.equal(res.payload.targetSkuId, SKU_BLACK_L);
      assert.equal(res.payload.type, RmaType.SIZE_EXCHANGE);
      assert.equal(res.payload.exchangeMode, RmaExchangeMode.INSTANT_2WAY);
      assert.equal(res.payload.customerNote.length, RMA_CUSTOMER_NOTE_MAX_LEN);
      assert.deepEqual(res.payload.evidencePhotoUrls, [
        'https://cdn.example.com/a.jpg',
      ]);
    }
  });

  it('omits targetSkuId completely and forces STANDARD_QC for RETURN_REFUND', () => {
    const res = buildCreateRmaPayload({
      orderItemId: 'oi-999',
      qty: 1,
      type: RmaType.RETURN_REFUND,
      exchangeMode: RmaExchangeMode.INSTANT_2WAY,
      reasonCode: RmaReasonCode.LOI_SAN_XUAT,
      targetSkuId: SKU_BLACK_L,
      customerNote: '  Đường chỉ bị bung ở tay áo  ',
      evidencePhotoUrls: ['https://cdn.example.com/defect.webp'],
    });

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal('targetSkuId' in res.payload, false);
      assert.equal(res.payload.exchangeMode, RmaExchangeMode.STANDARD_QC);
      assert.equal(res.payload.customerNote, 'Đường chỉ bị bung ở tay áo');
      assert.deepEqual(res.payload.evidencePhotoUrls, [
        'https://cdn.example.com/defect.webp',
      ]);
    }
  });

  it('forces STANDARD_QC, defaults LOI_SAN_XUAT, and omits targetSkuId for 365-day WARRANTY_REPAIR', () => {
    assert.deepEqual(
      filterEligibleExchangeSkus(SAMPLE_SKUS, SKU_BLACK_M, RmaType.WARRANTY_REPAIR),
      [],
    );

    const warrantyRes = buildCreateRmaPayload({
      orderItemId: 'oi-365',
      qty: 1,
      type: RmaType.WARRANTY_REPAIR,
      exchangeMode: RmaExchangeMode.INSTANT_2WAY,
      reasonCode: RmaReasonCode.SAI_KICH_CO_CHAT,
      targetSkuId: SKU_BLACK_L,
      customerNote: 'Khóa kéo áo khoác bị kẹt sau 3 tháng sử dụng',
    });

    assert.equal(warrantyRes.ok, true);
    if (warrantyRes.ok) {
      assert.equal('targetSkuId' in warrantyRes.payload, false);
      assert.equal(warrantyRes.payload.type, RmaType.WARRANTY_REPAIR);
      assert.equal(warrantyRes.payload.exchangeMode, RmaExchangeMode.STANDARD_QC);
      assert.equal(warrantyRes.payload.reasonCode, RmaReasonCode.LOI_SAN_XUAT);
    }
  });
});
