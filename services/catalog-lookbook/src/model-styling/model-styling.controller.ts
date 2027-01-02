import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  AccessoryAnchorsDtoSchema,
  AccessoryAnchorZoneSchema,
  asRecord,
  createApiResponse,
  ErrorCode,
  GenderAffinity,
  GenderAffinitySchema,
  GenderSwitchMode,
  LookbookPresetStatus,
  ModelComboRenderSource,
  ModelGender,
  OutfitHotspotPinDtoSchema,
  OutfitOccasion,
  OutfitOccasionSchema,
  OutfitSlot,
  OutfitSlotSchema,
  parseOptionalBoolean,
  parseOptionalInt,
  readSingleHeader,
  ResolveOutfitSlotsRequestDtoSchema,
  UpsertLookbookPresetRequestDtoSchema,
  UpsertModelOutfitComboRequestDtoSchema,
  UpsertStudioModelRequestDtoSchema,
  WardrobeSubCategory,
  type ApiResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { z } from 'zod';
import {
  CATALOG_CONFIG_TOKEN,
  SERVICE_NAME,
  type CatalogLookbookConfig,
} from '../config/env';
import { assertCatalogInternalSecret } from '../editorial/editorial-articles.controller';
import {
  ModelStylingService,
  type HydratedLookbookPresetDto,
  type HydratedResolveOutfitSlotsResponseDto,
  type ModelStylingBootstrapResponseDto,
  type ModelStylingRenderContextResponseDto,
  type WardrobeCandidatesResponseDto,
} from './model-styling.service';

function extractOptionalString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function normalizePresetBodyAliases(rawBody: unknown): Record<string, unknown> {
  const obj = asRecord(rawBody);
  if (!obj) {
    return {};
  }
  const copy: Record<string, unknown> = { ...obj };
  if (copy.heroImageUrl === undefined && copy.frontImageUrl !== undefined) {
    copy.heroImageUrl = copy.frontImageUrl;
  }
  if (copy.occasion === undefined && copy.occasionTag !== undefined) {
    copy.occasion = copy.occasionTag;
  }
  if (copy.code === undefined && copy.presetCode !== undefined) {
    copy.code = copy.presetCode;
  }
  return copy;
}

const PartialUpsertStudioModelSchema = UpsertStudioModelRequestDtoSchema.partial();
const PartialUpsertLookbookPresetSchema =
  UpsertLookbookPresetRequestDtoSchema.partial();

const UpdateProductStylingMetaBodySchema = z.object({
  outfitSlot: OutfitSlotSchema.optional(),
  genderAffinity: GenderAffinitySchema.optional(),
  isTryonEnabled: z.boolean().optional(),
  choPhepThuDo: z.boolean().optional(),
  tryonEnabled: z.boolean().optional(),
  fabricCloseupUrl: z.string().nullable().optional(),
  fabricCompositionVi: z.string().max(240).nullable().optional(),
  accessoryCutoutUrl: z.string().nullable().optional(),
  physicalWidthCm: z.coerce.number().finite().nullable().optional(),
});

const PreviewStudioModelAccessoryBodySchema = z.object({
  accessoryProductId: z.string().trim().min(1).nullable().optional(),
  accessoryCutoutUrl: z.string().nullable().optional(),
  physicalWidthCm: z.coerce.number().finite().nullable().optional(),
  physicalHeightCm: z.coerce.number().finite().positive().nullable().optional(),
  aspectRatio: z.coerce.number().finite().positive().nullable().optional(),
  title: z.string().max(200).nullable().optional(),
  garmentCategory: z.string().max(120).nullable().optional(),
  anchorZone: AccessoryAnchorZoneSchema.nullable().optional(),
  foregroundHandMaskUrl: z.string().nullable().optional(),
  anchorOverrides: AccessoryAnchorsDtoSchema.nullable().optional(),
  studioModelCanvasWidthPx: z.coerce.number().positive().optional(),
  studioModelCanvasHeightPx: z.coerce.number().positive().optional(),
});

const UpdateAdminComboBodySchema = z.object({
  hotspots: z.array(OutfitHotspotPinDtoSchema).optional(),
  backImageUrl: z.string().nullable().optional(),
  isVerified: z.boolean().optional(),
});

const PromoteComboToPresetBodySchema = z.object({
  titleVi: z.string().trim().min(2).max(180),
  occasionTag: OutfitOccasionSchema.optional(),
  occasion: OutfitOccasionSchema.optional(),
  slug: z.string().trim().min(2).max(140).nullable().optional(),
  presetCode: z.string().trim().min(2).max(64).nullable().optional(),
  code: z.string().trim().min(2).max(64).nullable().optional(),
  descriptionVi: z.string().trim().max(1000).nullable().optional(),
  outfitGroupId: z.string().trim().max(64).nullable().optional(),
  publishImmediately: z.boolean().optional(),
  sortOrder: z.coerce.number().int().optional(),
  createdBy: z.string().trim().max(128).nullable().optional(),
});

const CheckMediaLockBodySchema = z.object({
  assetId: z.string().trim().nullable().optional(),
  publicUrl: z.string().trim().nullable().optional(),
  objectKey: z.string().trim().nullable().optional(),
});

function normalizeStudioModelBodyAliases(rawBody: unknown): Record<string, unknown> {
  const obj = asRecord(rawBody);
  if (!obj) {
    return {};
  }
  const copy: Record<string, unknown> = { ...obj };
  const nullableStringFields = [
    'baseBackImageUrl',
    'segformerMaskUrl',
    'foregroundHandMaskUrl',
    'defaultCompanionTopId',
    'defaultCompanionBottomId',
  ] as const;
  for (const field of nullableStringFields) {
    if (typeof copy[field] === 'string' && copy[field].trim() === '') {
      copy[field] = null;
    }
  }
  return copy;
}

@Controller()
export class ModelStylingController {
  constructor(
    @Inject(CATALOG_CONFIG_TOKEN)
    private readonly config: CatalogLookbookConfig,
    @Inject(ModelStylingService)
    private readonly modelStyling: ModelStylingService,
  ) {}

  private verifyInternalSecretIfProvided(headers: HeaderBag): void {
    assertCatalogInternalSecret(headers, this.config.infra.internalServiceSecret);
  }

  // ==========================================================================
  // Public Storefront / Studio Endpoints (/v1/model-styling/*)
  // ==========================================================================

  @Get('v1/model-styling/bootstrap')
  async getBootstrap(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ModelStylingBootstrapResponseDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStyling.getBootstrap({
      occasion: extractOptionalString(query.occasion, query.occasionTag),
      gender: extractOptionalString(query.gender, query.modelGender),
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Get('v1/model-styling/models')
  async getModels(
    @Query() _query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      studioModels: Awaited<ReturnType<ModelStylingService['listStudioModels']>>;
    }>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const studioModels = await this.modelStyling.listStudioModels(false);
    return createApiResponse(
      { studioModels },
      {
        correlationId,
        service: this.config.serviceName || SERVICE_NAME,
      },
    );
  }

  @Get('v1/model-styling/presets')
  async getPresets(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<{
      presets: HydratedLookbookPresetDto[];
      items: HydratedLookbookPresetDto[];
      total: number;
    }>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const presets = await this.modelStyling.listPresets({
      occasion: extractOptionalString(query.occasion, query.occasionTag),
      gender: extractOptionalString(query.gender, query.modelGender),
      status: LookbookPresetStatus.PUBLISHED,
    });
    return createApiResponse(
      { presets, items: presets, total: presets.length },
      {
        correlationId,
        service: this.config.serviceName || SERVICE_NAME,
      },
    );
  }

  @Get('v1/model-styling/combos/:comboHash')
  async getComboByHash(
    @Param('comboHash') comboHash: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['lookupComboByHash']>>>
  > {
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStyling.lookupComboByHash(comboHash, true);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('v1/model-styling/resolve-slots')
  @HttpCode(HttpStatus.OK)
  async resolveSlots(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<HydratedResolveOutfitSlotsResponseDto>> {
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = ResolveOutfitSlotsRequestDtoSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu resolve-slots không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.resolveSlots(parsed.data);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Get('v1/model-styling/wardrobe-candidates')
  async getWardrobeCandidates(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<WardrobeCandidatesResponseDto>> {
    const correlationId = getOrCreateCorrelationId(headers);

    const slotRaw = extractOptionalString(query.slot)?.toUpperCase();
    const slot =
      slotRaw &&
      (Object.values(OutfitSlot) as string[]).includes(slotRaw)
        ? (slotRaw as OutfitSlot)
        : undefined;

    const genderAffinityRaw = extractOptionalString(
      query.genderAffinity,
      query.gender,
    )?.toUpperCase();
    let genderAffinity: 'ALL' | GenderAffinity | undefined;
    if (
      genderAffinityRaw === 'ALL' ||
      genderAffinityRaw === GenderAffinity.FEMALE ||
      genderAffinityRaw === GenderAffinity.MALE ||
      genderAffinityRaw === GenderAffinity.UNISEX
    ) {
      genderAffinity = genderAffinityRaw;
    }

    const occasionRaw = extractOptionalString(query.occasion)?.toUpperCase();
    const occasion =
      occasionRaw &&
      (Object.values(OutfitOccasion) as string[]).includes(occasionRaw)
        ? (occasionRaw as OutfitOccasion)
        : undefined;

    const activeModelGenderRaw = extractOptionalString(
      query.activeModelGender,
      query.modelGender,
    )?.toUpperCase();
    const activeModelGender =
      activeModelGenderRaw === ModelGender.FEMALE ||
      activeModelGenderRaw === ModelGender.MALE
        ? (activeModelGenderRaw as ModelGender)
        : undefined;

    const genderSwitchModeRaw = extractOptionalString(
      query.genderSwitchMode,
    )?.toUpperCase();
    const genderSwitchMode =
      genderSwitchModeRaw === GenderSwitchMode.AUTO ||
      genderSwitchModeRaw === GenderSwitchMode.PINNED
        ? (genderSwitchModeRaw as GenderSwitchMode)
        : undefined;

    const subCategoryRaw = extractOptionalString(
      query.subCategory,
      query.subcategory,
    )?.toUpperCase();
    const SUB_CAT_ALIASES: Record<string, WardrobeSubCategory> = {
      SHOES: WardrobeSubCategory.SHOES,
      SHOES_SANDALS: WardrobeSubCategory.SHOES_SANDALS,
      GIAY_BOOTS: WardrobeSubCategory.SHOES_SANDALS,
      GIAY_DEP: WardrobeSubCategory.SHOES_SANDALS,
      FOOTWEAR: WardrobeSubCategory.SHOES_SANDALS,
      PERFUME: WardrobeSubCategory.PERFUME,
      NUOC_HOA: WardrobeSubCategory.PERFUME,
      BACKPACKS_BAGS: WardrobeSubCategory.BACKPACKS_BAGS,
      BALO_TUI: WardrobeSubCategory.BACKPACKS_BAGS,
      WALLETS_BELTS: WardrobeSubCategory.WALLETS_BELTS,
      VI_THAT_LUNG: WardrobeSubCategory.WALLETS_BELTS,
      CAPS_SOCKS_BOXERS: WardrobeSubCategory.CAPS_SOCKS_BOXERS,
      NON_TAT_BOXER: WardrobeSubCategory.CAPS_SOCKS_BOXERS,
      BAGS_ACCESSORIES: WardrobeSubCategory.BAGS_ACCESSORIES,
      BAGS: WardrobeSubCategory.BACKPACKS_BAGS,
      ACCESSORIES: WardrobeSubCategory.BAGS_ACCESSORIES,
    };
    const subCategory = subCategoryRaw ? SUB_CAT_ALIASES[subCategoryRaw] : undefined;

    const data = await this.modelStyling.getWardrobeCandidates({
      slot,
      subCategory,
      brandId: extractOptionalString(query.brandId),
      brandSlug: extractOptionalString(query.brandSlug, query.brand),
      genderAffinity,
      productLineId: extractOptionalString(query.productLineId),
      colorFamily: extractOptionalString(query.colorFamily),
      q: extractOptionalString(query.q, query.search),
      occasion,
      inStockOnly: parseOptionalBoolean(query.inStockOnly),
      minPriceVnd: parseOptionalInt(query.minPriceVnd),
      maxPriceVnd: parseOptionalInt(query.maxPriceVnd),
      page: parseOptionalInt(query.page) ?? 1,
      limit: parseOptionalInt(query.limit ?? query.pageSize) ?? 20,
      activeStudioModelId: extractOptionalString(
        query.activeStudioModelId,
        query.studioModelId,
      ),
      activeModelGender,
      genderSwitchMode,
      headwearProductId: extractOptionalString(query.headwearProductId),
      topProductId: extractOptionalString(query.topProductId),
      bottomProductId: extractOptionalString(query.bottomProductId),
      onePieceProductId: extractOptionalString(query.onePieceProductId),
      outerwearProductId: extractOptionalString(query.outerwearProductId),
      socksProductId: extractOptionalString(query.socksProductId),
      footwearProductId: extractOptionalString(query.footwearProductId),
      accessoryProductId: extractOptionalString(query.accessoryProductId),
      companionProductId: extractOptionalString(query.companionProductId),
    });

    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  // ==========================================================================
  // Internal Admin CRUD (/internal/admin/model-styling/*)
  // ==========================================================================

  @Patch('internal/admin/model-styling/products/:productId/styling-meta')
  async updateProductStylingMeta(
    @Param('productId') productId: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<
      Awaited<ReturnType<ModelStylingService['updateProductStylingMeta']>>
    >
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = UpdateProductStylingMetaBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu cập nhật thuộc tính phối đồ sản phẩm không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.updateProductStylingMeta(
      productId,
      parsed.data,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Get([
    'internal/admin/model-styling/studio-models',
    'internal/admin/model-styling/models',
  ])
  async listAdminModels(
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['listAdminStudioModels']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStyling.listAdminStudioModels();
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post([
    'internal/admin/model-styling/studio-models',
    'internal/admin/model-styling/models',
  ])
  @HttpCode(HttpStatus.CREATED)
  async createAdminModel(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['createAdminStudioModel']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const normalized = normalizeStudioModelBodyAliases(rawBody);
    const parsed = UpsertStudioModelRequestDtoSchema.safeParse(normalized);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu tạo/cập nhật người mẫu studio không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.createAdminStudioModel(parsed.data);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Patch([
    'internal/admin/model-styling/studio-models/:id',
    'internal/admin/model-styling/models/:id',
  ])
  async updateAdminModel(
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['updateAdminStudioModel']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const normalized = normalizeStudioModelBodyAliases(rawBody);
    const parsed = PartialUpsertStudioModelSchema.safeParse(normalized);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu cập nhật người mẫu studio không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.updateAdminStudioModel(id, parsed.data);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post([
    'internal/admin/model-styling/studio-models/:id/preview-accessory',
    'internal/admin/model-styling/models/:id/preview-accessory',
  ])
  @HttpCode(HttpStatus.OK)
  async previewStudioModelAccessory(
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<
      Awaited<ReturnType<ModelStylingService['previewStudioModelAccessory']>>
    >
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = PreviewStudioModelAccessoryBodySchema.safeParse(
      rawBody ?? {},
    );
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu xem trước phụ kiện trên người mẫu không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.previewStudioModelAccessory(
      id,
      parsed.data,
    );
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Get('internal/admin/model-styling/presets')
  async listAdminPresets(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['listAdminPresets']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStyling.listAdminPresets({
      status: extractOptionalString(query.status),
      occasion: extractOptionalString(query.occasion, query.occasionTag),
      gender: extractOptionalString(query.gender, query.modelGender),
      page: parseOptionalInt(query.page) ?? 1,
      limit: parseOptionalInt(query.limit ?? query.pageSize) ?? 50,
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('internal/admin/model-styling/presets')
  @HttpCode(HttpStatus.CREATED)
  async createAdminPreset(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['createAdminPreset']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const normalized = normalizePresetBodyAliases(rawBody);
    if (
      normalized.status === LookbookPresetStatus.PUBLISHED &&
      (typeof normalized.heroImageUrl !== 'string' ||
        normalized.heroImageUrl.trim().length === 0)
    ) {
      throw new UnprocessableEntityException({
        code: 'PRESET_MISSING_FRONT_IMAGE',
        message:
          'Bộ phối mẫu bắt buộc phải có ảnh chính diện (front_image_url) hợp lệ trước khi xuất bản.',
      });
    }
    const parsed = UpsertLookbookPresetRequestDtoSchema.safeParse(normalized);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu tạo bộ phối mẫu không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.createAdminPreset({
      ...parsed.data,
      outfitGroupId: extractOptionalString(normalized.outfitGroupId) ?? null,
      createdBy:
        extractOptionalString(normalized.createdBy) ??
        readSingleHeader(headers, 'x-user-id') ??
        null,
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Patch('internal/admin/model-styling/presets/:id')
  async updateAdminPreset(
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['updateAdminPreset']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const normalized = normalizePresetBodyAliases(rawBody);
    if (
      normalized.status === LookbookPresetStatus.PUBLISHED &&
      normalized.heroImageUrl !== undefined &&
      (typeof normalized.heroImageUrl !== 'string' ||
        normalized.heroImageUrl.trim().length === 0)
    ) {
      throw new UnprocessableEntityException({
        code: 'PRESET_MISSING_FRONT_IMAGE',
        message:
          'Bộ phối mẫu bắt buộc phải có ảnh chính diện (front_image_url) hợp lệ trước khi xuất bản.',
      });
    }
    const parsed = PartialUpsertLookbookPresetSchema.safeParse(normalized);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu cập nhật bộ phối mẫu không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.updateAdminPreset(id, {
      ...parsed.data,
      ...(normalized.outfitGroupId !== undefined
        ? {
            outfitGroupId:
              extractOptionalString(normalized.outfitGroupId) ?? null,
          }
        : {}),
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Delete('internal/admin/model-styling/presets/:id')
  async deleteAdminPreset(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['deleteAdminPreset']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStyling.deleteAdminPreset(id);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('internal/admin/model-styling/presets/:id/publish')
  @HttpCode(HttpStatus.OK)
  async publishAdminPreset(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['publishAdminPreset']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStyling.publishAdminPreset(id);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('internal/admin/model-styling/presets/:id/unpublish')
  @HttpCode(HttpStatus.OK)
  async unpublishAdminPreset(
    @Param('id') id: string,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<
      Awaited<ReturnType<ModelStylingService['unpublishAdminPreset']>>
    >
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStyling.unpublishAdminPreset(id);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Get('internal/admin/model-styling/combos')
  async listAdminCombos(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['listAdminCombos']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.modelStyling.listAdminCombos({
      studioModelId: extractOptionalString(query.studioModelId),
      renderSource: extractOptionalString(query.renderSource),
      isVerified: parseOptionalBoolean(query.isVerified),
      sortBy: extractOptionalString(query.sortBy),
      page: parseOptionalInt(query.page) ?? 1,
      limit: parseOptionalInt(query.limit ?? query.pageSize) ?? 50,
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('internal/admin/model-styling/combos')
  @HttpCode(HttpStatus.CREATED)
  async upsertAdminCombo(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['upsertAdminCombo']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = UpsertModelOutfitComboRequestDtoSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu lưu tổ hợp phối đồ không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.upsertAdminCombo(parsed.data);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Patch('internal/admin/model-styling/combos/:id')
  async updateAdminCombo(
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['updateAdminCombo']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = UpdateAdminComboBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu cập nhật tổ hợp cache không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.updateAdminCombo(id, parsed.data);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('internal/admin/model-styling/combos/:id/promote-to-preset')
  @HttpCode(HttpStatus.CREATED)
  async promoteComboToPreset(
    @Param('id') id: string,
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<
      Awaited<ReturnType<ModelStylingService['promoteComboToPreset']>>
    >
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = PromoteComboToPresetBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu nâng cấp tổ hợp cache thành bộ phối mẫu không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.promoteComboToPreset(id, {
      ...parsed.data,
      createdBy:
        parsed.data.createdBy ?? readSingleHeader(headers, 'x-user-id') ?? null,
    });
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  // ==========================================================================
  // Internal Tier 2/3 Render Context & Write-Through Cache (/internal/model-styling/*)
  // ==========================================================================

  @Get('internal/model-styling/render-context')
  async getRenderContext(
    @Query() query: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ModelStylingRenderContextResponseDto>> {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const studioModelId = extractOptionalString(query.studioModelId);
    if (!studioModelId) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'studioModelId là bắt buộc.',
      });
    }

    const data = await this.modelStyling.getRenderContext({
      studioModelId,
      topProductId: extractOptionalString(query.topProductId),
      bottomProductId: extractOptionalString(query.bottomProductId),
      onePieceProductId: extractOptionalString(query.onePieceProductId),
      outerwearProductId: extractOptionalString(query.outerwearProductId),
      accessoryProductId: extractOptionalString(query.accessoryProductId),
    });

    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('internal/model-styling/combos/upsert-rendered')
  @HttpCode(HttpStatus.CREATED)
  async upsertRenderedCombo(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['upsertRenderedCombo']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const bodyWithDefaults =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? {
            renderSource: ModelComboRenderSource.USER_ONDEMAND_CACHE,
            isVerified: true,
            ...(rawBody as Record<string, unknown>),
          }
        : {};
    const parsed =
      UpsertModelOutfitComboRequestDtoSchema.safeParse(bodyWithDefaults);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu upsert-rendered tổ hợp phối đồ không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }

    const data = await this.modelStyling.upsertRenderedCombo(parsed.data);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }

  @Post('internal/model-styling/check-media-lock')
  @HttpCode(HttpStatus.OK)
  async checkMediaLock(
    @Body() rawBody: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<
    ApiResponse<Awaited<ReturnType<ModelStylingService['checkMediaLock']>>>
  > {
    this.verifyInternalSecretIfProvided(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const parsed = CheckMediaLockBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu kiểm tra khóa tham chiếu media không hợp lệ.',
        details: { issues: parsed.error.issues },
      });
    }
    const data = await this.modelStyling.checkMediaLock(parsed.data);
    return createApiResponse(data, {
      correlationId,
      service: this.config.serviceName || SERVICE_NAME,
    });
  }
}
