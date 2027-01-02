import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { redactRestrictedFields } from '@atelier/ai-harness';
import {
  createApiErrorResponse,
  DamageProofElaAdvisoryFlag,
  DamageProofForensicsReportSchema,
  DamageProofResolutionOptionType,
  DamageProofSkuMatchVerdict,
  ErrorCode,
  Role,
  type DamageProofElaAdvisoryFlag as DamageProofElaAdvisoryFlagValue,
  type DamageProofForensicsReport,
  type DamageProofResolutionOption,
  type DamageProofSkuMatchVerdict as DamageProofSkuMatchVerdictValue,
  type OmnichannelPlatform,
} from '@atelier/contracts';
import { createLogger, type Logger } from '@atelier/observability';
import { HttpProxyService } from '../common/http-proxy.service';
import { BFF_CONFIG_TOKEN, BFF_SERVICE_NAME, type BffConfig } from '../config/env';
import { OmnichannelMediaIngestorService } from './omnichannel-media-ingestor.service';

// ============================================================================
// Stage U3 (CHK-12..14): BFF DAMAGE_PROOF Forensics Orchestrator
// Resolves Order SKU Reference + Optional Internal WAC in RAM -> Calls :4009
// /internal/forensics/analyze-damage-proof -> Normalizes & Layer-5 Redacts (0% WAC leak)
// ============================================================================

export interface EvaluateDamageProofInput {
  imageBuffer?: Buffer;
  imageBase64?: string | null;
  sourceUrl?: string | null;
  fileName?: string | null;
  mimeType?: string | null;
  sessionId?: string | null;
  platform?: OmnichannelPlatform | null;
  orderCode?: string | null;
  externalOrderSn?: string | null;
  skuCode?: string | null;
  referenceColorName?: string | null;
  referenceSkuImageBase64?: string | null;
  unitPriceVnd?: number | null;
  actorRoles?: readonly Role[];
  correlationId?: string;
}

export interface EvaluateDamageProofResult {
  orderCode: string | null;
  externalOrderSn: string | null;
  resolvedSku: {
    skuCode: string | null;
    productName: string | null;
    colorName: string | null;
    sizeCode: string | null;
    unitPriceVnd: number | null;
  };
  forensicsReport: DamageProofForensicsReport;
}

interface InternalResolvedSkuContext {
  orderCode: string | null;
  externalOrderSn: string | null;
  skuCode: string | null;
  productName: string | null;
  colorName: string | null;
  sizeCode: string | null;
  imageUrl: string | null;
  unitPriceVnd: number | null;
  /** STRICTLY INTERNAL RAM ONLY — NEVER persisted or returned in any DTO! */
  internalMovingWacVnd: number | null;
}

const HARD_STRIP_COST_KEY_RE =
  /wac|cogs|weighted_?avg_?cost|moving_?wac|landed_?cost|cost_?price|unit_?cost|gross_?margin|margin_?pct|margin_?vnd|profit_?vnd|packaging_?cost|gateway_?fee|gianhap|gia_nhap/i;

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonNegInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Math.round(value);
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const num = Number(value.trim());
    if (Number.isFinite(num) && num >= 0) {
      return Math.round(num);
    }
  }
  return null;
}

function asNonNegFloat(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return Number(value.toFixed(4));
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const num = Number(value.trim());
    if (Number.isFinite(num) && num >= 0) {
      return Number(num.toFixed(4));
    }
  }
  return null;
}

function deepScrubAnyCostKeys<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => deepScrubAnyCostKeys(entry)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (HARD_STRIP_COST_KEY_RE.test(key)) {
      continue;
    }
    out[key] = deepScrubAnyCostKeys(entry);
  }
  return out as T;
}

function normalizeSkuMatchVerdict(raw: unknown): DamageProofSkuMatchVerdictValue {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  switch (upper) {
    case DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU:
    case 'MATCHED_ORDERED_SKU':
    case 'MATCHED':
      return DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU;
    case DamageProofSkuMatchVerdict.ILLUMINATION_SHIFT_TOLERATED:
    case 'ILLUMINATION_TOLERATED':
      return DamageProofSkuMatchVerdict.ILLUMINATION_SHIFT_TOLERATED;
    case DamageProofSkuMatchVerdict.COLOR_OR_GARMENT_MISMATCH:
    case 'COLOR_MISMATCH_SUSPECTED':
    case 'COLOR_MISMATCH':
    case 'MISMATCH':
      return DamageProofSkuMatchVerdict.COLOR_OR_GARMENT_MISMATCH;
    case DamageProofSkuMatchVerdict.REFERENCE_IMAGE_UNAVAILABLE:
    case 'NO_ORDER_SKU_REFERENCE':
    default:
      return DamageProofSkuMatchVerdict.REFERENCE_IMAGE_UNAVAILABLE;
  }
}

function normalizeElaAdvisoryFlag(raw: unknown): DamageProofElaAdvisoryFlagValue {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  switch (upper) {
    case DamageProofElaAdvisoryFlag.CLEAN_CONSISTENT_COMPRESSION:
    case 'CLEAN':
      return DamageProofElaAdvisoryFlag.CLEAN_CONSISTENT_COMPRESSION;
    case DamageProofElaAdvisoryFlag.SOCIAL_RECOMPRESSION_TOLERATED:
    case 'SOCIAL_RECOMPRESSED_CLEAN':
      return DamageProofElaAdvisoryFlag.SOCIAL_RECOMPRESSION_TOLERATED;
    case DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW:
    case 'LOCALIZED_PASTE_REVIEW_HITL':
    case 'LOCALIZED_PASTE_SUSPECTED':
      return DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW;
    default:
      return DamageProofElaAdvisoryFlag.CLEAN_CONSISTENT_COMPRESSION;
  }
}

function normalizeResolutionOptions(
  rawList: unknown,
  unitPriceVnd: number | null,
  skuMatchVerdict: DamageProofSkuMatchVerdictValue,
  elaAdvisoryFlag: DamageProofElaAdvisoryFlagValue,
): DamageProofResolutionOption[] {
  if (Array.isArray(rawList) && rawList.length > 0) {
    const mapped: DamageProofResolutionOption[] = [];
    for (const item of rawList.slice(0, 5)) {
      const rec = asPlainRecord(item);
      if (!rec) continue;
      const rawCode = String(
        rec.optionCode ?? rec.option_code ?? rec.code ?? rec.type ?? '',
      )
        .trim()
        .toUpperCase();
      const optionCode =
        rawCode === DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE
          ? DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE
          : rawCode === DamageProofResolutionOptionType.MANUAL_INSPECTION_REQUIRED
            ? DamageProofResolutionOptionType.MANUAL_INSPECTION_REQUIRED
            : DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER;

      const labelVi =
        typeof (rec.labelVi ?? rec.label_vi ?? rec.titleVi) === 'string' &&
        String(rec.labelVi ?? rec.label_vi ?? rec.titleVi).trim().length > 0
          ? String(rec.labelVi ?? rec.label_vi ?? rec.titleVi).trim()
          : optionCode === DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER
            ? 'Tặng Voucher thiện chí giữ hàng (Tiết kiệm phí ship hoàn 2 chiều)'
            : 'Thu hồi đổi mới 1-1 & hạch toán sản phẩm lỗi vào kho cách ly QUARANTINE';

      const rationaleVi =
        typeof (rec.rationaleVi ?? rec.rationale_vi ?? rec.descriptionVi ?? rec.noteVi) ===
          'string' &&
        String(
          rec.rationaleVi ?? rec.rationale_vi ?? rec.descriptionVi ?? rec.noteVi,
        ).trim().length > 0
          ? String(
              rec.rationaleVi ?? rec.rationale_vi ?? rec.descriptionVi ?? rec.noteVi,
            ).trim()
          : 'Đề xuất tham vấn HITL cho chuyên viên CSKH phê duyệt (bảo vệ biên lợi nhuận >= 15%).';

      mapped.push({
        optionCode,
        labelVi: labelVi.slice(0, 200),
        rationaleVi: rationaleVi.slice(0, 600),
        voucherAmountVnd: asNonNegInt(
          rec.voucherAmountVnd ?? rec.voucher_amount_vnd ?? rec.maxVoucherVnd,
        ),
        estimatedTwoWayShippingVnd: asNonNegInt(
          rec.estimatedTwoWayShippingVnd ??
            rec.estimated_two_way_shipping_vnd ??
            rec.twoWayReturnShipVnd,
        ),
        quarantineDisposition: Boolean(
          rec.quarantineDisposition ??
            rec.quarantine_disposition ??
            optionCode === DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE,
        ),
        isMarginOptimal: Boolean(
          rec.isMarginOptimal ?? rec.is_margin_optimal ?? rec.recommended ?? false,
        ),
        hitlApprovalRequired: true,
      });
    }
    if (mapped.length > 0) {
      return mapped;
    }
  }

  // Safe deterministic HITL 2-option fallback if upstream returned empty options array
  const requiresExtraHitlCheck =
    skuMatchVerdict === DamageProofSkuMatchVerdict.COLOR_OR_GARMENT_MISMATCH ||
    elaAdvisoryFlag === DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW;
  const conservativeVoucherVnd =
    unitPriceVnd !== null && unitPriceVnd > 0
      ? Math.min(60_000, Math.max(20_000, Math.round(unitPriceVnd * 0.08)))
      : 50_000;

  return [
    {
      optionCode: DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER,
      labelVi: 'Tặng Voucher thiện chí giữ hàng (Tiết kiệm phí ship hoàn 2 chiều)',
      rationaleVi: requiresExtraHitlCheck
        ? 'Cần CSKH kiểm tra thêm video/tem mác thực tế trước khi duyệt cấp voucher giữ hàng (đảm bảo biên lãi bảo vệ >= 15%).'
        : 'Tiết kiệm chi phí vận chuyển hoàn 2 chiều (~60.000₫) và bảo vệ biên lợi nhuận gộp >= 15%.',
      voucherAmountVnd: conservativeVoucherVnd,
      estimatedTwoWayShippingVnd: 60_000,
      quarantineDisposition: false,
      isMarginOptimal: !requiresExtraHitlCheck,
      hitlApprovalRequired: true,
    },
    {
      optionCode: DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE,
      labelVi: 'Thu hồi đổi mới 1-1 & nhập kho cách ly lỗi QUARANTINE',
      rationaleVi: requiresExtraHitlCheck
        ? 'Khuyến nghị yêu cầu khách quay video/chụp tem SKU rõ nét; khi hàng hoàn về kho bắt buộc đưa vào kho cách ly QUARANTINE để QC kiểm định.'
        : 'Áp dụng khi vết lỗi ảnh hưởng trải nghiệm mặc; thu hồi món lỗi về kho cách ly QUARANTINE và gửi sản phẩm mới 1-1.',
      voucherAmountVnd: 0,
      estimatedTwoWayShippingVnd: 60_000,
      quarantineDisposition: true,
      isMarginOptimal: requiresExtraHitlCheck,
      hitlApprovalRequired: true,
    },
  ];
}

function decodeBase64Payload(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataMatch = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/i.exec(trimmed);
  const b64 = (dataMatch?.[1] ?? trimmed).replace(/\s+/g, '');
  return Buffer.from(b64, 'base64');
}

@Injectable()
export class DamageProofOrchestratorService {
  private readonly logger: Logger = createLogger(BFF_SERVICE_NAME);

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(OmnichannelMediaIngestorService)
    private readonly mediaIngestor: OmnichannelMediaIngestorService,
  ) {}

  /**
   * Orchestrates `DAMAGE_PROOF` analysis (`CHK-12..14`):
   * 1. Resolves image bytes (either already-downloaded RAM buffer, validated base64, or Anti-SSRF CDN download).
   * 2. Resolves customer's order SKU metadata (`colorName`, `unitPriceVnd`, `imageUrl`) from `:4006`
   *    and optional internal `moving_wac_vnd` from `:4004` strictly in local RAM.
   * 3. Calls `:4009 POST /internal/forensics/analyze-damage-proof`.
   * 4. Validates/normalizes into `DamageProofForensicsReportSchema` and enforces `redactRestrictedFields()`
   *    + deep cost-key scrubbing so `0%` `WAC/COGS` can ever leak to `ORDER_STAFF` or customers!
   */
  async evaluateDamageProof(
    input: EvaluateDamageProofInput,
  ): Promise<EvaluateDamageProofResult> {
    const correlationId = input.correlationId ?? `omni-dmg-${Date.now()}`;
    const imageResolved = await this.resolveImageBytes(input, correlationId);
    const skuContext = await this.resolveOrderSkuAndInternalWac(input, correlationId);

    let referenceSkuImageBase64 =
      typeof input.referenceSkuImageBase64 === 'string' &&
      input.referenceSkuImageBase64.trim().length > 0
        ? input.referenceSkuImageBase64.trim()
        : null;

    if (
      !referenceSkuImageBase64 &&
      skuContext.imageUrl &&
      skuContext.imageUrl.startsWith('data:image/')
    ) {
      referenceSkuImageBase64 = skuContext.imageUrl;
    }

    const upstreamPayload = {
      file_base64: imageResolved.buffer.toString('base64'),
      file_name: input.fileName ?? 'damage-proof.jpg',
      mime_type: imageResolved.mimeType,
      order_code: skuContext.orderCode,
      sku_code: skuContext.skuCode,
      reference_color_name: skuContext.colorName,
      reference_sku_image_base64: referenceSkuImageBase64,
      unit_price_vnd: skuContext.unitPriceVnd,
      moving_wac_vnd: skuContext.internalMovingWacVnd,
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/internal/forensics/analyze-damage-proof`,
      body: upstreamPayload,
      correlationId,
      extraHeaders: {
        'x-internal-secret': this.config.internalServiceSecret,
      },
      timeoutMs: 15_000,
    });

    if (!upstream.ok) {
      throw new HttpException(
        createApiErrorResponse(
          upstream.status === 400
            ? ErrorCode.VALIDATION_ERROR
            : ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Không thể phân tích kiểm định ảnh báo lỗi sản phẩm (DAMAGE_PROOF) lúc này.',
          { upstreamStatus: upstream.status },
          { correlationId, service: this.config.serviceName },
        ),
        upstream.status >= 400 && upstream.status < 500
          ? upstream.status
          : HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    const rawRoot = asPlainRecord(upstream.body) ?? {};
    const rawData = asPlainRecord(rawRoot.data) ?? rawRoot;

    const normalizedReport = this.normalizeAndValidateReport(
      rawData,
      skuContext.skuCode,
      skuContext.unitPriceVnd,
    );

    // Layer-5 Defense-in-Depth: run `redactRestrictedFields` with non-cost-privileged role (`ORDER_STAFF`)
    // AND caller's actual roles + deep cost key scrubbing so 0% WAC/COGS ever escapes this boundary!
    const callerRoles =
      input.actorRoles && input.actorRoles.length > 0
        ? input.actorRoles
        : [Role.ORDER_STAFF];

    const redactedReport = deepScrubAnyCostKeys(
      redactRestrictedFields(
        redactRestrictedFields(normalizedReport, [Role.ORDER_STAFF]),
        callerRoles,
      ),
    );

    const result: EvaluateDamageProofResult = {
      orderCode: skuContext.orderCode,
      externalOrderSn: skuContext.externalOrderSn,
      resolvedSku: {
        skuCode: skuContext.skuCode,
        productName: skuContext.productName,
        colorName: skuContext.colorName,
        sizeCode: skuContext.sizeCode,
        unitPriceVnd: skuContext.unitPriceVnd,
      },
      forensicsReport: redactedReport,
    };

    this.logger.info(
      {
        orderCode: result.orderCode,
        externalOrderSn: result.externalOrderSn,
        skuCode: result.resolvedSku.skuCode,
        skuMatchVerdict: result.forensicsReport.skuMatchVerdict,
        elaAdvisoryFlag: result.forensicsReport.elaAdvisoryFlag,
        correlationId,
      },
      'Completed BFF DAMAGE_PROOF visual forensics orchestration with Layer-5 cost redaction',
    );

    return deepScrubAnyCostKeys(redactRestrictedFields(result, callerRoles));
  }

  private normalizeAndValidateReport(
    raw: Record<string, unknown>,
    fallbackSkuCode: string | null,
    unitPriceVnd: number | null,
  ): DamageProofForensicsReport {
    const skuMatchVerdict = normalizeSkuMatchVerdict(
      raw.skuMatchVerdict ?? raw.sku_match_verdict,
    );
    const elaAdvisoryFlag = normalizeElaAdvisoryFlag(
      raw.elaAdvisoryFlag ?? raw.ela_advisory_flag,
    );
    const cielabChromaDeltaE = asNonNegFloat(
      raw.cielabChromaDeltaE ?? raw.cielab_chroma_delta_e,
    );
    const localizedElaRatio =
      asNonNegFloat(raw.localizedElaRatio ?? raw.localized_ela_ratio) ?? 1.0;

    const candidate = {
      whiteBalanceNormalized: Boolean(
        raw.whiteBalanceNormalized ?? raw.white_balance_normalized ?? true,
      ),
      matchedSkuCode:
        typeof (raw.matchedSkuCode ?? raw.matched_sku_code) === 'string' &&
        String(raw.matchedSkuCode ?? raw.matched_sku_code).trim().length > 0
          ? String(raw.matchedSkuCode ?? raw.matched_sku_code).trim()
          : fallbackSkuCode,
      cielabChromaDeltaE,
      skuMatchVerdict,
      localizedElaRatio,
      elaAdvisoryFlag,
      recommendedResolutionOptions: normalizeResolutionOptions(
        raw.recommendedResolutionOptions ?? raw.recommended_resolution_options,
        unitPriceVnd,
        skuMatchVerdict,
        elaAdvisoryFlag,
      ),
      hitlOnlyNoAutoReject: true as const,
      summaryVi:
        typeof (raw.summaryVi ?? raw.summary_vi) === 'string' &&
        String(raw.summaryVi ?? raw.summary_vi).trim().length > 0
          ? String(raw.summaryVi ?? raw.summary_vi).trim().slice(0, 1000)
          : null,
      ...(asNonNegFloat(raw.processingLatencyMs ?? raw.processing_latency_ms) !== null
        ? {
            processingLatencyMs: asNonNegFloat(
              raw.processingLatencyMs ?? raw.processing_latency_ms,
            )!,
          }
        : {}),
      analyzedAt:
        typeof (raw.analyzedAt ?? raw.analyzed_at) === 'string' &&
        String(raw.analyzedAt ?? raw.analyzed_at).trim().length > 0
          ? String(raw.analyzedAt ?? raw.analyzed_at).trim()
          : new Date().toISOString(),
    };

    return DamageProofForensicsReportSchema.parse(deepScrubAnyCostKeys(candidate));
  }

  private async resolveImageBytes(
    input: EvaluateDamageProofInput,
    correlationId: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    if (Buffer.isBuffer(input.imageBuffer) && input.imageBuffer.length > 0) {
      if (input.imageBuffer.length > 5 * 1024 * 1024) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'DAMAGE_PROOF image buffer exceeds 5 MB limit.',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
          HttpStatus.PAYLOAD_TOO_LARGE,
        );
      }
      return {
        buffer: input.imageBuffer,
        mimeType: input.mimeType ?? 'image/jpeg',
      };
    }

    if (typeof input.imageBase64 === 'string' && input.imageBase64.trim().length > 0) {
      const trimmed = input.imageBase64.trim();
      if (trimmed.toLowerCase().startsWith('data:')) {
        const validated = await this.mediaIngestor.downloadMediaIntoRamOnce(
          trimmed,
          correlationId,
        );
        return { buffer: validated.buffer, mimeType: validated.mimeType };
      }
      const decoded = decodeBase64Payload(trimmed);
      if (decoded.length === 0 || decoded.length > 5 * 1024 * 1024) {
        throw new HttpException(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Invalid or oversized (> 5 MB) base64 image payload for DAMAGE_PROOF analysis.',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
          decoded.length > 5 * 1024 * 1024
            ? HttpStatus.PAYLOAD_TOO_LARGE
            : HttpStatus.BAD_REQUEST,
        );
      }
      return {
        buffer: decoded,
        mimeType: input.mimeType ?? 'image/jpeg',
      };
    }

    if (typeof input.sourceUrl === 'string' && input.sourceUrl.trim().length > 0) {
      const downloaded = await this.mediaIngestor.downloadMediaIntoRamOnce(
        input.sourceUrl.trim(),
        correlationId,
      );
      return { buffer: downloaded.buffer, mimeType: downloaded.mimeType };
    }

    throw new HttpException(
      createApiErrorResponse(
        ErrorCode.VALIDATION_ERROR,
        'Either imageBase64 or sourceUrl is required for DAMAGE_PROOF forensics evaluation.',
        undefined,
        { correlationId, service: this.config.serviceName },
      ),
      HttpStatus.BAD_REQUEST,
    );
  }

  private async resolveOrderSkuAndInternalWac(
    input: EvaluateDamageProofInput,
    correlationId: string,
  ): Promise<InternalResolvedSkuContext> {
    let orderCode =
      typeof input.orderCode === 'string' && input.orderCode.trim()
        ? input.orderCode.trim()
        : null;
    let externalOrderSn =
      typeof input.externalOrderSn === 'string' && input.externalOrderSn.trim()
        ? input.externalOrderSn.trim()
        : null;
    let skuCode =
      typeof input.skuCode === 'string' && input.skuCode.trim()
        ? input.skuCode.trim()
        : null;
    let productName: string | null = null;
    let colorName =
      typeof input.referenceColorName === 'string' && input.referenceColorName.trim()
        ? input.referenceColorName.trim()
        : null;
    let sizeCode: string | null = null;
    let imageUrl: string | null = null;
    let unitPriceVnd = asNonNegInt(input.unitPriceVnd);
    let internalMovingWacVnd: number | null = null;

    // 1. Resolve order from order-rma (:4006) via externalOrderSn or orderCode
    let matchedOrder: Record<string, unknown> | null = null;

    if (externalOrderSn) {
      const qs = new URLSearchParams({ externalOrderSn });
      if (input.platform && input.platform !== 'WEB_STOREFRONT') {
        qs.set('orderChannel', input.platform);
      }
      const extResp = await this.proxy.request({
        method: 'GET',
        url: `${this.config.orderRmaServiceUrl}/internal/orders/by-external-sn?${qs.toString()}`,
        correlationId,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
        },
        timeoutMs: 4_500,
      });
      if (extResp.ok) {
        const data =
          asPlainRecord(asPlainRecord(extResp.body)?.data) ?? asPlainRecord(extResp.body);
        matchedOrder =
          asPlainRecord(data?.order) ??
          (Array.isArray(data?.orders) ? asPlainRecord(data.orders[0]) : null);
      }
    }

    if (!matchedOrder && orderCode) {
      // Check if orderCode looks like SHP-<sn> / TTS-<sn>
      const strippedExternalSn = /^(?:SHP|TTS|ZLO|FBM)-(.+)$/i.exec(orderCode)?.[1];
      if (strippedExternalSn) {
        const extResp = await this.proxy.request({
          method: 'GET',
          url: `${this.config.orderRmaServiceUrl}/internal/orders/by-external-sn?externalOrderSn=${encodeURIComponent(strippedExternalSn)}`,
          correlationId,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
          },
          timeoutMs: 4_500,
        });
        if (extResp.ok) {
          const data =
            asPlainRecord(asPlainRecord(extResp.body)?.data) ??
            asPlainRecord(extResp.body);
          matchedOrder =
            asPlainRecord(data?.order) ??
            (Array.isArray(data?.orders) ? asPlainRecord(data.orders[0]) : null);
        }
      }

      if (!matchedOrder) {
        const ordResp = await this.proxy.request({
          method: 'GET',
          url: `${this.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(orderCode)}`,
          correlationId,
          extraHeaders: {
            'x-internal-secret': this.config.internalServiceSecret,
            'x-user-roles': Role.SUPER_ADMIN,
            'x-actor-roles': Role.SUPER_ADMIN,
            'x-portal-scope': 'ADMIN',
            'x-mfa-verified': 'true',
          },
          timeoutMs: 4_500,
        });
        if (ordResp.ok) {
          const data =
            asPlainRecord(asPlainRecord(ordResp.body)?.data) ??
            asPlainRecord(ordResp.body);
          matchedOrder = asPlainRecord(data?.order) ?? data;
        }
      }
    }

    if (matchedOrder) {
      if (typeof matchedOrder.orderCode === 'string' && matchedOrder.orderCode.trim()) {
        orderCode = matchedOrder.orderCode.trim();
      }
      if (
        !externalOrderSn &&
        typeof matchedOrder.externalOrderSn === 'string' &&
        matchedOrder.externalOrderSn.trim()
      ) {
        externalOrderSn = matchedOrder.externalOrderSn.trim();
      }

      const items = Array.isArray(matchedOrder.items)
        ? matchedOrder.items
            .map((entry) => asPlainRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null)
        : [];

      const pickedItem =
        (skuCode
          ? items.find(
              (it) =>
                String(it.skuCode ?? it.sku_code ?? '')
                  .trim()
                  .toUpperCase() === skuCode!.toUpperCase(),
            )
          : undefined) ?? items[0];

      if (pickedItem) {
        const itemSku = String(pickedItem.skuCode ?? pickedItem.sku_code ?? '').trim();
        if (!skuCode && itemSku) {
          skuCode = itemSku;
        }
        if (typeof (pickedItem.productName ?? pickedItem.product_name) === 'string') {
          productName = String(pickedItem.productName ?? pickedItem.product_name).trim();
        }
        if (
          !colorName &&
          typeof (pickedItem.colorName ?? pickedItem.color_name) === 'string'
        ) {
          colorName = String(pickedItem.colorName ?? pickedItem.color_name).trim();
        }
        if (typeof (pickedItem.sizeCode ?? pickedItem.size_code) === 'string') {
          sizeCode = String(pickedItem.sizeCode ?? pickedItem.size_code).trim();
        }
        if (typeof (pickedItem.imageUrl ?? pickedItem.image_url) === 'string') {
          imageUrl = String(pickedItem.imageUrl ?? pickedItem.image_url).trim();
        }
        if (unitPriceVnd === null) {
          unitPriceVnd = asNonNegInt(
            pickedItem.netRefundableUnitVnd ??
              pickedItem.net_refundable_unit_vnd ??
              pickedItem.unitPriceVnd ??
              pickedItem.unit_price_vnd,
          );
        }
        internalMovingWacVnd = asNonNegInt(
          pickedItem.unitCostSnapshotVnd ??
            pickedItem.unit_cost_snapshot_vnd ??
            pickedItem.weightedAvgCostVnd ??
            pickedItem.weighted_avg_cost_vnd ??
            pickedItem.wacVnd ??
            pickedItem.costPriceVnd,
        );
      }
    }

    // 2. If internal WAC is not yet known and skuCode is available, optionally query inventory (:4004) in RAM
    if (internalMovingWacVnd === null && skuCode) {
      const invResp = await this.proxy.request({
        method: 'GET',
        url: `${this.config.inventoryServiceUrl}/v1/inventory/valuations?search=${encodeURIComponent(skuCode)}`,
        correlationId,
        extraHeaders: {
          'x-internal-secret': this.config.internalServiceSecret,
          'x-user-roles': Role.SUPER_ADMIN,
          'x-actor-roles': Role.SUPER_ADMIN,
          'x-portal-scope': 'ADMIN',
          'x-mfa-verified': 'true',
        },
        timeoutMs: 3_500,
      });

      if (invResp.ok) {
        const invData =
          asPlainRecord(asPlainRecord(invResp.body)?.data) ?? asPlainRecord(invResp.body);
        const rows = Array.isArray(invData?.items)
          ? invData.items
          : Array.isArray(invData?.valuations)
            ? invData.valuations
            : [];
        for (const rawRow of rows) {
          const row = asPlainRecord(rawRow);
          if (!row) continue;
          const rowSku = String(row.skuCode ?? row.sku ?? row.skuId ?? '')
            .trim()
            .toUpperCase();
          if (rowSku && rowSku !== skuCode.toUpperCase()) {
            continue;
          }
          const candidateWac = asNonNegInt(
            row.weightedAvgCostVnd ??
              row.weighted_avg_cost_vnd ??
              row.movingWacVnd ??
              row.moving_wac_vnd ??
              row.wacVnd ??
              row.unitCostVnd,
          );
          if (candidateWac !== null && candidateWac > 0) {
            internalMovingWacVnd = candidateWac;
            break;
          }
        }
      }
    }

    return {
      orderCode,
      externalOrderSn,
      skuCode,
      productName,
      colorName,
      sizeCode,
      imageUrl,
      unitPriceVnd,
      internalMovingWacVnd,
    };
  }
}
