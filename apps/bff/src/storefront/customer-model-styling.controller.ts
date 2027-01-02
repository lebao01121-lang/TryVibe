import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  asRecord,
  AddOutfitBundleRequestDtoSchema,
  computeModelComboHash,
  createApiErrorResponse,
  createApiResponse,
  CreateSavedOutfitRequestDtoSchema,
  ErrorCode,
  GenderAffinity,
  GenderSwitchMode,
  GpuRenderValidationErrorCode,
  ModelComboRenderStatus,
  ModelGender,
  ModelRenderTier,
  OutfitSlot,
  RequestModelComboRenderDtoSchema,
  ResolveOutfitAction,
  Role,
  validateModelComboForGpuRender,
  VtonQueuePriority,
  type AddOutfitBundleItemDto,
  type GpuRenderSlotWithMeta,
  type JwtAccessPayload,
  type OutfitBundleSkippedUnavailableItemDto,
  type OutfitSlotAssignmentDto,
  type OutfitSlotItemRef,
  type RequestModelComboRenderDto,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import { CurrentUser, type AuthenticatedRequest } from '../security/auth-types';
import { CustomerAuthGuard } from '../security/guards';
import {
  ModelStylingInventoryService,
  sanitizePublicModelStylingPayload,
} from './model-styling-inventory.service';


function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function toOptionalNonNegInt(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : undefined;
}

function extractDataObject(body: unknown): Record<string, unknown> | null {
  const rec = asRecord(body);
  if (!rec) return null;
  const inner = asRecord(rec.data);
  return inner ?? rec;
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
    headwearProductId: pickSlotProductId(
      dto.headwearProductId,
      dto.slots?.headwearProductId,
      OutfitSlot.HEADWEAR,
    ),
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
    socksProductId: pickSlotProductId(
      dto.socksProductId,
      dto.slots?.socksProductId,
      OutfitSlot.SOCKS,
    ),
    footwearProductId: pickSlotProductId(
      dto.footwearProductId,
      dto.slots?.footwearProductId,
      OutfitSlot.FOOTWEAR,
    ),
    accessoryProductId: pickSlotProductId(
      dto.accessoryProductId,
      dto.slots?.accessoryProductId,
      OutfitSlot.ACCESSORY,
    ),
    companionProductId: pickSlotProductId(
      dto.companionProductId,
      dto.slots?.companionProductId,
      OutfitSlot.COMPANION,
    ),
  };
}

function parseGenderAffinityValue(value: unknown): GenderAffinity | null {
  if (typeof value !== 'string') return null;
  const upper = value.trim().toUpperCase();
  if (
    upper === GenderAffinity.FEMALE ||
    upper === GenderAffinity.MALE ||
    upper === GenderAffinity.UNISEX
  ) {
    return upper;
  }
  return null;
}

function parseModelGenderValue(value: unknown): ModelGender | null {
  if (typeof value !== 'string') return null;
  const upper = value.trim().toUpperCase();
  if (upper === ModelGender.FEMALE || upper === ModelGender.MALE) {
    return upper;
  }
  return null;
}

function buildModelStylingValidation422Payload(params: {
  code: string;
  message: string;
  details?: Record<string, unknown>;
  correlationId: string;
  serviceName: string;
}): Record<string, unknown> {
  return {
    success: false,
    statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
    code: params.code,
    errorCode: params.code,
    message: params.message,
    data: null,
    error: {
      code: params.code,
      message: params.message,
      ...(params.details ? { details: params.details } : {}),
    },
    meta: {
      timestamp: new Date().toISOString(),
      correlationId: params.correlationId,
      service: params.serviceName,
    },
  };
}

function normalizeUpstreamValidation422Body(
  rawBody: unknown,
  correlationId: string,
  serviceName: string,
): Record<string, unknown> {
  const rec = asRecord(rawBody);
  const errorObj = asRecord(rec?.error);
  const detailObj = asRecord(rec?.detail);
  const detailErrorObj = asRecord(detailObj?.error);

  const code =
    toNonEmptyString(rec?.code) ??
    toNonEmptyString(rec?.errorCode) ??
    toNonEmptyString(errorObj?.code) ??
    toNonEmptyString(detailObj?.code) ??
    toNonEmptyString(detailObj?.errorCode) ??
    toNonEmptyString(detailErrorObj?.code) ??
    ErrorCode.VALIDATION_ERROR;

  const message =
    toNonEmptyString(errorObj?.message) ??
    toNonEmptyString(rec?.message) ??
    toNonEmptyString(detailErrorObj?.message) ??
    toNonEmptyString(detailObj?.messageVi) ??
    toNonEmptyString(detailObj?.message) ??
    (typeof rec?.detail === 'string' && rec.detail.trim().length > 0
      ? rec.detail.trim()
      : null) ??
    'Tổ hợp trang phục không hợp lệ để kết xuất AI trên người mẫu.';

  const rawDetails =
    asRecord(errorObj?.details) ??
    asRecord(detailErrorObj?.details) ??
    asRecord(detailObj?.details) ??
    (detailObj
      ? Object.fromEntries(
          Object.entries(detailObj).filter(
            ([k]) =>
              k !== 'code' &&
              k !== 'errorCode' &&
              k !== 'message' &&
              k !== 'messageVi' &&
              k !== 'error',
          ),
        )
      : undefined);

  const details =
    rawDetails && Object.keys(rawDetails).length > 0 ? rawDetails : undefined;

  return sanitizePublicModelStylingPayload(
    buildModelStylingValidation422Payload({
      code,
      message,
      details,
      correlationId,
      serviceName,
    }),
  );
}

function extractMainSlotsWithMetaForGenderCheck(
  normalizedSlots: OutfitSlotAssignmentDto,
  resolveData: Record<string, unknown> | null,
): GpuRenderSlotWithMeta[] {
  const productMetaById = new Map<
    string,
    { genderAffinity: GenderAffinity; title?: string | null; garmentCategory?: string | null }
  >();

  const resolvedProducts = Array.isArray(resolveData?.resolvedProducts)
    ? resolveData.resolvedProducts
    : [];
  for (const rawProd of resolvedProducts) {
    const prod = asRecord(rawProd);
    if (!prod) continue;
    const pid = toNonEmptyString(prod.productId ?? prod.id);
    const affinity = parseGenderAffinityValue(prod.genderAffinity);
    if (pid && affinity) {
      productMetaById.set(pid, {
        genderAffinity: affinity,
        title: toNonEmptyString(prod.title ?? prod.name),
        garmentCategory: toNonEmptyString(prod.categoryName ?? prod.garmentCategory),
      });
    }
  }

  for (const item of normalizedSlots.items ?? []) {
    const pid = toNonEmptyString(item.productId);
    const affinity = parseGenderAffinityValue(item.genderAffinity);
    if (pid && affinity && !productMetaById.has(pid)) {
      productMetaById.set(pid, {
        genderAffinity: affinity,
        title: toNonEmptyString(item.title),
        garmentCategory: toNonEmptyString(item.garmentCategory),
      });
    }
  }

  const pairs: ReadonlyArray<[OutfitSlot, string | null | undefined]> = [
    [OutfitSlot.TOP, normalizedSlots.topProductId],
    [OutfitSlot.BOTTOM, normalizedSlots.bottomProductId],
    [OutfitSlot.ONE_PIECE, normalizedSlots.onePieceProductId],
    [OutfitSlot.OUTERWEAR, normalizedSlots.outerwearProductId],
  ];

  const collected: GpuRenderSlotWithMeta[] = [];
  for (const [slot, productId] of pairs) {
    const pid = toNonEmptyString(productId);
    if (!pid) continue;
    const meta = productMetaById.get(pid);
    if (!meta) continue;
    collected.push({
      slot,
      productId: pid,
      genderAffinity: meta.genderAffinity,
      title: meta.title ?? null,
      garmentCategory: meta.garmentCategory ?? null,
    });
  }

  return collected;
}

interface RawBundleItemMeta {
  productName?: string;
  titleSnapshot?: string;
  skuCode?: string;
  unitPriceVnd?: number;
  imageUrl?: string | null;
}

interface AppliedBundleFlashMeta {
  flashSaleActive: true;
  flashSaleItemId: string | null;
  flashSalePriceVnd: number;
  flashQuotaRemaining: number;
}

type ModelStylingTelemetryEventType =
  | 'MODEL_STYLING_PERSONAL_TRYON'
  | 'MODEL_STYLING_SAVED';

interface ParsedModelStylingTelemetryBody {
  eventType: ModelStylingTelemetryEventType;
  productIds: string[];
  skuIds?: string[];
  studioModelId?: string;
  comboHash?: string;
}

const ALLOWED_MODEL_STYLING_TELEMETRY_EVENTS: ReadonlySet<string> = new Set([
  'MODEL_STYLING_PERSONAL_TRYON',
  'MODEL_STYLING_SAVED',
]);

function parseStringIdList(value: unknown, maxItems = 20): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      return null;
    }
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 128) {
      return null;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length > maxItems) {
        return null;
      }
    }
  }
  return out;
}

function parseModelStylingTelemetryRequest(
  rawBody: unknown,
):
  | { ok: true; data: ParsedModelStylingTelemetryBody }
  | { ok: false; message: string } {
  const rec = asRecord(rawBody);
  if (!rec) {
    return {
      ok: false,
      message: 'Dữ liệu ghi nhận tín hiệu phối đồ không hợp lệ.',
    };
  }

  const eventType = toNonEmptyString(rec.eventType);
  if (!eventType || !ALLOWED_MODEL_STYLING_TELEMETRY_EVENTS.has(eventType)) {
    return {
      ok: false,
      message:
        'eventType phải thuộc MODEL_STYLING_PERSONAL_TRYON hoặc MODEL_STYLING_SAVED.',
    };
  }

  const productIds = parseStringIdList(rec.productIds, 20);
  if (!productIds || productIds.length === 0) {
    return {
      ok: false,
      message: 'productIds phải là mảng chứa ít nhất 1 mã sản phẩm hợp lệ.',
    };
  }

  let skuIds: string[] | undefined;
  if (rec.skuIds !== undefined && rec.skuIds !== null) {
    const parsedSkus = parseStringIdList(rec.skuIds, 20);
    if (!parsedSkus) {
      return {
        ok: false,
        message: 'skuIds phải là mảng chuỗi mã SKU hợp lệ.',
      };
    }
    if (parsedSkus.length > 0) {
      skuIds = parsedSkus;
    }
  }

  const studioModelId = toNonEmptyString(rec.studioModelId) ?? undefined;
  const comboHash = toNonEmptyString(rec.comboHash) ?? undefined;

  return {
    ok: true,
    data: {
      eventType: eventType as ModelStylingTelemetryEventType,
      productIds,
      ...(skuIds ? { skuIds } : {}),
      ...(studioModelId ? { studioModelId } : {}),
      ...(comboHash ? { comboHash } : {}),
    },
  };
}

function collectDemandIdsFromSavedSlots(slots: OutfitSlotAssignmentDto): {
  productIds: string[];
  skuIds: string[];
} {
  const productSet = new Set<string>();
  const skuSet = new Set<string>();

  for (const pid of [
    slots.headwearProductId,
    slots.topProductId,
    slots.bottomProductId,
    slots.onePieceProductId,
    slots.outerwearProductId,
    slots.socksProductId,
    slots.footwearProductId,
    slots.accessoryProductId,
    slots.companionProductId,
  ]) {
    const clean = toNonEmptyString(pid);
    if (clean) {
      productSet.add(clean);
    }
  }

  if (slots.defaultSkuIds) {
    for (const sid of Object.values(slots.defaultSkuIds)) {
      const clean = toNonEmptyString(sid);
      if (clean) {
        skuSet.add(clean);
      }
    }
  }

  for (const item of slots.items ?? []) {
    const pid = toNonEmptyString(item.productId);
    if (pid) productSet.add(pid);
    const sid = toNonEmptyString(item.skuId);
    if (sid) skuSet.add(sid);
  }

  return {
    productIds: Array.from(productSet),
    skuIds: Array.from(skuSet),
  };
}

function extractSafeRawBundleItemMeta(
  rawBody: unknown,
): Map<string, RawBundleItemMeta> {
  const map = new Map<string, RawBundleItemMeta>();
  const bodyObj = asRecord(rawBody);
  const rawItems = Array.isArray(bodyObj?.items) ? bodyObj.items : [];

  for (const rawEntry of rawItems) {
    const rec = asRecord(rawEntry);
    if (!rec) continue;
    const skuId = toNonEmptyString(rec.skuId);
    if (!skuId) continue;
    const productName =
      toNonEmptyString(rec.productName) ?? toNonEmptyString(rec.titleSnapshot) ?? undefined;
    const titleSnapshot =
      toNonEmptyString(rec.titleSnapshot) ?? toNonEmptyString(rec.productName) ?? undefined;
    const skuCode = toNonEmptyString(rec.skuCode) ?? undefined;
    const unitPriceVnd = toOptionalNonNegInt(rec.unitPriceVnd);
    const imageUrl =
      rec.imageUrl === null ? null : (toNonEmptyString(rec.imageUrl) ?? undefined);

    map.set(skuId, {
      ...(productName ? { productName } : {}),
      ...(titleSnapshot ? { titleSnapshot } : {}),
      ...(skuCode ? { skuCode } : {}),
      ...(unitPriceVnd !== undefined ? { unitPriceVnd } : {}),
      ...(imageUrl !== undefined ? { imageUrl } : {}),
    });
  }
  return map;
}

function enrichAddedItemsWithAppliedFlashSale(
  sanitizedBody: unknown,
  appliedFlashBySkuId: ReadonlyMap<string, AppliedBundleFlashMeta>,
): unknown {
  if (appliedFlashBySkuId.size === 0) {
    return sanitizedBody;
  }

  const decorateList = (rawItems: unknown): unknown => {
    if (!Array.isArray(rawItems)) return rawItems;
    return rawItems.map((rawEntry) => {
      const entry = asRecord(rawEntry);
      if (!entry) return rawEntry;
      const sid = toNonEmptyString(entry.skuId);
      if (!sid) return entry;
      const flash = appliedFlashBySkuId.get(sid);
      if (!flash) return entry;
      return {
        ...entry,
        unitPriceVnd:
          typeof entry.unitPriceVnd === 'number' && Number.isFinite(entry.unitPriceVnd)
            ? entry.unitPriceVnd
            : flash.flashSalePriceVnd,
        flashSaleActive: true,
        flashSalePriceVnd: flash.flashSalePriceVnd,
        flashSaleItemId:
          toNonEmptyString(entry.flashSaleItemId) ?? flash.flashSaleItemId,
        flashQuotaRemaining: flash.flashQuotaRemaining,
      };
    });
  };

  const root = asRecord(sanitizedBody);
  if (!root) return sanitizedBody;
  const dataRec = asRecord(root.data);
  if (dataRec && Array.isArray(dataRec.addedItems)) {
    return {
      ...root,
      data: {
        ...dataRec,
        addedItems: decorateList(dataRec.addedItems),
      },
    };
  }
  if (Array.isArray(root.addedItems)) {
    return {
      ...root,
      addedItems: decorateList(root.addedItems),
    };
  }
  return sanitizedBody;
}

function ensureSkippedItemsInBundleResponse(
  sanitizedBody: unknown,
  skippedUnavailableItems: OutfitBundleSkippedUnavailableItemDto[],
): unknown {
  if (skippedUnavailableItems.length === 0) {
    return sanitizedBody;
  }

  const root = asRecord(sanitizedBody);
  if (!root) {
    return sanitizedBody;
  }

  const dataRec = asRecord(root.data);
  if (dataRec) {
    const upstreamSkipped = Array.isArray(dataRec.skippedUnavailableItems)
      ? dataRec.skippedUnavailableItems
      : [];
    const hasSuggestions =
      upstreamSkipped.length === skippedUnavailableItems.length &&
      upstreamSkipped.every((item) => Array.isArray(asRecord(item)?.suggestions));
    return {
      ...root,
      data: {
        ...dataRec,
        skippedUnavailableItems: hasSuggestions
          ? upstreamSkipped
          : skippedUnavailableItems,
      },
    };
  }

  const upstreamSkipped = Array.isArray(root.skippedUnavailableItems)
    ? root.skippedUnavailableItems
    : [];
  const hasSuggestions =
    upstreamSkipped.length === skippedUnavailableItems.length &&
    upstreamSkipped.every((item) => Array.isArray(asRecord(item)?.suggestions));
  return {
    ...root,
    skippedUnavailableItems: hasSuggestions
      ? upstreamSkipped
      : skippedUnavailableItems,
  };
}

/**
 * Customer Authenticated Model Styling & Outfit Bundle endpoints.
 * - Strictly locked behind `CustomerAuthGuard` (RS256 JWT).
 *   Missing/invalid/revoked callers ALWAYS receive HTTP 401 with
 *   `code: 'AUTH_REQUIRED_FOR_SERVICE'` (PendingIntent + DoD #5).
 * - Zero-Trust userId binding: ALWAYS derives `userId` from verified `jwt.sub`,
 *   ignoring any spoofed client `userId` query/body fields.
 * - Unconditionally redacts all Layer-5 cost/WAC/COGS/margin/supplier fields.
 */
@Controller('bff/v1/customers/me')
@UseGuards(CustomerAuthGuard)
export class CustomerModelStylingController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(ModelStylingInventoryService)
    private readonly modelStylingInventory: ModelStylingInventoryService,
  ) {}

  private getAiTryonBaseUrl(): string {
    return this.config.aiTryonServiceUrl || this.config.upstreams.aiTryOnUrl;
  }

  private buildCustomerInternalHeaders(
    user: JwtAccessPayload,
    correlationId: string,
  ): Record<string, string> {
    return {
      'x-user-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': Role.CUSTOMER,
      'x-user-roles': Role.CUSTOMER,
      'x-portal-scope': 'STOREFRONT',
      'x-correlation-id': correlationId,
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  /**
   * Emits a strictly Zero-PII demand signal (0 personal images, 0 email/phone)
   * from Model Styling to `ai-tryon (:4009) /v1/tryon/demand-signals/model-styling`
   * with a strict 1500ms timeout and fail-soft handling.
   */
  private async dispatchModelStylingDemandSignal(params: {
    user: JwtAccessPayload;
    correlationId: string;
    eventType: ModelStylingTelemetryEventType;
    productIds: string[];
    skuIds?: string[];
    studioModelId?: string;
    comboHash?: string;
  }): Promise<void> {
    if (params.productIds.length === 0) {
      return;
    }

    const zeroPiiPayload: Record<string, unknown> = {
      userId: params.user.sub,
      eventType: params.eventType,
      sourceChannel: 'MODEL_STYLING',
      productIds: params.productIds,
      ...(params.skuIds && params.skuIds.length > 0 ? { skuIds: params.skuIds } : {}),
      ...(params.studioModelId ? { studioModelId: params.studioModelId } : {}),
      ...(params.comboHash ? { comboHash: params.comboHash } : {}),
    };

    await this.proxy
      .request({
        method: 'POST',
        url: `${this.getAiTryonBaseUrl()}/v1/tryon/demand-signals/model-styling`,
        body: zeroPiiPayload,
        correlationId: params.correlationId,
        timeoutMs: 1500,
        disableRetry: true,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-user-id': params.user.sub,
          'x-actor-roles': Role.CUSTOMER,
          'x-portal-scope': 'STOREFRONT',
          'x-correlation-id': params.correlationId,
        },
      })
      .catch(() => null);
  }

  // ============================================================================
  // Stage 2.4: Tier-2 On-Demand Model Combo Render (P2_MODEL_COMBO_ONDEMAND)
  // Strictly locked behind CustomerAuthGuard -> 401 AUTH_REQUIRED_FOR_SERVICE.
  // ============================================================================

  @Post('model-styling/render-combo')
  async renderModelCombo(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = RequestModelComboRenderDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin yêu cầu kết xuất tổ hợp trang phục (render-combo) không hợp lệ.',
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
      const hasOnlyAccessory = Boolean(
        normalizedSlots.accessoryProductId || normalizedSlots.footwearProductId,
      );
      const code = hasOnlyAccessory
        ? GpuRenderValidationErrorCode.ACCESSORY_NOT_ALLOWED_ON_GPU
        : GpuRenderValidationErrorCode.EMPTY_MAIN_GARMENTS;
      const message = hasOnlyAccessory
        ? 'Giày dép / Phụ kiện (FOOTWEAR/ACCESSORY) không được phép đẩy sang GPU VTON; hãy kết xuất qua tầng Composite 2D.'
        : 'Cần ít nhất một trang phục chính (TOP, BOTTOM, ONE_PIECE hoặc OUTERWEAR) trước khi gửi lên GPU.';
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.UNPROCESSABLE_ENTITY).json(
        sanitizePublicModelStylingPayload(
          buildModelStylingValidation422Payload({
            code,
            message,
            details: hasOnlyAccessory
              ? {
                  offendingSlot: normalizedSlots.accessoryProductId
                    ? OutfitSlot.ACCESSORY
                    : OutfitSlot.FOOTWEAR,
                  offendingProductId:
                    normalizedSlots.accessoryProductId ?? normalizedSlots.footwearProductId,
                }
              : undefined,
            correlationId,
            serviceName: this.config.serviceName,
          }),
        ),
      );
      return;
    }

    const comboHash = computeModelComboHash({
      studioModelId: parsed.data.studioModelId,
      topProductId: normalizedSlots.topProductId,
      bottomProductId: normalizedSlots.bottomProductId,
      onePieceProductId: normalizedSlots.onePieceProductId,
      outerwearProductId: normalizedSlots.outerwearProductId,
    });

    const catalogHeaders = {
      'x-internal-secret': this.config.internalServiceSecret,
      'x-correlation-id': correlationId,
      'x-portal-scope': 'STOREFRONT',
    };

    let resolveData: Record<string, unknown> | null = null;

    // Tier-1 Fast Cache Short-Circuit: 0 GPU call when combo is already pre-baked / cached
    if (parsed.data.forceRerender !== true) {
      const resolveRes = await this.proxy.request({
        method: 'POST',
        url: `${this.config.upstreams.catalogLookbookUrl}/v1/model-styling/resolve-slots`,
        body: {
          action: ResolveOutfitAction.SWITCH_MODEL,
          activeStudioModelId: parsed.data.studioModelId,
          targetStudioModelId: parsed.data.studioModelId,
          genderSwitchMode: parsed.data.genderSwitchMode ?? GenderSwitchMode.PINNED,
          currentSlots: normalizedSlots,
          allowAutoFill: false,
        },
        correlationId,
        timeoutMs: 4000,
        extraHeaders: catalogHeaders,
      });

      if (resolveRes.ok) {
        resolveData = extractDataObject(resolveRes.body);
        if (resolveData?.cacheHit === true && resolveData.comboRecord) {
          const enrichedResolve =
            await this.modelStylingInventory.enrichResolveSlotsPayload(
              resolveData,
              correlationId,
            );
          const enrichedObj = asRecord(enrichedResolve) ?? resolveData;
          const comboRecordObj = asRecord(enrichedObj.comboRecord);
          const hitPayload = sanitizePublicModelStylingPayload({
            status: ModelComboRenderStatus.CACHE_HIT,
            renderTier: ModelRenderTier.TIER1_PREBAKED_CACHE,
            comboHash: toNonEmptyString(enrichedObj.comboHash) ?? comboHash,
            studioModelId:
              toNonEmptyString(enrichedObj.activeStudioModelId) ??
              parsed.data.studioModelId,
            jobId: null,
            queuePosition: 0,
            resultImageUrl: toNonEmptyString(comboRecordObj?.frontImageUrl),
            comboRecord: enrichedObj.comboRecord ?? null,
            hotspots: Array.isArray(enrichedObj.hotspots)
              ? enrichedObj.hotspots
              : Array.isArray(comboRecordObj?.hotspots)
                ? comboRecordObj.hotspots
                : [],
            accessoryOverlay: enrichedObj.accessoryOverlay ?? null,
            resolvedProducts: Array.isArray(enrichedObj.resolvedProducts)
              ? enrichedObj.resolvedProducts
              : [],
          });

          res.setHeader('Cache-Control', 'no-store');
          res.status(HttpStatus.OK).json(
            createApiResponse(hitPayload, {
              correlationId,
              service: this.config.serviceName,
            }),
          );
          return;
        }
      } else {
        // Fallback fast cache lookup by canonical comboHash if resolve-slots was unavailable
        const comboLookupRes = await this.proxy.request({
          method: 'GET',
          url: `${this.config.upstreams.catalogLookbookUrl}/v1/model-styling/combos/${encodeURIComponent(comboHash)}`,
          correlationId,
          timeoutMs: 3500,
          extraHeaders: catalogHeaders,
        });

        if (comboLookupRes.ok) {
          const lookupData = extractDataObject(comboLookupRes.body);
          const hitCombo = lookupData?.combo ?? lookupData?.comboRecord;
          if ((lookupData?.hit === true || lookupData?.cacheHit === true) && hitCombo) {
            const enrichedComboWrap =
              await this.modelStylingInventory.enrichRenderJobPayload(
                {
                  status: ModelComboRenderStatus.CACHE_HIT,
                  renderTier: ModelRenderTier.TIER1_PREBAKED_CACHE,
                  comboHash,
                  studioModelId: parsed.data.studioModelId,
                  jobId: null,
                  queuePosition: 0,
                  resultImageUrl: toNonEmptyString(asRecord(hitCombo)?.frontImageUrl),
                  comboRecord: hitCombo,
                  accessoryOverlay: lookupData?.accessoryOverlay ?? null,
                  resolvedProducts: Array.isArray(lookupData?.resolvedProducts)
                    ? lookupData.resolvedProducts
                    : [],
                },
                correlationId,
              );

            res.setHeader('Cache-Control', 'no-store');
            res.status(HttpStatus.OK).json(
              createApiResponse(enrichedComboWrap, {
                correlationId,
                service: this.config.serviceName,
              }),
            );
            return;
          }
        }
      }
    }

    // Fast Pre-GPU gender & slot-conflict guard when metadata is already available
    const studioModelGender = parseModelGenderValue(resolveData?.activeModelGender);
    if (studioModelGender) {
      const mainSlotsWithMeta = extractMainSlotsWithMetaForGenderCheck(
        normalizedSlots,
        resolveData,
      );
      if (mainSlotsWithMeta.length > 0) {
        const validation = validateModelComboForGpuRender({
          studioModelGender,
          slotsWithMeta: mainSlotsWithMeta,
        });
        if (!validation.valid) {
          res.setHeader('Cache-Control', 'no-store');
          res.status(HttpStatus.UNPROCESSABLE_ENTITY).json(
            sanitizePublicModelStylingPayload(
              buildModelStylingValidation422Payload({
                code: validation.code,
                message: validation.messageVi,
                details: {
                  offendingSlot: validation.offendingSlot ?? null,
                  offendingProductId: validation.offendingProductId ?? null,
                },
                correlationId,
                serviceName: this.config.serviceName,
              }),
            ),
          );
          return;
        }
      }
    }

    // Cache Miss -> Dispatch P2_MODEL_COMBO_ONDEMAND to ai-tryon (:4009)
    const forwardBody: Record<string, unknown> = {
      studioModelId: parsed.data.studioModelId,
      slots: normalizedSlots,
      topProductId: normalizedSlots.topProductId ?? null,
      bottomProductId: normalizedSlots.bottomProductId ?? null,
      onePieceProductId: normalizedSlots.onePieceProductId ?? null,
      outerwearProductId: normalizedSlots.outerwearProductId ?? null,
      footwearProductId: normalizedSlots.footwearProductId ?? null,
      accessoryProductId: normalizedSlots.accessoryProductId ?? null,
      ...(parsed.data.genderSwitchMode
        ? { genderSwitchMode: parsed.data.genderSwitchMode }
        : {}),
      qualityMode: parsed.data.qualityMode,
      forceRerender: parsed.data.forceRerender,
      comboHash,
      priorityClass: VtonQueuePriority.P2_MODEL_COMBO_ONDEMAND,
      requestedByUserId: user.sub,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.getAiTryonBaseUrl()}/v1/model-styling/render-combo`,
      req,
      body: forwardBody,
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: this.buildCustomerInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    if (upstream.status === HttpStatus.UNPROCESSABLE_ENTITY) {
      res
        .status(HttpStatus.UNPROCESSABLE_ENTITY)
        .json(
          normalizeUpstreamValidation422Body(
            upstream.body,
            correlationId,
            this.config.serviceName,
          ),
        );
      return;
    }

    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        sanitizePublicModelStylingPayload(payload),
      );
      return;
    }

    const upstreamData = extractDataObject(upstream.body);
    const upstreamStatus = String(upstreamData?.status ?? '').trim().toUpperCase();
    if (
      (upstreamStatus === ModelComboRenderStatus.SUCCEEDED ||
        upstreamStatus === ModelComboRenderStatus.CACHE_HIT) &&
      (upstreamData?.comboRecord ||
        upstreamData?.resolvedProducts ||
        upstreamData?.slots)
    ) {
      const enriched = await this.modelStylingInventory.enrichRenderJobPayload(
        upstream.body,
        correlationId,
      );
      res.status(upstream.status).json(enriched);
      return;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizePublicModelStylingPayload(payload),
    );
  }

  @Get('model-styling/render-jobs/:jobId')
  async getModelComboRenderJob(
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmedJobId = (jobId ?? '').trim();
    if (!trimmedJobId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã phiên kết xuất (jobId).',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.getAiTryonBaseUrl()}/v1/model-styling/render-jobs/${encodeURIComponent(trimmedJobId)}?requestedByUserId=${encodeURIComponent(user.sub)}`,
      req,
      correlationId,
      timeoutMs: 10_000,
      extraHeaders: this.buildCustomerInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        sanitizePublicModelStylingPayload(payload),
      );
      return;
    }

    const jobData = extractDataObject(upstream.body);
    const jobStatus = String(jobData?.status ?? '').trim().toUpperCase();
    if (
      (jobStatus === ModelComboRenderStatus.SUCCEEDED ||
        jobStatus === ModelComboRenderStatus.CACHE_HIT) &&
      (jobData?.comboRecord || jobData?.resolvedProducts || jobData?.slots)
    ) {
      const enriched = await this.modelStylingInventory.enrichRenderJobPayload(
        upstream.body,
        correlationId,
      );
      res.status(upstream.status).json(enriched);
      return;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizePublicModelStylingPayload(payload),
    );
  }

  @Get('saved-outfits')
  async listSavedOutfits(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.cartOutfitServiceUrl}/internal/saved-outfits?userId=${encodeURIComponent(user.sub)}`,
      req,
      correlationId,
      timeoutMs: 6000,
      extraHeaders: this.buildCustomerInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizePublicModelStylingPayload(payload),
    );
  }

  @Post('saved-outfits')
  async createSavedOutfit(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = CreateSavedOutfitRequestDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin bộ phối đồ cần lưu không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawRec = asRecord(body);
    const comboHash = computeModelComboHash({
      studioModelId: parsed.data.studioModelId,
      topProductId: parsed.data.slots.topProductId ?? null,
      bottomProductId: parsed.data.slots.bottomProductId ?? null,
      onePieceProductId: parsed.data.slots.onePieceProductId ?? null,
      outerwearProductId: parsed.data.slots.outerwearProductId ?? null,
    });

    const forwardBody: Record<string, unknown> = {
      ...parsed.data,
      userId: user.sub,
      comboHash,
    };

    const sourcePresetId = toNonEmptyString(rawRec?.sourcePresetId);
    if (sourcePresetId) {
      forwardBody.sourcePresetId = sourcePresetId;
    }
    if (rawRec?.modelGender === 'FEMALE' || rawRec?.modelGender === 'MALE') {
      forwardBody.modelGender = rawRec.modelGender;
    }
    if (typeof rawRec?.isGenderPinned === 'boolean') {
      forwardBody.isGenderPinned = rawRec.isGenderPinned;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.cartOutfitServiceUrl}/internal/saved-outfits`,
      req,
      body: forwardBody,
      correlationId,
      timeoutMs: 6000,
      extraHeaders: this.buildCustomerInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizePublicModelStylingPayload(payload),
    );

    if (upstream.status === HttpStatus.CREATED || upstream.ok) {
      const { productIds, skuIds } = collectDemandIdsFromSavedSlots(
        parsed.data.slots,
      );
      if (productIds.length > 0) {
        void this.dispatchModelStylingDemandSignal({
          user,
          correlationId,
          eventType: 'MODEL_STYLING_SAVED',
          productIds,
          skuIds,
          studioModelId: parsed.data.studioModelId,
          comboHash,
        });
      }
    }
  }

  @Post('model-styling/telemetry')
  @HttpCode(HttpStatus.OK)
  async recordModelStylingTelemetry(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = parseModelStylingTelemetryRequest(body);
    if (!parsed.ok) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          parsed.message,
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    await this.dispatchModelStylingDemandSignal({
      user,
      correlationId,
      eventType: parsed.data.eventType,
      productIds: parsed.data.productIds,
      skuIds: parsed.data.skuIds,
      studioModelId: parsed.data.studioModelId,
      comboHash: parsed.data.comboHash,
    });

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      sanitizePublicModelStylingPayload({
        ...createApiResponse(
          {
            recorded: true as const,
            sourceChannel: 'MODEL_STYLING' as const,
            eventType: parsed.data.eventType,
          },
          { correlationId, service: this.config.serviceName },
        ),
        recorded: true as const,
      }),
    );
  }

  @Delete('saved-outfits/:id')
  async deleteSavedOutfit(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const trimmedId = (id ?? '').trim();
    if (!trimmedId) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã bộ phối đồ cần xóa.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.cartOutfitServiceUrl}/internal/saved-outfits/${encodeURIComponent(trimmedId)}?userId=${encodeURIComponent(user.sub)}`,
      req,
      correlationId,
      timeoutMs: 6000,
      extraHeaders: this.buildCustomerInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizePublicModelStylingPayload(payload),
    );
  }

  @Post('cart/outfit-bundle')
  @HttpCode(HttpStatus.OK)
  async addOutfitBundleToCart(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const parsed = AddOutfitBundleRequestDtoSchema.safeParse(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Danh sách sản phẩm trong bộ phối không hợp lệ.',
          parsed.error.flatten(),
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const selectedItems = parsed.data.items.filter(
      (item) => item.selectedForPurchase !== false,
    );
    if (selectedItems.length === 0) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Vui lòng chọn ít nhất một sản phẩm để thêm vào giỏ hàng.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawItemMeta = extractSafeRawBundleItemMeta(body);
    const skuIds = Array.from(new Set(selectedItems.map((item) => item.skuId)));
    const [stockMap, flashSaleMaps] = await Promise.all([
      this.modelStylingInventory.fetchAvailabilityMap(skuIds, correlationId),
      this.modelStylingInventory.fetchActiveFlashSaleMaps(correlationId),
    ]);

    const availableItems: Array<
      AddOutfitBundleItemDto &
        RawBundleItemMeta & {
          flashSaleActive?: boolean;
          flashSaleItemId?: string;
          flashSalePriceVnd?: number;
          flashQuotaRemaining?: number;
        }
    > = [];
    const appliedFlashBySkuId = new Map<string, AppliedBundleFlashMeta>();
    const unavailableEntries: Array<{
      item: AddOutfitBundleItemDto;
      availableQty: number;
      meta?: RawBundleItemMeta;
    }> = [];

    for (const item of selectedItems) {
      const availableQty = stockMap.get(item.skuId) ?? 0;
      const meta = rawItemMeta.get(item.skuId);
      if (availableQty >= item.qty) {
        const flashOverlay = this.modelStylingInventory.resolveFlashSaleForSku(
          flashSaleMaps,
          {
            skuId: item.skuId,
            skuCode: meta?.skuCode ?? null,
            productId: item.productId,
            allowProductFallback: false,
          },
        );
        const flashApplies =
          flashOverlay !== null &&
          flashOverlay.flashPriceVnd > 0 &&
          flashOverlay.remainingQuota >= item.qty;

        if (flashApplies && flashOverlay) {
          appliedFlashBySkuId.set(item.skuId, {
            flashSaleActive: true,
            flashSaleItemId: flashOverlay.flashSaleItemId,
            flashSalePriceVnd: flashOverlay.flashPriceVnd,
            flashQuotaRemaining: flashOverlay.remainingQuota,
          });
        }

        availableItems.push({
          ...item,
          ...(meta ?? {}),
          ...(flashApplies && flashOverlay
            ? {
                unitPriceVnd: flashOverlay.flashPriceVnd,
                flashSaleActive: true,
                flashSalePriceVnd: flashOverlay.flashPriceVnd,
                flashQuotaRemaining: flashOverlay.remainingQuota,
                ...(flashOverlay.flashSaleItemId
                  ? { flashSaleItemId: flashOverlay.flashSaleItemId }
                  : {}),
              }
            : {}),
        });
      } else {
        unavailableEntries.push({
          item,
          availableQty,
          meta,
        });
      }
    }

    let skippedUnavailableItems: OutfitBundleSkippedUnavailableItemDto[] = [];
    if (unavailableEntries.length > 0) {
      const missingSlots: OutfitSlot[] = unavailableEntries.map((e) => e.item.slot);
      const excludedProductIds = new Set(
        unavailableEntries.map((e) => e.item.productId),
      );
      const excludedSkuIds = new Set(unavailableEntries.map((e) => e.item.skuId));

      const suggestionsBySlot =
        await this.modelStylingInventory.fetchInStockSuggestionsBySlot(
          missingSlots,
          excludedProductIds,
          excludedSkuIds,
          correlationId,
        );

      skippedUnavailableItems = unavailableEntries.map(
        ({ item, availableQty, meta }) => {
          const reasonCode =
            availableQty <= 0 ? 'OUT_OF_STOCK' : 'INSUFFICIENT_STOCK';
          const reasonVi =
            reasonCode === 'OUT_OF_STOCK'
              ? 'Sản phẩm tạm hết hàng.'
              : `Chỉ còn ${availableQty} sản phẩm khả dụng (bạn chọn ${item.qty}).`;

          return sanitizePublicModelStylingPayload<OutfitBundleSkippedUnavailableItemDto>(
            {
              slot: item.slot,
              productId: item.productId,
              skuId: item.skuId,
              productName: meta?.productName ?? meta?.titleSnapshot ?? null,
              sizeCode: item.sizeCode ?? null,
              requestedQty: item.qty,
              availableQty,
              reasonCode,
              reasonVi,
              suggestions: suggestionsBySlot.get(item.slot) ?? [],
            },
          );
        },
      );
    }

    const upstreamPayload: Record<string, unknown> = {
      userId: user.sub,
      ...(parsed.data.studioModelId
        ? { studioModelId: parsed.data.studioModelId }
        : {}),
      ...(parsed.data.comboHash ? { comboHash: parsed.data.comboHash } : {}),
      ...(parsed.data.lookbookPresetId
        ? { lookbookPresetId: parsed.data.lookbookPresetId }
        : {}),
      ...(parsed.data.packagingOptionId !== undefined
        ? { packagingOptionId: parsed.data.packagingOptionId }
        : {}),
      ...(parsed.data.giftNote !== undefined
        ? { giftNote: parsed.data.giftNote }
        : {}),
      items: availableItems,
      skippedUnavailableItems,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.cartOutfitServiceUrl}/internal/cart/outfit-bundle`,
      req,
      body: upstreamPayload,
      correlationId,
      timeoutMs: 8000,
      extraHeaders: this.buildCustomerInternalHeaders(user, correlationId),
    });

    res.setHeader('Cache-Control', 'no-store');
    if (!upstream.ok) {
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        sanitizePublicModelStylingPayload(payload),
      );
      return;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) => {
      const sanitized = sanitizePublicModelStylingPayload(payload);
      const withFlash = enrichAddedItemsWithAppliedFlashSale(
        sanitized,
        appliedFlashBySkuId,
      );
      return ensureSkippedItemsInBundleResponse(withFlash, skippedUnavailableItems);
    });
  }
}
