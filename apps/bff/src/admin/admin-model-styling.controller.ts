import {
  Body,
  Controller,
  Delete,
  Get,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  asRecord,
  AdminPrebakeMatrixRequestDtoSchema,
  createApiErrorResponse,
  ErrorCode,
  GenderAffinitySchema,
  GpuRenderValidationErrorCode,
  OutfitHotspotPinDtoSchema,
  OutfitOccasionSchema,
  OutfitSlot,
  OutfitSlotSchema,
  Permission,
  RequestModelComboRenderDtoSchema,
  Role,
  UpsertLookbookPresetRequestDtoSchema,
  UpsertModelOutfitComboRequestDtoSchema,
  UpsertStudioModelRequestDtoSchema,
  VtonQueuePriority,
  type AdminPrebakeMatrixRequestDto,
  type JwtAccessPayload,
  type LookbookSuggestedSwapDto,
  type OutfitSlotAssignmentDto,
  type OutfitSlotItemRef,
  type RequestModelComboRenderDto,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import {
  CacheInvalidationService,
  STOREFRONT_MODEL_STYLING_BOOTSTRAP_CACHE_PATTERN,
} from '../common/cache-invalidation.service';
import { HttpProxyService } from '../common/http-proxy.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { AuditLoggerService } from '../security/audit-logger.service';
import { CurrentUser, RequirePermissions } from '../security/auth-types';
import { AdminPortalGuard, JwtAuthGuard } from '../security/guards';
import { ModelStylingInventoryService } from '../storefront/model-styling-inventory.service';

const ALLOWED_MODEL_STYLING_ADMIN_ROLES: ReadonlySet<Role> = new Set([
  Role.SUPER_ADMIN,
  Role.CATALOG_AI_OPERATOR,
]);

const STUDIO_ASSET_PURPOSES: ReadonlySet<string> = new Set([
  'studio_model_front',
  'studio_model_back',
  'lookbook_preset_front',
  'lookbook_preset_back',
  'fabric_closeup',
  'accessory_cutout',
  'foreground_hand_mask',
]);

const UpdateStudioModelRequestDtoSchema =
  UpsertStudioModelRequestDtoSchema.partial();
const UpdateLookbookPresetRequestDtoSchema =
  UpsertLookbookPresetRequestDtoSchema.partial();

type ParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; message: string; details?: Record<string, unknown> };


function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  const inner = asRecord(rec.data);
  return inner ?? rec;
}

function extractTargetId(
  afterObj: Record<string, unknown> | null,
  fallbackId?: string,
): string | null {
  if (fallbackId && fallbackId.trim().length > 0) {
    return fallbackId.trim();
  }
  if (!afterObj) return null;
  for (const candidate of [
    afterObj.assetId,
    afterObj.jobId,
    afterObj.batchId,
    asRecord(afterObj.batch)?.batchId,
    asRecord(afterObj.batch)?.id,
    afterObj.id,
    asRecord(afterObj.product)?.id,
    asRecord(afterObj.product)?.productId,
    asRecord(afterObj.studioModel)?.id,
    asRecord(afterObj.model)?.id,
    asRecord(afterObj.preset)?.id,
    asRecord(afterObj.combo)?.id,
    asRecord(afterObj.comboRecord)?.id,
    asRecord(afterObj.combo)?.comboHash,
    afterObj.comboHash,
  ]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function resolvePrimaryActorRole(roles: readonly Role[]): Role | string {
  if (roles.includes(Role.SUPER_ADMIN)) {
    return Role.SUPER_ADMIN;
  }
  if (roles.includes(Role.CATALOG_AI_OPERATOR)) {
    return Role.CATALOG_AI_OPERATOR;
  }
  return roles[0] ?? '';
}

function normalizePresetBodyAliases(rawBody: unknown): Record<string, unknown> {
  const rec = asRecord(rawBody);
  if (!rec) return {};
  const copy: Record<string, unknown> = { ...rec };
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

function parseOptionalNullableString(
  raw: unknown,
  fieldName: string,
  maxLen: number,
): ParseResult<string | null | undefined> {
  if (raw === undefined) return { ok: true, data: undefined };
  if (raw === null) return { ok: true, data: null };
  if (typeof raw !== 'string') {
    return {
      ok: false,
      message: `Trường "${fieldName}" phải là chuỗi văn bản hợp lệ hoặc null.`,
    };
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) {
    return {
      ok: false,
      message: `Trường "${fieldName}" vượt quá giới hạn ${maxLen} ký tự.`,
    };
  }
  return { ok: true, data: trimmed.length > 0 ? trimmed : null };
}

function parseUpdateProductStylingMetaBody(
  body: unknown,
): ParseResult<Record<string, unknown>> {
  const rec = asRecord(body);
  if (!rec) {
    return {
      ok: false,
      message: 'Dữ liệu cập nhật thông số phối đồ sản phẩm không hợp lệ.',
    };
  }

  const out: Record<string, unknown> = {};

  if (rec.outfitSlot !== undefined) {
    const parsedSlot = OutfitSlotSchema.safeParse(rec.outfitSlot);
    if (!parsedSlot.success) {
      return {
        ok: false,
        message: 'Khe trang phục (outfitSlot) không hợp lệ.',
      };
    }
    out.outfitSlot = parsedSlot.data;
  }

  if (rec.genderAffinity !== undefined) {
    const parsedGender = GenderAffinitySchema.safeParse(rec.genderAffinity);
    if (!parsedGender.success) {
      return {
        ok: false,
        message: 'Giới tính trang phục (genderAffinity) không hợp lệ.',
      };
    }
    out.genderAffinity = parsedGender.data;
  }

  for (const boolField of [
    'isTryonEnabled',
    'choPhepThuDo',
    'tryonEnabled',
  ] as const) {
    if (rec[boolField] !== undefined) {
      if (typeof rec[boolField] !== 'boolean') {
        return {
          ok: false,
          message: `Trường "${boolField}" phải là kiểu boolean.`,
        };
      }
      out[boolField] = rec[boolField];
    }
  }

  for (const [strField, maxLen] of [
    ['fabricCloseupUrl', 2000],
    ['fabricCompositionVi', 1000],
    ['accessoryCutoutUrl', 2000],
  ] as const) {
    const parsedStr = parseOptionalNullableString(rec[strField], strField, maxLen);
    if (!parsedStr.ok) return parsedStr;
    if (parsedStr.data !== undefined) {
      out[strField] = parsedStr.data;
    }
  }

  if (rec.physicalWidthCm !== undefined) {
    if (rec.physicalWidthCm === null || rec.physicalWidthCm === '') {
      out.physicalWidthCm = null;
    } else {
      const num = Number(rec.physicalWidthCm);
      if (!Number.isFinite(num)) {
        return {
          ok: false,
          message: 'Kích thước vật lý (physicalWidthCm) phải là số hợp lệ.',
        };
      }
      out.physicalWidthCm = num;
    }
  }

  if (Object.keys(out).length === 0) {
    return {
      ok: false,
      message: 'Cần cung cấp ít nhất một trường metadata phối đồ cần cập nhật.',
    };
  }

  return { ok: true, data: out };
}

interface ParsedPreviewAccessoryBody {
  catalogBody: Record<string, unknown>;
  renderCompositeImage: boolean;
  baseComboImageUrl: string | null;
  baseComboImageBase64: string | null;
  accessoryCutoutUrl: string | null;
  accessoryCutoutBase64: string | null;
  foregroundHandMaskUrl: string | null;
  foregroundHandMaskBase64: string | null;
  format?: 'webp' | 'png';
}

function parsePreviewAccessoryBody(
  body: unknown,
): ParseResult<ParsedPreviewAccessoryBody> {
  const rec = body === undefined || body === null ? {} : asRecord(body);
  if (!rec) {
    return {
      ok: false,
      message: 'Dữ liệu xem trước phụ kiện (preview-accessory) không hợp lệ.',
    };
  }

  const catalogBody: Record<string, unknown> = {};

  const accessoryProductId = toNonEmptyString(rec.accessoryProductId);
  if (accessoryProductId) {
    catalogBody.accessoryProductId = accessoryProductId;
  }

  const accessoryCutoutUrl = toNonEmptyString(rec.accessoryCutoutUrl);
  if (rec.accessoryCutoutUrl !== undefined) {
    catalogBody.accessoryCutoutUrl = accessoryCutoutUrl;
  }

  if (rec.physicalWidthCm !== undefined && rec.physicalWidthCm !== null && rec.physicalWidthCm !== '') {
    const num = Number(rec.physicalWidthCm);
    if (!Number.isFinite(num) || num <= 0 || num > 200) {
      return {
        ok: false,
        message: 'physicalWidthCm phải nằm trong khoảng (0, 200] cm.',
      };
    }
    catalogBody.physicalWidthCm = num;
  }

  const title = toNonEmptyString(rec.title);
  if (title) {
    catalogBody.title = title;
  }

  const garmentCategory = toNonEmptyString(rec.garmentCategory);
  if (garmentCategory) {
    catalogBody.garmentCategory = garmentCategory;
  }

  if (rec.anchorOverrides !== undefined) {
    if (rec.anchorOverrides !== null && !asRecord(rec.anchorOverrides)) {
      return {
        ok: false,
        message: 'anchorOverrides phải là đối tượng JSON hợp lệ.',
      };
    }
    catalogBody.anchorOverrides = rec.anchorOverrides;
  }

  const renderCompositeImage = rec.renderCompositeImage === true;
  let format: 'webp' | 'png' | undefined;
  if (rec.format !== undefined) {
    if (rec.format !== 'webp' && rec.format !== 'png') {
      return {
        ok: false,
        message: 'Định dạng ảnh ghép (format) chỉ hỗ trợ "webp" hoặc "png".',
      };
    }
    format = rec.format;
  }

  return {
    ok: true,
    data: {
      catalogBody,
      renderCompositeImage,
      baseComboImageUrl: toNonEmptyString(rec.baseComboImageUrl),
      baseComboImageBase64: toNonEmptyString(rec.baseComboImageBase64),
      accessoryCutoutUrl,
      accessoryCutoutBase64: toNonEmptyString(rec.accessoryCutoutBase64),
      foregroundHandMaskUrl: toNonEmptyString(rec.foregroundHandMaskUrl),
      foregroundHandMaskBase64: toNonEmptyString(rec.foregroundHandMaskBase64),
      format,
    },
  };
}

function parseUpdateComboBody(
  body: unknown,
): ParseResult<Record<string, unknown>> {
  const rec = asRecord(body);
  if (!rec) {
    return {
      ok: false,
      message: 'Thông tin cập nhật tổ hợp model outfit combo không hợp lệ.',
    };
  }

  const out: Record<string, unknown> = {};

  if (rec.hotspots !== undefined) {
    if (!Array.isArray(rec.hotspots)) {
      return {
        ok: false,
        message: 'Danh sách hotspots phải là một mảng hợp lệ.',
      };
    }
    const validatedHotspots = [];
    for (const rawPin of rec.hotspots) {
      const parsedPin = OutfitHotspotPinDtoSchema.safeParse(rawPin);
      if (!parsedPin.success) {
        return {
          ok: false,
          message: 'Thông tin ghim hotspot không hợp lệ.',
          details: parsedPin.error.flatten(),
        };
      }
      validatedHotspots.push(parsedPin.data);
    }
    out.hotspots = validatedHotspots;
  }

  if (rec.backImageUrl !== undefined) {
    const parsedBack = parseOptionalNullableString(
      rec.backImageUrl,
      'backImageUrl',
      2000,
    );
    if (!parsedBack.ok) return parsedBack;
    out.backImageUrl = parsedBack.data;
  }

  if (rec.frontImageUrl !== undefined) {
    const front = toNonEmptyString(rec.frontImageUrl);
    if (!front) {
      return {
        ok: false,
        message: 'frontImageUrl không được để trống.',
      };
    }
    out.frontImageUrl = front;
  }

  if (rec.isVerified !== undefined) {
    if (typeof rec.isVerified !== 'boolean') {
      return {
        ok: false,
        message: 'isVerified phải là kiểu boolean.',
      };
    }
    out.isVerified = rec.isVerified;
  }

  if (Object.keys(out).length === 0) {
    return {
      ok: false,
      message: 'Cần cung cấp ít nhất một trường cập nhật cho tổ hợp combo.',
    };
  }

  return { ok: true, data: out };
}

function parsePromoteComboToPresetBody(
  body: unknown,
  actorUserId: string,
): ParseResult<Record<string, unknown>> {
  const rec = asRecord(body);
  if (!rec) {
    return {
      ok: false,
      message: 'Thông tin nâng cấp tổ hợp thành Lookbook Preset không hợp lệ.',
    };
  }

  const titleVi = toNonEmptyString(rec.titleVi);
  if (!titleVi || titleVi.length < 2 || titleVi.length > 180) {
    return {
      ok: false,
      message: 'Tiêu đề bộ phối mẫu (titleVi) phải từ 2 đến 180 ký tự.',
    };
  }

  const rawOccasion = rec.occasionTag ?? rec.occasion;
  const parsedOccasion = OutfitOccasionSchema.safeParse(rawOccasion);
  if (!parsedOccasion.success) {
    return {
      ok: false,
      message: 'Dịp phối đồ (occasionTag / occasion) không hợp lệ.',
    };
  }

  const out: Record<string, unknown> = {
    titleVi,
    occasionTag: parsedOccasion.data,
    occasion: parsedOccasion.data,
    createdBy: actorUserId,
  };

  for (const [strField, maxLen] of [
    ['slug', 140],
    ['subtitleVi', 240],
    ['descriptionVi', 1000],
    ['stylistNoteVi', 1000],
    ['outfitGroupId', 120],
    ['badgeVi', 80],
  ] as const) {
    const parsedStr = parseOptionalNullableString(rec[strField], strField, maxLen);
    if (!parsedStr.ok) return parsedStr;
    if (parsedStr.data !== undefined) {
      out[strField] = parsedStr.data;
    }
  }

  if (rec.publishImmediately !== undefined) {
    if (typeof rec.publishImmediately !== 'boolean') {
      return {
        ok: false,
        message: 'publishImmediately phải là kiểu boolean.',
      };
    }
    out.publishImmediately = rec.publishImmediately;
  }

  if (rec.isFeatured !== undefined) {
    if (typeof rec.isFeatured !== 'boolean') {
      return {
        ok: false,
        message: 'isFeatured phải là kiểu boolean.',
      };
    }
    out.isFeatured = rec.isFeatured;
  }

  if (rec.sortOrder !== undefined) {
    const num = Number(rec.sortOrder);
    if (!Number.isInteger(num)) {
      return {
        ok: false,
        message: 'sortOrder phải là số nguyên.',
      };
    }
    out.sortOrder = num;
  }

  return { ok: true, data: out };
}

function parseUploadStudioAssetBody(
  body: unknown,
): ParseResult<{ assetPurpose: string; fileName?: string; imageBase64: string }> {
  const rec = asRecord(body);
  if (!rec) {
    return {
      ok: false,
      message: 'Dữ liệu tải ảnh studio (assets/upload) không hợp lệ.',
    };
  }

  const assetPurpose = toNonEmptyString(rec.assetPurpose);
  if (!assetPurpose || !STUDIO_ASSET_PURPOSES.has(assetPurpose)) {
    return {
      ok: false,
      message:
        'Mục đích tài nguyên ảnh (assetPurpose) không hợp lệ. Chỉ chấp nhận studio_model_front, studio_model_back, lookbook_preset_front, lookbook_preset_back, fabric_closeup, accessory_cutout hoặc foreground_hand_mask.',
    };
  }

  const imageBase64 =
    toNonEmptyString(rec.imageBase64) ?? toNonEmptyString(rec.fileBase64);
  if (!imageBase64) {
    return {
      ok: false,
      message: 'Thiếu dữ liệu ảnh dạng base64 (imageBase64).',
    };
  }

  const fileName = toNonEmptyString(rec.fileName) ?? undefined;
  if (fileName && fileName.length > 255) {
    return {
      ok: false,
      message: 'Tên tệp (fileName) vượt quá 255 ký tự.',
    };
  }

  return {
    ok: true,
    data: {
      assetPurpose,
      ...(fileName ? { fileName } : {}),
      imageBase64,
    },
  };
}

function normalizeRenderSlots(
  dto: RequestModelComboRenderDto,
): OutfitSlotAssignmentDto {
  const slotItemsBySlot = new Map<OutfitSlot, OutfitSlotItemRef>();
  for (const item of dto.slots?.items ?? []) {
    slotItemsBySlot.set(item.slot, item);
  }

  const pickSlotProductId = (
    explicitTopLevel: string | null | undefined,
    fromSlots: string | null | undefined,
    slot: OutfitSlot,
  ): string | null => {
    if (explicitTopLevel !== undefined) {
      return toNonEmptyString(explicitTopLevel);
    }
    if (fromSlots !== undefined) {
      return toNonEmptyString(fromSlots);
    }
    return toNonEmptyString(slotItemsBySlot.get(slot)?.productId);
  };

  return {
    ...(dto.slots ?? {}),
    topProductId: pickSlotProductId(
      dto.topProductId,
      dto.slots?.topProductId,
      OutfitSlot.TOP,
    ),
    bottomProductId: pickSlotProductId(
      dto.bottomProductId,
      dto.slots?.bottomProductId,
      OutfitSlot.BOTTOM,
    ),
    onePieceProductId: pickSlotProductId(
      dto.onePieceProductId,
      dto.slots?.onePieceProductId,
      OutfitSlot.ONE_PIECE,
    ),
    outerwearProductId: pickSlotProductId(
      dto.outerwearProductId,
      dto.slots?.outerwearProductId,
      OutfitSlot.OUTERWEAR,
    ),
    accessoryProductId: pickSlotProductId(
      dto.accessoryProductId,
      dto.slots?.accessoryProductId,
      OutfitSlot.ACCESSORY,
    ),
  };
}

function buildSuggestedSwapsFromPrebake(
  data: AdminPrebakeMatrixRequestDto,
): LookbookSuggestedSwapDto[] {
  const swaps: LookbookSuggestedSwapDto[] = [];
  const seen = new Set<string>();

  const pushGroup = (slot: OutfitSlot, ids?: readonly string[]): void => {
    if (!Array.isArray(ids)) return;
    for (const rawId of ids) {
      const productId = toNonEmptyString(rawId);
      if (!productId) continue;
      const key = `${slot}:${productId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      swaps.push({
        slot,
        productId,
        reasonVi: 'Đã Pre-bake sẵn trên mẫu Studio',
      });
    }
  };

  pushGroup(OutfitSlot.TOP, data.candidateTopIds);
  pushGroup(OutfitSlot.BOTTOM, data.candidateBottomIds);
  pushGroup(OutfitSlot.ONE_PIECE, data.candidateOnePieceIds);
  pushGroup(OutfitSlot.OUTERWEAR, data.candidateOuterwearIds);

  return swaps;
}

function attachFieldToEnvelopeData(
  payload: unknown,
  fieldKey: string,
  fieldValue: unknown,
): unknown {
  const root = asRecord(payload);
  if (!root) return payload;
  const dataObj = asRecord(root.data);
  if (dataObj) {
    return {
      ...root,
      data: {
        ...dataObj,
        [fieldKey]: fieldValue,
      },
    };
  }
  return {
    ...root,
    [fieldKey]: fieldValue,
  };
}

/**
 * Admin RBAC endpoints for Model Styling Studio (Product Styling Meta, Studio Models,
 * Lookbook Presets + Publish Gate, Pre-Baked Model Outfit Combos, Admin CatVTON
 * Render Preview, Pre-bake Matrix Batches, and Studio Asset Uploads).
 * - Strictly restricted to `CATALOG_AI_OPERATOR` and `SUPER_ADMIN` only
 *   (`ORDER_STAFF`, `WAREHOUSE_MANAGER`, `CUSTOMER`, `SUPPLIER` receive 403 Forbidden).
 * - Records `AuditLoggerService` entries for every write (`POST`, `PATCH`, `DELETE`).
 * - Applies Layer-5 `redactRestrictedFields()` + `redactBffLayer5Fields()` for
 *   `CATALOG_AI_OPERATOR` so 0 cost/WAC/COGS/margin fields ever leak.
 */
@Controller(['api/v1/admin/model-styling', 'bff/v1/admin/model-styling'])
@UseGuards(JwtAuthGuard, AdminPortalGuard)
@RequirePermissions(Permission.CATALOG_PRODUCT_WRITE)
export class AdminModelStylingController {
  private readonly modelStylingInventory: ModelStylingInventoryService;

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(CacheInvalidationService)
    private readonly cacheInvalidation: CacheInvalidationService,
    @Inject(AuditLoggerService) private readonly audit: AuditLoggerService,
    @Optional()
    @Inject(ModelStylingInventoryService)
    modelStylingInventory?: ModelStylingInventoryService,
  ) {
    this.modelStylingInventory =
      modelStylingInventory ?? new ModelStylingInventoryService(config, proxy);
  }

  private ensureAllowedAdminRole(
    user: JwtAccessPayload,
    res: Response,
    correlationId: string,
  ): boolean {
    const allowed = user.roles.some((role) =>
      ALLOWED_MODEL_STYLING_ADMIN_ROLES.has(role),
    );
    if (!allowed) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN hoặc CATALOG_AI_OPERATOR được phép quản trị Model Styling Studio.',
          { roles: user.roles },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return false;
    }
    return true;
  }

  private buildActorHeaders(
    user: JwtAccessPayload,
    correlationId: string,
  ): Record<string, string> {
    const primaryRole = resolvePrimaryActorRole(user.roles);
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-user-role': primaryRole,
      'x-mfa-verified': user.mfaVerified === true ? 'true' : 'false',
      'x-correlation-id': correlationId,
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  private redactForAdminRole<T>(payload: T, roles: readonly Role[]): T {
    const harnessRedacted = redactRestrictedFields(payload, roles);
    const layer5Redacted = redactBffLayer5Fields(harnessRedacted, roles);
    return roles.includes(Role.SUPER_ADMIN)
      ? layer5Redacted
      : stripStorefrontSensitiveFields(layer5Redacted);
  }

  private getAiTryonBaseUrl(): string {
    return this.config.aiTryonServiceUrl || this.config.upstreams.aiTryOnUrl;
  }

  private async invalidateModelStylingCache(
    correlationId: string,
    productSlugs: readonly string[] = [],
  ): Promise<void> {
    const cleanSlugs = Array.from(
      new Set(
        productSlugs
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
      ),
    );
    await this.cacheInvalidation.invalidateAndRevalidate(
      [
        'storefront',
        'model-styling',
        'lookbook',
        'products',
        'bootstrap',
        ...cleanSlugs.map((s) => `product:${s}`),
      ],
      [
        '/',
        '/phoi-do',
        '/bo-suu-tap',
        ...cleanSlugs.map((s) => `/san-pham/${s}`),
      ],
      correlationId,
      [
        'storefront:model-styling*',
        STOREFRONT_MODEL_STYLING_BOOTSTRAP_CACHE_PATTERN,
      ],
    );
  }

  // ============================================================================
  // 0. Product Styling Meta (PATCH products/:productId/styling-meta)
  // ============================================================================

  @Patch('products/:productId/styling-meta')
  async updateProductStylingMeta(
    @Param('productId') productId: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const trimmedProductId = (productId ?? '').trim();
    if (!trimmedProductId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã sản phẩm (productId).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsed = parseUpdateProductStylingMetaBody(body);
    if (!parsed.ok) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.message,
          parsed.details,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/products/${encodeURIComponent(trimmedProductId)}/styling-meta`,
      req,
      body: parsed.data,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj, trimmedProductId);
      const actorRole = resolvePrimaryActorRole(user.roles);
      let resolvedSlug =
        (typeof afterObj?.productSlug === 'string' && afterObj.productSlug.trim()) ||
        (typeof afterObj?.slug === 'string' && afterObj.slug.trim()) ||
        null;

      if (!resolvedSlug) {
        const prodRes = await Promise.resolve(
          this.proxy.request({
            method: 'GET',
            url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/admin/products/${encodeURIComponent(trimmedProductId)}`,
            correlationId,
            timeoutMs: 3_000,
            disableRetry: true,
            extraHeaders: this.buildActorHeaders(user, correlationId),
          }),
        ).catch(() => null);
        if (prodRes?.ok) {
          const prodObj = extractDataObject(prodRes.body);
          resolvedSlug =
            (typeof prodObj?.slug === 'string' && prodObj.slug.trim()) ||
            (typeof prodObj?.productSlug === 'string' && prodObj.productSlug.trim()) ||
            null;
        }
      }

      await Promise.all([
        this.invalidateModelStylingCache(
          correlationId,
          resolvedSlug ? [resolvedSlug] : [],
        ),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_PRODUCT_META_UPDATE',
          resourceType: 'product_styling_meta',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
            productId: trimmedProductId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  // ============================================================================
  // 1. Studio Models CRUD (/models & /studio-models) + Accessory Preview
  // ============================================================================

  private async handleListStudioModels(
    upstreamSegment: 'models' | 'studio-models',
    query: Record<string, unknown>,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/${upstreamSegment}${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  private async handleCreateStudioModel(
    upstreamSegment: 'models' | 'studio-models',
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const parsed = UpsertStudioModelRequestDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin người mẫu studio không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/${upstreamSegment}`,
      req,
      body: parsed.data,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj, parsed.data.id);
      const actorRole = resolvePrimaryActorRole(user.roles);

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_MODEL_UPSERT',
          resourceType: 'studio_model',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  private async handleUpdateStudioModel(
    upstreamSegment: 'models' | 'studio-models',
    id: string,
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const parsed = UpdateStudioModelRequestDtoSchema.safeParse(body);
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin cập nhật người mẫu studio không hợp lệ.',
          parsed.success ? undefined : parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/${upstreamSegment}/${encodeURIComponent(id)}`,
      req,
      body: parsed.data,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj, id);
      const actorRole = resolvePrimaryActorRole(user.roles);

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_MODEL_UPSERT',
          resourceType: 'studio_model',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  @Get('models')
  async listModels(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleListStudioModels('models', query, req, res, user);
  }

  @Get('studio-models')
  async listStudioModels(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleListStudioModels('studio-models', query, req, res, user);
  }

  @Post('models')
  async createModel(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleCreateStudioModel('models', body, req, res, user);
  }

  @Post('studio-models')
  async createStudioModel(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleCreateStudioModel('studio-models', body, req, res, user);
  }

  @Patch('models/:id')
  async updateModel(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleUpdateStudioModel('models', id, body, req, res, user);
  }

  @Patch('studio-models/:id')
  async updateStudioModel(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handleUpdateStudioModel('studio-models', id, body, req, res, user);
  }

  @Post('studio-models/:id/preview-accessory')
  async previewStudioModelAccessory(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handlePreviewStudioModelAccessory(id, body, req, res, user);
  }

  @Post('models/:id/preview-accessory')
  async previewModelAccessoryAlias(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    await this.handlePreviewStudioModelAccessory(id, body, req, res, user);
  }

  private async handlePreviewStudioModelAccessory(
    id: string,
    body: unknown,
    req: Request,
    res: Response,
    user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const trimmedId = (id ?? '').trim();
    if (!trimmedId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã người mẫu studio (id).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsed = parsePreviewAccessoryBody(body);
    if (!parsed.ok) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.message,
          parsed.details,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const actorHeaders = this.buildActorHeaders(user, correlationId);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/studio-models/${encodeURIComponent(trimmedId)}/preview-accessory`,
      req,
      body: parsed.data.catalogBody,
      correlationId,
      extraHeaders: actorHeaders,
    });

    let finalBody: unknown = upstream.body;

    if (upstream.ok && parsed.data.renderCompositeImage) {
      const dataObj = extractDataObject(upstream.body);
      const studioModel = asRecord(dataObj?.studioModel);
      const accessoryOverlay = asRecord(dataObj?.accessoryOverlay);

      const baseComboImageBase64 = parsed.data.baseComboImageBase64;
      const baseComboImageUrl =
        parsed.data.baseComboImageUrl ??
        toNonEmptyString(studioModel?.baseFrontImageUrl);
      const accessoryCutoutBase64 = parsed.data.accessoryCutoutBase64;
      const accessoryCutoutUrl =
        parsed.data.accessoryCutoutUrl ??
        toNonEmptyString(accessoryOverlay?.accessoryCutoutUrl);
      const foregroundHandMaskBase64 = parsed.data.foregroundHandMaskBase64;
      const foregroundHandMaskUrl =
        parsed.data.foregroundHandMaskUrl ??
        toNonEmptyString(accessoryOverlay?.foregroundHandMaskUrl) ??
        toNonEmptyString(studioModel?.foregroundHandMaskUrl);

      if (
        accessoryOverlay &&
        (baseComboImageBase64 || baseComboImageUrl) &&
        (accessoryCutoutBase64 || accessoryCutoutUrl)
      ) {
        const compositeRes = await this.proxy
          .request({
            method: 'POST',
            url: `${this.config.upstreams.mediaPipelineUrl}/internal/media/composite-model-accessory`,
            body: {
              ...(baseComboImageBase64 ? { baseComboImageBase64 } : {}),
              ...(baseComboImageUrl ? { baseComboImageUrl } : {}),
              ...(accessoryCutoutBase64 ? { accessoryCutoutBase64 } : {}),
              ...(accessoryCutoutUrl ? { accessoryCutoutUrl } : {}),
              ...(foregroundHandMaskBase64 ? { foregroundHandMaskBase64 } : {}),
              ...(foregroundHandMaskUrl ? { foregroundHandMaskUrl } : {}),
              overlay: accessoryOverlay,
              ...(parsed.data.format ? { format: parsed.data.format } : {}),
            },
            correlationId,
            timeoutMs: 8_000,
            disableRetry: true,
            extraHeaders: actorHeaders,
          })
          .catch(() => null);

        const compositePreview = compositeRes?.ok
          ? extractDataObject(compositeRes.body)
          : null;
        finalBody = attachFieldToEnvelopeData(
          upstream.body,
          'compositePreview',
          compositePreview,
        );
      }
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, () =>
      this.redactForAdminRole(finalBody, user.roles),
    );
  }

  // ============================================================================
  // 2. Lookbook Presets CRUD + Publish / Unpublish Gate
  // ============================================================================

  @Get('presets')
  async listPresets(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/presets${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    const enrichedBody = upstream.ok
      ? await this.modelStylingInventory.enrichAdminPresetsPayload(
          upstream.body,
          correlationId,
        )
      : upstream.body;

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, () =>
      this.redactForAdminRole(enrichedBody, user.roles),
    );
  }

  @Post('presets')
  async createPreset(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const normalized = normalizePresetBodyAliases(body);
    const parsed = UpsertLookbookPresetRequestDtoSchema.safeParse(normalized);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin bộ mẫu lookbook preset không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const forwardBody: Record<string, unknown> = {
      ...parsed.data,
      ...(normalized.outfitGroupId !== undefined
        ? { outfitGroupId: normalized.outfitGroupId }
        : {}),
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/presets`,
      req,
      body: forwardBody,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj, parsed.data.id);
      const actorRole = resolvePrimaryActorRole(user.roles);

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_PRESET_CREATE',
          resourceType: 'lookbook_preset',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  @Patch('presets/:id')
  async updatePreset(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const normalized = normalizePresetBodyAliases(body);
    const parsed = UpdateLookbookPresetRequestDtoSchema.safeParse(normalized);
    if (
      !parsed.success ||
      (Object.keys(parsed.data).length === 0 &&
        normalized.outfitGroupId === undefined)
    ) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin cập nhật bộ mẫu lookbook preset không hợp lệ.',
          parsed.success ? undefined : parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const forwardBody: Record<string, unknown> = {
      ...parsed.data,
      ...(normalized.outfitGroupId !== undefined
        ? { outfitGroupId: normalized.outfitGroupId }
        : {}),
    };

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/presets/${encodeURIComponent(id)}`,
      req,
      body: forwardBody,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj, id);
      const actorRole = resolvePrimaryActorRole(user.roles);

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_PRESET_UPDATE',
          resourceType: 'lookbook_preset',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  @Delete('presets/:id')
  async deletePreset(
    @Param('id') id: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const trimmedId = (id ?? '').trim();
    if (!trimmedId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã bộ mẫu lookbook preset (id).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/presets/${encodeURIComponent(trimmedId)}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj) ?? trimmedId;
      const actorRole = resolvePrimaryActorRole(user.roles);

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_PRESET_DELETE',
          resourceType: 'lookbook_preset',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  @Post('presets/:id/publish')
  async publishPreset(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const trimmedId = (id ?? '').trim();
    if (!trimmedId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã bộ mẫu lookbook preset (id).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/presets/${encodeURIComponent(trimmedId)}/publish`,
      req,
      body: {
        ...(asRecord(body) ?? {}),
        publishedBy: user.sub,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    let finalBody: unknown = upstream.body;

    if (upstream.ok) {
      finalBody =
        await this.modelStylingInventory.enrichAdminPublishPresetPayload(
          upstream.body,
          correlationId,
        );
      const afterObj = this.redactForAdminRole(
        extractDataObject(finalBody),
        user.roles,
      );
      const targetId = extractTargetId(afterObj, trimmedId);
      const actorRole = resolvePrimaryActorRole(user.roles);
      const warningCount = Array.isArray(afterObj?.lowOrZeroStockWarnings)
        ? afterObj.lowOrZeroStockWarnings.length
        : 0;

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_PRESET_PUBLISH',
          resourceType: 'lookbook_preset',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
            lowOrZeroStockWarningCount: warningCount,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, () =>
      this.redactForAdminRole(finalBody, user.roles),
    );
  }

  @Post('presets/:id/unpublish')
  async unpublishPreset(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const trimmedId = (id ?? '').trim();
    if (!trimmedId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã bộ mẫu lookbook preset (id).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/presets/${encodeURIComponent(trimmedId)}/unpublish`,
      req,
      body: {
        ...(asRecord(body) ?? {}),
        unpublishedBy: user.sub,
      },
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj) ?? trimmedId;
      const actorRole = resolvePrimaryActorRole(user.roles);

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_PRESET_UNPUBLISH',
          resourceType: 'lookbook_preset',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  // ============================================================================
  // 3. Pre-Baked Model Outfit Combos + 1-Click Promote to Preset
  // ============================================================================

  @Get('combos')
  async listCombos(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/combos${qs ? `?${qs}` : ''}`,
      req,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  @Post('combos')
  async upsertCombo(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const parsed = UpsertModelOutfitComboRequestDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin tổ hợp model outfit combo không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/combos`,
      req,
      body: parsed.data,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(
        afterObj,
        parsed.data.id ?? parsed.data.comboHash,
      );
      const actorRole = resolvePrimaryActorRole(user.roles);

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_COMBO_UPSERT',
          resourceType: 'model_outfit_combo',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  @Patch('combos/:id')
  async updateCombo(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const trimmedId = (id ?? '').trim();
    if (!trimmedId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã tổ hợp combo (id).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsed = parseUpdateComboBody(body);
    if (!parsed.ok) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.message,
          parsed.details,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/combos/${encodeURIComponent(trimmedId)}`,
      req,
      body: parsed.data,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj) ?? trimmedId;
      const actorRole = resolvePrimaryActorRole(user.roles);

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_COMBO_UPDATE',
          resourceType: 'model_outfit_combo',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  @Post('combos/:id/promote-to-preset')
  async promoteComboToPreset(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const trimmedId = (id ?? '').trim();
    if (!trimmedId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã tổ hợp combo (id).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const parsed = parsePromoteComboToPresetBody(body, user.sub);
    if (!parsed.ok) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.message,
          parsed.details,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/combos/${encodeURIComponent(trimmedId)}/promote-to-preset`,
      req,
      body: parsed.data,
      correlationId,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj) ?? trimmedId;
      const actorRole = resolvePrimaryActorRole(user.roles);

      await Promise.all([
        this.invalidateModelStylingCache(correlationId),
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_COMBO_PROMOTE_PRESET',
          resourceType: 'lookbook_preset',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
            sourceComboId: trimmedId,
          },
        }),
      ]);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  // ============================================================================
  // 4. Admin Single-Combo CatVTON Render Preview (P3_ADMIN_PREBAKE_BATCH)
  // ============================================================================

  @Post('render-preview')
  async renderPreview(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const parsed = RequestModelComboRenderDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin yêu cầu kết xuất xem trước CatVTON (render-preview) không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const normalizedSlots = normalizeRenderSlots(parsed.data);
    const hasMainGarment = Boolean(
      normalizedSlots.topProductId ||
        normalizedSlots.bottomProductId ||
        normalizedSlots.onePieceProductId ||
        normalizedSlots.outerwearProductId,
    );

    if (!hasMainGarment) {
      const hasOnlyAccessory = Boolean(normalizedSlots.accessoryProductId);
      const code = hasOnlyAccessory
        ? GpuRenderValidationErrorCode.ACCESSORY_NOT_ALLOWED_ON_GPU
        : GpuRenderValidationErrorCode.EMPTY_MAIN_GARMENTS;
      const message = hasOnlyAccessory
        ? 'Phụ kiện (ACCESSORY) không được phép đẩy sang GPU VTON; hãy kết xuất qua tầng Composite 2D.'
        : 'Cần ít nhất một trang phục chính (TOP, BOTTOM, ONE_PIECE hoặc OUTERWEAR) trước khi gửi lên GPU.';
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.UNPROCESSABLE_ENTITY).json({
        success: false,
        statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
        code,
        errorCode: code,
        message,
        data: null,
        error: {
          code,
          message,
          ...(hasOnlyAccessory
            ? {
                details: {
                  offendingSlot: OutfitSlot.ACCESSORY,
                  offendingProductId: normalizedSlots.accessoryProductId,
                },
              }
            : {}),
        },
        meta: {
          timestamp: new Date().toISOString(),
          correlationId,
          service: this.config.serviceName,
        },
      });
      return;
    }

    const forwardBody: Record<string, unknown> = {
      studioModelId: parsed.data.studioModelId,
      slots: normalizedSlots,
      topProductId: normalizedSlots.topProductId ?? null,
      bottomProductId: normalizedSlots.bottomProductId ?? null,
      onePieceProductId: normalizedSlots.onePieceProductId ?? null,
      outerwearProductId: normalizedSlots.outerwearProductId ?? null,
      accessoryProductId: normalizedSlots.accessoryProductId ?? null,
      ...(parsed.data.genderSwitchMode
        ? { genderSwitchMode: parsed.data.genderSwitchMode }
        : {}),
      qualityMode: parsed.data.qualityMode,
      forceRerender: parsed.data.forceRerender,
      priorityClass: VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
      requestedByUserId: user.sub,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.getAiTryonBaseUrl()}/v1/model-styling/render-combo`,
      req,
      body: forwardBody,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: {
        ...this.buildActorHeaders(user, correlationId),
        'x-vton-priority-class': VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
      },
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj);
      const actorRole = resolvePrimaryActorRole(user.roles);

      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'MODEL_STYLING_ADMIN_RENDER_TRIGGER',
        resourceType: 'model_styling_render_preview',
        resourceId: targetId,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
        extraMetadata: {
          actorRole,
          targetId,
          studioModelId: parsed.data.studioModelId,
          priorityClass: VtonQueuePriority.P3_ADMIN_PREBAKE_BATCH,
          qualityMode: parsed.data.qualityMode,
          forceRerender: parsed.data.forceRerender,
        },
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  // ============================================================================
  // 5. Admin Pre-Bake Matrix Batches (P3_ADMIN_PREBAKE_BATCH -> ai-tryon :4009)
  // ============================================================================

  private async syncPresetSuggestedSwapsBestEffort(
    presetId: string,
    suggestedSwaps: LookbookSuggestedSwapDto[],
    user: JwtAccessPayload,
    correlationId: string,
  ): Promise<void> {
    try {
      const patchRes = await this.proxy.request({
        method: 'PATCH',
        url: `${this.config.upstreams.catalogLookbookUrl}/internal/admin/model-styling/presets/${encodeURIComponent(presetId)}`,
        body: { suggestedSwaps },
        correlationId,
        timeoutMs: 2_500,
        disableRetry: true,
        extraHeaders: this.buildActorHeaders(user, correlationId),
      });
      if (patchRes.ok) {
        await this.invalidateModelStylingCache(correlationId).catch(() => undefined);
      }
    } catch {
      // Best-effort sync must never fail the 202 Accepted pre-bake batch response.
    }
  }

  @Post('prebake-batches')
  async createPrebakeBatch(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const parsed = AdminPrebakeMatrixRequestDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin cấu hình ma trận Pre-bake không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.getAiTryonBaseUrl()}/v1/model-styling/prebake-batches`,
      req,
      body: {
        ...parsed.data,
        createdBy: user.sub,
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj);
      const actorRole = resolvePrimaryActorRole(user.roles);
      const suggestedSwaps = buildSuggestedSwapsFromPrebake(parsed.data);
      const presetId = toNonEmptyString(parsed.data.presetId);

      const postTasks: Promise<unknown>[] = [
        this.audit.record({
          actorId: user.sub,
          actorEmail: user.email,
          action: 'MODEL_STYLING_PREBAKE_BATCH_CREATE',
          resourceType: 'model_styling_prebake_batch',
          resourceId: targetId,
          beforeJsonb: null,
          afterJsonb: afterObj,
          correlationId,
          ipAddress: this.proxy.extractClientIp(req),
          extraMetadata: {
            actorRole,
            targetId,
            batchId: targetId,
            studioModelId: parsed.data.studioModelId,
            presetId,
            maxCombos: parsed.data.maxCombos,
            suggestedSwapsSynced: Boolean(presetId && suggestedSwaps.length > 0),
          },
        }),
      ];

      if (presetId && suggestedSwaps.length > 0) {
        postTasks.push(
          this.syncPresetSuggestedSwapsBestEffort(
            presetId,
            suggestedSwaps,
            user,
            correlationId,
          ),
        );
      }

      await Promise.all(postTasks);
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  @Get('prebake-batches/:batchId')
  async getPrebakeBatch(
    @Param('batchId') batchId: string,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const trimmedBatchId = (batchId ?? '').trim();
    if (!trimmedBatchId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã lô Pre-bake (batchId).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getAiTryonBaseUrl()}/v1/model-styling/prebake-batches/${encodeURIComponent(trimmedBatchId)}`,
      req,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }

  // ============================================================================
  // 6. Studio Asset Drag-Drop Upload (-> media-pipeline :4003 atelier-assets)
  // ============================================================================

  @Post('assets/upload')
  async uploadStudioAsset(
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    if (!this.ensureAllowedAdminRole(user, res, correlationId)) {
      return;
    }

    const parsed = parseUploadStudioAssetBody(body);
    if (!parsed.ok) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.message,
          parsed.details,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mediaPipelineUrl}/internal/media/studio-uploads`,
      req,
      body: {
        assetPurpose: parsed.data.assetPurpose,
        ...(parsed.data.fileName ? { fileName: parsed.data.fileName } : {}),
        imageBase64: parsed.data.imageBase64,
        uploadedBy: user.sub,
      },
      correlationId,
      timeoutMs: 30_000,
      disableRetry: true,
      extraHeaders: this.buildActorHeaders(user, correlationId),
    });

    if (upstream.ok) {
      const afterObj = this.redactForAdminRole(
        extractDataObject(upstream.body),
        user.roles,
      );
      const targetId = extractTargetId(afterObj);
      const actorRole = resolvePrimaryActorRole(user.roles);

      await this.audit.record({
        actorId: user.sub,
        actorEmail: user.email,
        action: 'MODEL_STYLING_ASSET_UPLOAD',
        resourceType: 'studio_media_asset',
        resourceId: targetId,
        beforeJsonb: null,
        afterJsonb: afterObj,
        correlationId,
        ipAddress: this.proxy.extractClientIp(req),
        extraMetadata: {
          actorRole,
          targetId,
          assetPurpose: parsed.data.assetPurpose,
          bucket:
            typeof afterObj?.bucket === 'string'
              ? afterObj.bucket
              : 'atelier-assets',
          objectKey:
            typeof afterObj?.objectKey === 'string' ? afterObj.objectKey : null,
        },
      });
    }

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.redactForAdminRole(payload, user.roles),
    );
  }
}
