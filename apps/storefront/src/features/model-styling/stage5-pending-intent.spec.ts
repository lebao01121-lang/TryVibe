import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  GenderAffinity,
  LookbookPresetStatus,
  ModelGender,
  OutfitOccasion,
  OutfitSlot,
  TryOnMode,
  type StudioModelDto,
} from '@atelier/contracts';
import {
  AUTH_GATE_OPEN_EVENT,
  MODEL_STYLING_DRAFT_STORAGE_KEY,
  PENDING_INTENT_STORAGE_KEY,
  PENDING_INTENT_TTL_MS,
  clearConsumedModelStylingIntentLedger,
  clearModelStylingDraftSnapshot,
  clearPendingServiceIntent,
  consumeModelStylingDraftSnapshot,
  consumePendingModelStylingIntentOnce,
  consumePendingServiceIntent,
  describePendingIntentForGate,
  isModelStylingPendingIntent,
  readModelStylingDraftSnapshot,
  readPendingServiceIntent,
  requireStorefrontAuthForService,
  sanitizeCallbackPath,
  saveModelStylingDraftSnapshot,
  savePendingServiceIntent,
  type AuthGateOpenRequestDetail,
  type ModelStylingPendingIntentType,
  type ModelStylingSnapshot,
} from '../../lib/auth-gate';
import { buildLoginCallbackTarget } from '../../middleware';
import type {
  StorefrontLookbookPresetDto,
  StorefrontWardrobeCandidateDto,
} from './storefront-model-styling-api';
import {
  applyModelStylingSnapshotSlotOverrides,
  buildOpenTryOnOptionsFromSlots,
  buildOutfitTryOnPayload,
  buildSlotCardsFromResolvedProducts,
  computeCheckedBundleSummary,
  resolveInitialBootstrapSelection,
} from './unified-model-styling-state';

class MemoryStorage implements Storage {
  private readonly store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

const MALE_MODEL_LABEL = 'Mẫu Nam · 178 CM · 70 KG';
const SAMPLE_COMBO_HASH = 'c'.repeat(64);

function createMaleFiveSlotSnapshot(createdAt: number): ModelStylingSnapshot {
  return {
    activePresetId: 'preset-male-autumn-01',
    activeStudioModelId: 'model-male-178',
    activeModelGender: 'MALE',
    genderSwitchMode: 'AUTO',
    viewSide: 'FRONT',
    slots: {
      [OutfitSlot.TOP]: {
        productId: 'prod-male-shirt-poplin',
        skuId: 'sku-male-shirt-l',
        sizeCode: 'L',
        colorName: 'Trắng Ngà',
        checkedForCart: true,
      },
      [OutfitSlot.BOTTOM]: {
        productId: 'prod-male-trouser-wool',
        skuId: 'sku-male-trouser-l',
        sizeCode: 'L',
        colorName: 'Xám Than',
        checkedForCart: true,
      },
      [OutfitSlot.OUTERWEAR]: {
        productId: 'prod-male-blazer-cashmere',
        skuId: 'sku-male-blazer-l',
        sizeCode: 'L',
        colorName: 'Nâu Espresso',
        checkedForCart: true,
      },
      [OutfitSlot.ACCESSORY]: {
        productId: 'prod-unisex-belt-leather',
        skuId: 'sku-belt-os',
        sizeCode: 'OS',
        colorName: 'Đen Tuyền',
        checkedForCart: false,
      },
    },
    returnPath: '/phoi-do?preset=preset-male-autumn-01&productId=prod-male-shirt-poplin',
    createdAt,
  };
}

function makeCandidate(
  overrides: Partial<StorefrontWardrobeCandidateDto> & {
    productId: string;
    outfitSlot: OutfitSlot;
    title: string;
  },
): StorefrontWardrobeCandidateDto {
  return {
    slug: overrides.slug ?? `${overrides.productId}-slug`,
    categorySlug: overrides.categorySlug ?? 'thoi-trang',
    categoryName: overrides.categoryName ?? 'Thời trang',
    genderAffinity: overrides.genderAffinity ?? GenderAffinity.MALE,
    minPriceVnd: overrides.minPriceVnd ?? 1_800_000,
    imageUrl: overrides.imageUrl ?? `/assets/${overrides.productId}.webp`,
    backImageUrl: overrides.backImageUrl ?? null,
    fabricCloseupUrl: `/assets/${overrides.productId}-macro.webp`,
    fabricCompositionVi: '100% Len Merino Ý',
    accessoryCutoutUrl: overrides.accessoryCutoutUrl ?? null,
    physicalWidthCm: overrides.physicalWidthCm ?? null,
    occasionSlugs: [],
    seasonSlugs: [],
    inStock: overrides.inStock ?? true,
    totalAvailableQty: overrides.totalAvailableQty ?? 5,
    skus: overrides.skus ?? [],
    ...overrides,
  };
}

describe('Chặng 5.1 & 5.4a — PendingIntent (4 Actions), DWELL_TIMEOUT Draft, OutfitTryOnPayload & Navigation Sync', () => {
  let originalWindow: unknown;
  let sessionStorageMock: MemoryStorage;
  let localStorageMock: MemoryStorage;
  let dispatchedEvents: Array<{ type: string; detail: unknown }>;

  beforeEach(() => {
    originalWindow = (globalThis as { window?: unknown }).window;
    sessionStorageMock = new MemoryStorage();
    localStorageMock = new MemoryStorage();
    dispatchedEvents = [];

    const mockWindow = {
      sessionStorage: sessionStorageMock,
      localStorage: localStorageMock,
      location: {
        pathname: '/phoi-do',
        search: '?preset=preset-male-autumn-01&productId=prod-male-shirt-poplin',
        protocol: 'http:',
      },
      dispatchEvent(event: Event) {
        dispatchedEvents.push({
          type: event.type,
          detail: (event as CustomEvent).detail,
        });
        return true;
      },
    };

    (globalThis as { window?: unknown }).window = mockWindow;
    clearPendingServiceIntent();
    clearModelStylingDraftSnapshot();
    clearConsumedModelStylingIntentLedger();
  });

  afterEach(() => {
    clearPendingServiceIntent();
    clearModelStylingDraftSnapshot();
    clearConsumedModelStylingIntentLedger();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('DoD 1a: Lưu nguyên vẹn ModelStylingSnapshot (Mẫu Nam · 178 CM · 70 KG, 5 khe, Size L, genderSwitchMode) vào tv_pending_intent_v1 cho cả 4 hành động', () => {
    const now = 1_760_000_000_000;
    const snapshot = createMaleFiveSlotSnapshot(now);

    const cases: ReadonlyArray<{
      type: ModelStylingPendingIntentType;
      extra: Record<string, unknown>;
    }> = [
      {
        type: 'MODEL_STYLING_RENDER_COMBO',
        extra: { qualityMode: 'fast', forceRerender: false },
      },
      {
        type: 'MODEL_STYLING_ADD_BUNDLE_CART',
        extra: { checkedCount: 3, openCartDrawer: true, giftNote: 'Tặng anh' },
      },
      {
        type: 'MODEL_STYLING_SAVE_OUTFIT',
        extra: {
          titleVi: 'Set Công Sở Nam Thu Đông',
          occasion: OutfitOccasion.CONG_SO,
          previewImageUrl: '/assets/male-combo.webp',
        },
      },
      {
        type: 'MODEL_STYLING_PERSONAL_TRYON',
        extra: { itemCount: 3 },
      },
    ];

    for (const testCase of cases) {
      clearPendingServiceIntent();
      dispatchedEvents = [];

      const blocked = requireStorefrontAuthForService({
        type: testCase.type,
        snapshot,
        comboHash: SAMPLE_COMBO_HASH,
        modelLabel: MALE_MODEL_LABEL,
        productTitle: 'Set Công Sở Nam Thu Đông',
        returnPath: snapshot.returnPath,
        createdAt: now,
        ...testCase.extra,
      } as Parameters<typeof requireStorefrontAuthForService>[0]);

      assert.equal(blocked, false, `${testCase.type} must block guest action`);

      // Verify raw sessionStorage under tv_pending_intent_v1
      const rawStored = sessionStorageMock.getItem(PENDING_INTENT_STORAGE_KEY);
      assert.ok(rawStored, `${testCase.type} must persist in tv_pending_intent_v1`);

      const readBack = readPendingServiceIntent(now + 1000);
      assert.ok(readBack && isModelStylingPendingIntent(readBack));
      assert.equal(readBack.type, testCase.type);
      assert.ok(
        typeof readBack.intentToken === 'string' && readBack.intentToken.length >= 8,
        `${testCase.type} must have a generated intentToken`,
      );
      assert.equal(readBack.modelLabel, MALE_MODEL_LABEL);
      assert.equal(readBack.snapshot.activeModelGender, 'MALE');
      assert.equal(readBack.snapshot.activeStudioModelId, 'model-male-178');
      assert.equal(readBack.snapshot.genderSwitchMode, 'AUTO');
      assert.equal(readBack.snapshot.slots[OutfitSlot.TOP]?.sizeCode, 'L');
      assert.equal(
        readBack.snapshot.slots[OutfitSlot.TOP]?.skuId,
        'sku-male-shirt-l',
      );
      assert.equal(readBack.snapshot.slots[OutfitSlot.BOTTOM]?.sizeCode, 'L');
      assert.equal(readBack.snapshot.slots[OutfitSlot.OUTERWEAR]?.sizeCode, 'L');
      assert.equal(
        readBack.snapshot.slots[OutfitSlot.ACCESSORY]?.checkedForCart,
        false,
      );

      // Gate event was dispatched with the exact saved intent
      const openEvt = dispatchedEvents.find(
        (evt) => evt.type === AUTH_GATE_OPEN_EVENT,
      );
      assert.ok(openEvt, 'Must dispatch AUTH_GATE_OPEN_EVENT');
      const detail = openEvt.detail as AuthGateOpenRequestDetail;
      assert.equal(detail.reason, 'SERVICE_ACTION');
      assert.equal(detail.intent?.type, testCase.type);

      // Gate copy description is localized Vietnamese
      const gateCopy = describePendingIntentForGate(readBack);
      assert.ok(gateCopy.headline.length > 10);
      assert.ok(gateCopy.actionBadge.length > 3);
    }
  });

  it('DoD 1b: consumePendingModelStylingIntentOnce tiêu thụ đúng 1 lần duy nhất (gọi lần 2 & StrictMode replay trả null) và bảo toàn intent cũ', () => {
    const now = 1_760_000_000_000;
    const snapshot = createMaleFiveSlotSnapshot(now);

    const saved = savePendingServiceIntent({
      type: 'MODEL_STYLING_ADD_BUNDLE_CART',
      snapshot,
      comboHash: SAMPLE_COMBO_HASH,
      checkedCount: 3,
      modelLabel: MALE_MODEL_LABEL,
      returnPath: snapshot.returnPath,
      createdAt: now,
    });

    assert.ok(saved.intentToken);

    // First consumption succeeds after login/OAuth
    const firstConsume = consumePendingModelStylingIntentOnce(
      saved.intentToken,
      now + 5000,
    );
    assert.ok(firstConsume);
    assert.equal(firstConsume.type, 'MODEL_STYLING_ADD_BUNDLE_CART');
    assert.equal(firstConsume.snapshot.activeModelGender, 'MALE');
    assert.equal(firstConsume.snapshot.slots[OutfitSlot.TOP]?.sizeCode, 'L');
    assert.equal(sessionStorageMock.getItem(PENDING_INTENT_STORAGE_KEY), null);

    // Second call (React StrictMode double effect) MUST return null
    const secondConsume = consumePendingModelStylingIntentOnce(
      saved.intentToken,
      now + 5100,
    );
    assert.equal(secondConsume, null);

    // Even if same token is re-injected into sessionStorage, consumed ledger blocks replay
    sessionStorageMock.setItem(PENDING_INTENT_STORAGE_KEY, JSON.stringify(saved));
    const replayedAgain = consumePendingModelStylingIntentOnce(
      saved.intentToken,
      now + 5200,
    );
    assert.equal(replayedAgain, null);
    assert.equal(sessionStorageMock.getItem(PENDING_INTENT_STORAGE_KEY), null);

    // Legacy non-ModelStyling intents are untouched by consumePendingModelStylingIntentOnce
    savePendingServiceIntent({
      type: 'ADD_TO_CART',
      productId: 'prod-legacy-1',
      skuId: 'sku-legacy-m',
      sizeCode: 'M',
      quantity: 1,
      openCartDrawer: true,
      returnPath: '/san-pham/ao-lua',
      createdAt: now,
    });
    assert.equal(consumePendingModelStylingIntentOnce(undefined, now + 1000), null);
    const legacyConsumed = consumePendingServiceIntent(now + 1000);
    assert.equal(legacyConsumed?.type, 'ADD_TO_CART');
  });

  it('DoD 1c: Tự động hủy intent quá hạn TTL (> 15 phút) an toàn khỏi sessionStorage', () => {
    const createdAt = 1_760_000_000_000;
    const snapshot = createMaleFiveSlotSnapshot(createdAt);

    savePendingServiceIntent({
      type: 'MODEL_STYLING_RENDER_COMBO',
      snapshot,
      comboHash: SAMPLE_COMBO_HASH,
      returnPath: snapshot.returnPath,
      createdAt,
    });

    // Exactly at 15 min boundary -> still valid
    assert.ok(
      readPendingServiceIntent(createdAt + PENDING_INTENT_TTL_MS) !== null,
    );

    // Past 15 min (+1ms) -> rejected & purged from sessionStorage
    const expired = consumePendingModelStylingIntentOnce(
      undefined,
      createdAt + PENDING_INTENT_TTL_MS + 1,
    );
    assert.equal(expired, null);
    assert.equal(sessionStorageMock.getItem(PENDING_INTENT_STORAGE_KEY), null);
  });

  it('DoD 1d: Kịch bản DWELL_TIMEOUT chụp ModelStylingSnapshot vào tv_model_styling_draft_v1 và khôi phục sạch (gồm Size L & Mẫu Nam) sau khi mở khóa', () => {
    const now = 1_760_000_000_000;
    const draft = createMaleFiveSlotSnapshot(now);

    const savedDraft = saveModelStylingDraftSnapshot(draft);
    assert.equal(savedDraft.activeModelGender, 'MALE');
    assert.ok(sessionStorageMock.getItem(MODEL_STYLING_DRAFT_STORAGE_KEY));

    // Still readable within 15 minutes
    const peeked = readModelStylingDraftSnapshot(now + 60_000);
    assert.ok(peeked);
    assert.equal(peeked.activeStudioModelId, 'model-male-178');
    assert.equal(peeked.slots[OutfitSlot.TOP]?.sizeCode, 'L');

    // Consumed once on unlock/login
    const restored = consumeModelStylingDraftSnapshot(now + 120_000);
    assert.ok(restored);
    assert.equal(restored.activeModelGender, 'MALE');
    assert.equal(restored.genderSwitchMode, 'AUTO');
    assert.equal(restored.slots[OutfitSlot.OUTERWEAR]?.sizeCode, 'L');
    assert.equal(consumeModelStylingDraftSnapshot(now + 120_500), null);

    // Expired draft (> 15m) is automatically purged
    saveModelStylingDraftSnapshot(draft);
    assert.equal(
      consumeModelStylingDraftSnapshot(now + PENDING_INTENT_TTL_MS + 500),
      null,
    );
    assert.equal(
      sessionStorageMock.getItem(MODEL_STYLING_DRAFT_STORAGE_KEY),
      null,
    );

    // Verify applyModelStylingSnapshotSlotOverrides restores Size L & enforces OOS unchecked
    const shirt = makeCandidate({
      productId: 'prod-male-shirt-poplin',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Poplin Nam',
      skus: [
        {
          skuId: 'sku-male-shirt-m',
          variantId: 'var-1',
          skuCode: 'SHIRT-M',
          sizeCode: 'M',
          colorName: 'Trắng Ngà',
          colorHex: '#FBF7EF',
          basePriceVnd: 1_900_000,
          salePriceVnd: 1_900_000,
          availableQty: 5,
          inStock: true,
        },
        {
          skuId: 'sku-male-shirt-l',
          variantId: 'var-1',
          skuCode: 'SHIRT-L',
          sizeCode: 'L',
          colorName: 'Trắng Ngà',
          colorHex: '#FBF7EF',
          basePriceVnd: 1_900_000,
          salePriceVnd: 1_650_000,
          flashSaleActive: true,
          flashSalePriceVnd: 1_490_000,
          flashSaleItemId: 'fs-item-01',
          flashQuotaRemaining: 4,
          availableQty: 4,
          inStock: true,
        },
      ],
    });
    const oosBelt = makeCandidate({
      productId: 'prod-unisex-belt-leather',
      outfitSlot: OutfitSlot.ACCESSORY,
      title: 'Thắt Lưng Da Ý',
      genderAffinity: GenderAffinity.UNISEX,
      inStock: false,
      totalAvailableQty: 0,
      skus: [
        {
          skuId: 'sku-belt-os',
          variantId: 'var-belt',
          skuCode: 'BELT-OS',
          sizeCode: 'OS',
          colorName: 'Đen Tuyền',
          colorHex: '#1C1410',
          basePriceVnd: 1_200_000,
          salePriceVnd: 1_200_000,
          availableQty: 0,
          inStock: false,
        },
      ],
    });

    const baseCards = buildSlotCardsFromResolvedProducts([shirt, oosBelt]);
    assert.equal(baseCards[OutfitSlot.TOP]?.selectedSizeCode, 'M');

    const restoredCards = applyModelStylingSnapshotSlotOverrides(
      baseCards,
      draft.slots,
    );
    assert.equal(restoredCards[OutfitSlot.TOP]?.selectedSkuId, 'sku-male-shirt-l');
    assert.equal(restoredCards[OutfitSlot.TOP]?.selectedSizeCode, 'L');
    assert.equal(restoredCards[OutfitSlot.TOP]?.flashSaleActive, true);
    assert.equal(restoredCards[OutfitSlot.TOP]?.flashSalePriceVnd, 1_490_000);
    assert.equal(restoredCards[OutfitSlot.TOP]?.effectivePriceVnd, 1_490_000);
    assert.equal(restoredCards[OutfitSlot.TOP]?.flashQuotaRemaining, 4);
    assert.equal(restoredCards[OutfitSlot.ACCESSORY]?.checkedForCart, false);

    const summary = computeCheckedBundleSummary(restoredCards);
    assert.equal(summary.checkedCount, 1);
    assert.equal(summary.totalVnd, 1_490_000);
    assert.equal(summary.bundleItems[0]?.flashSaleItemId, 'fs-item-01');
    assert.equal(summary.bundleItems[0]?.flashSalePriceVnd, 1_490_000);
  });

  it('DoD 1e: buildOutfitTryOnPayload tách riêng ACCESSORY sang companionAccessories và giữ đúng thứ tự lớp TOP -> BOTTOM -> OUTERWEAR hoặc ONE_PIECE -> OUTERWEAR', () => {
    const top = makeCandidate({
      productId: 'prod-top-1',
      slug: 'ao-so-mi-nam',
      outfitSlot: OutfitSlot.TOP,
      title: 'Áo Sơ Mi Nam',
      imageUrl: '/assets/top-1.webp',
      skus: [
        {
          skuId: 'sku-top-l',
          variantId: 'v-top',
          skuCode: 'TOP-L',
          sizeCode: 'L',
          colorName: 'Trắng',
          colorHex: '#FFFFFF',
          basePriceVnd: 1_800_000,
          salePriceVnd: 1_800_000,
          availableQty: 5,
          inStock: true,
        },
      ],
    });
    const bottom = makeCandidate({
      productId: 'prod-bottom-1',
      slug: 'quan-tay-nam',
      outfitSlot: OutfitSlot.BOTTOM,
      title: 'Quần Tây Nam',
      imageUrl: '/assets/bottom-1.webp',
      skus: [
        {
          skuId: 'sku-btm-l',
          variantId: 'v-btm',
          skuCode: 'BTM-L',
          sizeCode: 'L',
          colorName: 'Đen',
          colorHex: '#1C1410',
          basePriceVnd: 2_200_000,
          salePriceVnd: 2_200_000,
          availableQty: 3,
          inStock: true,
        },
      ],
    });
    const outerwear = makeCandidate({
      productId: 'prod-outer-1',
      slug: 'blazer-len-nam',
      outfitSlot: OutfitSlot.OUTERWEAR,
      title: 'Áo Blazer Len Nam',
      imageUrl: '/assets/outer-1.webp',
      skus: [
        {
          skuId: 'sku-out-l',
          variantId: 'v-out',
          skuCode: 'OUT-L',
          sizeCode: 'L',
          colorName: 'Espresso',
          colorHex: '#2B2019',
          basePriceVnd: 4_100_000,
          salePriceVnd: 4_100_000,
          availableQty: 2,
          inStock: true,
        },
      ],
    });
    const accessory = makeCandidate({
      productId: 'prod-acc-1',
      slug: 'tui-xach-da',
      outfitSlot: OutfitSlot.ACCESSORY,
      title: 'Túi Xách Da Thủ Công',
      genderAffinity: GenderAffinity.UNISEX,
      imageUrl: '/assets/acc-1.webp',
      skus: [
        {
          skuId: 'sku-acc-os',
          variantId: 'v-acc',
          skuCode: 'ACC-OS',
          sizeCode: 'OS',
          colorName: 'Nâu',
          colorHex: '#6E4C2E',
          basePriceVnd: 3_500_000,
          salePriceVnd: 3_500_000,
          availableQty: 6,
          inStock: true,
        },
      ],
    });

    // Pass deliberately scrambled order (ACCESSORY, OUTERWEAR, BOTTOM, TOP)
    const separatesMap = buildSlotCardsFromResolvedProducts([
      accessory,
      outerwear,
      bottom,
      top,
    ]);
    const payload = buildOutfitTryOnPayload(separatesMap, {
      studioModelId: 'model-male-178',
      studioModelGender: ModelGender.MALE,
      sourcePresetId: 'preset-male-autumn-01',
      comboHash: SAMPLE_COMBO_HASH,
    });

    assert.deepEqual(
      payload.wearableGarments.map((item) => item.outfitSlot),
      ['TOP', 'BOTTOM', 'OUTERWEAR'],
    );
    assert.equal(
      payload.wearableGarments.some(
        (item) => (item.outfitSlot as string) === 'ACCESSORY',
      ),
      false,
    );
    assert.equal(payload.companionAccessories.length, 1);
    assert.equal(payload.companionAccessories[0]?.productId, 'prod-acc-1');
    assert.equal(payload.companionAccessories[0]?.checkedForCart, true);
    assert.equal(payload.studioModelId, 'model-male-178');
    assert.equal(payload.studioModelGender, 'MALE');
    assert.equal(payload.sourcePresetId, 'preset-male-autumn-01');
    assert.equal(payload.comboHash, SAMPLE_COMBO_HASH);

    // OpenTryOnOptions carries full outfitTryOnPayload
    const openOpts = buildOpenTryOnOptionsFromSlots(separatesMap, {
      studioModelId: 'model-male-178',
      studioModelGender: ModelGender.MALE,
    });
    assert.equal(openOpts.mode, TryOnMode.MIX_MATCH_OUTFIT);
    assert.equal(openOpts.outfitTryOnPayload?.wearableGarments.length, 3);
    assert.equal(openOpts.outfitTryOnPayload?.companionAccessories.length, 1);

    // ONE_PIECE + OUTERWEAR + ACCESSORY ordering
    const dress = makeCandidate({
      productId: 'prod-dress-1',
      slug: 'dam-lua-satin',
      outfitSlot: OutfitSlot.ONE_PIECE,
      title: 'Đầm Lụa Satin',
      genderAffinity: GenderAffinity.FEMALE,
      imageUrl: '/assets/dress-1.webp',
      skus: [
        {
          skuId: 'sku-dress-m',
          variantId: 'v-dress',
          skuCode: 'DRS-M',
          sizeCode: 'M',
          colorName: 'Champagne',
          colorHex: '#EBCF8F',
          basePriceVnd: 3_200_000,
          salePriceVnd: 3_200_000,
          availableQty: 4,
          inStock: true,
        },
      ],
    });
    const dressMap = buildSlotCardsFromResolvedProducts([
      accessory,
      outerwear,
      dress,
    ]);
    const dressPayload = buildOutfitTryOnPayload(dressMap, {
      studioModelId: 'legacy-studio-166',
      studioModelGender: ModelGender.FEMALE,
    });
    assert.deepEqual(
      dressPayload.wearableGarments.map((item) => item.outfitSlot),
      ['ONE_PIECE', 'OUTERWEAR'],
    );
    assert.equal(dressPayload.companionAccessories.length, 1);
  });

  it('Chặng 5.4a: Nạp đúng preset/productId từ query ?preset=...&productId=... không trắng khung và bảo toàn callbackUrl an toàn trong middleware', () => {
    const femaleModel: StudioModelDto = {
      id: 'legacy-studio-01',
      code: 'TV_FEMALE',
      displayNameVi: 'Mẫu Nữ',
      gender: ModelGender.FEMALE,
      heightCm: 166,
      weightKg: 50,
      statsLabelVi: 'Mẫu Nữ · 166 CM · 50 KG',
      baseFrontImageUrl: '/assets/f-front.webp',
      baseBackImageUrl: '/assets/f-back.webp',
      segformerMaskUrl: null,
      poseKeypoints: null,
      foregroundHandMaskUrl: null,
      accessoryAnchors: null,
      defaultCompanionTopId: null,
      defaultCompanionBottomId: null,
      isDefault: true,
      isActive: true,
      sortOrder: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const maleModel: StudioModelDto = {
      ...femaleModel,
      id: 'model-male-01',
      code: 'TV_MALE',
      displayNameVi: 'Mẫu Nam',
      gender: ModelGender.MALE,
      heightCm: 178,
      weightKg: 70,
      statsLabelVi: MALE_MODEL_LABEL,
      sortOrder: 2,
    };

    const presetA: StorefrontLookbookPresetDto = {
      id: 'preset-a',
      slug: 'cong-so-nu',
      code: 'LB_F_01',
      titleVi: 'Công Sở Nữ',
      occasion: OutfitOccasion.CONG_SO,
      studioModelId: femaleModel.id,
      modelGender: ModelGender.FEMALE,
      comboHash: 'a'.repeat(64),
      heroImageUrl: '/assets/preset-a.webp',
      backImageUrl: null,
      slots: { topProductId: 'prod-f-top' },
      hotspots: [],
      suggestedSwaps: [],
      status: LookbookPresetStatus.PUBLISHED,
      isFeatured: true,
      sortOrder: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const presetB: StorefrontLookbookPresetDto = {
      ...presetA,
      id: 'preset-b',
      slug: 'quy-ong-thu-dong',
      code: 'LB_M_01',
      titleVi: 'Quý Ông Thu Đông',
      studioModelId: maleModel.id,
      modelGender: ModelGender.MALE,
      comboHash: 'b'.repeat(64),
      slots: { topProductId: 'prod-m-top' },
      sortOrder: 2,
    };

    // Match by preset slug
    const bySlug = resolveInitialBootstrapSelection({
      studioModels: [femaleModel, maleModel],
      presets: [presetA, presetB],
      initialPresetId: 'quy-ong-thu-dong',
    });
    assert.equal(bySlug.selectedPreset?.id, 'preset-b');
    assert.equal(bySlug.selectedStudioModel?.id, 'model-male-01');
    assert.equal(bySlug.needsAnchorResolve, false);

    // Preset + custom productId not inside preset -> loads preset AND flags anchor resolve
    const withAnchor = resolveInitialBootstrapSelection({
      studioModels: [femaleModel, maleModel],
      presets: [presetA, presetB],
      initialPresetId: 'preset-b',
      anchorProductId: 'prod-m-custom-blazer',
      anchorProductMeta: { outfitSlot: OutfitSlot.OUTERWEAR },
    });
    assert.equal(withAnchor.selectedPreset?.id, 'preset-b');
    assert.equal(withAnchor.needsAnchorResolve, true);
    assert.equal(withAnchor.anchorSlot, OutfitSlot.OUTERWEAR);

    // Unknown preset gracefully falls back (never blank frame)
    const fallback = resolveInitialBootstrapSelection({
      studioModels: [femaleModel, maleModel],
      presets: [presetA, presetB],
      initialPresetId: 'non-existent-preset',
    });
    assert.equal(fallback.selectedPreset?.id, 'preset-a');

    // Middleware callbackUrl preservation & open-redirect protection
    assert.equal(
      buildLoginCallbackTarget(
        '/phoi-do',
        '?preset=quy-ong-thu-dong&productId=prod-m-top&occasion=CONG_SO',
      ),
      '/phoi-do?preset=quy-ong-thu-dong&productId=prod-m-top&occasion=CONG_SO',
    );
    assert.equal(
      sanitizeCallbackPath(
        '/phoi-do?preset=quy-ong-thu-dong&productId=prod-m-top',
      ),
      '/phoi-do?preset=quy-ong-thu-dong&productId=prod-m-top',
    );
    assert.equal(sanitizeCallbackPath('//evil.example/phoi-do'), '/tai-khoan');
  });

  it('Bất biến tĩnh: 0 Math.random() và 0 setInterval trong toàn bộ tệp thuộc phạm vi p5-auth-pending', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const ownedFiles = [
      'lib/auth-gate.ts',
      'components/auth/StorefrontAuthGateProvider.tsx',
      'components/auth/AtelierAuthGateModal.tsx',
      'middleware.ts',
      'features/model-styling/storefront-model-styling-api.ts',
      'features/model-styling/unified-model-styling-state.ts',
      'hooks/useUnifiedModelStyling.ts',
      'features/model-styling/UnifiedModelStylingWorkspace.tsx',
    ];

    for (const rel of ownedFiles) {
      const fullPath = path.join(srcRoot, rel);
      const source = fs.readFileSync(fullPath, 'utf8');
      assert.equal(
        /\bMath\s*\.\s*random\s*\(/.test(source),
        false,
        `${rel} must NOT contain Math.random()`,
      );
      assert.equal(
        /\bsetInterval\b/.test(source),
        false,
        `${rel} must NOT contain setInterval (use recursive setTimeout with cleanup)`,
      );
    }
  });
});
