import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  AccessoryAnchorZone,
  buildAccessoryOverlayLayer,
  computeModelComboHash,
  deriveDefaultOutfitHotspots,
  ErrorCode,
  foldVietnamese,
  GenderAffinity,
  GenderSwitchMode,
  GpuRenderValidationErrorCode,
  isValidUuid,
  LookbookPresetStatus,
  ModelComboRenderSource,
  ModelGender,
  ModelRenderTier,
  NON_GPU_OVERLAY_OR_COMPANION_SLOTS,
  OUTFIT_OCCASION_LABELS_VI,
  OutfitOccasion,
  OutfitSlot,
  resolveOutfitSlotAndGenderSwitch,
  toIso,
  type AccessoryAnchorsDto,
  type AccessoryOverlayLayerDto,
  type LookbookSuggestedSwapDto,
  type ModelOutfitComboDto,
  type ModelStylingBrandOptionDto,
  type OutfitHotspotPinDto,
  type OutfitSlotAssignmentDto,
  type OutfitSlotGarmentInput,
  type ResolveOutfitSlotsRequestDto,
  type StudioModelDto,
  type StudioModelPoseKeypoints,
  type UpsertLookbookPresetRequestDto,
  type UpsertModelOutfitComboRequestDto,
  type UpsertStudioModelRequestDto,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import {
  CATALOG_CONFIG_TOKEN,
  SERVICE_NAME,
  type CatalogLookbookConfig,
} from '../config/env';
import { CatalogDbService } from '../db/catalog-db.service';
import {
  buildModelStylingRenderContext,
  buildSlotsStateMap,
  buildStageOverlaysForSlots,
  collectSlotProductIds,
  enrichSlotAssignment,
  hasMainGarmentInSlots,
  hydrateLookbookPresetRows,
  hydrateModelStylingProductsByIds,
  isFeminineGarmentSemanticConflictWithMale,
  isPgUniqueViolation,
  listAdminCombosFromDb,
  mapComboRow,
  mapStudioModelRow,
  mediaUrlMatchesLockQuery,
  nonEmptyUrl,
  normalizeSlotsAssignment,
  parseJsonField,
  queryWardrobeCandidates,
  resolveProductGenderAffinity,
  resolveProductSlot,
  resolveStudioModelFromList,
  slugifyVietnamese,
  STOREFRONT_COPYRIGHT_VALID_SQL,
  syncPresetComboInDb,
  syncPresetCoverFromRenderedCombo,
  toStudioModelRuntimeRef,
  upsertRenderedModelComboInDb,
  validatePresetPublishGateInDb,
  validatePublicStudioAssetUrl,
  validateSafeModel3dGlbUrl,
  type AdminComboProductSummaryDto,
  type AdminHydratedModelOutfitComboDto,
  type HydratedLookbookPresetDto,
  type HydratedResolveOutfitSlotsResponseDto,
  type HydratedWardrobeCandidateDto,
  type HydratedWardrobeCandidateSkuDto,
  type LookbookPresetRow,
  type ModelOutfitComboRow,
  type ModelStylingBootstrapResponseDto,
  type ModelStylingOccasionSummaryDto,
  type ModelStylingRenderContextGarmentDto,
  type ModelStylingRenderContextQueryInput,
  type ModelStylingRenderContextResponseDto,
  type ModelStylingRenderContextStudioModelDto,
  type StudioModelRow,
  type ValidateStudioAssetUrlOptions,
  type WardrobeCandidatesFilterInput,
  type WardrobeCandidatesResponseDto,
} from './model-styling-prebake.helper';
import {
  normalizeModelStylingAssetUrl,
  seedModelStylingDefaults,
  type ModelStylingSeedSummary,
} from './model-styling-seed';

export {
  validatePublicStudioAssetUrl,
  validateSafeModel3dGlbUrl,
  type AdminComboProductSummaryDto,
  type AdminHydratedModelOutfitComboDto,
  type HydratedLookbookPresetDto,
  type HydratedResolveOutfitSlotsResponseDto,
  type HydratedWardrobeCandidateDto,
  type HydratedWardrobeCandidateSkuDto,
  type ModelStylingBootstrapResponseDto,
  type ModelStylingOccasionSummaryDto,
  type ModelStylingRenderContextGarmentDto,
  type ModelStylingRenderContextQueryInput,
  type ModelStylingRenderContextResponseDto,
  type ModelStylingRenderContextStudioModelDto,
  type ValidateStudioAssetUrlOptions,
  type WardrobeCandidatesFilterInput,
  type WardrobeCandidatesResponseDto,
};

const SHA256_REGEX = /^[a-f0-9]{64}$/;

export interface UpdateProductStylingMetaInput {
  outfitSlot?: OutfitSlot;
  genderAffinity?: GenderAffinity;
  isTryonEnabled?: boolean;
  choPhepThuDo?: boolean;
  tryonEnabled?: boolean;
  fabricCloseupUrl?: string | null;
  fabricCompositionVi?: string | null;
  accessoryCutoutUrl?: string | null;
  model3dUrl?: string | null;
  physicalWidthCm?: number | null;
}

export interface ProductStylingMetaDto {
  id: string;
  productId: string;
  slug: string;
  productSlug: string;
  name: string;
  title: string;
  subtitle: string | null;
  categoryId: string;
  categorySlug: string;
  categoryName: string;
  status: string;
  isTryonEnabled: boolean;
  outfitSlot: OutfitSlot;
  genderAffinity: GenderAffinity;
  fabricComposition: string | null;
  fabricCompositionVi: string | null;
  fabricCloseupUrl: string | null;
  accessoryCutoutUrl: string | null;
  model3dUrl: string | null;
  physicalWidthCm: number | null;
  minPriceVnd: number;
  imageUrl: string | null;
  flatAssetUrl: string | null;
  inStock: boolean;
  updatedAt: string;
}

export interface PreviewStudioModelAccessoryInput {
  accessoryProductId?: string | null;
  accessoryCutoutUrl?: string | null;
  physicalWidthCm?: number | null;
  physicalHeightCm?: number | null;
  aspectRatio?: number | null;
  title?: string | null;
  garmentCategory?: string | null;
  anchorZone?: AccessoryAnchorZone | null;
  foregroundHandMaskUrl?: string | null;
  anchorOverrides?: AccessoryAnchorsDto | null;
  studioModelCanvasWidthPx?: number;
  studioModelCanvasHeightPx?: number;
}

export interface UpdateAdminComboInput {
  hotspots?: OutfitHotspotPinDto[];
  backImageUrl?: string | null;
  isVerified?: boolean;
}

export interface PromoteComboToPresetInput {
  titleVi: string;
  occasionTag?: OutfitOccasion;
  occasion?: OutfitOccasion;
  slug?: string | null;
  presetCode?: string | null;
  code?: string | null;
  descriptionVi?: string | null;
  outfitGroupId?: string | null;
  publishImmediately?: boolean;
  sortOrder?: number;
  createdBy?: string | null;
}

export interface MediaLockReferenceDto {
  entityType: 'STUDIO_MODEL' | 'LOOKBOOK_PRESET' | 'PRODUCT';
  entityId: string;
  labelVi: string;
  field: string;
}

export interface CheckMediaLockInput {
  assetId?: string | null;
  publicUrl?: string | null;
  objectKey?: string | null;
}

export interface CheckMediaLockResponseDto {
  locked: boolean;
  references: MediaLockReferenceDto[];
}

@Injectable()
export class ModelStylingService implements OnModuleInit {
  private readonly logger = createLogger(`${SERVICE_NAME}:model-styling`);

  constructor(
    @Inject(CatalogDbService)
    private readonly dbService: CatalogDbService,
    @Optional()
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config?: CatalogLookbookConfig,
  ) {}

  private get minioPublicBaseUrl(): string {
    return (
      this.config?.infra.minioPublicBaseUrl ||
      process.env.MINIO_PUBLIC_URL ||
      'http://127.0.0.1:9000'
    );
  }

  async onModuleInit(): Promise<void> {
    try {
      const db = await this.dbService.getClient();
      const forceSeed = process.env.MODEL_STYLING_FORCE_SEED_ON_BOOT === 'true';
      if (!forceSeed) {
        const countRes = await db.query<{ cnt: number | string }>(
          'SELECT COUNT(*)::int AS cnt FROM studio_models',
        );
        const existingCount = Number(countRes.rows[0]?.cnt ?? 0);
        if (existingCount > 0) {
          this.logger.info(
            { existingStudioModels: existingCount },
            'Model Styling studio models already populated; skipping boot auto-seed',
          );
          return;
        }
      }
      const summary = await seedModelStylingDefaults(db);
      this.logger.info(
        {
          productsBackfilled: summary.productsBackfilled,
          fallbackProductsInserted: summary.fallbackProductsInserted,
          studioModelsEnsured: summary.studioModelsEnsured,
          presetsEnsured: summary.presetsEnsured,
          combosEnsured: summary.combosEnsured,
          repairedAssetUrls: summary.repairedAssetUrls,
        },
        'Model Styling studio defaults ensured idempotently',
      );
    } catch (err: unknown) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Model Styling startup seed skipped',
      );
    }
  }

  public async ensureDefaultsSeeded(): Promise<ModelStylingSeedSummary> {
    const db = await this.dbService.getClient();
    return seedModelStylingDefaults(db);
  }

  // ============================================================================
  // Public Endpoints Logic
  // ============================================================================

  public async listStudioModels(includeInactive = false): Promise<StudioModelDto[]> {
    const db = await this.dbService.getClient();
    const res = await db.query<StudioModelRow>(
      `SELECT *
       FROM studio_models
       ${includeInactive ? '' : 'WHERE is_active = TRUE'}
       ORDER BY sort_order ASC, is_default DESC, created_at ASC`,
    );
    return res.rows.map((r) => mapStudioModelRow(r, this.minioPublicBaseUrl));
  }

  public async listPresets(filters: {
    occasion?: string;
    gender?: string;
    status?: string;
  } = {}): Promise<HydratedLookbookPresetDto[]> {
    const db = await this.dbService.getClient();
    const conditions: string[] = [];
    const params: unknown[] = [];

    const effectiveStatus = filters.status?.trim().toUpperCase() || LookbookPresetStatus.PUBLISHED;
    if (effectiveStatus !== 'ALL') {
      params.push(effectiveStatus);
      conditions.push(`status = $${params.length}`);
    }

    if (filters.occasion?.trim()) {
      params.push(filters.occasion.trim().toUpperCase());
      conditions.push(`occasion_tag = $${params.length}`);
    }

    if (filters.gender?.trim()) {
      const normalizedGender = filters.gender.trim().toUpperCase();
      if (
        normalizedGender === ModelGender.FEMALE ||
        normalizedGender === ModelGender.MALE
      ) {
        params.push(normalizedGender);
        conditions.push(`model_gender = $${params.length}`);
      }
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [presetsRes, models] = await Promise.all([
      db.query<LookbookPresetRow>(
        `SELECT *
         FROM lookbook_presets
         ${whereClause}
         ORDER BY sort_order ASC, created_at ASC`,
        params,
      ),
      this.listStudioModels(true),
    ]);

    const modelsById = new Map(models.map((m) => [m.id, m]));
    return hydrateLookbookPresetRows({
      db,
      rows: presetsRes.rows,
      modelsById,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
    });
  }

  public async listAvailableBrands(): Promise<ModelStylingBrandOptionDto[]> {
    const db = await this.dbService.getClient();
    const [brandsRes, productsRes] = await Promise.all([
      db.query<{
        id: string;
        slug: string;
        name: string;
        sort_order: number | string;
      }>(
        `SELECT id, slug, name, sort_order
         FROM brands
         WHERE is_active = TRUE
         ORDER BY sort_order ASC, name ASC`,
      ),
      db.query<{
        id: string;
        brand_id: string | null;
        brand_name: string | null;
      }>(
        `SELECT
           p.id,
           COALESCE(p.brand_id, bpl.brand_id) AS brand_id,
           COALESCE(NULLIF(BTRIM(b.name), ''), NULLIF(BTRIM(p.brand_name), ''), 'TryVibe Fashion Store') AS brand_name
         FROM products p
         LEFT JOIN brand_product_lines bpl ON bpl.id = p.product_line_id
         LEFT JOIN brands b ON b.id = COALESCE(p.brand_id, bpl.brand_id)
         LEFT JOIN copyrights cp ON cp.id = bpl.license_id
         WHERE p.status = 'PUBLISHED'
           AND COALESCE(p.is_active, TRUE) = TRUE
           AND ${STOREFRONT_COPYRIGHT_VALID_SQL}`,
      ),
    ]);

    const brandById = new Map<
      string,
      { id: string; slug: string; name: string; sortOrder: number; productCount: number }
    >();
    const brandIdByNormalizedName = new Map<string, string>();

    for (const row of brandsRes.rows) {
      const entry = {
        id: row.id,
        slug: row.slug.trim(),
        name: row.name.trim(),
        sortOrder: Number(row.sort_order ?? 0),
        productCount: 0,
      };
      brandById.set(row.id, entry);
      brandIdByNormalizedName.set(foldVietnamese(entry.name), row.id);
    }

    const syntheticBySlug = new Map<
      string,
      { id: string; slug: string; name: string; sortOrder: number; productCount: number }
    >();

    for (const prod of productsRes.rows) {
      if (prod.brand_id && brandById.has(prod.brand_id)) {
        brandById.get(prod.brand_id)!.productCount += 1;
        continue;
      }
      const cleanName = prod.brand_name?.trim() || 'TryVibe Fashion Store';
      const matchedId = brandIdByNormalizedName.get(foldVietnamese(cleanName));
      if (matchedId && brandById.has(matchedId)) {
        brandById.get(matchedId)!.productCount += 1;
        continue;
      }
      const slug = slugifyVietnamese(cleanName) || 'tryvibe-fashion-store';
      const existing = syntheticBySlug.get(slug);
      if (existing) {
        existing.productCount += 1;
      } else {
        syntheticBySlug.set(slug, {
          id: `brand-${slug}`,
          slug,
          name: cleanName,
          sortOrder: 1000,
          productCount: 1,
        });
      }
    }

    return [
      ...Array.from(brandById.values()),
      ...Array.from(syntheticBySlug.values()),
    ]
      .filter((entry) => entry.productCount > 0)
      .sort((a, b) => {
        if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
        if (b.productCount !== a.productCount) return b.productCount - a.productCount;
        return a.name.localeCompare(b.name, 'vi');
      })
      .map(({ id, slug, name, productCount }) => ({
        id,
        slug,
        name,
        productCount,
      }));
  }

  public async getBootstrap(filters: {
    occasion?: string;
    gender?: string;
  } = {}): Promise<ModelStylingBootstrapResponseDto> {
    const [studioModels, allPublishedPresets, brands] = await Promise.all([
      this.listStudioModels(false),
      this.listPresets({ status: LookbookPresetStatus.PUBLISHED }),
      this.listAvailableBrands(),
    ]);

    const countByOccasion = new Map<OutfitOccasion, number>();
    for (const preset of allPublishedPresets) {
      countByOccasion.set(
        preset.occasion,
        (countByOccasion.get(preset.occasion) ?? 0) + 1,
      );
    }

    const occasions: ModelStylingOccasionSummaryDto[] = (
      Object.values(OutfitOccasion) as OutfitOccasion[]
    ).map((code) => ({
      code,
      labelVi: OUTFIT_OCCASION_LABELS_VI[code],
      count: countByOccasion.get(code) ?? 0,
    }));

    const filteredPresets = allPublishedPresets.filter((p) => {
      if (
        filters.occasion?.trim() &&
        p.occasion !== filters.occasion.trim().toUpperCase()
      ) {
        return false;
      }
      if (
        filters.gender?.trim() &&
        p.modelGender !== filters.gender.trim().toUpperCase()
      ) {
        return false;
      }
      return true;
    });

    return {
      studioModels,
      presets: filteredPresets,
      occasions,
      brands,
    };
  }

  public async lookupComboByHash(
    comboHashRaw: string,
    incrementHit = true,
    verifiedOnly = true,
  ): Promise<{ hit: boolean; combo: ModelOutfitComboDto | null }> {
    const hash = comboHashRaw.trim().toLowerCase();
    if (!SHA256_REGEX.test(hash)) {
      return { hit: false, combo: null };
    }

    const db = await this.dbService.getClient();
    const verifiedClause = verifiedOnly ? 'AND is_verified = TRUE' : '';
    const res = incrementHit
      ? await db.query<ModelOutfitComboRow>(
          `UPDATE model_outfit_combos
           SET hit_count = hit_count + 1,
               updated_at = NOW()
           WHERE combo_hash = $1
             ${verifiedClause}
           RETURNING *`,
          [hash],
        )
      : await db.query<ModelOutfitComboRow>(
          `SELECT *
           FROM model_outfit_combos
           WHERE combo_hash = $1
             ${verifiedClause}
           LIMIT 1`,
          [hash],
        );

    if (!res.rows[0]) {
      return { hit: false, combo: null };
    }
    return {
      hit: true,
      combo: mapComboRow(res.rows[0], this.minioPublicBaseUrl),
    };
  }

  private buildStageOverlaysForOutfit(
    activeModel: StudioModelDto,
    slots: OutfitSlotAssignmentDto,
    hydratedProducts: ReadonlyMap<string, HydratedWardrobeCandidateDto>,
  ): {
    stageOverlays: AccessoryOverlayLayerDto[];
    accessoryOverlay: AccessoryOverlayLayerDto | null;
  } {
    return buildStageOverlaysForSlots({
      activeModel,
      slots,
      hydratedProducts,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
    });
  }

  private buildHotspotsForResolvedOutfit(
    comboRecord: ModelOutfitComboDto | null,
    slots: OutfitSlotAssignmentDto,
    resolvedProducts: readonly HydratedWardrobeCandidateDto[],
    hydratedProducts: ReadonlyMap<string, HydratedWardrobeCandidateDto>,
    activeModel: StudioModelDto,
    stageOverlays: readonly AccessoryOverlayLayerDto[],
    fallbackPresetHotspots?: readonly OutfitHotspotPinDto[],
  ): {
    hotspots: OutfitHotspotPinDto[];
    comboRecord: ModelOutfitComboDto | null;
  } {
    const hiddenOverlaySlots = new Set<OutfitSlot>(
      stageOverlays
        .filter((o) => (o.hiddenByLongBottom || o.hiddenByOuterwear) && o.slot)
        .map((o) => o.slot!),
    );
    const derivedPins = deriveDefaultOutfitHotspots({
      studioModel: activeModel,
      slots,
      resolvedProducts,
    }).filter((pin) => !hiddenOverlaySlots.has(pin.slot));

    const overlaySlotProductIds = new Map<OutfitSlot, string | null | undefined>([
      [OutfitSlot.HEADWEAR, slots.headwearProductId],
      [OutfitSlot.SOCKS, hiddenOverlaySlots.has(OutfitSlot.SOCKS) ? null : slots.socksProductId],
      [OutfitSlot.FOOTWEAR, slots.footwearProductId],
      [
        OutfitSlot.ACCESSORY,
        hiddenOverlaySlots.has(OutfitSlot.ACCESSORY) ? null : slots.accessoryProductId,
      ],
    ]);

    const existingBasePins =
      comboRecord && comboRecord.hotspots.length > 0
        ? comboRecord.hotspots
        : (fallbackPresetHotspots && fallbackPresetHotspots.length > 0
            ? fallbackPresetHotspots
            : []);

    if (existingBasePins.length === 0) {
      const hydratedCombo =
        comboRecord && comboRecord.hotspots.length === 0
          ? { ...comboRecord, hotspots: derivedPins }
          : comboRecord;
      return {
        hotspots: derivedPins,
        comboRecord: hydratedCombo,
      };
    }

    const resultPins: OutfitHotspotPinDto[] = [];
    const seenOverlaySlots = new Set<OutfitSlot>();

    for (const pin of existingBasePins) {
      if (pin.slot === OutfitSlot.COMPANION) {
        continue;
      }
      if (overlaySlotProductIds.has(pin.slot)) {
        const activeOverlayPid = overlaySlotProductIds.get(pin.slot)?.trim();
        if (!activeOverlayPid) {
          continue;
        }
        seenOverlaySlots.add(pin.slot);
        if (pin.productId === activeOverlayPid) {
          const accProd = hydratedProducts.get(activeOverlayPid);
          resultPins.push({
            ...pin,
            productId: activeOverlayPid,
            labelVi: accProd?.title ?? pin.labelVi,
            slug: accProd?.slug ?? pin.slug ?? null,
            priceVnd:
              accProd?.salePriceVnd ??
              accProd?.minPriceVnd ??
              pin.priceVnd ??
              null,
            inStock: accProd?.inStock ?? pin.inStock,
          });
        } else {
          const derivedOverlayPin = derivedPins.find((d) => d.slot === pin.slot);
          if (derivedOverlayPin) {
            resultPins.push(derivedOverlayPin);
          }
        }
        continue;
      }

      const prod = hydratedProducts.get(pin.productId);
      resultPins.push({
        ...pin,
        slug: pin.slug ?? prod?.slug ?? null,
        priceVnd:
          pin.priceVnd ?? prod?.salePriceVnd ?? prod?.minPriceVnd ?? null,
        inStock: pin.inStock ?? prod?.inStock,
      });
    }

    for (const [overlaySlot, activePid] of overlaySlotProductIds.entries()) {
      if (!activePid?.trim() || seenOverlaySlots.has(overlaySlot)) {
        continue;
      }
      const derivedOverlayPin = derivedPins.find((d) => d.slot === overlaySlot);
      if (derivedOverlayPin) {
        resultPins.push(derivedOverlayPin);
      }
    }

    const hydratedCombo =
      comboRecord && comboRecord.hotspots.length === 0
        ? { ...comboRecord, hotspots: resultPins }
        : comboRecord;

    return {
      hotspots: resultPins,
      comboRecord: hydratedCombo,
    };
  }

  public async resolveSlots(
    request: ResolveOutfitSlotsRequestDto,
  ): Promise<HydratedResolveOutfitSlotsResponseDto> {
    const db = await this.dbService.getClient();
    const studioModels = await this.listStudioModels(false);
    if (studioModels.length === 0) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: 'Chưa có người mẫu studio khả dụng trong catalog_db.',
      });
    }

    const currentModel = resolveStudioModelFromList(
      studioModels,
      request.activeStudioModelId,
    );
    if (!currentModel) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy người mẫu studio "${request.activeStudioModelId}".`,
      });
    }

    const normalizedCurrentSlots = normalizeSlotsAssignment(request.currentSlots);
    const genderSwitchMode = request.genderSwitchMode ?? GenderSwitchMode.AUTO;

    // -------------------------------------------------------------------------
    // Action: APPLY_PRESET
    // -------------------------------------------------------------------------
    if (request.action === 'APPLY_PRESET') {
      if (!request.presetId?.trim()) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'presetId là bắt buộc khi action = APPLY_PRESET.',
        });
      }
      const presetKey = request.presetId.trim();
      const isUuid = isValidUuid(presetKey);
      const presetRes = await db.query<LookbookPresetRow>(
        `SELECT *
         FROM lookbook_presets
         WHERE (${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1) OR LOWER(preset_code) = LOWER($1)'})
           AND status = 'PUBLISHED'
         LIMIT 1`,
        [presetKey],
      );
      const presetRow = presetRes.rows[0];
      if (!presetRow) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Không tìm thấy bộ phối mẫu "${presetKey}".`,
        });
      }

      const targetModel =
        studioModels.find((m) => m.id === presetRow.studio_model_id) ??
        currentModel;
      const presetSlots = normalizeSlotsAssignment(
        parseJsonField<OutfitSlotAssignmentDto>(presetRow.slots_jsonb, {}),
      );
      const presetHotspots = parseJsonField<OutfitHotspotPinDto[]>(
        presetRow.hotspots_jsonb,
        [],
      );

      const comboHash = computeModelComboHash({
        studioModelId: targetModel.id,
        topProductId: presetSlots.topProductId,
        bottomProductId: presetSlots.bottomProductId,
        onePieceProductId: presetSlots.onePieceProductId,
        outerwearProductId: presetSlots.outerwearProductId,
      });

      const [comboLookup, hydratedMap] = await Promise.all([
        this.lookupComboByHash(comboHash, true),
        hydrateModelStylingProductsByIds(
          db,
          collectSlotProductIds(presetSlots),
          this.minioPublicBaseUrl,
        ),
      ]);

      const enrichedSlots = enrichSlotAssignment(presetSlots, hydratedMap);
      const resolvedProducts = collectSlotProductIds(enrichedSlots)
        .map((id) => hydratedMap.get(id))
        .filter((p): p is HydratedWardrobeCandidateDto => Boolean(p))
        .map((p) => {
          const isCompanion = p.outfitSlot === OutfitSlot.COMPANION;
          const isNonGpu = NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(p.outfitSlot);
          const isInstant = isCompanion
            ? true
            : isNonGpu
              ? Boolean(p.accessoryCutoutUrl)
              : comboLookup.hit;
          return {
            ...p,
            isCompanionOnly: isCompanion,
            isPrebakedWithActiveModel: isInstant,
            isInstantPrebaked: isInstant,
          };
        });

      const { stageOverlays, accessoryOverlay } = this.buildStageOverlaysForOutfit(
        targetModel,
        enrichedSlots,
        hydratedMap,
      );
      const { hotspots, comboRecord } = this.buildHotspotsForResolvedOutfit(
        comboLookup.combo,
        enrichedSlots,
        resolvedProducts,
        hydratedMap,
        targetModel,
        stageOverlays,
        presetHotspots,
      );
      const hasMainGarments = hasMainGarmentInSlots(enrichedSlots);
      const renderTier: ModelRenderTier = comboLookup.hit
        ? ModelRenderTier.TIER1_PREBAKED_CACHE
        : hasMainGarments
          ? ModelRenderTier.TIER2_ONDEMAND_AI
          : stageOverlays.length > 0
            ? ModelRenderTier.TIER3_ACCESSORY_COMPOSITE
            : ModelRenderTier.TIER1_PREBAKED_CACHE;
      const requiresOnDemandRender = !comboLookup.hit && hasMainGarments;

      const didSwitchGender = targetModel.gender !== currentModel.gender;
      const prevComboHash = computeModelComboHash({
        studioModelId: currentModel.id,
        topProductId: normalizedCurrentSlots.topProductId,
        bottomProductId: normalizedCurrentSlots.bottomProductId,
        onePieceProductId: normalizedCurrentSlots.onePieceProductId,
        outerwearProductId: normalizedCurrentSlots.outerwearProductId,
      });

      return {
        applied: true,
        requiresGenderConfirm: false,
        suggestedGender: null,
        confirmMessageVi: null,
        activeStudioModelId: targetModel.id,
        activeModelGender: targetModel.gender,
        genderSwitchMode,
        slots: enrichedSlots,
        comboHash,
        cacheHit: comboLookup.hit,
        comboRecord,
        hotspots,
        autoSwitchedGender: didSwitchGender,
        switchNoticeVi: didSwitchGender
          ? `Đã chuyển sang Người mẫu ${targetModel.gender === ModelGender.MALE ? 'Nam' : 'Nữ'} cho bộ phối ${presetRow.title_vi}`
          : null,
        purgedSlots: [],
        autoFilledSlots: [],
        undoSnapshot: didSwitchGender
          ? {
              studioModelId: currentModel.id,
              modelGender: currentModel.gender,
              genderSwitchMode,
              slots: normalizedCurrentSlots,
              comboHash: prevComboHash,
            }
          : null,
        resolvedProducts,
        renderTier,
        requiresOnDemandRender,
        targetStudioModelId: targetModel.id,
        accessoryOverlay,
        stageOverlays,
      };
    }

    // -------------------------------------------------------------------------
    // Actions: SELECT_GARMENT | REMOVE_SLOT | SWITCH_MODEL
    // -------------------------------------------------------------------------
    const productIdsToLoad = new Set<string>(
      collectSlotProductIds(normalizedCurrentSlots),
    );
    if (request.targetProductId && isValidUuid(request.targetProductId.trim())) {
      productIdsToLoad.add(request.targetProductId.trim());
    }
    for (const model of studioModels) {
      if (model.defaultCompanionTopId) {
        productIdsToLoad.add(model.defaultCompanionTopId);
      }
      if (model.defaultCompanionBottomId) {
        productIdsToLoad.add(model.defaultCompanionBottomId);
      }
    }

    const hydratedInputProducts = await hydrateModelStylingProductsByIds(
      db,
      Array.from(productIdsToLoad),
      this.minioPublicBaseUrl,
    );

    const currentSlotsMap = buildSlotsStateMap(
      normalizedCurrentSlots,
      hydratedInputProducts,
    );

    const availableRuntimeModels = studioModels.map((m) =>
      toStudioModelRuntimeRef(m),
    );
    const currentRuntimeModel = toStudioModelRuntimeRef(currentModel);

    let engineAction: Parameters<typeof resolveOutfitSlotAndGenderSwitch>[0]['action'];
    if (request.action === 'SELECT_GARMENT') {
      if (!request.targetProductId?.trim()) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'targetProductId là bắt buộc khi action = SELECT_GARMENT.',
        });
      }
      const targetIdTrimmed = request.targetProductId.trim();
      const targetProd = isValidUuid(targetIdTrimmed)
        ? hydratedInputProducts.get(targetIdTrimmed)
        : undefined;
      if (!targetProd) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Không tìm thấy sản phẩm "${request.targetProductId}".`,
        });
      }
      const pubCheck = await db.query<{ id: string }>(
        `SELECT p.id
         FROM products p
         LEFT JOIN brand_product_lines bpl ON bpl.id = p.product_line_id
         LEFT JOIN copyrights cp ON cp.id = bpl.license_id
         WHERE p.id = $1::uuid
           AND p.status = 'PUBLISHED'
           AND COALESCE(p.is_active, TRUE) = TRUE
           AND ${STOREFRONT_COPYRIGHT_VALID_SQL}
         LIMIT 1`,
        [targetProd.productId],
      );
      if (!pubCheck.rows[0]) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Không tìm thấy sản phẩm "${request.targetProductId}".`,
        });
      }
      const garment: OutfitSlotGarmentInput = {
        productId: targetProd.productId,
        slot: request.targetSlot ?? targetProd.outfitSlot,
        genderAffinity: targetProd.genderAffinity,
        garmentCategory: targetProd.categoryName,
        title: targetProd.title,
      };
      engineAction = { type: 'SELECT_GARMENT', garment };
    } else if (request.action === 'REMOVE_SLOT') {
      if (!request.targetSlot) {
        throw new BadRequestException({
          code: ErrorCode.VALIDATION_ERROR,
          message: 'targetSlot là bắt buộc khi action = REMOVE_SLOT.',
        });
      }
      engineAction = { type: 'REMOVE_SLOT', slot: request.targetSlot };
    } else {
      // SWITCH_MODEL
      const resolvedTargetModel = request.targetStudioModelId
        ? resolveStudioModelFromList(studioModels, request.targetStudioModelId)
        : undefined;
      engineAction = {
        type: 'SWITCH_MODEL',
        targetModelId: resolvedTargetModel?.id ?? request.targetStudioModelId,
        targetGender: request.targetGender,
      };
    }

    const effectiveMode =
      request.confirmGenderSwitch === true &&
      genderSwitchMode === GenderSwitchMode.PINNED
        ? GenderSwitchMode.AUTO
        : genderSwitchMode;

    const engineResult = resolveOutfitSlotAndGenderSwitch({
      currentStudioModel: currentRuntimeModel,
      availableModels: availableRuntimeModels,
      genderSwitchMode: effectiveMode,
      currentSlots: currentSlotsMap,
      action: engineAction,
      allowAutoFill: request.allowAutoFill ?? true,
    });

    const activeModelDto =
      studioModels.find((m) => m.id === engineResult.activeStudioModelId) ??
      currentModel;

    // Ensure every product in the final slots (including auto-filled companions) is hydrated
    const finalProductIds = collectSlotProductIds(engineResult.slots);
    const missingIds = finalProductIds.filter(
      (id) => !hydratedInputProducts.has(id),
    );
    if (missingIds.length > 0) {
      const extraMap = await hydrateModelStylingProductsByIds(
        db,
        missingIds,
        this.minioPublicBaseUrl,
      );
      for (const [k, v] of extraMap.entries()) {
        hydratedInputProducts.set(k, v);
      }
    }

    const comboLookup = await this.lookupComboByHash(
      engineResult.comboHash,
      engineResult.applied,
    );

    const enrichedSlots = enrichSlotAssignment(
      engineResult.slots,
      hydratedInputProducts,
    );

    const resolvedProducts = finalProductIds
      .map((id) => hydratedInputProducts.get(id))
      .filter((p): p is HydratedWardrobeCandidateDto => Boolean(p))
      .map((p) => {
        const isCompanion = p.outfitSlot === OutfitSlot.COMPANION;
        const isNonGpu = NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(p.outfitSlot);
        const isInstant = isCompanion
          ? true
          : isNonGpu
            ? Boolean(p.accessoryCutoutUrl)
            : comboLookup.hit;
        return {
          ...p,
          isCompanionOnly: isCompanion,
          isPrebakedWithActiveModel: isInstant,
          isInstantPrebaked: isInstant,
        };
      });

    const { stageOverlays, accessoryOverlay } = this.buildStageOverlaysForOutfit(
      activeModelDto,
      enrichedSlots,
      hydratedInputProducts,
    );
    const { hotspots, comboRecord } = this.buildHotspotsForResolvedOutfit(
      comboLookup.combo,
      enrichedSlots,
      resolvedProducts,
      hydratedInputProducts,
      activeModelDto,
      stageOverlays,
    );
    const hasMainGarments = hasMainGarmentInSlots(enrichedSlots);
    const renderTier: ModelRenderTier = comboLookup.hit
      ? ModelRenderTier.TIER1_PREBAKED_CACHE
      : hasMainGarments
        ? ModelRenderTier.TIER2_ONDEMAND_AI
        : stageOverlays.length > 0
          ? ModelRenderTier.TIER3_ACCESSORY_COMPOSITE
          : ModelRenderTier.TIER1_PREBAKED_CACHE;
    const requiresOnDemandRender =
      engineResult.applied && !comboLookup.hit && hasMainGarments;

    const undoSnapshot = engineResult.undoSnapshot
      ? {
          studioModelId: engineResult.undoSnapshot.studioModelId,
          modelGender: engineResult.undoSnapshot.modelGender,
          genderSwitchMode: engineResult.undoSnapshot.genderSwitchMode,
          slots: engineResult.undoSnapshot.slots,
          comboHash: engineResult.undoSnapshot.comboHash,
        }
      : null;

    return {
      applied: engineResult.applied,
      requiresGenderConfirm: engineResult.requiresGenderConfirm,
      suggestedGender: engineResult.suggestedGender,
      confirmMessageVi: engineResult.confirmMessageVi,
      activeStudioModelId: engineResult.activeStudioModelId,
      activeModelGender: engineResult.activeModelGender,
      genderSwitchMode,
      slots: enrichedSlots,
      comboHash: engineResult.comboHash,
      cacheHit: comboLookup.hit,
      comboRecord,
      hotspots,
      autoSwitchedGender: engineResult.autoSwitchedGender,
      switchNoticeVi: engineResult.switchNoticeVi,
      purgedSlots: engineResult.purgedSlots,
      autoFilledSlots: engineResult.autoFilledSlots,
      undoSnapshot,
      resolvedProducts,
      renderTier,
      requiresOnDemandRender,
      targetStudioModelId: engineResult.activeStudioModelId,
      accessoryOverlay,
      stageOverlays,
    };
  }

  public async getWardrobeCandidates(
    filters: WardrobeCandidatesFilterInput,
  ): Promise<WardrobeCandidatesResponseDto> {
    const [db, studioModels] = await Promise.all([
      this.dbService.getClient(),
      this.listStudioModels(false),
    ]);
    return queryWardrobeCandidates({
      db,
      filters,
      studioModels,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
    });
  }

  // ============================================================================
  // Admin Internal CRUD (/internal/admin/model-styling/*)
  // ============================================================================

  public async updateProductStylingMeta(
    productIdOrSlug: string,
    input: UpdateProductStylingMetaInput,
  ): Promise<{
    productId: string;
    productSlug: string;
    slug: string;
    product: ProductStylingMetaDto;
  }> {
    const db = await this.dbService.getClient();
    const key = productIdOrSlug.trim();
    const isUuid = isValidUuid(key);
    const existingRes = await db.query<{
      id: string;
      slug: string;
      name: string;
      subtitle: string | null;
      category_id: string;
      category_slug: string;
      category_name: string;
      status: string;
      is_tryon_enabled: boolean;
      outfit_slot: string | null;
      gender_affinity: string | null;
      gender: string | null;
      tryon_garment_category: string | null;
      fabric_composition: string | null;
      fabric_composition_vi: string | null;
      fabric_closeup_url: string | null;
      accessory_cutout_url: string | null;
      physical_width_cm: number | string | null;
      min_price_vnd: number | string;
      stock_status_summary: string;
      tryon_flat_asset_url: string | null;
      model_3d_url: string | null;
      updated_at: Date | string;
    }>(
      `SELECT
         p.id,
         p.slug,
         p.name,
         p.subtitle,
         p.category_id,
         c.slug AS category_slug,
         c.name AS category_name,
         p.status,
         p.is_tryon_enabled,
         p.outfit_slot,
         p.gender_affinity,
         p.gender,
         p.tryon_garment_category,
         p.fabric_composition,
         p.fabric_composition_vi,
         p.fabric_closeup_url,
         p.accessory_cutout_url,
         p.physical_width_cm,
         p.min_price_vnd,
         p.stock_status_summary,
         p.tryon_flat_asset_url,
         p.model_3d_url,
         p.updated_at
       FROM products p
       JOIN categories c ON c.id = p.category_id
       WHERE ${isUuid ? 'p.id = $1::uuid' : 'LOWER(p.slug) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy sản phẩm "${productIdOrSlug}".`,
      });
    }

    const nextOutfitSlot: OutfitSlot =
      input.outfitSlot ?? resolveProductSlot(existing);
    const nextGenderAffinity: GenderAffinity =
      input.genderAffinity ?? resolveProductGenderAffinity(existing);

    const requestedTryon =
      input.isTryonEnabled !== undefined
        ? input.isTryonEnabled
        : input.choPhepThuDo !== undefined
          ? input.choPhepThuDo
          : input.tryonEnabled;
    const nextIsTryonEnabled =
      requestedTryon !== undefined
        ? Boolean(requestedTryon)
        : Boolean(existing.is_tryon_enabled);

    const nextFabricCloseupUrl =
      input.fabricCloseupUrl !== undefined
        ? nonEmptyUrl(input.fabricCloseupUrl)
        : existing.fabric_closeup_url;
    const nextFabricCompositionVi =
      input.fabricCompositionVi !== undefined
        ? (input.fabricCompositionVi?.trim()
            ? input.fabricCompositionVi.trim().slice(0, 240)
            : null)
        : existing.fabric_composition_vi;
    const nextAccessoryCutoutUrl =
      input.accessoryCutoutUrl !== undefined
        ? nonEmptyUrl(input.accessoryCutoutUrl)
        : existing.accessory_cutout_url;
    const nextModel3dUrl =
      input.model3dUrl !== undefined
        ? validateSafeModel3dGlbUrl(input.model3dUrl, {
            nodeEnv: this.config?.nodeEnv,
            minioPublicBaseUrl: this.minioPublicBaseUrl,
            mediaServiceUrl: this.config?.infra.mediaServiceUrl,
            storefrontUrl: this.config?.infra.storefrontUrl,
          })
        : nonEmptyUrl(existing.model_3d_url);
    const nextPhysicalWidthCm =
      input.physicalWidthCm !== undefined
        ? input.physicalWidthCm
        : existing.physical_width_cm !== null &&
            existing.physical_width_cm !== undefined
          ? Number(existing.physical_width_cm)
          : null;

    // Semantic Check 1: Block assigning feminine garment (ONE_PIECE / Dress / Skirt) to MALE
    if (
      nextGenderAffinity === GenderAffinity.MALE &&
      isFeminineGarmentSemanticConflictWithMale({
        outfitSlot: nextOutfitSlot,
        categoryName: existing.category_name,
        categorySlug: existing.category_slug,
        name: existing.name,
        slug: existing.slug,
      })
    ) {
      throw new UnprocessableEntityException({
        code: GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
        message: `Không thể gán sản phẩm "${existing.name}" (${nextOutfitSlot}) sang giới tính Nam (MALE).`,
        details: {
          productId: existing.id,
          outfitSlot: nextOutfitSlot,
          genderAffinity: nextGenderAffinity,
        },
      });
    }

    // Semantic Check 2: Validate public URLs (reject atelier-private-tryon and invalid schemes)
    if (
      nextOutfitSlot === OutfitSlot.ACCESSORY &&
      nextAccessoryCutoutUrl !== null
    ) {
      validatePublicStudioAssetUrl(
        nextAccessoryCutoutUrl,
        'accessoryCutoutUrl',
        'INVALID_ASSET_URL',
      );
    } else if (nextAccessoryCutoutUrl !== null) {
      validatePublicStudioAssetUrl(
        nextAccessoryCutoutUrl,
        'accessoryCutoutUrl',
        'INVALID_ASSET_URL',
      );
    }
    if (nextFabricCloseupUrl !== null) {
      validatePublicStudioAssetUrl(
        nextFabricCloseupUrl,
        'fabricCloseupUrl',
        'INVALID_ASSET_URL',
      );
    }

    // Semantic Check 3: physicalWidthCm must be in (0, 200] when provided
    if (nextPhysicalWidthCm !== null && nextPhysicalWidthCm !== undefined) {
      if (
        typeof nextPhysicalWidthCm !== 'number' ||
        !Number.isFinite(nextPhysicalWidthCm) ||
        nextPhysicalWidthCm <= 0 ||
        nextPhysicalWidthCm > 200
      ) {
        throw new UnprocessableEntityException({
          code: 'INVALID_PHYSICAL_WIDTH_CM',
          message:
            'Chiều rộng thực tế (physicalWidthCm) phải nằm trong khoảng (0, 200] cm.',
          details: { physicalWidthCm: nextPhysicalWidthCm },
        });
      }
    }

    const updatedRes = await db.query<{ updated_at: Date | string }>(
      `UPDATE products
       SET outfit_slot = $2,
           gender_affinity = $3,
           is_tryon_enabled = $4,
           fabric_closeup_url = $5,
           fabric_composition_vi = $6,
           accessory_cutout_url = $7,
           physical_width_cm = $8,
           model_3d_url = $9,
           updated_at = NOW()
       WHERE id = $1::uuid
       RETURNING updated_at`,
      [
        existing.id,
        nextOutfitSlot,
        nextGenderAffinity,
        nextIsTryonEnabled,
        nextFabricCloseupUrl,
        nextFabricCompositionVi,
        nextAccessoryCutoutUrl,
        nextPhysicalWidthCm,
        nextModel3dUrl,
      ],
    );

    const hydratedMap = await hydrateModelStylingProductsByIds(
      db,
      [existing.id],
      this.minioPublicBaseUrl,
    );
    const hydrated = hydratedMap.get(existing.id);

    return {
      productId: existing.id,
      productSlug: existing.slug,
      slug: existing.slug,
      product: {
        id: existing.id,
        productId: existing.id,
        slug: existing.slug,
        productSlug: existing.slug,
        name: existing.name,
        title: existing.name,
        subtitle: existing.subtitle ?? null,
        categoryId: existing.category_id,
        categorySlug: existing.category_slug,
        categoryName: existing.category_name,
        status: existing.status,
        isTryonEnabled: nextIsTryonEnabled,
        outfitSlot: nextOutfitSlot,
        genderAffinity: nextGenderAffinity,
        fabricComposition: existing.fabric_composition ?? null,
        fabricCompositionVi: nextFabricCompositionVi,
        fabricCloseupUrl: nextFabricCloseupUrl,
        accessoryCutoutUrl: nextAccessoryCutoutUrl,
        model3dUrl: nextModel3dUrl,
        physicalWidthCm: nextPhysicalWidthCm,
        minPriceVnd: Number(existing.min_price_vnd ?? 0),
        imageUrl: hydrated?.imageUrl ?? null,
        flatAssetUrl: hydrated?.flatAssetUrl ?? existing.tryon_flat_asset_url ?? null,
        inStock:
          hydrated?.inStock ?? existing.stock_status_summary !== 'OUT_OF_STOCK',
        updatedAt: toIso(updatedRes.rows[0]?.updated_at ?? new Date()),
      },
    };
  }

  private async validateStudioModelCompanionGarments(
    db: Awaited<ReturnType<CatalogDbService['getClient']>>,
    modelGender: ModelGender,
    defaultCompanionTopId: string | null | undefined,
    defaultCompanionBottomId: string | null | undefined,
  ): Promise<{
    companionTopId: string | null;
    companionBottomId: string | null;
  }> {
    const checkCompanion = async (
      rawId: string | null | undefined,
      expectedSlot: typeof OutfitSlot.TOP | typeof OutfitSlot.BOTTOM,
      fieldName: string,
    ): Promise<string | null> => {
      const trimmed = rawId?.trim();
      if (!trimmed) {
        return null;
      }
      if (!isValidUuid(trimmed)) {
        throw new UnprocessableEntityException({
          code: 'INVALID_COMPANION_GARMENT',
          message: `${fieldName} phải là UUID sản phẩm hợp lệ.`,
          details: { fieldName, productId: trimmed, expectedSlot },
        });
      }
      const res = await db.query<{
        id: string;
        slug: string;
        name: string;
        category_slug: string;
        category_name: string;
        outfit_slot: string | null;
        gender_affinity: string | null;
        gender: string | null;
        tryon_garment_category: string | null;
      }>(
        `SELECT
           p.id,
           p.slug,
           p.name,
           c.slug AS category_slug,
           c.name AS category_name,
           p.outfit_slot,
           p.gender_affinity,
           p.gender,
           p.tryon_garment_category
         FROM products p
         JOIN categories c ON c.id = p.category_id
         WHERE p.id = $1::uuid
         LIMIT 1`,
        [trimmed],
      );
      const row = res.rows[0];
      if (!row) {
        throw new UnprocessableEntityException({
          code: 'INVALID_COMPANION_GARMENT',
          message: `Không tìm thấy sản phẩm trang phục nền (${fieldName}: "${trimmed}").`,
          details: { fieldName, productId: trimmed, expectedSlot },
        });
      }
      const resolvedSlot = resolveProductSlot(row);
      if (resolvedSlot !== expectedSlot) {
        throw new UnprocessableEntityException({
          code: 'INVALID_COMPANION_GARMENT',
          message: `Sản phẩm "${row.name}" thuộc khe ${resolvedSlot}, không hợp lệ cho ${fieldName} (yêu cầu khe ${expectedSlot}).`,
          details: {
            fieldName,
            productId: row.id,
            expectedSlot,
            actualSlot: resolvedSlot,
          },
        });
      }
      const affinity = resolveProductGenderAffinity(row);
      const genderIncompatible =
        (affinity !== GenderAffinity.UNISEX && affinity !== modelGender) ||
        (modelGender === ModelGender.MALE &&
          isFeminineGarmentSemanticConflictWithMale({
            outfitSlot: resolvedSlot,
            categoryName: row.category_name,
            categorySlug: row.category_slug,
            name: row.name,
            slug: row.slug,
          }));

      if (genderIncompatible) {
        throw new UnprocessableEntityException({
          code: 'INVALID_COMPANION_GARMENT',
          message: `Sản phẩm nền "${row.name}" (${affinity}) trái giới tính với người mẫu ${modelGender}.`,
          details: {
            fieldName,
            productId: row.id,
            modelGender,
            productGenderAffinity: affinity,
          },
        });
      }
      return row.id;
    };

    const companionTopId = await checkCompanion(
      defaultCompanionTopId,
      OutfitSlot.TOP,
      'defaultCompanionTopId',
    );
    const companionBottomId = await checkCompanion(
      defaultCompanionBottomId,
      OutfitSlot.BOTTOM,
      'defaultCompanionBottomId',
    );
    return { companionTopId, companionBottomId };
  }

  public async listAdminStudioModels(): Promise<{
    studioModels: StudioModelDto[];
    items: StudioModelDto[];
    total: number;
  }> {
    const studioModels = await this.listStudioModels(true);
    return {
      studioModels,
      items: studioModels,
      total: studioModels.length,
    };
  }

  public async createAdminStudioModel(
    input: UpsertStudioModelRequestDto,
  ): Promise<{ studioModel: StudioModelDto }> {
    const db = await this.dbService.getClient();
    const id = input.id && isValidUuid(input.id) ? input.id : randomUUID();

    const baseFrontImageUrl = validatePublicStudioAssetUrl(
      input.baseFrontImageUrl,
      'baseFrontImageUrl',
    );
    const baseBackImageUrl = nonEmptyUrl(input.baseBackImageUrl)
      ? validatePublicStudioAssetUrl(
          input.baseBackImageUrl!,
          'baseBackImageUrl',
        )
      : null;
    const segformerMaskUrl = nonEmptyUrl(input.segformerMaskUrl)
      ? validatePublicStudioAssetUrl(
          input.segformerMaskUrl!,
          'segformerMaskUrl',
        )
      : null;
    const foregroundHandMaskUrl = nonEmptyUrl(input.foregroundHandMaskUrl)
      ? validatePublicStudioAssetUrl(
          input.foregroundHandMaskUrl!,
          'foregroundHandMaskUrl',
        )
      : null;

    const { companionTopId, companionBottomId } =
      await this.validateStudioModelCompanionGarments(
        db,
        input.gender,
        input.defaultCompanionTopId,
        input.defaultCompanionBottomId,
      );

    try {
      const created = await db.transaction(async (tx) => {
        if (input.isDefault) {
          await tx.query(
            `UPDATE studio_models
             SET is_default = FALSE, updated_at = NOW()
             WHERE gender = $1 AND id <> $2::uuid`,
            [input.gender, id],
          );
        }

        const res = await tx.query<StudioModelRow>(
          `INSERT INTO studio_models (
             id, code, display_name_vi, gender, height_cm, weight_kg, stats_label_vi,
             base_front_image_url, base_back_image_url, segformer_mask_url,
             pose_keypoints_jsonb, foreground_hand_mask_url, accessory_anchors_jsonb,
             default_companion_top_id, default_companion_bottom_id,
             is_default, is_active, sort_order, created_at, updated_at
           ) VALUES (
             $1::uuid, $2, $3, $4, $5, $6, $7,
             $8, $9, $10,
             $11::jsonb, $12, $13::jsonb,
             $14::uuid, $15::uuid,
             $16, $17, $18, NOW(), NOW()
           )
           ON CONFLICT (id) DO UPDATE SET
             code = EXCLUDED.code,
             display_name_vi = EXCLUDED.display_name_vi,
             gender = EXCLUDED.gender,
             height_cm = EXCLUDED.height_cm,
             weight_kg = EXCLUDED.weight_kg,
             stats_label_vi = EXCLUDED.stats_label_vi,
             base_front_image_url = EXCLUDED.base_front_image_url,
             base_back_image_url = EXCLUDED.base_back_image_url,
             segformer_mask_url = EXCLUDED.segformer_mask_url,
             pose_keypoints_jsonb = EXCLUDED.pose_keypoints_jsonb,
             foreground_hand_mask_url = EXCLUDED.foreground_hand_mask_url,
             accessory_anchors_jsonb = EXCLUDED.accessory_anchors_jsonb,
             default_companion_top_id = EXCLUDED.default_companion_top_id,
             default_companion_bottom_id = EXCLUDED.default_companion_bottom_id,
             is_default = EXCLUDED.is_default,
             is_active = EXCLUDED.is_active,
             sort_order = EXCLUDED.sort_order,
             updated_at = NOW()
           RETURNING *`,
          [
            id,
            input.code.trim(),
            input.displayNameVi.trim(),
            input.gender,
            Math.round(input.heightCm),
            Math.round(input.weightKg),
            input.statsLabelVi.trim(),
            baseFrontImageUrl,
            baseBackImageUrl,
            segformerMaskUrl,
            JSON.stringify(input.poseKeypoints ?? {}),
            foregroundHandMaskUrl,
            JSON.stringify(input.accessoryAnchors ?? {}),
            companionTopId,
            companionBottomId,
            Boolean(input.isDefault),
            input.isActive !== false,
            Math.trunc(input.sortOrder ?? 0),
          ],
        );
        return res.rows[0]!;
      });

      return { studioModel: mapStudioModelRow(created, this.minioPublicBaseUrl) };
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Mã người mẫu "${input.code}" đã tồn tại.`,
        });
      }
      throw error;
    }
  }

  public async previewStudioModelAccessory(
    idOrCode: string,
    input: PreviewStudioModelAccessoryInput,
  ): Promise<{
    studioModel: StudioModelDto;
    accessoryOverlay: AccessoryOverlayLayerDto;
  }> {
    const db = await this.dbService.getClient();
    const key = idOrCode.trim();
    const isUuid = isValidUuid(key);
    const modelRes = await db.query<StudioModelRow>(
      `SELECT * FROM studio_models
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(code) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    const modelRow = modelRes.rows[0];
    if (!modelRow) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy người mẫu studio "${idOrCode}".`,
      });
    }
    const baseModel = mapStudioModelRow(modelRow, this.minioPublicBaseUrl);

    const mergeAnchorPoint = (
      existingPt: AccessoryAnchorsDto['handGrip'],
      overridePt: AccessoryAnchorsDto['handGrip'],
    ): AccessoryAnchorsDto['handGrip'] => {
      if (overridePt === undefined) return existingPt;
      if (overridePt === null) return null;
      return {
        ...(existingPt ?? {}),
        ...overridePt,
      };
    };

    const mergedAnchors: AccessoryAnchorsDto = input.anchorOverrides
      ? {
          ...(baseModel.accessoryAnchors ?? {}),
          ...(input.anchorOverrides.pxPerCm !== undefined
            ? { pxPerCm: input.anchorOverrides.pxPerCm }
            : {}),
          headCap: mergeAnchorPoint(
            baseModel.accessoryAnchors?.headCap,
            input.anchorOverrides.headCap,
          ),
          handGrip: mergeAnchorPoint(
            baseModel.accessoryAnchors?.handGrip,
            input.anchorOverrides.handGrip,
          ),
          shoulder: mergeAnchorPoint(
            baseModel.accessoryAnchors?.shoulder,
            input.anchorOverrides.shoulder,
          ),
          backpack: mergeAnchorPoint(
            baseModel.accessoryAnchors?.backpack,
            input.anchorOverrides.backpack,
          ),
          waist: mergeAnchorPoint(
            baseModel.accessoryAnchors?.waist,
            input.anchorOverrides.waist,
          ),
          ankleSocks: mergeAnchorPoint(
            baseModel.accessoryAnchors?.ankleSocks,
            input.anchorOverrides.ankleSocks,
          ),
          feet: mergeAnchorPoint(
            baseModel.accessoryAnchors?.feet,
            input.anchorOverrides.feet,
          ),
        }
      : (baseModel.accessoryAnchors ?? {});

    const effectiveHandMaskUrl =
      input.foregroundHandMaskUrl !== undefined
        ? nonEmptyUrl(input.foregroundHandMaskUrl)
        : (baseModel.foregroundHandMaskUrl ?? null);
    if (effectiveHandMaskUrl) {
      validatePublicStudioAssetUrl(
        effectiveHandMaskUrl,
        'foregroundHandMaskUrl',
      );
    }

    const effectiveStudioModel: StudioModelDto = {
      ...baseModel,
      foregroundHandMaskUrl: effectiveHandMaskUrl,
      accessoryAnchors: mergedAnchors,
    };

    let hydratedAccessory: HydratedWardrobeCandidateDto | null = null;
    if (input.accessoryProductId?.trim()) {
      const accId = input.accessoryProductId.trim();
      if (!isValidUuid(accId)) {
        const bySlug = await db.query<{ id: string }>(
          'SELECT id FROM products WHERE LOWER(slug) = LOWER($1) LIMIT 1',
          [accId],
        );
        if (!bySlug.rows[0]) {
          throw new NotFoundException({
            code: ErrorCode.NOT_FOUND,
            message: `Không tìm thấy phụ kiện "${accId}".`,
          });
        }
        const hydratedMap = await hydrateModelStylingProductsByIds(
          db,
          [bySlug.rows[0].id],
          this.minioPublicBaseUrl,
        );
        hydratedAccessory = hydratedMap.get(bySlug.rows[0].id) ?? null;
      } else {
        const hydratedMap = await hydrateModelStylingProductsByIds(
          db,
          [accId],
          this.minioPublicBaseUrl,
        );
        hydratedAccessory = hydratedMap.get(accId) ?? null;
      }
      if (!hydratedAccessory) {
        throw new NotFoundException({
          code: ErrorCode.NOT_FOUND,
          message: `Không tìm thấy phụ kiện "${accId}".`,
        });
      }
    }

    const rawCutoutUrl =
      input.accessoryCutoutUrl !== undefined
        ? nonEmptyUrl(input.accessoryCutoutUrl)
        : (hydratedAccessory?.accessoryCutoutUrl ?? null);
    if (rawCutoutUrl) {
      validatePublicStudioAssetUrl(rawCutoutUrl, 'accessoryCutoutUrl');
    }
    const effectiveCutoutUrl = normalizeModelStylingAssetUrl(rawCutoutUrl, {
      kind: 'accessory_cutout',
      slug: hydratedAccessory?.slug ?? null,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
    });

    const effectivePhysicalWidthCm =
      input.physicalWidthCm !== undefined
        ? input.physicalWidthCm
        : (hydratedAccessory?.physicalWidthCm ?? null);
    if (
      effectivePhysicalWidthCm !== null &&
      effectivePhysicalWidthCm !== undefined &&
      (!Number.isFinite(effectivePhysicalWidthCm) ||
        effectivePhysicalWidthCm <= 0 ||
        effectivePhysicalWidthCm > 200)
    ) {
      throw new UnprocessableEntityException({
        code: 'INVALID_PHYSICAL_WIDTH_CM',
        message:
          'Chiều rộng thực tế (physicalWidthCm) phải nằm trong khoảng (0, 200] cm.',
      });
    }

    const accessoryOverlay = buildAccessoryOverlayLayer({
      studioModel: {
        ...effectiveStudioModel,
        foregroundHandMaskUrl: normalizeModelStylingAssetUrl(
          effectiveStudioModel.foregroundHandMaskUrl,
          {
            kind: 'hand_mask',
            gender: effectiveStudioModel.gender,
            minioPublicBaseUrl: this.minioPublicBaseUrl,
          },
        ),
      },
      accessoryProduct: {
        productId:
          hydratedAccessory?.productId ??
          input.accessoryProductId?.trim() ??
          'preview-accessory',
        title: input.title ?? hydratedAccessory?.title ?? null,
        garmentCategory:
          input.garmentCategory ?? hydratedAccessory?.categoryName ?? null,
        categoryName: hydratedAccessory?.categoryName ?? null,
        categorySlug: hydratedAccessory?.categorySlug ?? null,
        accessoryCutoutUrl: effectiveCutoutUrl,
        flatAssetUrl: null,
        imageUrl: null,
        physicalWidthCm: effectivePhysicalWidthCm,
        physicalHeightCm: input.physicalHeightCm ?? null,
        aspectRatio: input.aspectRatio ?? null,
        anchorZone: input.anchorZone ?? null,
      },
      studioModelCanvasWidthPx: input.studioModelCanvasWidthPx,
      studioModelCanvasHeightPx: input.studioModelCanvasHeightPx,
    });

    return {
      studioModel: effectiveStudioModel,
      accessoryOverlay,
    };
  }

  public async updateAdminStudioModel(
    idOrCode: string,
    patch: Partial<UpsertStudioModelRequestDto>,
  ): Promise<{ studioModel: StudioModelDto }> {
    const db = await this.dbService.getClient();
    const key = idOrCode.trim();
    const isUuid = isValidUuid(key);
    const existingRes = await db.query<StudioModelRow>(
      `SELECT * FROM studio_models
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(code) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy người mẫu studio "${idOrCode}".`,
      });
    }

    const merged: UpsertStudioModelRequestDto = {
      id: existing.id,
      code: patch.code ?? existing.code,
      displayNameVi: patch.displayNameVi ?? existing.display_name_vi,
      gender: (patch.gender ?? existing.gender) as ModelGender,
      heightCm: patch.heightCm ?? Number(existing.height_cm),
      weightKg: patch.weightKg ?? Number(existing.weight_kg),
      statsLabelVi: patch.statsLabelVi ?? existing.stats_label_vi,
      baseFrontImageUrl: patch.baseFrontImageUrl ?? existing.base_front_image_url,
      baseBackImageUrl:
        patch.baseBackImageUrl !== undefined
          ? patch.baseBackImageUrl
          : existing.base_back_image_url,
      segformerMaskUrl:
        patch.segformerMaskUrl !== undefined
          ? patch.segformerMaskUrl
          : existing.segformer_mask_url,
      poseKeypoints:
        patch.poseKeypoints !== undefined
          ? patch.poseKeypoints
          : parseJsonField<StudioModelPoseKeypoints | null>(
              existing.pose_keypoints_jsonb,
              {},
            ),
      foregroundHandMaskUrl:
        patch.foregroundHandMaskUrl !== undefined
          ? patch.foregroundHandMaskUrl
          : existing.foreground_hand_mask_url,
      accessoryAnchors:
        patch.accessoryAnchors !== undefined
          ? patch.accessoryAnchors
          : parseJsonField<AccessoryAnchorsDto | null>(
              existing.accessory_anchors_jsonb,
              {},
            ),
      defaultCompanionTopId:
        patch.defaultCompanionTopId !== undefined
          ? patch.defaultCompanionTopId
          : existing.default_companion_top_id,
      defaultCompanionBottomId:
        patch.defaultCompanionBottomId !== undefined
          ? patch.defaultCompanionBottomId
          : existing.default_companion_bottom_id,
      isDefault:
        patch.isDefault !== undefined
          ? patch.isDefault
          : Boolean(existing.is_default),
      isActive:
        patch.isActive !== undefined
          ? patch.isActive
          : Boolean(existing.is_active),
      sortOrder:
        patch.sortOrder !== undefined
          ? patch.sortOrder
          : Number(existing.sort_order ?? 0),
    };

    return this.createAdminStudioModel(merged);
  }

  public async listAdminPresets(filters: {
    status?: string;
    occasion?: string;
    gender?: string;
    page?: number;
    limit?: number;
  } = {}): Promise<{
    presets: HydratedLookbookPresetDto[];
    items: HydratedLookbookPresetDto[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const all = await this.listPresets({
      status: filters.status || 'ALL',
      occasion: filters.occasion,
      gender: filters.gender,
    });
    const page = Math.max(1, Math.trunc(filters.page ?? 1));
    const limit = Math.min(100, Math.max(1, Math.trunc(filters.limit ?? 50)));
    const offset = (page - 1) * limit;
    const paged = all.slice(offset, offset + limit);
    return {
      presets: paged,
      items: paged,
      total: all.length,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(all.length / limit)),
    };
  }

  public async createAdminPreset(
    input: UpsertLookbookPresetRequestDto & {
      outfitGroupId?: string | null;
      createdBy?: string | null;
    },
  ): Promise<{
    preset: HydratedLookbookPresetDto;
    syncedCombo: ModelOutfitComboDto | null;
  }> {
    const db = await this.dbService.getClient();
    const models = await this.listStudioModels(true);
    const studioModel = resolveStudioModelFromList(
      models,
      input.studioModelId,
    );
    if (!studioModel) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy người mẫu studio "${input.studioModelId}".`,
      });
    }

    const id = input.id && isValidUuid(input.id) ? input.id : randomUUID();
    const slug = input.slug.trim().toLowerCase();
    const presetCode =
      input.code?.trim().toUpperCase() ||
      `PRESET_${slug.replace(/[^a-z0-9]+/gi, '_').toUpperCase().slice(0, 32)}_${id.slice(0, 6).toUpperCase()}`;
    const slots = normalizeSlotsAssignment(input.slots);
    const comboHash = computeModelComboHash({
      studioModelId: studioModel.id,
      topProductId: slots.topProductId,
      bottomProductId: slots.bottomProductId,
      onePieceProductId: slots.onePieceProductId,
      outerwearProductId: slots.outerwearProductId,
    });
    const status = input.status ?? LookbookPresetStatus.DRAFT;

    let effectiveHotspots: OutfitHotspotPinDto[] = input.hotspots ?? [];
    if (status === LookbookPresetStatus.PUBLISHED) {
      const gateResult = await validatePresetPublishGateInDb(db, {
        studioModel,
        slots,
        frontImageUrl: input.heroImageUrl,
        hotspots: effectiveHotspots,
        minioPublicBaseUrl: this.minioPublicBaseUrl,
      });
      effectiveHotspots = gateResult.hotspots;
    }

    let savedRow: LookbookPresetRow;
    try {
      const res = await db.query<LookbookPresetRow>(
        `INSERT INTO lookbook_presets (
           id, slug, preset_code, title_vi, description_vi, occasion_tag,
           outfit_group_id, studio_model_id, model_gender, front_image_url,
           back_image_url, slots_jsonb, hotspots_jsonb, suggested_swaps_jsonb,
           combo_hash, status, sort_order, created_by, created_at, updated_at
         ) VALUES (
           $1::uuid, $2, $3, $4, $5, $6,
           $7, $8::uuid, $9, $10,
           $11, $12::jsonb, $13::jsonb, $14::jsonb,
           $15, $16, $17, $18::uuid, NOW(), NOW()
         )
         RETURNING *`,
        [
          id,
          slug,
          presetCode,
          input.titleVi.trim(),
          input.descriptionVi ?? null,
          input.occasion,
          input.outfitGroupId ?? null,
          studioModel.id,
          studioModel.gender,
          input.heroImageUrl.trim(),
          input.backImageUrl ?? null,
          JSON.stringify(slots),
          JSON.stringify(effectiveHotspots),
          JSON.stringify(input.suggestedSwaps ?? []),
          comboHash,
          status,
          Math.trunc(input.sortOrder ?? 0),
          input.createdBy && isValidUuid(input.createdBy)
            ? input.createdBy
            : null,
        ],
      );
      savedRow = res.rows[0]!;
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Bộ phối mẫu với slug "${slug}" hoặc mã "${presetCode}" đã tồn tại.`,
        });
      }
      throw error;
    }

    let syncedCombo: ModelOutfitComboDto | null = null;
    if (savedRow.status === LookbookPresetStatus.PUBLISHED) {
      syncedCombo = await syncPresetComboInDb(
        db,
        savedRow,
        this.minioPublicBaseUrl,
      );
    }

    const modelsById = new Map(models.map((m) => [m.id, m]));
    const [hydrated] = await hydrateLookbookPresetRows({
      db,
      rows: [savedRow],
      modelsById,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
    });
    return { preset: hydrated!, syncedCombo };
  }

  public async updateAdminPreset(
    idOrSlug: string,
    patch: Partial<UpsertLookbookPresetRequestDto> & {
      outfitGroupId?: string | null;
    },
  ): Promise<{
    preset: HydratedLookbookPresetDto;
    syncedCombo: ModelOutfitComboDto | null;
  }> {
    const db = await this.dbService.getClient();
    const key = idOrSlug.trim();
    const isUuid = isValidUuid(key);
    const existingRes = await db.query<LookbookPresetRow>(
      `SELECT *
       FROM lookbook_presets
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1) OR LOWER(preset_code) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy bộ phối mẫu "${idOrSlug}".`,
      });
    }

    const models = await this.listStudioModels(true);
    const targetStudioModelId = patch.studioModelId ?? existing.studio_model_id;
    const studioModel = resolveStudioModelFromList(
      models,
      targetStudioModelId,
    );
    if (!studioModel) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy người mẫu studio "${targetStudioModelId}".`,
      });
    }

    const mergedSlots = normalizeSlotsAssignment(
      patch.slots ??
        parseJsonField<OutfitSlotAssignmentDto>(existing.slots_jsonb, {}),
    );
    let mergedHotspots =
      patch.hotspots ??
      parseJsonField<OutfitHotspotPinDto[]>(existing.hotspots_jsonb, []);
    const mergedSwaps =
      patch.suggestedSwaps ??
      parseJsonField<LookbookSuggestedSwapDto[]>(
        existing.suggested_swaps_jsonb,
        [],
      );
    const comboHash = computeModelComboHash({
      studioModelId: studioModel.id,
      topProductId: mergedSlots.topProductId,
      bottomProductId: mergedSlots.bottomProductId,
      onePieceProductId: mergedSlots.onePieceProductId,
      outerwearProductId: mergedSlots.outerwearProductId,
    });

    const nextSlug = patch.slug ? patch.slug.trim().toLowerCase() : existing.slug;
    const nextCode = patch.code
      ? patch.code.trim().toUpperCase()
      : existing.preset_code;
    const nextTitle = patch.titleVi ? patch.titleVi.trim() : existing.title_vi;
    const nextDesc =
      patch.descriptionVi !== undefined
        ? patch.descriptionVi
        : existing.description_vi;
    const nextOccasion = patch.occasion ?? existing.occasion_tag;
    const nextOutfitGroupId =
      patch.outfitGroupId !== undefined
        ? patch.outfitGroupId
        : existing.outfit_group_id;
    const nextFrontUrl =
      patch.heroImageUrl !== undefined
        ? patch.heroImageUrl.trim()
        : existing.front_image_url;
    const nextBackUrl =
      patch.backImageUrl !== undefined
        ? patch.backImageUrl
        : existing.back_image_url;
    const nextStatus = patch.status ?? existing.status;
    const nextSortOrder =
      patch.sortOrder !== undefined
        ? Math.trunc(patch.sortOrder)
        : Number(existing.sort_order ?? 0);

    if (nextStatus === LookbookPresetStatus.PUBLISHED) {
      const gateResult = await validatePresetPublishGateInDb(db, {
        studioModel,
        slots: mergedSlots,
        frontImageUrl: nextFrontUrl,
        hotspots: mergedHotspots,
        minioPublicBaseUrl: this.minioPublicBaseUrl,
      });
      mergedHotspots = gateResult.hotspots;
    }

    let updatedRow: LookbookPresetRow;
    try {
      const res = await db.query<LookbookPresetRow>(
        `UPDATE lookbook_presets
         SET slug = $2,
             preset_code = $3,
             title_vi = $4,
             description_vi = $5,
             occasion_tag = $6,
             outfit_group_id = $7,
             studio_model_id = $8::uuid,
             model_gender = $9,
             front_image_url = $10,
             back_image_url = $11,
             slots_jsonb = $12::jsonb,
             hotspots_jsonb = $13::jsonb,
             suggested_swaps_jsonb = $14::jsonb,
             combo_hash = $15,
             status = $16,
             sort_order = $17,
             updated_at = NOW()
         WHERE id = $1::uuid
         RETURNING *`,
        [
          existing.id,
          nextSlug,
          nextCode,
          nextTitle,
          nextDesc,
          nextOccasion,
          nextOutfitGroupId,
          studioModel.id,
          studioModel.gender,
          nextFrontUrl,
          nextBackUrl,
          JSON.stringify(mergedSlots),
          JSON.stringify(mergedHotspots),
          JSON.stringify(mergedSwaps),
          comboHash,
          nextStatus,
          nextSortOrder,
        ],
      );
      updatedRow = res.rows[0]!;
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException({
          code: ErrorCode.CONFLICT,
          message: `Bộ phối mẫu với slug "${nextSlug}" hoặc mã "${nextCode}" đã tồn tại.`,
        });
      }
      throw error;
    }

    let syncedCombo: ModelOutfitComboDto | null = null;
    if (updatedRow.status === LookbookPresetStatus.PUBLISHED) {
      syncedCombo = await syncPresetComboInDb(
        db,
        updatedRow,
        this.minioPublicBaseUrl,
      );
    }

    const modelsById = new Map(models.map((m) => [m.id, m]));
    const [hydrated] = await hydrateLookbookPresetRows({
      db,
      rows: [updatedRow],
      modelsById,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
    });
    return { preset: hydrated!, syncedCombo };
  }

  public async publishAdminPreset(idOrSlug: string): Promise<{
    preset: HydratedLookbookPresetDto;
    syncedCombo: ModelOutfitComboDto;
  }> {
    const result = await this.updateAdminPreset(idOrSlug, {
      status: LookbookPresetStatus.PUBLISHED,
    });
    return {
      preset: result.preset,
      syncedCombo: result.syncedCombo!,
    };
  }

  public async unpublishAdminPreset(idOrSlug: string): Promise<{
    preset: HydratedLookbookPresetDto;
  }> {
    const result = await this.updateAdminPreset(idOrSlug, {
      status: LookbookPresetStatus.DRAFT,
    });
    return { preset: result.preset };
  }

  public async deleteAdminPreset(
    idOrSlug: string,
  ): Promise<{ deleted: true; id: string }> {
    const db = await this.dbService.getClient();
    const key = idOrSlug.trim();
    const isUuid = isValidUuid(key);
    const existingRes = await db.query<{ id: string }>(
      `SELECT id
       FROM lookbook_presets
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(slug) = LOWER($1) OR LOWER(preset_code) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy bộ phối mẫu "${idOrSlug}".`,
      });
    }

    await db.query(`DELETE FROM lookbook_presets WHERE id = $1::uuid`, [
      existing.id,
    ]);
    return { deleted: true, id: existing.id };
  }

  public async listAdminCombos(filters: {
    studioModelId?: string;
    renderSource?: string;
    isVerified?: boolean;
    sortBy?: string;
    page?: number;
    limit?: number;
  } = {}): Promise<{
    combos: AdminHydratedModelOutfitComboDto[];
    items: AdminHydratedModelOutfitComboDto[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const [db, models] = await Promise.all([
      this.dbService.getClient(),
      this.listStudioModels(true),
    ]);
    return listAdminCombosFromDb({
      db,
      models,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
      filters,
    });
  }

  public async updateAdminCombo(
    idOrHash: string,
    patch: UpdateAdminComboInput,
  ): Promise<{ combo: ModelOutfitComboDto }> {
    const db = await this.dbService.getClient();
    const key = idOrHash.trim();
    const isUuid = isValidUuid(key);
    const existingRes = await db.query<ModelOutfitComboRow>(
      `SELECT *
       FROM model_outfit_combos
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(combo_hash) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy tổ hợp phối đồ "${idOrHash}".`,
      });
    }

    const nextHotspots =
      patch.hotspots !== undefined
        ? patch.hotspots
        : parseJsonField<OutfitHotspotPinDto[]>(existing.hotspots_jsonb, []);

    const nextBackImageUrl =
      patch.backImageUrl !== undefined
        ? nonEmptyUrl(patch.backImageUrl)
        : existing.back_image_url;
    if (nextBackImageUrl) {
      validatePublicStudioAssetUrl(nextBackImageUrl, 'backImageUrl');
    }

    const nextIsVerified =
      patch.isVerified !== undefined
        ? Boolean(patch.isVerified)
        : Boolean(existing.is_verified);

    const updatedRes = await db.query<ModelOutfitComboRow>(
      `UPDATE model_outfit_combos
       SET hotspots_jsonb = $2::jsonb,
           back_image_url = $3,
           is_verified = $4,
           updated_at = NOW()
       WHERE id = $1::uuid
       RETURNING *`,
      [
        existing.id,
        JSON.stringify(nextHotspots),
        nextBackImageUrl,
        nextIsVerified,
      ],
    );

    return { combo: mapComboRow(updatedRes.rows[0]!, this.minioPublicBaseUrl) };
  }

  public async promoteComboToPreset(
    idOrHash: string,
    input: PromoteComboToPresetInput,
  ): Promise<{
    preset: HydratedLookbookPresetDto;
    syncedCombo: ModelOutfitComboDto | null;
  }> {
    const db = await this.dbService.getClient();
    const key = idOrHash.trim();
    const isUuid = isValidUuid(key);
    const comboRes = await db.query<ModelOutfitComboRow>(
      `SELECT *
       FROM model_outfit_combos
       WHERE ${isUuid ? 'id = $1::uuid' : 'LOWER(combo_hash) = LOWER($1)'}
       LIMIT 1`,
      [key],
    );
    const comboRow = comboRes.rows[0];
    if (!comboRow) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy tổ hợp cache "${idOrHash}" để nâng cấp thành bộ phối mẫu.`,
      });
    }

    const titleVi = input.titleVi.trim();
    const occasion =
      input.occasionTag ?? input.occasion ?? OutfitOccasion.CONG_SO;
    const suffix = randomUUID().slice(0, 6);
    const slug =
      input.slug?.trim().toLowerCase() ||
      `${slugifyVietnamese(titleVi) || 'lookbook-preset'}-${suffix}`;
    const code =
      (input.presetCode ?? input.code)?.trim().toUpperCase() ||
      `PRESET_${slug.replace(/[^a-z0-9]+/gi, '_').toUpperCase().slice(0, 32)}_${suffix.toUpperCase()}`;

    const hotspots = parseJsonField<OutfitHotspotPinDto[]>(
      comboRow.hotspots_jsonb,
      [],
    );

    return this.createAdminPreset({
      slug,
      code,
      titleVi,
      descriptionVi: input.descriptionVi ?? null,
      occasion,
      outfitGroupId: input.outfitGroupId ?? null,
      studioModelId: comboRow.studio_model_id,
      heroImageUrl: comboRow.front_image_url,
      backImageUrl: comboRow.back_image_url ?? null,
      slots: {
        topProductId: comboRow.top_product_id ?? null,
        bottomProductId: comboRow.bottom_product_id ?? null,
        onePieceProductId: comboRow.one_piece_product_id ?? null,
        outerwearProductId: comboRow.outerwear_product_id ?? null,
        accessoryProductId: null,
      },
      hotspots,
      suggestedSwaps: [],
      status: input.publishImmediately
        ? LookbookPresetStatus.PUBLISHED
        : LookbookPresetStatus.DRAFT,
      isFeatured: false,
      sortOrder: input.sortOrder ?? 10,
      createdBy: input.createdBy ?? null,
    });
  }

  public async upsertAdminCombo(
    input: UpsertModelOutfitComboRequestDto,
  ): Promise<{ combo: ModelOutfitComboDto }> {
    const db = await this.dbService.getClient();
    const models = await this.listStudioModels(true);
    const studioModel = resolveStudioModelFromList(
      models,
      input.studioModelId,
    );
    if (!studioModel) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy người mẫu studio "${input.studioModelId}".`,
      });
    }

    const canonicalHash = computeModelComboHash({
      studioModelId: studioModel.id,
      topProductId: input.topProductId ?? null,
      bottomProductId: input.bottomProductId ?? null,
      onePieceProductId: input.onePieceProductId ?? null,
      outerwearProductId: input.outerwearProductId ?? null,
    });

    if (input.comboHash && input.comboHash.toLowerCase() !== canonicalHash) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'comboHash truyền lên không khớp với canonical hash của tổ hợp sản phẩm.',
      });
    }

    const urlValidationOpts: ValidateStudioAssetUrlOptions = {
      nodeEnv: this.config?.nodeEnv,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
      mediaServiceUrl: this.config?.infra.mediaServiceUrl,
      storefrontUrl: this.config?.infra.storefrontUrl,
    };
    const validatedFrontImageUrl = validatePublicStudioAssetUrl(
      input.frontImageUrl.trim(),
      'frontImageUrl',
      'INVALID_ASSET_URL',
      urlValidationOpts,
    );
    const validatedBackImageUrl = nonEmptyUrl(input.backImageUrl)
      ? validatePublicStudioAssetUrl(
          input.backImageUrl!,
          'backImageUrl',
          'INVALID_ASSET_URL',
          urlValidationOpts,
        )
      : null;

    const id = input.id && isValidUuid(input.id) ? input.id : randomUUID();
    const res = await db.query<ModelOutfitComboRow>(
      `INSERT INTO model_outfit_combos (
         id, combo_hash, studio_model_id, top_product_id, bottom_product_id,
         one_piece_product_id, outerwear_product_id, front_image_url, back_image_url,
         hotspots_jsonb, render_source, hit_count, is_verified, created_at, updated_at
       ) VALUES (
         $1::uuid, $2, $3::uuid, $4::uuid, $5::uuid,
         $6::uuid, $7::uuid, $8, $9,
         $10::jsonb, $11, 0, $12, NOW(), NOW()
       )
       ON CONFLICT (combo_hash) DO UPDATE SET
         front_image_url = EXCLUDED.front_image_url,
         back_image_url = COALESCE(EXCLUDED.back_image_url, model_outfit_combos.back_image_url),
         hotspots_jsonb = EXCLUDED.hotspots_jsonb,
         render_source = EXCLUDED.render_source,
         is_verified = EXCLUDED.is_verified,
         updated_at = NOW()
       RETURNING *`,
      [
        id,
        canonicalHash,
        studioModel.id,
        input.topProductId ?? null,
        input.bottomProductId ?? null,
        input.onePieceProductId ?? null,
        input.outerwearProductId ?? null,
        validatedFrontImageUrl,
        validatedBackImageUrl,
        JSON.stringify(input.hotspots ?? []),
        input.renderSource ?? ModelComboRenderSource.ADMIN_PREBAKE,
        Boolean(input.isVerified),
      ],
    );

    await syncPresetCoverFromRenderedCombo(
      db,
      studioModel.id,
      canonicalHash,
      validatedFrontImageUrl,
    );

    return { combo: mapComboRow(res.rows[0]!, this.minioPublicBaseUrl) };
  }

  // ============================================================================
  // Chặng 2.2a — Internal Tier 2/3 Render Context & Write-Through Combo Upsert
  // (ZERO cost/WAC/COGS/margin/supplier fields)
  // ============================================================================

  public async getRenderContext(
    query: ModelStylingRenderContextQueryInput,
  ): Promise<ModelStylingRenderContextResponseDto> {
    const db = await this.dbService.getClient();
    return buildModelStylingRenderContext({
      db,
      query,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
      lookupExistingCombo: (comboHash) =>
        this.lookupComboByHash(comboHash, false),
    });
  }

  public async upsertRenderedCombo(
    input: UpsertModelOutfitComboRequestDto,
  ): Promise<{ combo: ModelOutfitComboDto }> {
    const [db, models] = await Promise.all([
      this.dbService.getClient(),
      this.listStudioModels(true),
    ]);
    return upsertRenderedModelComboInDb({
      db,
      input,
      models,
      minioPublicBaseUrl: this.minioPublicBaseUrl,
      urlValidationOpts: {
        nodeEnv: this.config?.nodeEnv,
        minioPublicBaseUrl: this.minioPublicBaseUrl,
        mediaServiceUrl: this.config?.infra.mediaServiceUrl,
        storefrontUrl: this.config?.infra.storefrontUrl,
      },
    });
  }

  // ============================================================================
  // Chặng 3.4a — Media Asset Reference Lock Check (/internal/model-styling/check-media-lock)
  // ============================================================================

  public async checkMediaLock(
    input: CheckMediaLockInput,
  ): Promise<CheckMediaLockResponseDto> {
    const publicUrl = nonEmptyUrl(input.publicUrl);
    const objectKey = nonEmptyUrl(input.objectKey);
    const assetId = nonEmptyUrl(input.assetId);

    if (!publicUrl && !objectKey && !assetId) {
      return { locked: false, references: [] };
    }

    const db = await this.dbService.getClient();
    const [modelsRes, presetsRes, productsRes] = await Promise.all([
      db.query<{
        id: string;
        code: string;
        display_name_vi: string;
        base_front_image_url: string | null;
        base_back_image_url: string | null;
        segformer_mask_url: string | null;
        foreground_hand_mask_url: string | null;
      }>(
        `SELECT
           id,
           code,
           display_name_vi,
           base_front_image_url,
           base_back_image_url,
           segformer_mask_url,
           foreground_hand_mask_url
         FROM studio_models`,
      ),
      db.query<{
        id: string;
        preset_code: string;
        title_vi: string;
        front_image_url: string | null;
        back_image_url: string | null;
      }>(
        `SELECT
           id,
           preset_code,
           title_vi,
           front_image_url,
           back_image_url
         FROM lookbook_presets
         WHERE status = 'PUBLISHED'`,
      ),
      db.query<{
        id: string;
        slug: string;
        name: string;
        fabric_closeup_url: string | null;
        accessory_cutout_url: string | null;
        model_3d_url: string | null;
      }>(
        `SELECT
           id,
           slug,
           name,
           fabric_closeup_url,
           accessory_cutout_url,
           model_3d_url
         FROM products
         WHERE status = 'PUBLISHED'
           AND (fabric_closeup_url IS NOT NULL OR accessory_cutout_url IS NOT NULL OR model_3d_url IS NOT NULL)`,
      ),
    ]);

    const query = { publicUrl, objectKey, assetId };
    const references: MediaLockReferenceDto[] = [];

    for (const model of modelsRes.rows) {
      const labelVi = `${model.display_name_vi} (${model.code})`;
      const modelFields: ReadonlyArray<[string, string | null]> = [
        ['baseFrontImageUrl', model.base_front_image_url],
        ['baseBackImageUrl', model.base_back_image_url],
        ['segformerMaskUrl', model.segformer_mask_url],
        ['foregroundHandMaskUrl', model.foreground_hand_mask_url],
      ];
      for (const [field, url] of modelFields) {
        if (mediaUrlMatchesLockQuery(url, query)) {
          references.push({
            entityType: 'STUDIO_MODEL',
            entityId: model.id,
            labelVi,
            field,
          });
        }
      }
    }

    for (const preset of presetsRes.rows) {
      const labelVi = `${preset.title_vi} (${preset.preset_code})`;
      const presetFields: ReadonlyArray<[string, string | null]> = [
        ['frontImageUrl', preset.front_image_url],
        ['backImageUrl', preset.back_image_url],
      ];
      for (const [field, url] of presetFields) {
        if (mediaUrlMatchesLockQuery(url, query)) {
          references.push({
            entityType: 'LOOKBOOK_PRESET',
            entityId: preset.id,
            labelVi,
            field,
          });
        }
      }
    }

    for (const prod of productsRes.rows) {
      const productFields: ReadonlyArray<[string, string | null]> = [
        ['fabricCloseupUrl', prod.fabric_closeup_url],
        ['accessoryCutoutUrl', prod.accessory_cutout_url],
        ['model3dUrl', prod.model_3d_url],
      ];
      for (const [field, url] of productFields) {
        if (mediaUrlMatchesLockQuery(url, query)) {
          references.push({
            entityType: 'PRODUCT',
            entityId: prod.id,
            labelVi: prod.name,
            field,
          });
        }
      }
    }

    return {
      locked: references.length > 0,
      references,
    };
  }
}
