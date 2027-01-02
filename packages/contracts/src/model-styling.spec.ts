import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AccessoryAnchorsDtoSchema,
  AccessoryAnchorZone,
  AccessoryAnchorZoneSchema,
  AccessoryOverlayLayerDtoSchema,
  AddOutfitBundleRequestDtoSchema,
  AddOutfitBundleResponseDtoSchema,
  ADMIN_PREBAKE_MAX_COMBOS_LIMIT,
  AdminPrebakeBatchDtoSchema,
  AdminPrebakeBatchStatus,
  AdminPrebakeBatchStatusSchema,
  AdminPrebakeMatrixRequestDtoSchema,
  buildAccessoryOverlayLayer,
  buildModelComboCanonicalString,
  compareVtonQueuePriority,
  computeModelComboHash,
  CreateSavedOutfitRequestDtoSchema,
  CustomerSavedOutfitDtoSchema,
  DEFAULT_ACCESSORY_DROP_SHADOW_CSS,
  deriveDefaultOutfitHotspots,
  GenderAffinity,
  GenderAffinitySchema,
  GenderSwitchMode,
  GenderSwitchModeSchema,
  GpuRenderValidationErrorCode,
  inferAccessoryAnchorZone,
  inferDefaultGenderAffinity,
  isLayer5RestrictedFieldKey,
  isShortBottomGarment,
  LookbookPresetDtoSchema,
  LookbookPresetStatus,
  LookbookPresetStatusSchema,
  mapGarmentToOutfitSlot,
  ModelComboRenderJobDtoSchema,
  ModelComboRenderSource,
  ModelComboRenderSourceSchema,
  ModelComboRenderStatus,
  ModelComboRenderStatusSchema,
  ModelGender,
  ModelGenderSchema,
  ModelOutfitComboDtoSchema,
  ModelRenderTier,
  ModelRenderTierSchema,
  ModelStylingComboUpdatedEventSchema,
  ModelStylingSocketEvents,
  OutfitHotspotPinDtoSchema,
  OutfitOccasion,
  OutfitOccasionSchema,
  OutfitSlot,
  OutfitSlotAssignmentDtoSchema,
  OutfitSlotSchema,
  RequestModelComboRenderDtoSchema,
  resolveOutfitSlotAndGenderSwitch,
  ResolveOutfitSlotsRequestDtoSchema,
  ResolveOutfitSlotsResponseDtoSchema,
  StudioModelDtoSchema,
  UpsertLookbookPresetRequestDtoSchema,
  UpsertModelOutfitComboRequestDtoSchema,
  UpsertStudioModelRequestDtoSchema,
  validateModelComboForGpuRender,
  VTON_QUEUE_PRIORITY_WEIGHT,
  VtonQueuePriority,
  VtonQueuePrioritySchema,
  WardrobeCandidateDtoSchema,
  WardrobeCandidatesQuerySchema,
  type OutfitSlotGarmentInput,
  type StudioModelRuntimeRef,
} from './index';

const FEMALE_MODEL: StudioModelRuntimeRef = {
  id: '11111111-1111-4111-8111-111111111111',
  code: 'MODEL_VN_FEMALE_DEFAULT',
  displayNameVi: 'Người mẫu Nữ Linh',
  gender: ModelGender.FEMALE,
  defaultCompanionTopId: 'prod-female-base-top',
  defaultCompanionBottomId: 'prod-female-base-bottom',
  isDefault: true,
  isActive: true,
  sortOrder: 1,
};

const FEMALE_MODEL_ALT: StudioModelRuntimeRef = {
  id: '11111111-1111-4111-8111-222222222222',
  code: 'MODEL_VN_FEMALE_PETITE',
  displayNameVi: 'Người mẫu Nữ An',
  gender: ModelGender.FEMALE,
  defaultCompanionTopId: 'prod-female-base-top-2',
  defaultCompanionBottomId: 'prod-female-base-bottom-2',
  isDefault: false,
  isActive: true,
  sortOrder: 2,
};

const MALE_MODEL: StudioModelRuntimeRef = {
  id: '22222222-2222-4222-8222-222222222222',
  code: 'MODEL_VN_MALE_DEFAULT',
  displayNameVi: 'Người mẫu Nam Minh',
  gender: ModelGender.MALE,
  defaultCompanionTopId: 'prod-male-base-top',
  defaultCompanionBottomId: 'prod-male-base-bottom',
  isDefault: true,
  isActive: true,
  sortOrder: 1,
};

const AVAILABLE_MODELS: readonly StudioModelRuntimeRef[] = [
  FEMALE_MODEL_ALT,
  FEMALE_MODEL,
  MALE_MODEL,
];

const GARMENTS = {
  dressFemale: {
    productId: 'prod-dress-silk-01',
    slot: OutfitSlot.ONE_PIECE,
    genderAffinity: GenderAffinity.FEMALE,
    garmentCategory: 'Đầm dự tiệc',
    title: 'Đầm lụa satin midi',
  } satisfies OutfitSlotGarmentInput,
  dressUnisexTagged: {
    productId: 'prod-dress-resort-02',
    slot: OutfitSlot.ONE_PIECE,
    genderAffinity: GenderAffinity.UNISEX,
    garmentCategory: 'Đầm',
    title: 'Đầm linen dáng suông',
  } satisfies OutfitSlotGarmentInput,
  skirtFemale: {
    productId: 'prod-skirt-midi-01',
    slot: OutfitSlot.BOTTOM,
    genderAffinity: GenderAffinity.FEMALE,
    garmentCategory: 'Midi Skirt',
    title: 'Pleated Midi Skirt',
  } satisfies OutfitSlotGarmentInput,
  skirtUnisexTagged: {
    productId: 'prod-skirt-a-02',
    slot: OutfitSlot.BOTTOM,
    genderAffinity: GenderAffinity.UNISEX,
    garmentCategory: 'A-Line Skirt',
    title: 'A-Line Skirt Office',
  } satisfies OutfitSlotGarmentInput,
  shirtFemale: {
    productId: 'prod-shirt-female-01',
    slot: OutfitSlot.TOP,
    genderAffinity: GenderAffinity.FEMALE,
    garmentCategory: 'Áo sơ mi nữ',
    title: 'Áo sơ mi lụa Nữ cổ đức',
  } satisfies OutfitSlotGarmentInput,
  trouserFemale: {
    productId: 'prod-trouser-female-01',
    slot: OutfitSlot.BOTTOM,
    genderAffinity: GenderAffinity.FEMALE,
    garmentCategory: 'Quần tây nữ',
    title: 'Quần tây Nữ ống suông',
  } satisfies OutfitSlotGarmentInput,
  shirtMale: {
    productId: 'prod-shirt-male-01',
    slot: OutfitSlot.TOP,
    genderAffinity: GenderAffinity.MALE,
    garmentCategory: 'Sơ mi nam',
    title: 'Áo sơ mi Nam Oxford',
  } satisfies OutfitSlotGarmentInput,
  trouserMale: {
    productId: 'prod-trouser-male-01',
    slot: OutfitSlot.BOTTOM,
    genderAffinity: GenderAffinity.MALE,
    garmentCategory: 'Quần tây nam',
    title: 'Quần tây Nam ống đứng',
  } satisfies OutfitSlotGarmentInput,
  shirtUnisex: {
    productId: 'prod-shirt-unisex-01',
    slot: OutfitSlot.TOP,
    genderAffinity: GenderAffinity.UNISEX,
    garmentCategory: 'Sơ mi',
    title: 'Áo sơ mi Poplin Unisex',
  } satisfies OutfitSlotGarmentInput,
  trouserUnisex: {
    productId: 'prod-trouser-unisex-01',
    slot: OutfitSlot.BOTTOM,
    genderAffinity: GenderAffinity.UNISEX,
    garmentCategory: 'Quần tây',
    title: 'Quần tây xếp ly Unisex',
  } satisfies OutfitSlotGarmentInput,
  blazerFemale: {
    productId: 'prod-blazer-female-01',
    slot: OutfitSlot.OUTERWEAR,
    genderAffinity: GenderAffinity.FEMALE,
    garmentCategory: 'Blazer nữ',
    title: 'Áo blazer tweed Nữ',
  } satisfies OutfitSlotGarmentInput,
  blazerMale: {
    productId: 'prod-blazer-male-01',
    slot: OutfitSlot.OUTERWEAR,
    genderAffinity: GenderAffinity.MALE,
    garmentCategory: 'Blazer nam',
    title: 'Áo blazer wool Nam',
  } satisfies OutfitSlotGarmentInput,
  trenchUnisex: {
    productId: 'prod-trench-unisex-01',
    slot: OutfitSlot.OUTERWEAR,
    genderAffinity: GenderAffinity.UNISEX,
    garmentCategory: 'Trench coat',
    title: 'Áo khoác Trench Coat Unisex',
  } satisfies OutfitSlotGarmentInput,
  bagUnisex: {
    productId: 'prod-bag-unisex-01',
    slot: OutfitSlot.ACCESSORY,
    genderAffinity: GenderAffinity.UNISEX,
    garmentCategory: 'Túi xách',
    title: 'Túi xách da tối giản',
  } satisfies OutfitSlotGarmentInput,
  glassesUnisex: {
    productId: 'prod-glasses-unisex-01',
    slot: OutfitSlot.ACCESSORY,
    genderAffinity: GenderAffinity.UNISEX,
    garmentCategory: 'Kính mát',
    title: 'Kính râm gọng mảnh Unisex',
  } satisfies OutfitSlotGarmentInput,
  clutchFemale: {
    productId: 'prod-clutch-female-01',
    slot: OutfitSlot.ACCESSORY,
    genderAffinity: GenderAffinity.FEMALE,
    garmentCategory: 'Ví cầm tay',
    title: 'Ví cầm tay dự tiệc Nữ',
  } satisfies OutfitSlotGarmentInput,
};

describe('@atelier/contracts — Chặng 1.1 Model Styling Contracts & Pure Logic', () => {
  describe('mapGarmentToOutfitSlot', () => {
    it('maps Vietnamese (accented/unaccented) and English TOP garments accurately', () => {
      const topCases = [
        'Sơ mi',
        'Áo sơ mi lụa',
        'ao so mi trang',
        'Áo kiểu cổ vuông',
        'Áo thun cotton',
        'Áo sát nách',
        'Áo hai dây lụa',
        'Áo polo len mỏng',
        'Áo len cổ lọ',
        'top',
        'TOP',
        'Linen Shirt',
        'Dress Shirt',
        'Silk Blouse',
        'Áo sơ mi có túi ngực',
        'Áo hoodie có mũ',
      ];
      for (const sample of topCases) {
        expect(mapGarmentToOutfitSlot(sample), sample).toBe(OutfitSlot.TOP);
      }
    });

    it('maps BOTTOM garments and strictly prioritizes "chan vay" / "skirt" over "váy" / "đầm"', () => {
      const bottomCases = [
        'Quần tây',
        'Quần âu công sở',
        'Quần ống suông',
        'quan tay ong dung',
        'Quần jeans xanh',
        'chan vay',
        'chan vay midi xep ly',
        'chan vay chu A',
        'Quần short linen',
        'Quần kaki',
        'bottom',
        'Tailored Trouser',
        'Midi Skirt',
        'Dress Pants',
        'Quần tây kèm thắt lưng',
      ];
      for (const sample of bottomCases) {
        expect(mapGarmentToOutfitSlot(sample), sample).toBe(OutfitSlot.BOTTOM);
      }
    });

    it('maps ONE_PIECE garments and prioritizes "ao dai" over generic "áo"', () => {
      const onePieceCases = [
        'Đầm',
        'Đầm lụa dự tiệc',
        'dam cong so',
        'Váy liền thân',
        'Váy maxi',
        'Jumpsuit linen',
        'ao dai truyen thong',
        'ao dai cach tan',
        'Silk Dress',
        'one_piece',
        'ONE_PIECE',
        'Evening Gown',
      ];
      for (const sample of onePieceCases) {
        expect(mapGarmentToOutfitSlot(sample), sample).toBe(OutfitSlot.ONE_PIECE);
      }
    });

    it('maps OUTERWEAR garments and prioritizes them over generic "áo"', () => {
      const outerwearCases = [
        'Blazer',
        'Áo blazer dáng suông',
        'Áo khoác dạ',
        'ao khoac gio',
        'Trench',
        'Trench coat kaki',
        'Cardigan len',
        'Vest khoác ngoài',
        'Leather Jacket',
        'Wool Coat',
        'OUTERWEAR',
      ];
      for (const sample of outerwearCases) {
        expect(mapGarmentToOutfitSlot(sample), sample).toBe(OutfitSlot.OUTERWEAR);
      }
    });

    it('maps ACCESSORY, HEADWEAR, SOCKS, FOOTWEAR, and COMPANION items accurately across Vietnamese & English', () => {
      const accessoryCases = [
        'Balo Laptop 15.6 inch',
        'Túi',
        'Túi xách da',
        'Túi xách da cao cấp',
        'Dây nịt nam cao cấp',
        'Túi Tote Canvas',
        'Túi Messenger đeo chéo',
        'Ví cầm tay',
        'Clutch da lộn',
        'Khăn lụa',
        'Thắt lưng da',
        'Kính mát',
        'Phụ kiện',
        'Cài áo ngọc trai',
        'accessory',
        'Leather Bag',
        'Silk Scarf',
        'Leather Belt',
      ];
      for (const sample of accessoryCases) {
        expect(mapGarmentToOutfitSlot(sample), sample).toBe(OutfitSlot.ACCESSORY);
      }

      for (const sample of [
        'Nón lưỡi trai Nam',
        'Phụ kiện Nam non-nam Nón Bucket',
        'Mũ cói rộng vành',
        'Baseball Cap',
        'Beanie len',
      ]) {
        expect(mapGarmentToOutfitSlot(sample), sample).toBe(OutfitSlot.HEADWEAR);
      }

      for (const sample of [
        'Tất cổ cao Nam',
        'Phụ kiện Nam tat-vo Vớ cổ ngắn',
        'Crew Socks',
        'Ankle Socks',
      ]) {
        expect(mapGarmentToOutfitSlot(sample), sample).toBe(OutfitSlot.SOCKS);
      }

      for (const sample of [
        'Giày loafer',
        'Giày Sneaker da',
        'Dép đế trấu Nam',
        'Oxford Derby',
        'Slip On',
      ]) {
        expect(mapGarmentToOutfitSlot(sample), sample).toBe(OutfitSlot.FOOTWEAR);
      }

      for (const sample of [
        'Nước hoa Nam EDP 50ml',
        'Eau De Parfum Woody',
        'Quần lót Nam Boxer Modal',
        'Ví da bò RFID',
        'Ví Cardholder nhôm',
        'Ví',
        'Leather Wallet',
      ]) {
        expect(mapGarmentToOutfitSlot(sample), sample).toBe(OutfitSlot.COMPANION);
      }

      expect(isShortBottomGarment({ title: 'Quần Short Nam Kaki Co Giãn' })).toBe(true);
      expect(isShortBottomGarment({ title: 'Quần Tây Nam Smart-Trouser' })).toBe(false);
    });
  });

  describe('inferDefaultGenderAffinity', () => {
    it('respects explicit existingGender (including catalog MEN/WOMEN aliases)', () => {
      expect(
        inferDefaultGenderAffinity({ existingGender: 'MALE', title: 'Đầm dự tiệc' }),
      ).toBe(GenderAffinity.MALE);
      expect(
        inferDefaultGenderAffinity({ existingGender: 'FEMALE', title: 'Sơ mi nam' }),
      ).toBe(GenderAffinity.FEMALE);
      expect(
        inferDefaultGenderAffinity({ existingGender: 'UNISEX', title: 'Đầm lụa' }),
      ).toBe(GenderAffinity.UNISEX);
      expect(inferDefaultGenderAffinity({ existingGender: 'MEN' })).toBe(GenderAffinity.MALE);
      expect(inferDefaultGenderAffinity({ existingGender: 'WOMEN' })).toBe(
        GenderAffinity.FEMALE,
      );
    });

    it('infers FEMALE, MALE, UNISEX, and safe MALE default accurately', () => {
      // Explicit legacy feminine markers remain detectable for GPU gender-mismatch safety
      expect(inferDefaultGenderAffinity({ loaiTrangPhuc: 'Đầm' })).toBe(GenderAffinity.FEMALE);
      expect(inferDefaultGenderAffinity({ loaiTrangPhuc: 'Midi skirt' })).toBe(
        GenderAffinity.FEMALE,
      );
      expect(inferDefaultGenderAffinity({ title: 'Áo hai dây lụa' })).toBe(
        GenderAffinity.FEMALE,
      );
      expect(inferDefaultGenderAffinity({ title: 'ao dai nu cach tan' })).toBe(
        GenderAffinity.FEMALE,
      );
      expect(inferDefaultGenderAffinity({ title: 'Áo sơ mi nữ công sở' })).toBe(
        GenderAffinity.FEMALE,
      );

      // MALE
      expect(inferDefaultGenderAffinity({ title: 'Áo sơ mi nam Oxford' })).toBe(
        GenderAffinity.MALE,
      );
      expect(inferDefaultGenderAffinity({ title: 'Quần tây nam ống đứng' })).toBe(
        GenderAffinity.MALE,
      );
      expect(inferDefaultGenderAffinity({ title: 'Blazer nam cao cấp' })).toBe(
        GenderAffinity.MALE,
      );
      expect(inferDefaultGenderAffinity({ title: "Men's Linen Shirt" })).toBe(
        GenderAffinity.MALE,
      );
      expect(inferDefaultGenderAffinity({ title: 'Áo vest quý ông' })).toBe(
        GenderAffinity.MALE,
      );
      expect(inferDefaultGenderAffinity({ title: 'ao dai nam gam' })).toBe(
        GenderAffinity.MALE,
      );

      // UNISEX (accessories, scarves, eyewear, explicit unisex, and "Việt Nam" guard)
      expect(
        inferDefaultGenderAffinity({ loaiTrangPhuc: 'Phụ kiện', title: 'Kính mát cổ điển' }),
      ).toBe(GenderAffinity.UNISEX);
      expect(inferDefaultGenderAffinity({ title: 'Nón lưỡi trai Việt Nam' })).toBe(
        GenderAffinity.UNISEX,
      );
      expect(inferDefaultGenderAffinity({ title: 'Blazer dáng rộng unisex' })).toBe(
        GenderAffinity.UNISEX,
      );

      // Safe default MALE on 100% Men's Fashion platform
      expect(inferDefaultGenderAffinity({ title: 'Áo thun trơn basic' })).toBe(
        GenderAffinity.MALE,
      );
      expect(inferDefaultGenderAffinity({})).toBe(GenderAffinity.MALE);
    });
  });

  describe('computeModelComboHash', () => {
    it('builds the exact canonical string, normalizes UUID casing/whitespace, and matches node:crypto SHA-256', () => {
      const upperModelUuid = '  11111111-AAAA-4111-8111-ABCDEF123456  ';
      const upperTopUuid = '22222222-BBBB-4222-8222-ABCDEF123456';
      const lowerBottomUuid = '33333333-cccc-4333-8333-abcdef123456';

      const canonical = buildModelComboCanonicalString({
        studioModelId: upperModelUuid,
        topProductId: upperTopUuid,
        bottomProductId: lowerBottomUuid,
        onePieceProductId: null,
        outerwearProductId: undefined,
      });

      expect(canonical).toBe(
        'model=11111111-aaaa-4111-8111-abcdef123456|one_piece=none|top=22222222-bbbb-4222-8222-abcdef123456|bottom=33333333-cccc-4333-8333-abcdef123456|outerwear=none',
      );

      const expectedHash = createHash('sha256').update(canonical, 'utf8').digest('hex');
      const actualHash = computeModelComboHash({
        studioModelId: upperModelUuid,
        topProductId: upperTopUuid,
        bottomProductId: lowerBottomUuid,
      });

      expect(actualHash).toBe(expectedHash);
      expect(actualHash).toMatch(/^[a-f0-9]{64}$/);

      // Same inputs with lowercase UUIDs produce identical hash
      expect(
        computeModelComboHash({
          studioModelId: upperModelUuid.trim().toLowerCase(),
          topProductId: upperTopUuid.toLowerCase(),
          bottomProductId: lowerBottomUuid,
          onePieceProductId: '',
          outerwearProductId: '   ',
        }),
      ).toBe(actualHash);
    });

    it('remains 100% invariant when ACCESSORY is added, swapped, or removed', () => {
      const base = {
        studioModelId: FEMALE_MODEL.id,
        topProductId: GARMENTS.shirtFemale.productId,
        bottomProductId: GARMENTS.trouserFemale.productId,
        onePieceProductId: null,
        outerwearProductId: GARMENTS.blazerFemale.productId,
      };

      const hashWithoutAccessory = computeModelComboHash(base);
      const hashWithBag = computeModelComboHash({
        ...base,
        ...({ accessoryProductId: GARMENTS.bagUnisex.productId } as Record<string, unknown>),
      });
      const hashWithGlasses = computeModelComboHash({
        ...base,
        ...({ accessoryProductId: GARMENTS.glassesUnisex.productId } as Record<string, unknown>),
      });

      expect(hashWithBag).toBe(hashWithoutAccessory);
      expect(hashWithGlasses).toBe(hashWithoutAccessory);
    });

    it('produces the exact same SHA-256 digest in pure-TS browser fallback mode (no node:crypto)', () => {
      const proc = process as unknown as {
        getBuiltinModule?: (id: string) => unknown;
      };
      const originalGetBuiltin = proc.getBuiltinModule;
      try {
        proc.getBuiltinModule = undefined;
        const input = {
          studioModelId: 'model-tieng-viet-nữ-01',
          onePieceProductId: 'dam-lua-satin-01',
          outerwearProductId: 'blazer-linen-02',
        };
        const fallbackHash = computeModelComboHash(input);
        const expected = createHash('sha256')
          .update(buildModelComboCanonicalString(input), 'utf8')
          .digest('hex');
        expect(fallbackHash).toBe(expected);
      } finally {
        proc.getBuiltinModule = originalGetBuiltin;
      }
    });

    it('throws when studioModelId is empty', () => {
      expect(() => computeModelComboHash({ studioModelId: '   ' })).toThrow(
        /studioModelId is required/i,
      );
    });
  });

  describe('resolveOutfitSlotAndGenderSwitch — 5-Slot Rules (DoD 1)', () => {
    it('ONE_PIECE -> BOTTOM clears ONE_PIECE, keeps OUTERWEAR & ACCESSORY, and auto-fills defaultCompanionTopId', () => {
      const res = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.ONE_PIECE]: GARMENTS.dressFemale,
          [OutfitSlot.OUTERWEAR]: GARMENTS.blazerFemale,
          [OutfitSlot.ACCESSORY]: GARMENTS.bagUnisex,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.skirtFemale,
        },
      });

      expect(res.applied).toBe(true);
      expect(res.requiresGenderConfirm).toBe(false);
      expect(res.autoSwitchedGender).toBe(false);
      expect(res.activeStudioModelId).toBe(FEMALE_MODEL.id);
      expect(res.slots.onePieceProductId).toBeNull();
      expect(res.slots.bottomProductId).toBe(GARMENTS.skirtFemale.productId);
      expect(res.slots.topProductId).toBe(FEMALE_MODEL.defaultCompanionTopId);
      expect(res.slots.outerwearProductId).toBe(GARMENTS.blazerFemale.productId);
      expect(res.slots.accessoryProductId).toBe(GARMENTS.bagUnisex.productId);
      expect(res.autoFilledSlots).toEqual([OutfitSlot.TOP]);
      expect(res.purgedSlots).toEqual([]);
      expect(res.undoSnapshot).toBeNull();
    });

    it('ONE_PIECE -> TOP clears ONE_PIECE, keeps OUTERWEAR & ACCESSORY, and auto-fills defaultCompanionBottomId', () => {
      const res = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.ONE_PIECE]: GARMENTS.dressFemale,
          [OutfitSlot.OUTERWEAR]: GARMENTS.blazerFemale,
          [OutfitSlot.ACCESSORY]: GARMENTS.bagUnisex,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.shirtFemale,
        },
      });

      expect(res.applied).toBe(true);
      expect(res.autoSwitchedGender).toBe(false);
      expect(res.slots.onePieceProductId).toBeNull();
      expect(res.slots.topProductId).toBe(GARMENTS.shirtFemale.productId);
      expect(res.slots.bottomProductId).toBe(FEMALE_MODEL.defaultCompanionBottomId);
      expect(res.slots.outerwearProductId).toBe(GARMENTS.blazerFemale.productId);
      expect(res.slots.accessoryProductId).toBe(GARMENTS.bagUnisex.productId);
      expect(res.autoFilledSlots).toEqual([OutfitSlot.BOTTOM]);
    });

    it('TOP + BOTTOM -> ONE_PIECE clears both TOP & BOTTOM while preserving OUTERWEAR & ACCESSORY', () => {
      const res = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.TOP]: GARMENTS.shirtFemale,
          [OutfitSlot.BOTTOM]: GARMENTS.trouserFemale,
          [OutfitSlot.OUTERWEAR]: GARMENTS.blazerFemale,
          [OutfitSlot.ACCESSORY]: GARMENTS.bagUnisex,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.dressFemale,
        },
      });

      expect(res.applied).toBe(true);
      expect(res.slots.onePieceProductId).toBe(GARMENTS.dressFemale.productId);
      expect(res.slots.topProductId).toBeNull();
      expect(res.slots.bottomProductId).toBeNull();
      expect(res.slots.outerwearProductId).toBe(GARMENTS.blazerFemale.productId);
      expect(res.slots.accessoryProductId).toBe(GARMENTS.bagUnisex.productId);
      expect(res.autoFilledSlots).toEqual([]);
    });

    it('keeps comboHash invariant when changing or removing ACCESSORY', () => {
      const withBag = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.TOP]: GARMENTS.shirtFemale,
          [OutfitSlot.BOTTOM]: GARMENTS.trouserFemale,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.bagUnisex,
        },
      });

      const withGlasses = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: withBag.slotItems,
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.glassesUnisex,
        },
      });

      const withoutAccessory = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: withGlasses.slotItems,
        action: {
          type: 'REMOVE_SLOT',
          slot: OutfitSlot.ACCESSORY,
        },
      });

      expect(withGlasses.comboHash).toBe(withBag.comboHash);
      expect(withoutAccessory.comboHash).toBe(withBag.comboHash);
      expect(withoutAccessory.slots.accessoryProductId).toBeNull();
    });
  });

  describe('resolveOutfitSlotAndGenderSwitch — 2-Tier Gender Switch & PINNED Rules (DoD 2)', () => {
    it('AUTO Tier 1: flips FEMALE -> MALE when selecting Sơ mi Nam, purges opposite-gender slots, keeps UNISEX, auto-fills male bottom, and returns undoSnapshot', () => {
      const initialSlots = {
        [OutfitSlot.ONE_PIECE]: GARMENTS.dressFemale,
        [OutfitSlot.OUTERWEAR]: GARMENTS.blazerFemale,
        [OutfitSlot.ACCESSORY]: GARMENTS.bagUnisex,
      };
      const expectedBeforeHash = computeModelComboHash({
        studioModelId: FEMALE_MODEL.id,
        onePieceProductId: GARMENTS.dressFemale.productId,
        outerwearProductId: GARMENTS.blazerFemale.productId,
      });

      const res = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: initialSlots,
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.shirtMale,
        },
      });

      expect(res.applied).toBe(true);
      expect(res.autoSwitchedGender).toBe(true);
      expect(res.activeStudioModelId).toBe(MALE_MODEL.id);
      expect(res.activeModelGender).toBe(ModelGender.MALE);
      expect(res.switchNoticeVi).toContain('Người mẫu Nam');
      expect(res.purgedSlots).toEqual(
        expect.arrayContaining([OutfitSlot.ONE_PIECE, OutfitSlot.OUTERWEAR]),
      );
      expect(res.slots.topProductId).toBe(GARMENTS.shirtMale.productId);
      expect(res.slots.bottomProductId).toBe(MALE_MODEL.defaultCompanionBottomId);
      expect(res.slots.onePieceProductId).toBeNull();
      expect(res.slots.outerwearProductId).toBeNull();
      expect(res.slots.accessoryProductId).toBe(GARMENTS.bagUnisex.productId);
      expect(res.autoFilledSlots).toEqual([OutfitSlot.BOTTOM]);

      // Undo snapshot preserves exact prior state
      expect(res.undoSnapshot).not.toBeNull();
      expect(res.undoSnapshot?.studioModelId).toBe(FEMALE_MODEL.id);
      expect(res.undoSnapshot?.modelGender).toBe(ModelGender.FEMALE);
      expect(res.undoSnapshot?.comboHash).toBe(expectedBeforeHash);
      expect(res.undoSnapshot?.slots.onePieceProductId).toBe(GARMENTS.dressFemale.productId);
      expect(res.undoSnapshot?.slots.outerwearProductId).toBe(GARMENTS.blazerFemale.productId);
    });

    it('AUTO Tier 2: flips FEMALE -> MALE when UNISEX Sơ mi + UNISEX Quần tây form a formal pair with 0 FEMALE items', () => {
      const res = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.TOP]: GARMENTS.shirtUnisex,
          [OutfitSlot.BOTTOM]: GARMENTS.skirtFemale,
          [OutfitSlot.OUTERWEAR]: GARMENTS.blazerFemale,
          [OutfitSlot.ACCESSORY]: GARMENTS.glassesUnisex,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.trouserUnisex,
        },
      });

      expect(res.applied).toBe(true);
      expect(res.autoSwitchedGender).toBe(true);
      expect(res.activeStudioModelId).toBe(MALE_MODEL.id);
      expect(res.activeModelGender).toBe(ModelGender.MALE);
      expect(res.switchNoticeVi).toBe('Đã chuyển sang Người mẫu Nam phù hợp với Sơ mi & Quần tây');
      expect(res.purgedSlots).toEqual([OutfitSlot.OUTERWEAR]);
      expect(res.autoFilledSlots).toEqual([]);
      expect(res.slots.topProductId).toBe(GARMENTS.shirtUnisex.productId);
      expect(res.slots.bottomProductId).toBe(GARMENTS.trouserUnisex.productId);
      expect(res.slots.outerwearProductId).toBeNull();
      expect(res.slots.accessoryProductId).toBe(GARMENTS.glassesUnisex.productId);
      expect(res.undoSnapshot?.studioModelId).toBe(FEMALE_MODEL.id);
    });

    it('AUTO safeguard: keeps FEMALE model for Áo sơ mi Nữ + Quần tây Nữ (and when either piece is FEMALE + UNISEX)', () => {
      // Case A: Female Shirt + Female Trousers
      const bothFemale = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.TOP]: GARMENTS.shirtFemale,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.trouserFemale,
        },
      });
      expect(bothFemale.activeModelGender).toBe(ModelGender.FEMALE);
      expect(bothFemale.autoSwitchedGender).toBe(false);
      expect(bothFemale.undoSnapshot).toBeNull();

      // Case B: Female Shirt + UNISEX Trousers -> must NOT flip to MALE
      const femaleTopUnisexBottom = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.TOP]: GARMENTS.shirtFemale,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.trouserUnisex,
        },
      });
      expect(femaleTopUnisexBottom.activeModelGender).toBe(ModelGender.FEMALE);
      expect(femaleTopUnisexBottom.autoSwitchedGender).toBe(false);

      // Case C: UNISEX Shirt + Female Trousers -> must NOT flip to MALE
      const unisexTopFemaleBottom = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.BOTTOM]: GARMENTS.trouserFemale,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.shirtUnisex,
        },
      });
      expect(unisexTopFemaleBottom.activeModelGender).toBe(ModelGender.FEMALE);
      expect(unisexTopFemaleBottom.autoSwitchedGender).toBe(false);
    });

    it('AUTO: flips MALE -> FEMALE when selecting Skirt (including UNISEX-tagged skirt) and auto-fills female defaultCompanionTopId', () => {
      const res = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: MALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.TOP]: GARMENTS.shirtMale,
          [OutfitSlot.BOTTOM]: GARMENTS.trouserMale,
          [OutfitSlot.OUTERWEAR]: GARMENTS.blazerMale,
          [OutfitSlot.ACCESSORY]: GARMENTS.glassesUnisex,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.skirtUnisexTagged,
        },
      });

      expect(res.applied).toBe(true);
      expect(res.autoSwitchedGender).toBe(true);
      expect(res.activeStudioModelId).toBe(FEMALE_MODEL.id);
      expect(res.activeModelGender).toBe(ModelGender.FEMALE);
      expect(res.purgedSlots).toEqual(
        expect.arrayContaining([OutfitSlot.TOP, OutfitSlot.OUTERWEAR]),
      );
      expect(res.slots.bottomProductId).toBe(GARMENTS.skirtUnisexTagged.productId);
      expect(res.slots.topProductId).toBe(FEMALE_MODEL.defaultCompanionTopId);
      expect(res.slots.outerwearProductId).toBeNull();
      expect(res.slots.accessoryProductId).toBe(GARMENTS.glassesUnisex.productId);
      expect(res.autoFilledSlots).toEqual([OutfitSlot.TOP]);
      expect(res.undoSnapshot?.studioModelId).toBe(MALE_MODEL.id);
    });

    it('AUTO: flips MALE -> FEMALE when selecting Đầm without auto-filling TOP/BOTTOM', () => {
      const res = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: MALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.TOP]: GARMENTS.shirtMale,
          [OutfitSlot.BOTTOM]: GARMENTS.trouserMale,
          [OutfitSlot.ACCESSORY]: GARMENTS.bagUnisex,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.dressUnisexTagged,
        },
      });

      expect(res.applied).toBe(true);
      expect(res.autoSwitchedGender).toBe(true);
      expect(res.activeStudioModelId).toBe(FEMALE_MODEL.id);
      expect(res.slots.onePieceProductId).toBe(GARMENTS.dressUnisexTagged.productId);
      expect(res.slots.topProductId).toBeNull();
      expect(res.slots.bottomProductId).toBeNull();
      expect(res.slots.accessoryProductId).toBe(GARMENTS.bagUnisex.productId);
      expect(res.autoFilledSlots).toEqual([]);
      expect(res.purgedSlots).toEqual(
        expect.arrayContaining([OutfitSlot.TOP, OutfitSlot.BOTTOM]),
      );
    });

    it('AUTO: preserves active model gender when swapping UNISEX ACCESSORY or UNISEX OUTERWEAR', () => {
      const femaleOuterwear = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.TOP]: GARMENTS.shirtFemale,
          [OutfitSlot.BOTTOM]: GARMENTS.trouserFemale,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.trenchUnisex,
        },
      });
      expect(femaleOuterwear.activeModelGender).toBe(ModelGender.FEMALE);
      expect(femaleOuterwear.autoSwitchedGender).toBe(false);
      expect(femaleOuterwear.slots.outerwearProductId).toBe(GARMENTS.trenchUnisex.productId);

      const maleAccessory = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: MALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.TOP]: GARMENTS.shirtMale,
          [OutfitSlot.BOTTOM]: GARMENTS.trouserMale,
        },
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.bagUnisex,
        },
      });
      expect(maleAccessory.activeModelGender).toBe(ModelGender.MALE);
      expect(maleAccessory.autoSwitchedGender).toBe(false);
      expect(maleAccessory.slots.accessoryProductId).toBe(GARMENTS.bagUnisex.productId);
    });

    it('PINNED: allows UNISEX items, but blocks opposite-gender garments with requiresGenderConfirm without mutating currentSlots', () => {
      const maleSlots = {
        [OutfitSlot.TOP]: GARMENTS.shirtMale,
        [OutfitSlot.BOTTOM]: GARMENTS.trouserMale,
      };

      // UNISEX allowed on PINNED MALE
      const unisexAllowed = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: MALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.PINNED,
        currentSlots: maleSlots,
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.trenchUnisex,
        },
      });
      expect(unisexAllowed.applied).toBe(true);
      expect(unisexAllowed.requiresGenderConfirm).toBe(false);
      expect(unisexAllowed.slots.outerwearProductId).toBe(GARMENTS.trenchUnisex.productId);

      // FEMALE blocked on PINNED MALE
      const blockedOnMale = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: MALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.PINNED,
        currentSlots: maleSlots,
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.dressFemale,
        },
      });
      expect(blockedOnMale.applied).toBe(false);
      expect(blockedOnMale.requiresGenderConfirm).toBe(true);
      expect(blockedOnMale.suggestedGender).toBe(ModelGender.FEMALE);
      expect(blockedOnMale.confirmMessageVi).toBeTruthy();
      expect(blockedOnMale.activeStudioModelId).toBe(MALE_MODEL.id);
      expect(blockedOnMale.slots.topProductId).toBe(GARMENTS.shirtMale.productId);
      expect(blockedOnMale.slots.bottomProductId).toBe(GARMENTS.trouserMale.productId);
      expect(blockedOnMale.slots.onePieceProductId).toBeNull();
      expect(blockedOnMale.purgedSlots).toEqual([]);
      expect(blockedOnMale.autoFilledSlots).toEqual([]);

      // MALE blocked on PINNED FEMALE
      const femaleSlots = {
        [OutfitSlot.ONE_PIECE]: GARMENTS.dressFemale,
      };
      const blockedOnFemale = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.PINNED,
        currentSlots: femaleSlots,
        action: {
          type: 'SELECT_GARMENT',
          garment: GARMENTS.shirtMale,
        },
      });
      expect(blockedOnFemale.applied).toBe(false);
      expect(blockedOnFemale.requiresGenderConfirm).toBe(true);
      expect(blockedOnFemale.suggestedGender).toBe(ModelGender.MALE);
      expect(blockedOnFemale.activeStudioModelId).toBe(FEMALE_MODEL.id);
      expect(blockedOnFemale.slots.onePieceProductId).toBe(GARMENTS.dressFemale.productId);
      expect(blockedOnFemale.slots.topProductId).toBeNull();
    });

    it('SWITCH_MODEL: manual gender toggle purges opposite gender, keeps UNISEX, auto-fills companions, and sets undoSnapshot', () => {
      const res = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.ONE_PIECE]: GARMENTS.dressFemale,
          [OutfitSlot.ACCESSORY]: GARMENTS.bagUnisex,
        },
        action: {
          type: 'SWITCH_MODEL',
          targetGender: ModelGender.MALE,
        },
      });

      expect(res.applied).toBe(true);
      expect(res.autoSwitchedGender).toBe(false);
      expect(res.activeStudioModelId).toBe(MALE_MODEL.id);
      expect(res.purgedSlots).toEqual([OutfitSlot.ONE_PIECE]);
      expect(res.slots.onePieceProductId).toBeNull();
      expect(res.slots.topProductId).toBe(MALE_MODEL.defaultCompanionTopId);
      expect(res.slots.bottomProductId).toBe(MALE_MODEL.defaultCompanionBottomId);
      expect(res.slots.accessoryProductId).toBe(GARMENTS.bagUnisex.productId);
      expect(res.autoFilledSlots).toEqual([OutfitSlot.TOP, OutfitSlot.BOTTOM]);
      expect(res.undoSnapshot?.studioModelId).toBe(FEMALE_MODEL.id);
    });

    it('SWITCH_MODEL: switching between two same-gender models keeps all slots and recomputes comboHash', () => {
      const res = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: FEMALE_MODEL,
        availableModels: AVAILABLE_MODELS,
        genderSwitchMode: GenderSwitchMode.AUTO,
        currentSlots: {
          [OutfitSlot.ONE_PIECE]: GARMENTS.dressFemale,
          [OutfitSlot.ACCESSORY]: GARMENTS.clutchFemale,
        },
        action: {
          type: 'SWITCH_MODEL',
          targetModelId: FEMALE_MODEL_ALT.id,
        },
      });

      expect(res.applied).toBe(true);
      expect(res.activeStudioModelId).toBe(FEMALE_MODEL_ALT.id);
      expect(res.purgedSlots).toEqual([]);
      expect(res.autoFilledSlots).toEqual([]);
      expect(res.slots.onePieceProductId).toBe(GARMENTS.dressFemale.productId);
      expect(res.slots.accessoryProductId).toBe(GARMENTS.clutchFemale.productId);
      expect(res.comboHash).toBe(
        computeModelComboHash({
          studioModelId: FEMALE_MODEL_ALT.id,
          onePieceProductId: GARMENTS.dressFemale.productId,
        }),
      );
    });
  });

  describe('Zod Schema Validation & Public DTO Security Boundary', () => {
    const validComboHash = computeModelComboHash({
      studioModelId: FEMALE_MODEL.id,
      topProductId: GARMENTS.shirtFemale.productId,
      bottomProductId: GARMENTS.trouserFemale.productId,
    });

    it('validates all enum schemas and rejects unknown values', () => {
      expect(OutfitSlotSchema.parse('ONE_PIECE')).toBe('ONE_PIECE');
      expect(OutfitSlotSchema.safeParse('SHOES').success).toBe(false);

      expect(ModelGenderSchema.parse('FEMALE')).toBe('FEMALE');
      expect(ModelGenderSchema.safeParse('UNISEX').success).toBe(false);

      expect(GenderAffinitySchema.parse('UNISEX')).toBe('UNISEX');
      expect(GenderAffinitySchema.safeParse('KIDS').success).toBe(false);

      expect(GenderSwitchModeSchema.parse('PINNED')).toBe('PINNED');
      expect(GenderSwitchModeSchema.safeParse('MANUAL').success).toBe(false);

      expect(OutfitOccasionSchema.parse(OutfitOccasion.CONG_SO)).toBe('CONG_SO');
      expect(OutfitOccasionSchema.safeParse('WEDDING').success).toBe(false);

      expect(ModelComboRenderSourceSchema.parse(ModelComboRenderSource.ADMIN_PREBAKE)).toBe(
        'ADMIN_PREBAKE',
      );
      expect(ModelComboRenderSourceSchema.safeParse('EXTERNAL_URL').success).toBe(false);

      expect(LookbookPresetStatusSchema.parse(LookbookPresetStatus.PUBLISHED)).toBe(
        'PUBLISHED',
      );
      expect(LookbookPresetStatusSchema.safeParse('DELETED').success).toBe(false);
    });

    it('validates StudioModelDto, AccessoryAnchorsDto, LookbookPresetDto, ModelOutfitComboDto, and Resolve DTOs', () => {
      const anchors = AccessoryAnchorsDtoSchema.parse({
        pxPerCm: 5.4,
        handGrip: { xPct: 68.5, yPct: 54.2, pxPerCm: 5.4 },
        shoulder: { xPct: 36.0, yPct: 24.5 },
        waist: { xPct: 50.0, yPct: 45.0 },
        feet: { xPct: 50.0, yPct: 92.5 },
      });
      expect(anchors.handGrip?.xPct).toBe(68.5);
      expect(
        AccessoryAnchorsDtoSchema.safeParse({
          handGrip: { xPct: 120, yPct: 50 },
        }).success,
      ).toBe(false);

      const studioModel = StudioModelDtoSchema.parse({
        id: FEMALE_MODEL.id,
        code: 'MODEL_VN_FEMALE_01',
        displayNameVi: 'Người mẫu Linh',
        gender: ModelGender.FEMALE,
        heightCm: 168,
        weightKg: 50,
        statsLabelVi: '168cm · 50kg · 84-62-90',
        baseFrontImageUrl: '/assets/models/female-01-front.webp',
        baseBackImageUrl: '/assets/models/female-01-back.webp',
        segformerMaskUrl: '/assets/models/female-01-mask.png',
        poseKeypoints: { nose: { x: 50, y: 12 } },
        foregroundHandMaskUrl: '/assets/models/female-01-hand.png',
        accessoryAnchors: anchors,
        defaultCompanionTopId: FEMALE_MODEL.defaultCompanionTopId,
        defaultCompanionBottomId: FEMALE_MODEL.defaultCompanionBottomId,
        isDefault: true,
        isActive: true,
        sortOrder: 1,
        createdAt: '2026-12-19T08:00:00.000Z',
        updatedAt: '2026-12-19T08:00:00.000Z',
      });
      expect(studioModel.gender).toBe('FEMALE');

      const hotspot = OutfitHotspotPinDtoSchema.parse({
        slot: OutfitSlot.TOP,
        productId: GARMENTS.shirtFemale.productId,
        pinXPct: 48.2,
        pinYPct: 33.4,
        labelVi: 'Áo sơ mi lụa Nữ cổ đức',
      });
      expect(hotspot.pinXPct).toBe(48.2);

      const combo = ModelOutfitComboDtoSchema.parse({
        id: 'combo-01',
        comboHash: validComboHash,
        studioModelId: FEMALE_MODEL.id,
        topProductId: GARMENTS.shirtFemale.productId,
        bottomProductId: GARMENTS.trouserFemale.productId,
        onePieceProductId: null,
        outerwearProductId: null,
        frontImageUrl: '/assets/combos/combo-01-front.webp',
        backImageUrl: null,
        hotspots: [hotspot],
        renderSource: ModelComboRenderSource.ADMIN_PREBAKE,
        hitCount: 42,
        isVerified: true,
      });
      expect(combo.hitCount).toBe(42);
      expect(
        ModelOutfitComboDtoSchema.safeParse({
          ...combo,
          comboHash: 'not-a-sha256',
        }).success,
      ).toBe(false);

      const preset = LookbookPresetDtoSchema.parse({
        id: 'preset-cong-so-01',
        slug: 'thanh-lich-cong-so-nu',
        titleVi: 'Thanh lịch Công sở Quiet Luxury',
        occasion: OutfitOccasion.CONG_SO,
        studioModelId: FEMALE_MODEL.id,
        comboHash: validComboHash,
        heroImageUrl: '/assets/presets/preset-01.webp',
        slots: OutfitSlotAssignmentDtoSchema.parse({
          topProductId: GARMENTS.shirtFemale.productId,
          bottomProductId: GARMENTS.trouserFemale.productId,
          defaultSkuIds: {
            TOP: 'sku-top-m',
            BOTTOM: 'sku-bottom-m',
          },
          items: [
            {
              slot: OutfitSlot.TOP,
              productId: GARMENTS.shirtFemale.productId,
              skuId: 'sku-top-m',
              sizeCode: 'M',
              colorName: 'Kem ngà',
              selectedForPurchase: true,
            },
          ],
        }),
        hotspots: [hotspot],
        suggestedSwaps: [
          {
            slot: OutfitSlot.OUTERWEAR,
            productId: GARMENTS.blazerFemale.productId,
            reasonVi: 'Thêm áo khoác blazer cho buổi họp quan trọng',
          },
        ],
        status: LookbookPresetStatus.PUBLISHED,
        sortOrder: 1,
        createdAt: '2026-12-19T08:00:00.000Z',
        updatedAt: '2026-12-19T08:00:00.000Z',
      });
      expect(preset.status).toBe('PUBLISHED');

      const resolveReq = ResolveOutfitSlotsRequestDtoSchema.parse({
        action: 'SELECT_GARMENT',
        activeStudioModelId: FEMALE_MODEL.id,
        genderSwitchMode: 'AUTO',
        currentSlots: { onePieceProductId: GARMENTS.dressFemale.productId },
        targetSlot: OutfitSlot.BOTTOM,
        targetProductId: GARMENTS.skirtFemale.productId,
      });
      expect(resolveReq.allowAutoFill).toBe(true);

      const resolveRes = ResolveOutfitSlotsResponseDtoSchema.parse({
        applied: true,
        requiresGenderConfirm: false,
        suggestedGender: null,
        confirmMessageVi: null,
        activeStudioModelId: FEMALE_MODEL.id,
        activeModelGender: ModelGender.FEMALE,
        genderSwitchMode: GenderSwitchMode.AUTO,
        slots: {
          topProductId: GARMENTS.shirtFemale.productId,
          bottomProductId: GARMENTS.trouserFemale.productId,
          onePieceProductId: null,
          outerwearProductId: null,
          accessoryProductId: null,
        },
        comboHash: validComboHash,
        cacheHit: true,
        comboRecord: combo,
        hotspots: [hotspot],
        autoSwitchedGender: false,
        switchNoticeVi: null,
        purgedSlots: [],
        autoFilledSlots: [],
        undoSnapshot: null,
        resolvedProducts: [],
      });
      expect(resolveRes.cacheHit).toBe(true);
    });

    it('validates Wardrobe, SavedOutfit, AddOutfitBundle, and Admin Upsert DTOs', () => {
      const query = WardrobeCandidatesQuerySchema.parse({
        slot: OutfitSlot.TOP,
        gender: GenderAffinity.FEMALE,
        occasion: OutfitOccasion.CONG_SO,
        inStockOnly: 'false',
        page: '2',
        limit: '24',
      });
      expect(query.page).toBe(2);
      expect(query.limit).toBe(24);
      expect(query.inStockOnly).toBe(false);
      expect(WardrobeCandidatesQuerySchema.parse({ inStockOnly: '0' }).inStockOnly).toBe(false);
      expect(WardrobeCandidatesQuerySchema.parse({ inStockOnly: 'true' }).inStockOnly).toBe(true);
      expect(WardrobeCandidatesQuerySchema.parse({ inStockOnly: '' }).inStockOnly).toBeUndefined();

      const candidate = WardrobeCandidateDtoSchema.parse({
        productId: GARMENTS.shirtFemale.productId,
        slug: 'ao-so-mi-lua-nu',
        title: 'Áo sơ mi lụa Nữ',
        categorySlug: 'ao-so-mi',
        categoryName: 'Áo sơ mi',
        outfitSlot: OutfitSlot.TOP,
        genderAffinity: GenderAffinity.FEMALE,
        minPriceVnd: 1290000,
        imageUrl: '/assets/products/shirt-01.webp',
        inStock: true,
        totalAvailableQty: 18,
        skus: [
          {
            skuId: 'sku-01',
            variantId: 'var-01',
            skuCode: 'TV-SM-KEM-M',
            sizeCode: 'M',
            colorName: 'Kem ngà',
            colorHex: '#F3ECE1',
            basePriceVnd: 1490000,
            salePriceVnd: 1290000,
            availableQty: 8,
            inStock: true,
          },
        ],
      });
      expect(candidate.skus).toHaveLength(1);

      const createSaved = CreateSavedOutfitRequestDtoSchema.parse({
        titleVi: 'Set công sở thứ Hai',
        occasion: OutfitOccasion.CONG_SO,
        studioModelId: FEMALE_MODEL.id,
        slots: {
          topProductId: GARMENTS.shirtFemale.productId,
          bottomProductId: GARMENTS.trouserFemale.productId,
        },
      });
      expect(createSaved.isPublic).toBe(false);

      const savedOutfit = CustomerSavedOutfitDtoSchema.parse({
        id: 'saved-01',
        userId: 'user-01',
        shareCode: 'TVLOOK88',
        titleVi: 'Set công sở thứ Hai',
        occasion: OutfitOccasion.CONG_SO,
        studioModelId: FEMALE_MODEL.id,
        comboHash: validComboHash,
        slots: {
          topProductId: GARMENTS.shirtFemale.productId,
          bottomProductId: GARMENTS.trouserFemale.productId,
        },
        previewImageUrl: '/assets/combos/combo-01-front.webp',
        createdAt: '2026-12-19T08:10:00.000Z',
      });
      expect(savedOutfit.shareCode).toBe('TVLOOK88');

      const bundleReq = AddOutfitBundleRequestDtoSchema.parse({
        studioModelId: FEMALE_MODEL.id,
        comboHash: validComboHash,
        items: [
          {
            slot: OutfitSlot.TOP,
            productId: GARMENTS.shirtFemale.productId,
            skuId: 'sku-top-m',
            sizeCode: 'M',
            qty: 1,
          },
          {
            slot: OutfitSlot.BOTTOM,
            productId: GARMENTS.trouserFemale.productId,
            skuId: 'sku-bottom-m',
            sizeCode: 'M',
            qty: 1,
          },
        ],
      });
      expect(bundleReq.items[0].selectedForPurchase).toBe(true);

      const bundleRes = AddOutfitBundleResponseDtoSchema.parse({
        bundleGroupId: 'bundle-01',
        addedItems: [
          {
            slot: OutfitSlot.TOP,
            productId: GARMENTS.shirtFemale.productId,
            skuId: 'sku-top-m',
            productName: 'Áo sơ mi lụa Nữ',
            sizeCode: 'M',
            qty: 1,
            unitPriceVnd: 1290000,
            lineTotalVnd: 1290000,
          },
        ],
        skippedUnavailableItems: [
          {
            slot: OutfitSlot.BOTTOM,
            productId: GARMENTS.trouserFemale.productId,
            skuId: 'sku-bottom-m',
            productName: 'Quần tây Nữ ống suông',
            sizeCode: 'M',
            requestedQty: 1,
            availableQty: 0,
            reasonCode: 'OUT_OF_STOCK',
            reasonVi: 'Size M hiện đã hết hàng, gợi ý mẫu quần cùng khe còn hàng.',
            suggestions: [
              {
                slot: OutfitSlot.BOTTOM,
                productId: 'prod-trouser-female-02',
                slug: 'quan-tay-nu-ong-dung',
                title: 'Quần tây Nữ ống đứng',
                skuId: 'sku-bottom-alt-m',
                sizeCode: 'M',
                priceVnd: 1350000,
                availableQty: 6,
              },
            ],
          },
        ],
        cartSummary: {
          cartKey: 'user:user-01',
          totalQty: 1,
          subtotalVnd: 1290000,
          comboDiscountPct: 0,
          comboDiscountVnd: 0,
          totalVnd: 1290000,
        },
      });
      expect(bundleRes.skippedUnavailableItems[0].suggestions).toHaveLength(1);

      // Admin Upsert DTOs
      expect(
        UpsertStudioModelRequestDtoSchema.parse({
          code: 'MODEL_VN_MALE_01',
          displayNameVi: 'Người mẫu Nam Minh',
          gender: ModelGender.MALE,
          heightCm: '178',
          weightKg: '72',
          statsLabelVi: '178cm · 72kg',
          baseFrontImageUrl: '/assets/models/male-01.webp',
        }).heightCm,
      ).toBe(178);

      expect(
        UpsertLookbookPresetRequestDtoSchema.parse({
          slug: 'cong-so-nam-01',
          titleVi: 'Công sở Nam tối giản',
          occasion: OutfitOccasion.CONG_SO,
          studioModelId: MALE_MODEL.id,
          heroImageUrl: '/assets/presets/male-01.webp',
          slots: {
            topProductId: GARMENTS.shirtMale.productId,
            bottomProductId: GARMENTS.trouserMale.productId,
          },
        }).status,
      ).toBe(LookbookPresetStatus.DRAFT);

      expect(
        UpsertModelOutfitComboRequestDtoSchema.parse({
          studioModelId: MALE_MODEL.id,
          topProductId: GARMENTS.shirtMale.productId,
          bottomProductId: GARMENTS.trouserMale.productId,
          frontImageUrl: '/assets/combos/male-01.webp',
        }).renderSource,
      ).toBe(ModelComboRenderSource.ADMIN_PREBAKE);
    });

    it('declares ZERO Layer 5 restricted cost/WAC/COGS/margin fields in Storefront/Public DTOs', () => {
      const publicSchemas = [
        StudioModelDtoSchema,
        OutfitSlotAssignmentDtoSchema,
        OutfitHotspotPinDtoSchema,
        WardrobeCandidateDtoSchema,
        LookbookPresetDtoSchema,
        ModelOutfitComboDtoSchema,
        ResolveOutfitSlotsResponseDtoSchema,
        CustomerSavedOutfitDtoSchema,
        AddOutfitBundleResponseDtoSchema,
      ];

      for (const schema of publicSchemas) {
        const keys = Object.keys(schema.shape);
        const leaked = keys.filter((key) => isLayer5RestrictedFieldKey(key));
        expect(leaked).toEqual([]);
      }
    });
  });
});

describe('@atelier/contracts — Chặng 2.1 3-Tier Render, Tier-3 Composite, Hotspots & Pre-GPU Guard', () => {
  const STUDIO_MODEL_WITH_ANCHORS = {
    id: FEMALE_MODEL.id,
    gender: ModelGender.FEMALE,
    foregroundHandMaskUrl: '/assets/models/female-01-hand-mask.png',
    accessoryAnchors: {
      pxPerCm: 5.2,
      handGrip: { xPct: 68.5, yPct: 54.5, pxPerCm: 5.2, rotationDeg: -8 },
      shoulder: { xPct: 35.5, yPct: 25.0, pxPerCm: 5.2, rotationDeg: 5 },
      waist: { xPct: 50.0, yPct: 44.8, pxPerCm: 5.2, rotationDeg: 0 },
      feet: { xPct: 50.5, yPct: 92.2, pxPerCm: 5.2, rotationDeg: 0 },
    },
    poseKeypoints: {
      left_shoulder: { x: 39, y: 22 },
      right_shoulder: { x: 61, y: 22 },
      left_hip: { x: 43, y: 48 },
      right_hip: { x: 57, y: 48 },
      left_knee: { x: 45, y: 74 },
      right_knee: { x: 55, y: 74 },
    },
  };

  describe('buildAccessoryOverlayLayer & inferAccessoryAnchorZone', () => {
    it('routes Clutch / Ví cầm tay / Handbag / Tote / Mini bag to HAND_GRIP with hand occlusion and physical cm scaling', () => {
      const clutchOverlay = buildAccessoryOverlayLayer({
        studioModel: STUDIO_MODEL_WITH_ANCHORS,
        accessoryProduct: {
          productId: 'prod-clutch-01',
          title: 'Ví cầm tay dự tiệc satin',
          garmentCategory: 'Clutch',
          accessoryCutoutUrl: '/assets/accessories/clutch-01.png',
          physicalWidthCm: 24,
        },
      });

      expect(AccessoryOverlayLayerDtoSchema.parse(clutchOverlay)).toEqual(clutchOverlay);
      expect(clutchOverlay.anchorZone).toBe(AccessoryAnchorZone.HAND_GRIP);
      expect(clutchOverlay.handOcclusionEnabled).toBe(true);
      expect(clutchOverlay.foregroundHandMaskUrl).toBe('/assets/models/female-01-hand-mask.png');
      expect(clutchOverlay.anchorXPct).toBe(68.5);
      expect(clutchOverlay.anchorYPct).toBe(54.5);
      expect(clutchOverlay.rotationDeg).toBe(-8);
      expect(clutchOverlay.dropShadowCss).toBe(DEFAULT_ACCESSORY_DROP_SHADOW_CSS);
      expect(clutchOverlay.physicalWidthCm).toBe(24);
      // 24cm * 5.2px/cm / 768px * 100 = 16.25%
      expect(clutchOverlay.renderedWidthPct).toBeCloseTo(16.25, 2);
      expect(clutchOverlay.renderedHeightPct).toBeGreaterThan(0);
      expect(clutchOverlay.renderedHeightPct).toBeLessThan(30);

      // Disables handOcclusionEnabled when foregroundHandMaskUrl is absent
      const withoutHandMask = buildAccessoryOverlayLayer({
        studioModel: { ...STUDIO_MODEL_WITH_ANCHORS, foregroundHandMaskUrl: null },
        accessoryProduct: {
          productId: 'prod-tote-01',
          title: 'Túi xách tay Tote da bê',
        },
      });
      expect(withoutHandMask.anchorZone).toBe(AccessoryAnchorZone.HAND_GRIP);
      expect(withoutHandMask.handOcclusionEnabled).toBe(false);
      expect(withoutHandMask.foregroundHandMaskUrl).toBeNull();
      // Fallback physicalWidthCm for handbag/tote = 28cm -> 28 * 5.2 / 768 * 100 = 18.96%
      expect(withoutHandMask.physicalWidthCm).toBe(28);
      expect(withoutHandMask.renderedWidthPct).toBeCloseTo(18.96, 2);

      // Additional HAND_GRIP variants
      expect(inferAccessoryAnchorZone({ title: 'Structured Handbag' })).toBe(
        AccessoryAnchorZone.HAND_GRIP,
      );
      expect(inferAccessoryAnchorZone({ title: 'Leather Mini Bag' })).toBe(
        AccessoryAnchorZone.HAND_GRIP,
      );

      // Clamps extreme physical widths safely into [8, 45]%
      const tinyOverlay = buildAccessoryOverlayLayer({
        studioModel: STUDIO_MODEL_WITH_ANCHORS,
        accessoryProduct: { productId: 'prod-mini', title: 'Ví nhỏ', physicalWidthCm: 4 },
      });
      expect(tinyOverlay.renderedWidthPct).toBe(8);

      const oversizedOverlay = buildAccessoryOverlayLayer({
        studioModel: STUDIO_MODEL_WITH_ANCHORS,
        accessoryProduct: { productId: 'prod-giant', title: 'Tote lớn', physicalWidthCm: 110 },
      });
      expect(oversizedOverlay.renderedWidthPct).toBe(45);
    });

    it('routes Túi đeo vai / Túi đeo chéo / Crossbody / Khăn choàng to SHOULDER with handOcclusionEnabled=false', () => {
      const shoulderBag = buildAccessoryOverlayLayer({
        studioModel: STUDIO_MODEL_WITH_ANCHORS,
        accessoryProduct: {
          productId: 'prod-shoulder-01',
          title: 'Túi đeo vai da tối giản',
          flatAssetUrl: '/assets/accessories/shoulder-01.png',
        },
      });
      expect(shoulderBag.anchorZone).toBe(AccessoryAnchorZone.SHOULDER);
      expect(shoulderBag.handOcclusionEnabled).toBe(false);
      expect(shoulderBag.anchorXPct).toBe(35.5);
      expect(shoulderBag.anchorYPct).toBe(25);
      expect(shoulderBag.accessoryCutoutUrl).toBe('/assets/accessories/shoulder-01.png');

      expect(inferAccessoryAnchorZone({ title: 'Túi đeo chéo mini' })).toBe(
        AccessoryAnchorZone.SHOULDER,
      );
      expect(inferAccessoryAnchorZone({ title: 'Leather Crossbody Bag' })).toBe(
        AccessoryAnchorZone.SHOULDER,
      );
      expect(inferAccessoryAnchorZone({ title: 'Shoulder Bag Ivory' })).toBe(
        AccessoryAnchorZone.SHOULDER,
      );

      const scarf = buildAccessoryOverlayLayer({
        studioModel: STUDIO_MODEL_WITH_ANCHORS,
        accessoryProduct: {
          productId: 'prod-scarf-01',
          title: 'Khăn choàng lụa tơ tằm',
        },
      });
      expect(scarf.anchorZone).toBe(AccessoryAnchorZone.SHOULDER);
      expect(scarf.handOcclusionEnabled).toBe(false);
      expect(scarf.physicalWidthCm).toBe(30);
    });

    it('routes Thắt lưng / Dây nịt / Belt to WAIST with handOcclusionEnabled=false', () => {
      const belt = buildAccessoryOverlayLayer({
        studioModel: STUDIO_MODEL_WITH_ANCHORS,
        accessoryProduct: {
          productId: 'prod-belt-01',
          title: 'Thắt lưng da khóa vàng đồng',
          imageUrl: '/assets/accessories/belt-01.png',
        },
      });
      expect(belt.anchorZone).toBe(AccessoryAnchorZone.WAIST);
      expect(belt.handOcclusionEnabled).toBe(false);
      expect(belt.anchorXPct).toBe(50);
      expect(belt.anchorYPct).toBe(44.8);
      expect(belt.renderedWidthPct).toBe(22.6);
      expect(belt.physicalWidthCm).toBe(32);

      const defaultWaistBelt = buildAccessoryOverlayLayer({
        studioModel: { id: MALE_MODEL.id, accessoryAnchors: null },
        accessoryProduct: {
          productId: 'prod-belt-male-waist',
          title: 'Thắt lưng da bò nam',
          physicalWidthCm: 30.5,
          hiddenByOuterwear: true,
          statusNoteVi: 'Đang đeo dưới lớp áo khoác',
        },
      });
      expect(defaultWaistBelt.anchorXPct).toBe(49.8);
      expect(defaultWaistBelt.anchorYPct).toBe(39.7);
      expect(defaultWaistBelt.renderedWidthPct).toBe(22.6);
      expect(defaultWaistBelt.hiddenByOuterwear).toBe(true);
      expect(AccessoryOverlayLayerDtoSchema.parse(defaultWaistBelt)).toEqual(defaultWaistBelt);

      expect(inferAccessoryAnchorZone({ title: 'Dây nịt nam cao cấp' })).toBe(
        AccessoryAnchorZone.WAIST,
      );
      expect(inferAccessoryAnchorZone({ title: 'Minimalist Leather Belt' })).toBe(
        AccessoryAnchorZone.WAIST,
      );
    });

    it('routes Giày / Guốc / Boots / Sandal / Cao gót / Loafer / Sneaker to FEET with fallback anchors', () => {
      const heel = buildAccessoryOverlayLayer({
        studioModel: {
          id: FEMALE_MODEL.id,
          foregroundHandMaskUrl: '/assets/models/hand.png',
          accessoryAnchors: null,
        },
        accessoryProduct: {
          productId: 'prod-heel-01',
          title: 'Giày cao gót mũi nhọn',
          physicalWidthCm: 25,
        },
      });
      expect(heel.anchorZone).toBe(AccessoryAnchorZone.FEET);
      expect(heel.handOcclusionEnabled).toBe(false);
      expect(heel.anchorXPct).toBe(50);
      expect(heel.anchorYPct).toBe(92.4);
      expect(heel.physicalWidthCm).toBe(25);

      const capOverlay = buildAccessoryOverlayLayer({
        studioModel: { id: MALE_MODEL.id, accessoryAnchors: { pxPerCm: 6.1 } },
        accessoryProduct: {
          productId: 'prod-cap-01',
          slot: OutfitSlot.HEADWEAR,
          title: 'Nón Lưỡi Trai Nam',
          zIndex: 12,
        },
      });
      expect(capOverlay.anchorZone).toBe(AccessoryAnchorZone.HEAD_CAP);
      expect(capOverlay.anchorXPct).toBe(50);
      expect(capOverlay.anchorYPct).toBe(5.8);
      expect(capOverlay.zIndex).toBe(12);
      expect(AccessoryOverlayLayerDtoSchema.parse(capOverlay)).toEqual(capOverlay);

      const socksOverlay = buildAccessoryOverlayLayer({
        studioModel: { id: MALE_MODEL.id, accessoryAnchors: { pxPerCm: 6.1 } },
        accessoryProduct: {
          productId: 'prod-socks-01',
          slot: OutfitSlot.SOCKS,
          title: 'Tất Cổ Cao Nam',
          zIndex: 8,
          hiddenByLongBottom: true,
          statusNoteVi: 'Đang mang bên dưới gấu quần dài',
        },
      });
      expect(socksOverlay.anchorZone).toBe(AccessoryAnchorZone.ANKLE_SOCKS);
      expect(socksOverlay.anchorXPct).toBe(50);
      expect(socksOverlay.anchorYPct).toBe(86.2);
      expect(socksOverlay.hiddenByLongBottom).toBe(true);
      expect(socksOverlay.statusNoteVi).toBe('Đang mang bên dưới gấu quần dài');
      expect(AccessoryOverlayLayerDtoSchema.parse(socksOverlay)).toEqual(socksOverlay);

      const feetSamples = [
        'Guốc mộc quai ngang',
        'Chelsea Boots da lộn',
        'Sandal quai mảnh',
        'Loafer da bò Ý',
        'Sneaker trắng tối giản',
      ];
      for (const sample of feetSamples) {
        expect(inferAccessoryAnchorZone({ title: sample }), sample).toBe(
          AccessoryAnchorZone.FEET,
        );
      }
    });
  });

  describe('deriveDefaultOutfitHotspots', () => {
    it('generates valid (0..100) hotspots for ONE_PIECE + OUTERWEAR + ACCESSORY from poseKeypoints & accessoryAnchors', () => {
      const pins = deriveDefaultOutfitHotspots({
        studioModel: STUDIO_MODEL_WITH_ANCHORS,
        slots: {
          onePieceProductId: GARMENTS.dressFemale.productId,
          outerwearProductId: GARMENTS.blazerFemale.productId,
          accessoryProductId: GARMENTS.clutchFemale.productId,
          items: [
            {
              slot: OutfitSlot.ONE_PIECE,
              productId: GARMENTS.dressFemale.productId,
              title: GARMENTS.dressFemale.title,
              slug: 'dam-lua-satin-midi',
              priceVnd: 2490000,
              inStock: true,
            },
            {
              slot: OutfitSlot.OUTERWEAR,
              productId: GARMENTS.blazerFemale.productId,
              title: GARMENTS.blazerFemale.title,
              slug: 'ao-blazer-tweed-nu',
              priceVnd: 2890000,
              inStock: true,
            },
            {
              slot: OutfitSlot.ACCESSORY,
              productId: GARMENTS.clutchFemale.productId,
              title: GARMENTS.clutchFemale.title,
              garmentCategory: GARMENTS.clutchFemale.garmentCategory,
              slug: 'vi-cam-tay-du-tiec-nu',
              priceVnd: 1290000,
              inStock: true,
            },
          ],
        },
      });

      expect(pins).toHaveLength(3);
      for (const pin of pins) {
        expect(OutfitHotspotPinDtoSchema.parse(pin)).toEqual(pin);
        expect(pin.pinXPct).toBeGreaterThanOrEqual(0);
        expect(pin.pinXPct).toBeLessThanOrEqual(100);
        expect(pin.pinYPct).toBeGreaterThanOrEqual(0);
        expect(pin.pinYPct).toBeLessThanOrEqual(100);
      }

      const outerwearPin = pins.find((p) => p.slot === OutfitSlot.OUTERWEAR);
      const onePiecePin = pins.find((p) => p.slot === OutfitSlot.ONE_PIECE);
      const accessoryPin = pins.find((p) => p.slot === OutfitSlot.ACCESSORY);

      expect(outerwearPin?.pinXPct).toBeGreaterThanOrEqual(35);
      expect(outerwearPin?.pinXPct).toBeLessThanOrEqual(44);
      expect(outerwearPin?.pinYPct).toBeGreaterThanOrEqual(26);
      expect(outerwearPin?.pinYPct).toBeLessThanOrEqual(32);

      expect(onePiecePin?.pinXPct).toBeCloseTo(50, 1);
      expect(onePiecePin?.pinYPct).toBeGreaterThanOrEqual(34);
      expect(onePiecePin?.pinYPct).toBeLessThanOrEqual(44);

      // ACCESSORY hotspot must exactly match handGrip anchor
      expect(accessoryPin?.pinXPct).toBe(68.5);
      expect(accessoryPin?.pinYPct).toBe(54.5);
    });

    it('generates valid hotspots for TOP + BOTTOM + ACCESSORY from normalized 0..1 poseKeypoints & anatomical defaults', () => {
      const normalizedModel = {
        id: MALE_MODEL.id,
        gender: ModelGender.MALE,
        poseKeypoints: {
          leftShoulder: { x: 0.38, y: 0.22 },
          rightShoulder: { x: 0.62, y: 0.22 },
          leftHip: { x: 0.43, y: 0.48 },
          rightHip: { x: 0.57, y: 0.48 },
          leftKnee: { x: 0.44, y: 0.74 },
          rightKnee: { x: 0.56, y: 0.74 },
        },
        accessoryAnchors: {
          waist: { xPct: 50.2, yPct: 45.4 },
        },
      };

      const pins = deriveDefaultOutfitHotspots({
        studioModel: normalizedModel,
        slots: {
          [OutfitSlot.TOP]: GARMENTS.shirtMale,
          [OutfitSlot.BOTTOM]: GARMENTS.trouserMale,
          [OutfitSlot.ACCESSORY]: {
            productId: 'prod-belt-male-01',
            slot: OutfitSlot.ACCESSORY,
            genderAffinity: GenderAffinity.UNISEX,
            garmentCategory: 'Thắt lưng',
            title: 'Thắt lưng da khóa bạc',
          },
        },
      });

      expect(pins).toHaveLength(3);
      const topPin = pins.find((p) => p.slot === OutfitSlot.TOP);
      const bottomPin = pins.find((p) => p.slot === OutfitSlot.BOTTOM);
      const accessoryPin = pins.find((p) => p.slot === OutfitSlot.ACCESSORY);

      expect(topPin?.pinXPct).toBeCloseTo(50, 1);
      expect(topPin?.pinYPct).toBeGreaterThanOrEqual(33);
      expect(topPin?.pinYPct).toBeLessThanOrEqual(42);

      expect(bottomPin?.pinXPct).toBeCloseTo(52, 1);
      expect(bottomPin?.pinYPct).toBeGreaterThanOrEqual(61);
      expect(bottomPin?.pinYPct).toBeLessThanOrEqual(67);

      expect(accessoryPin?.pinXPct).toBe(50.2);
      expect(accessoryPin?.pinYPct).toBe(45.4);

      // Fallback without poseKeypoints or accessoryAnchors still produces anatomical defaults
      const fallbackPins = deriveDefaultOutfitHotspots({
        studioModel: { id: FEMALE_MODEL.id },
        slots: {
          topProductId: GARMENTS.shirtFemale.productId,
          bottomProductId: GARMENTS.trouserFemale.productId,
          outerwearProductId: GARMENTS.blazerFemale.productId,
        },
      });
      expect(fallbackPins).toHaveLength(3);
      for (const pin of fallbackPins) {
        expect(OutfitHotspotPinDtoSchema.parse(pin)).toEqual(pin);
      }
    });
  });

  describe('validateModelComboForGpuRender', () => {
    it('hard-blocks MODEL_GARMENT_GENDER_MISMATCH for FEMALE / Dress / Skirt / Camisole on MALE model', () => {
      // Explicit FEMALE garment on MALE
      const femaleShirtOnMale = validateModelComboForGpuRender({
        studioModelGender: ModelGender.MALE,
        slotsWithMeta: [
          {
            slot: OutfitSlot.TOP,
            productId: GARMENTS.shirtFemale.productId,
            genderAffinity: GenderAffinity.FEMALE,
            title: GARMENTS.shirtFemale.title,
          },
        ],
      });
      expect(femaleShirtOnMale.valid).toBe(false);
      if (!femaleShirtOnMale.valid) {
        expect(femaleShirtOnMale.code).toBe(
          GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
        );
        expect(femaleShirtOnMale.offendingSlot).toBe(OutfitSlot.TOP);
        expect(femaleShirtOnMale.offendingProductId).toBe(GARMENTS.shirtFemale.productId);
      }

      // UNISEX-tagged dress (ONE_PIECE) on MALE -> STILL hard-blocked
      const dressOnMale = validateModelComboForGpuRender({
        studioModelGender: ModelGender.MALE,
        slotsWithMeta: [
          {
            slot: OutfitSlot.ONE_PIECE,
            productId: GARMENTS.dressUnisexTagged.productId,
            genderAffinity: GenderAffinity.UNISEX,
            title: GARMENTS.dressUnisexTagged.title,
            garmentCategory: GARMENTS.dressUnisexTagged.garmentCategory,
          },
        ],
      });
      expect(dressOnMale.valid).toBe(false);
      if (!dressOnMale.valid) {
        expect(dressOnMale.code).toBe(
          GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
        );
      }

      // UNISEX-tagged skirt on MALE -> STILL hard-blocked
      const skirtOnMale = validateModelComboForGpuRender({
        studioModelGender: ModelGender.MALE,
        slotsWithMeta: [
          {
            slot: OutfitSlot.TOP,
            productId: GARMENTS.shirtMale.productId,
            genderAffinity: GenderAffinity.MALE,
            title: GARMENTS.shirtMale.title,
          },
          {
            slot: OutfitSlot.BOTTOM,
            productId: GARMENTS.skirtUnisexTagged.productId,
            genderAffinity: GenderAffinity.UNISEX,
            title: GARMENTS.skirtUnisexTagged.title,
            garmentCategory: GARMENTS.skirtUnisexTagged.garmentCategory,
          },
        ],
      });
      expect(skirtOnMale.valid).toBe(false);
      if (!skirtOnMale.valid) {
        expect(skirtOnMale.code).toBe(
          GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
        );
        expect(skirtOnMale.offendingSlot).toBe(OutfitSlot.BOTTOM);
      }

      // Áo hai dây (even if tagged UNISEX) on MALE -> hard-blocked
      const camisoleOnMale = validateModelComboForGpuRender({
        studioModelGender: ModelGender.MALE,
        slotsWithMeta: [
          {
            slot: OutfitSlot.TOP,
            productId: 'prod-cami-01',
            genderAffinity: GenderAffinity.UNISEX,
            title: 'Áo hai dây lụa cổ đổ',
          },
        ],
      });
      expect(camisoleOnMale.valid).toBe(false);
      if (!camisoleOnMale.valid) {
        expect(camisoleOnMale.code).toBe(
          GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
        );
      }
    });

    it('hard-blocks MODEL_GARMENT_GENDER_MISMATCH for MALE garment on FEMALE model', () => {
      const maleOnFemale = validateModelComboForGpuRender({
        studioModelGender: ModelGender.FEMALE,
        slotsWithMeta: [
          {
            slot: OutfitSlot.TOP,
            productId: GARMENTS.shirtMale.productId,
            genderAffinity: GenderAffinity.MALE,
            title: GARMENTS.shirtMale.title,
          },
        ],
      });
      expect(maleOnFemale.valid).toBe(false);
      if (!maleOnFemale.valid) {
        expect(maleOnFemale.code).toBe(
          GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
        );
        expect(maleOnFemale.offendingProductId).toBe(GARMENTS.shirtMale.productId);
      }
    });

    it('blocks ACCESSORY_NOT_ALLOWED_ON_GPU, CONFLICTING_ONE_PIECE_AND_SEPARATES, and EMPTY_MAIN_GARMENTS', () => {
      const withAccessory = validateModelComboForGpuRender({
        studioModelGender: ModelGender.FEMALE,
        slotsWithMeta: [
          {
            slot: OutfitSlot.ONE_PIECE,
            productId: GARMENTS.dressFemale.productId,
            genderAffinity: GenderAffinity.FEMALE,
            title: GARMENTS.dressFemale.title,
          },
          {
            slot: OutfitSlot.ACCESSORY,
            productId: GARMENTS.bagUnisex.productId,
            genderAffinity: GenderAffinity.UNISEX,
            title: GARMENTS.bagUnisex.title,
          },
        ],
      });
      expect(withAccessory.valid).toBe(false);
      for (const nonGpuSlot of [
        OutfitSlot.HEADWEAR,
        OutfitSlot.SOCKS,
        OutfitSlot.FOOTWEAR,
        OutfitSlot.ACCESSORY,
        OutfitSlot.COMPANION,
      ]) {
        const blockedNonGpu = validateModelComboForGpuRender({
          studioModelGender: ModelGender.MALE,
          slotsWithMeta: [
            {
              slot: OutfitSlot.TOP,
              productId: GARMENTS.shirtMale.productId,
              genderAffinity: GenderAffinity.MALE,
              title: GARMENTS.shirtMale.title,
            },
            {
              slot: nonGpuSlot,
              productId: `prod-${nonGpuSlot.toLowerCase()}`,
              genderAffinity: GenderAffinity.MALE,
              title: nonGpuSlot,
            },
          ],
        });
        expect(blockedNonGpu.valid).toBe(false);
        if (!blockedNonGpu.valid) {
          expect(blockedNonGpu.code).toBe(
            GpuRenderValidationErrorCode.ACCESSORY_NOT_ALLOWED_ON_GPU,
          );
          expect(blockedNonGpu.offendingSlot).toBe(nonGpuSlot);
        }
      }

      const conflicting = validateModelComboForGpuRender({
        studioModelGender: ModelGender.FEMALE,
        slotsWithMeta: [
          {
            slot: OutfitSlot.ONE_PIECE,
            productId: GARMENTS.dressFemale.productId,
            genderAffinity: GenderAffinity.FEMALE,
            title: GARMENTS.dressFemale.title,
          },
          {
            slot: OutfitSlot.TOP,
            productId: GARMENTS.shirtFemale.productId,
            genderAffinity: GenderAffinity.FEMALE,
            title: GARMENTS.shirtFemale.title,
          },
        ],
      });
      expect(conflicting.valid).toBe(false);
      if (!conflicting.valid) {
        expect(conflicting.code).toBe(
          GpuRenderValidationErrorCode.CONFLICTING_ONE_PIECE_AND_SEPARATES,
        );
      }

      const empty = validateModelComboForGpuRender({
        studioModelGender: ModelGender.MALE,
        slotsWithMeta: [],
      });
      expect(empty.valid).toBe(false);
      if (!empty.valid) {
        expect(empty.code).toBe(GpuRenderValidationErrorCode.EMPTY_MAIN_GARMENTS);
      }
    });

    it('allows UNISEX garments on both FEMALE and MALE models and valid same-gender combinations', () => {
      const unisexOnMale = validateModelComboForGpuRender({
        studioModelGender: ModelGender.MALE,
        slotsWithMeta: [
          {
            slot: OutfitSlot.TOP,
            productId: 'prod-dress-shirt-unisex',
            genderAffinity: GenderAffinity.UNISEX,
            title: 'Unisex Dress Shirt Poplin',
          },
          {
            slot: OutfitSlot.BOTTOM,
            productId: 'prod-dress-trousers-unisex',
            genderAffinity: GenderAffinity.UNISEX,
            title: 'Tailored Dress Trousers Unisex',
          },
          {
            slot: OutfitSlot.OUTERWEAR,
            productId: GARMENTS.trenchUnisex.productId,
            genderAffinity: GenderAffinity.UNISEX,
            title: GARMENTS.trenchUnisex.title,
          },
        ],
      });
      expect(unisexOnMale.valid).toBe(true);
      if (unisexOnMale.valid) {
        expect(unisexOnMale.mainGarmentSlots).toHaveLength(3);
      }

      const unisexOnFemale = validateModelComboForGpuRender({
        studioModelGender: ModelGender.FEMALE,
        slotsWithMeta: [
          {
            slot: OutfitSlot.ONE_PIECE,
            productId: GARMENTS.dressFemale.productId,
            genderAffinity: GenderAffinity.FEMALE,
            title: GARMENTS.dressFemale.title,
          },
          {
            slot: OutfitSlot.OUTERWEAR,
            productId: GARMENTS.trenchUnisex.productId,
            genderAffinity: GenderAffinity.UNISEX,
            title: GARMENTS.trenchUnisex.title,
          },
        ],
      });
      expect(unisexOnFemale.valid).toBe(true);
      if (unisexOnFemale.valid) {
        expect(unisexOnFemale.mainGarmentSlots).toHaveLength(2);
      }
    });
  });

  describe('Queue Priority Weights, Stage 2 DTOs, Socket Events & Layer 5 Security Boundary', () => {
    const validComboHash = computeModelComboHash({
      studioModelId: FEMALE_MODEL.id,
      topProductId: GARMENTS.shirtFemale.productId,
      bottomProductId: GARMENTS.trouserFemale.productId,
    });

    it('enforces VTON_QUEUE_PRIORITY_WEIGHT ordering P1 < P2 < P3 and compareVtonQueuePriority', () => {
      expect(VTON_QUEUE_PRIORITY_WEIGHT[VtonQueuePriority.P1_PRIVATE_USER_TRYON]).toBe(1);
      expect(VTON_QUEUE_PRIORITY_WEIGHT[VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND]).toBe(2);
      expect(VTON_QUEUE_PRIORITY_WEIGHT[VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH]).toBe(3);

      expect(
        VTON_QUEUE_PRIORITY_WEIGHT[VtonQueuePriority.P1_PRIVATE_USER_TRYON],
      ).toBeLessThan(VTON_QUEUE_PRIORITY_WEIGHT[VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND]);
      expect(
        VTON_QUEUE_PRIORITY_WEIGHT[VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND],
      ).toBeLessThan(VTON_QUEUE_PRIORITY_WEIGHT[VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH]);

      const unsorted: VtonQueuePriority[] = [
        VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
        VtonQueuePriority.P1_PRIVATE_USER_TRYON,
        VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
      ];
      expect([...unsorted].sort(compareVtonQueuePriority)).toEqual([
        VtonQueuePriority.P1_PRIVATE_USER_TRYON,
        VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
        VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
      ]);
      expect(
        compareVtonQueuePriority(
          VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
          VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
        ),
      ).toBe(0);
    });

    it('validates all Chặng 2.1 enums, Resolve extension, Render Job, Pre-bake Matrix, Batch, and Socket Event DTOs', () => {
      expect(ModelRenderTierSchema.parse('TIER1_PREBAKED_CACHE')).toBe(
        ModelRenderTier.TIER1_PREBAKED_CACHE,
      );
      expect(ModelRenderTierSchema.parse('TIER2_ONDEMAND_AI')).toBe(
        ModelRenderTier.TIER2_ONDEMAND_AI,
      );
      expect(ModelRenderTierSchema.parse('TIER3_ACCESSORY_COMPOSITE')).toBe(
        ModelRenderTier.TIER3_ACCESSORY_COMPOSITE,
      );
      expect(ModelRenderTierSchema.safeParse('TIER4').success).toBe(false);

      expect(VtonQueuePrioritySchema.parse('P1_PRIVATE_USER_TRYON')).toBe(
        VtonQueuePriority.P1_PRIVATE_USER_TRYON,
      );
      expect(ModelComboRenderStatusSchema.parse('CANCELLED_SUPERSEDED')).toBe(
        ModelComboRenderStatus.CANCELLED_SUPERSEDED,
      );
      expect(AdminPrebakeBatchStatusSchema.parse('PARTIAL_FAILED')).toBe(
        AdminPrebakeBatchStatus.PARTIAL_FAILED,
      );
      expect(AccessoryAnchorZoneSchema.parse('HAND_GRIP')).toBe(
        AccessoryAnchorZone.HAND_GRIP,
      );

      const overlay = buildAccessoryOverlayLayer({
        studioModel: STUDIO_MODEL_WITH_ANCHORS,
        accessoryProduct: {
          productId: GARMENTS.clutchFemale.productId,
          title: GARMENTS.clutchFemale.title,
        },
      });

      // ResolveOutfitSlotsResponseDtoSchema accepts new Stage 2 optional fields
      const resolveStage2 = ResolveOutfitSlotsResponseDtoSchema.parse({
        applied: true,
        requiresGenderConfirm: false,
        suggestedGender: null,
        confirmMessageVi: null,
        activeStudioModelId: FEMALE_MODEL.id,
        activeModelGender: ModelGender.FEMALE,
        genderSwitchMode: GenderSwitchMode.AUTO,
        slots: {
          topProductId: GARMENTS.shirtFemale.productId,
          bottomProductId: GARMENTS.trouserFemale.productId,
          accessoryProductId: GARMENTS.clutchFemale.productId,
        },
        comboHash: validComboHash,
        cacheHit: false,
        comboRecord: null,
        hotspots: [],
        autoSwitchedGender: false,
        switchNoticeVi: null,
        purgedSlots: [],
        autoFilledSlots: [],
        undoSnapshot: null,
        resolvedProducts: [],
        renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
        requiresOnDemandRender: true,
        targetStudioModelId: FEMALE_MODEL.id,
        accessoryOverlay: overlay,
      });
      expect(resolveStage2.renderTier).toBe(ModelRenderTier.TIER2_ONDEMAND_AI);
      expect(resolveStage2.requiresOnDemandRender).toBe(true);
      expect(resolveStage2.accessoryOverlay?.handOcclusionEnabled).toBe(true);

      // RequestModelComboRenderDtoSchema
      const renderReq = RequestModelComboRenderDtoSchema.parse({
        studioModelId: FEMALE_MODEL.id,
        topProductId: GARMENTS.shirtFemale.productId,
        bottomProductId: GARMENTS.trouserFemale.productId,
        accessoryProductId: GARMENTS.clutchFemale.productId,
      });
      expect(renderReq.qualityMode).toBe('fast');
      expect(renderReq.forceRerender).toBe(false);

      // ModelComboRenderJobDtoSchema
      const renderJob = ModelComboRenderJobDtoSchema.parse({
        jobId: 'job-model-combo-001',
        comboHash: validComboHash,
        studioModelId: FEMALE_MODEL.id,
        priorityClass: VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
        status: ModelComboRenderStatus.QUEUED,
        renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
        queuePosition: 1,
        resultImageUrl: null,
        accessoryOverlay: overlay,
        createdAt: '2026-12-19T08:55:00.000Z',
      });
      expect(renderJob.priorityClass).toBe(VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND);
      expect(renderJob.queuePosition).toBe(1);

      // AdminPrebakeMatrixRequestDtoSchema (enforces maxCombos <= 60)
      const prebakeReq = AdminPrebakeMatrixRequestDtoSchema.parse({
        studioModelId: FEMALE_MODEL.id,
        candidateTopIds: [GARMENTS.shirtFemale.productId],
        candidateBottomIds: [GARMENTS.trouserFemale.productId],
      });
      expect(prebakeReq.maxCombos).toBe(ADMIN_PREBAKE_MAX_COMBOS_LIMIT);
      expect(prebakeReq.qualityMode).toBe('hd');
      expect(
        AdminPrebakeMatrixRequestDtoSchema.safeParse({
          studioModelId: FEMALE_MODEL.id,
          maxCombos: 61,
        }).success,
      ).toBe(false);

      // AdminPrebakeBatchDtoSchema
      const prebakeBatch = AdminPrebakeBatchDtoSchema.parse({
        batchId: 'batch-001',
        presetId: 'preset-cong-so-01',
        studioModelId: FEMALE_MODEL.id,
        totalCombos: 12,
        completedCombos: 8,
        cachedSkippedCombos: 3,
        failedCombos: 1,
        status: AdminPrebakeBatchStatus.RUNNING,
        jobIds: ['job-1', 'job-2'],
        createdBy: 'admin-01',
        createdAt: '2026-12-19T08:55:00.000Z',
        updatedAt: '2026-12-19T08:56:00.000Z',
      });
      expect(prebakeBatch.status).toBe(AdminPrebakeBatchStatus.RUNNING);

      // ModelStylingSocketEvents & ModelStylingComboUpdatedEventSchema
      expect(ModelStylingSocketEvents.COMBO_UPDATED).toBe('model-styling:combo-updated');
      const socketEvent = ModelStylingComboUpdatedEventSchema.parse({
        jobId: 'job-model-combo-001',
        comboHash: validComboHash,
        studioModelId: FEMALE_MODEL.id,
        status: ModelComboRenderStatus.SUCCEEDED,
        renderTier: ModelRenderTier.TIER2_ONDEMAND_AI,
        resultImageUrl: '/assets/combos/combo-rendered-01.webp',
        renderDurationMs: 4200,
        updatedAt: '2026-12-19T08:56:10.000Z',
      });
      expect(socketEvent.event).toBe('model-styling:combo-updated');
      expect(socketEvent.renderDurationMs).toBe(4200);
    });

    it('declares ZERO Layer 5 restricted cost/WAC/COGS/margin fields in Stage 2 DTOs', () => {
      const stage2Schemas = [
        AccessoryOverlayLayerDtoSchema,
        RequestModelComboRenderDtoSchema,
        ModelComboRenderJobDtoSchema,
        AdminPrebakeMatrixRequestDtoSchema,
        AdminPrebakeBatchDtoSchema,
        ModelStylingComboUpdatedEventSchema,
      ];

      for (const schema of stage2Schemas) {
        const keys = Object.keys(schema.shape);
        const leaked = keys.filter((key) => isLayer5RestrictedFieldKey(key));
        expect(leaked).toEqual([]);
      }
    });

    it('disambiguates Vietnamese color adjective "Đậm" (dark) from "Đầm" (women dress) on MALE models', () => {
      for (const darkTitle of [
        'Áo Sơ Mi Nam Xanh Dương Đậm',
        'Áo Sơ Mi Tay Ngắn Xám Đậm',
        'Áo Thun Ba Lỗ Cam Đậm',
        'Ao So Mi Nam Xanh Duong Dam',
      ]) {
        expect(mapGarmentToOutfitSlot(darkTitle)).toBe(OutfitSlot.TOP);
        expect(inferDefaultGenderAffinity({ title: darkTitle })).toBe(GenderAffinity.MALE);
        const ok = validateModelComboForGpuRender({
          studioModelGender: ModelGender.MALE,
          slotsWithMeta: [
            {
              slot: OutfitSlot.TOP,
              productId: GARMENTS.shirtMale.productId,
              genderAffinity: GenderAffinity.MALE,
              title: darkTitle,
              garmentCategory: 'Áo sơ mi nam',
            },
          ],
        });
        expect(ok.valid).toBe(true);
      }

      for (const dressTitle of ['Đầm Lụa Dự Tiệc', 'Váy Đầm Công Sở', 'dam lua du tiec']) {
        const blocked = validateModelComboForGpuRender({
          studioModelGender: ModelGender.MALE,
          slotsWithMeta: [
            {
              slot: OutfitSlot.ONE_PIECE,
              productId: GARMENTS.dressFemale.productId,
              genderAffinity: GenderAffinity.UNISEX,
              title: dressTitle,
              garmentCategory: 'Thời trang',
            },
          ],
        });
        expect(blocked.valid).toBe(false);
        if (!blocked.valid) {
          expect(blocked.code).toBe(GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH);
        }
      }
    });
  });
});
