import * as crypto from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  asRecord,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import { HttpProxyService } from '../common/http-proxy.service';
import { stripStorefrontSensitiveFields } from '../common/sanitize';
import {
  BFF_CONFIG_TOKEN,
  isProductionRuntime,
  type BffConfig,
} from '../config/env';

const SAFE_SUPPLIER_PORTAL_ASSET_PATH_RE =
  /^\/(?:storage|products|models|media|assets|images|uploads|atelier-public)\/[^\s<>"{}|\\^`]+$/;

function hasControlOrBackslash(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) return true;
  }
  return false;
}

export function isSafeSupplierPortalAssetUrl(
  raw: string,
  isProd = isProductionRuntime(process.env.NODE_ENV ?? 'development', process.env.APP_ENV),
): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (hasControlOrBackslash(trimmed) || /(?:^|\/)\.\.(?:\/|$)/.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith('/')) {
    return !trimmed.startsWith('//') && SAFE_SUPPLIER_PORTAL_ASSET_PATH_RE.test(trimmed);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
      host === '169.254.169.254' ||
      host === '0.0.0.0' ||
      host === '::' ||
      host === 'metadata.google.internal' ||
      host === 'metadata.goog'
    ) {
      return false;
    }
    if (
      isProd &&
      (parsed.protocol !== 'https:' ||
        host === 'localhost' ||
        host === '::1' ||
        host === 'host.docker.internal' ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^127\./.test(host) ||
        /^10\./.test(host) ||
        /^192\.168\./.test(host) ||
        /^172\.(?:1[6-9]|2\d|3[01])\./.test(host))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export const SUPPLIER_PORTAL_TOKEN_RE = /^[a-f0-9]{32,128}$/i;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PORTAL_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_BASE64_STRING_CHARS =
  Math.ceil((MAX_PORTAL_IMAGE_BYTES * 4) / 3) + 256;
const MAX_VND = 50_000_000_000;

export interface ValidatedProposalColor {
  name: string;
  hex?: string;
}

export interface ValidatedProposalPriceTier {
  minQty: number;
  maxQty?: number | null;
  unitCostVnd: number;
}

export interface ValidatedSupplierProposalItem {
  productName: string;
  categoryId?: string | null;
  categorySlug: string;
  fabricComposition?: string | null;
  supplierSkuCode?: string | null;
  proposedUnitCostVnd: number;
  moq: number;
  readyStockQty: number;
  leadTimeDays: number;
  colors: ValidatedProposalColor[];
  sizes: string[];
  priceTiers?: ValidatedProposalPriceTier[];
  primaryImageUrl?: string | null;
  supplierNote?: string | null;
}

export type ValidationResult<T> =
  | { success: true; data: T }
  | { success: false; issues: string[] };

function parseBoundedInt(
  val: unknown,
  min: number,
  max: number,
  defaultVal?: number,
): number | null {
  if ((val === undefined || val === null || val === '') && defaultVal !== undefined) {
    return defaultVal;
  }
  const n = Number(val);
  if (!Number.isInteger(n) || n < min || n > max) {
    return null;
  }
  return n;
}

export function validateSupplierProposalItem(
  raw: unknown,
  prefix = '',
): ValidationResult<ValidatedSupplierProposalItem> {
  const obj = asRecord(raw);
  if (!obj) {
    return { success: false, issues: [`${prefix}Dữ liệu mẫu không phải đối tượng hợp lệ.`] };
  }
  const issues: string[] = [];

  const productName =
    typeof obj.productName === 'string' ? obj.productName.trim() : '';
  if (productName.length < 2 || productName.length > 200) {
    issues.push(`${prefix}productName phải từ 2 đến 200 ký tự.`);
  }

  let categoryId: string | null | undefined;
  if (obj.categoryId !== undefined && obj.categoryId !== null && obj.categoryId !== '') {
    const cid = typeof obj.categoryId === 'string' ? obj.categoryId.trim() : '';
    if (!UUID_RE.test(cid)) {
      issues.push(`${prefix}categoryId không phải UUID hợp lệ.`);
    } else {
      categoryId = cid;
    }
  } else if (obj.categoryId === null) {
    categoryId = null;
  }

  const categorySlug =
    typeof obj.categorySlug === 'string' ? obj.categorySlug.trim() : '';
  if (categorySlug.length < 1 || categorySlug.length > 80) {
    issues.push(`${prefix}categorySlug phải từ 1 đến 80 ký tự.`);
  }

  const fabricComposition =
    obj.fabricComposition === undefined || obj.fabricComposition === null
      ? null
      : typeof obj.fabricComposition === 'string'
        ? obj.fabricComposition.trim()
        : '';
  if (fabricComposition && fabricComposition.length > 300) {
    issues.push(`${prefix}fabricComposition tối đa 300 ký tự.`);
  }

  const supplierSkuCode =
    obj.supplierSkuCode === undefined || obj.supplierSkuCode === null
      ? null
      : typeof obj.supplierSkuCode === 'string'
        ? obj.supplierSkuCode.trim()
        : '';
  if (supplierSkuCode && supplierSkuCode.length > 80) {
    issues.push(`${prefix}supplierSkuCode tối đa 80 ký tự.`);
  }

  const proposedUnitCostVnd = parseBoundedInt(obj.proposedUnitCostVnd, 1, MAX_VND);
  if (proposedUnitCostVnd === null) {
    issues.push(`${prefix}proposedUnitCostVnd phải là số nguyên dương.`);
  }

  const moq = parseBoundedInt(obj.moq, 1, 1_000_000, 10);
  if (moq === null) {
    issues.push(`${prefix}moq phải >= 1.`);
  }

  const readyStockQty = parseBoundedInt(obj.readyStockQty, 0, 10_000_000, 0);
  if (readyStockQty === null) {
    issues.push(`${prefix}readyStockQty phải >= 0.`);
  }

  const leadTimeDays = parseBoundedInt(obj.leadTimeDays, 1, 180, 7);
  if (leadTimeDays === null) {
    issues.push(`${prefix}leadTimeDays phải từ 1 đến 180 ngày.`);
  }

  const colors: ValidatedProposalColor[] = [];
  if (!Array.isArray(obj.colors) || obj.colors.length < 1 || obj.colors.length > 12) {
    issues.push(`${prefix}colors phải gồm 1 đến 12 màu.`);
  } else {
    for (const c of obj.colors) {
      const cObj = asRecord(c);
      const name = typeof cObj?.name === 'string' ? cObj.name.trim() : '';
      if (!name || name.length > 80) {
        issues.push(`${prefix}Tên màu không hợp lệ.`);
        continue;
      }
      const hex =
        typeof cObj?.hex === 'string' && cObj.hex.trim()
          ? cObj.hex.trim()
          : undefined;
      if (hex && (hex.length < 4 || hex.length > 16)) {
        issues.push(`${prefix}Mã màu hex không hợp lệ.`);
        continue;
      }
      colors.push(hex ? { name, hex } : { name });
    }
  }

  const sizes: string[] = [];
  if (!Array.isArray(obj.sizes) || obj.sizes.length < 1 || obj.sizes.length > 16) {
    issues.push(`${prefix}sizes phải gồm 1 đến 16 kích cỡ.`);
  } else {
    for (const s of obj.sizes) {
      const sVal = typeof s === 'string' ? s.trim() : '';
      if (!sVal || sVal.length > 24) {
        issues.push(`${prefix}Kích cỡ không hợp lệ.`);
        continue;
      }
      sizes.push(sVal);
    }
  }

  let priceTiers: ValidatedProposalPriceTier[] | undefined;
  if (obj.priceTiers !== undefined && obj.priceTiers !== null) {
    if (!Array.isArray(obj.priceTiers) || obj.priceTiers.length > 10) {
      issues.push(`${prefix}priceTiers tối đa 10 bậc giá.`);
    } else {
      priceTiers = [];
      for (const t of obj.priceTiers) {
        const tObj = asRecord(t);
        const minQty = parseBoundedInt(tObj?.minQty, 1, 1_000_000);
        const unitCostVnd = parseBoundedInt(tObj?.unitCostVnd, 1, MAX_VND);
        const maxQty =
          tObj?.maxQty === undefined || tObj?.maxQty === null
            ? null
            : parseBoundedInt(tObj.maxQty, 1, 1_000_000);
        if (
          minQty === null ||
          unitCostVnd === null ||
          (tObj?.maxQty !== undefined && tObj?.maxQty !== null && maxQty === null)
        ) {
          issues.push(`${prefix}Bậc giá MOQ không hợp lệ.`);
          continue;
        }
        priceTiers.push({ minQty, maxQty, unitCostVnd });
      }
    }
  }

  const primaryImageUrl =
    obj.primaryImageUrl === undefined || obj.primaryImageUrl === null
      ? null
      : typeof obj.primaryImageUrl === 'string'
        ? obj.primaryImageUrl.trim() || null
        : '';
  if (typeof primaryImageUrl === 'string' && primaryImageUrl.length > 2048) {
    issues.push(`${prefix}primaryImageUrl tối đa 2048 ký tự.`);
  } else if (
    typeof primaryImageUrl === 'string' &&
    primaryImageUrl.length > 0 &&
    !isSafeSupplierPortalAssetUrl(primaryImageUrl)
  ) {
    issues.push(
      `${prefix}primaryImageUrl chỉ chấp nhận http(s):// an toàn hoặc đường dẫn nội bộ (/storage/..., /products/..., /models/...).`,
    );
  }

  const supplierNote =
    obj.supplierNote === undefined || obj.supplierNote === null
      ? null
      : typeof obj.supplierNote === 'string'
        ? obj.supplierNote.trim() || null
        : '';
  if (typeof supplierNote === 'string' && supplierNote.length > 1000) {
    issues.push(`${prefix}supplierNote tối đa 1000 ký tự.`);
  }

  if (
    issues.length > 0 ||
    proposedUnitCostVnd === null ||
    moq === null ||
    readyStockQty === null ||
    leadTimeDays === null
  ) {
    return { success: false, issues };
  }

  return {
    success: true,
    data: {
      productName,
      ...(categoryId !== undefined ? { categoryId } : {}),
      categorySlug,
      ...(fabricComposition ? { fabricComposition } : {}),
      ...(supplierSkuCode ? { supplierSkuCode } : {}),
      proposedUnitCostVnd,
      moq,
      readyStockQty,
      leadTimeDays,
      colors,
      sizes,
      ...(priceTiers ? { priceTiers } : {}),
      ...(primaryImageUrl ? { primaryImageUrl } : {}),
      ...(supplierNote ? { supplierNote } : {}),
    },
  };
}

export function validateProposalBatchOrSingle(
  raw: unknown,
): ValidationResult<
  ValidatedSupplierProposalItem | { items: ValidatedSupplierProposalItem[] }
> {
  const obj = asRecord(raw);
  if (!obj) {
    return { success: false, issues: ['Payload không phải JSON hợp lệ.'] };
  }
  if (obj.items !== undefined) {
    if (!Array.isArray(obj.items) || obj.items.length < 1 || obj.items.length > 50) {
      return {
        success: false,
        issues: ['Danh sách items phải có từ 1 đến 50 mẫu chào hàng.'],
      };
    }
    const items: ValidatedSupplierProposalItem[] = [];
    const allIssues: string[] = [];
    obj.items.forEach((entry, idx) => {
      const res = validateSupplierProposalItem(entry, `Dòng #${idx + 1}: `);
      if (res.success) {
        items.push(res.data);
      } else {
        allIssues.push(...res.issues);
      }
    });
    if (allIssues.length > 0) {
      return { success: false, issues: allIssues };
    }
    return { success: true, data: { items } };
  }
  return validateSupplierProposalItem(obj);
}

export interface DetectedPortalImage {
  valid: true;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  ext: 'jpg' | 'png' | 'webp';
}

export function detectPortalImageMagicBytes(
  buf: Buffer,
): DetectedPortalImage | { valid: false } {
  if (buf.length < 12) {
    return { valid: false };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { valid: true, mimeType: 'image/jpeg', ext: 'jpg' };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { valid: true, mimeType: 'image/png', ext: 'png' };
  }
  if (
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { valid: true, mimeType: 'image/webp', ext: 'webp' };
  }
  return { valid: false };
}

function decodeBase64Payload(raw: string): Buffer | null {
  const trimmed = raw.trim();
  const commaIdx = trimmed.indexOf(',');
  const payload =
    trimmed.startsWith('data:') && commaIdx > 0
      ? trimmed.slice(commaIdx + 1).trim()
      : trimmed;
  const normalized = payload.replace(/\s+/g, '');
  if (!normalized || !/^[A-Za-z0-9+/=_-]+$/.test(normalized)) {
    return null;
  }
  try {
    return Buffer.from(normalized, 'base64');
  } catch {
    return null;
  }
}

function unwrapUpstreamData(body: unknown): Record<string, unknown> | null {
  const root = asRecord(body);
  if (!root) return null;
  return root.data !== undefined ? asRecord(root.data) : root;
}

function extractCategoriesList(
  body: unknown,
): Array<{ id: string; name: string; slug: string }> {
  const root = asRecord(body);
  const rawList = Array.isArray(root?.data)
    ? root.data
    : Array.isArray(body)
      ? body
      : Array.isArray(asRecord(root?.data)?.items)
        ? (asRecord(root?.data)?.items as unknown[])
        : [];
  const categories: Array<{ id: string; name: string; slug: string }> = [];
  for (const entry of rawList) {
    const rec = asRecord(entry);
    if (!rec || rec.isActive === false) continue;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
    if (id && name && slug) {
      categories.push({ id, name, slug });
    }
  }
  return categories;
}

function sanitizePublicSupplier(raw: unknown): Record<string, unknown> | null {
  const sup = asRecord(raw);
  if (!sup) return null;
  return {
    id: typeof sup.id === 'string' ? sup.id : '',
    code: typeof sup.code === 'string' ? sup.code : '',
    name: typeof sup.name === 'string' ? sup.name : '',
    legalName: typeof sup.legalName === 'string' ? sup.legalName : null,
    contactName: typeof sup.contactName === 'string' ? sup.contactName : null,
    leadTimeDays:
      typeof sup.leadTimeDays === 'number' && Number.isFinite(sup.leadTimeDays)
        ? sup.leadTimeDays
        : 7,
    paymentTermCode:
      typeof sup.paymentTermCode === 'string' ? sup.paymentTermCode : null,
  };
}

@Controller([
  'api/v1/public/supplier-portal',
  'bff/v1/public/supplier-portal',
])
export class PublicSupplierPortalController {
  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
  ) {}

  private get inventoryBaseUrl(): string {
    return (
      this.config.upstreams?.inventoryUrl || this.config.inventoryServiceUrl
    );
  }

  private buildInternalHeaders(): Record<string, string> {
    return {
      'x-internal-secret': this.config.internalServiceSecret,
    };
  }

  private validateTokenOrSend400(
    rawToken: string,
    res: Response,
    correlationId: string,
  ): string | null {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!SUPPLIER_PORTAL_TOKEN_RE.test(token)) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Liên kết chào mẫu không đúng định dạng bảo mật. Vui lòng kiểm tra lại đường dẫn được cấp qua Zalo.',
          { field: 'token' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return null;
    }
    return token;
  }

  private sendUpstreamPortalError(
    res: Response,
    status: number,
    correlationId: string,
    fallbackMessage: string,
    upstreamBody?: unknown,
  ): void {
    const root = asRecord(upstreamBody);
    const errObj = asRecord(root?.error);
    const rawMsg =
      (typeof errObj?.message === 'string' && errObj.message.trim()) ||
      (typeof root?.message === 'string' && root.message.trim()) ||
      '';
    const httpStatus =
      status >= 400 && status < 600 ? status : HttpStatus.BAD_GATEWAY;
    const code =
      httpStatus === HttpStatus.NOT_FOUND
        ? ErrorCode.NOT_FOUND
        : httpStatus === HttpStatus.UNAUTHORIZED
          ? ErrorCode.UNAUTHORIZED
          : httpStatus === HttpStatus.FORBIDDEN
            ? ErrorCode.FORBIDDEN
            : httpStatus === HttpStatus.BAD_REQUEST
              ? ErrorCode.VALIDATION_ERROR
              : ErrorCode.DEPENDENCY_UNAVAILABLE;
    const message =
      httpStatus === HttpStatus.NOT_FOUND ||
      httpStatus === HttpStatus.UNAUTHORIZED ||
      httpStatus === HttpStatus.FORBIDDEN
        ? 'Liên kết chào mẫu không hợp lệ, đã hết hạn hoặc đã được thu hồi. Vui lòng liên hệ bộ phận thu mua TryVibe qua Zalo để nhận liên kết mới.'
        : rawMsg || fallbackMessage;

    res.setHeader('Cache-Control', 'no-store');
    res.status(httpStatus).json(
      createApiErrorResponse(code, message, undefined, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  @Get(':token')
  async getPublicSupplierPortal(
    @Param('token') rawToken: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const token = this.validateTokenOrSend400(rawToken, res, correlationId);
    if (!token) return;

    const [portalRes, categoriesRes] = await Promise.all([
      this.proxy.request({
        method: 'GET',
        url: `${this.inventoryBaseUrl}/v1/procurement/public-portal/${encodeURIComponent(token)}`,
        correlationId,
        extraHeaders: this.buildInternalHeaders(),
        timeoutMs: 8000,
      }),
      this.proxy.request({
        method: 'GET',
        url: `${this.config.upstreams.catalogLookbookUrl}/v1/catalog/categories`,
        correlationId,
        extraHeaders: this.buildInternalHeaders(),
        timeoutMs: 6000,
      }),
    ]);

    if (!portalRes.ok) {
      this.sendUpstreamPortalError(
        res,
        portalRes.status,
        correlationId,
        'Không thể tải thông tin cổng đối tác cung ứng.',
        portalRes.body,
      );
      return;
    }

    const portalData = unwrapUpstreamData(portalRes.body) ?? {};
    const supplier = sanitizePublicSupplier(portalData.supplier);
    const openRfqs = Array.isArray(portalData.openRfqs)
      ? portalData.openRfqs.map((item) => stripStorefrontSensitiveFields(item))
      : [];
    const proposals = Array.isArray(portalData.proposals)
      ? portalData.proposals
      : [];
    const categories = categoriesRes.ok
      ? extractCategoriesList(categoriesRes.body)
      : [];

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(
        {
          supplier,
          openRfqs,
          proposals,
          categories,
        },
        { correlationId, service: this.config.serviceName },
      ),
    );
  }

  @Post(':token/proposals')
  @HttpCode(HttpStatus.CREATED)
  async submitPublicProposals(
    @Param('token') rawToken: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const token = this.validateTokenOrSend400(rawToken, res, correlationId);
    if (!token) return;

    const parsed = validateProposalBatchOrSingle(body);
    if (!parsed.success) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin đề xuất mẫu sản phẩm chưa đầy đủ hoặc không hợp lệ. Vui lòng kiểm tra tên mẫu, danh mục, bảng màu, kích cỡ và đơn giá sỉ.',
          { issues: parsed.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.inventoryBaseUrl}/v1/procurement/public-portal/${encodeURIComponent(token)}/proposals`,
      body: parsed.data,
      correlationId,
      extraHeaders: this.buildInternalHeaders(),
      timeoutMs: 10_000,
    });

    if (!upstream.ok) {
      this.sendUpstreamPortalError(
        res,
        upstream.status,
        correlationId,
        'Không thể ghi nhận đề xuất mẫu sản phẩm.',
        upstream.body,
      );
      return;
    }

    const resultData = unwrapUpstreamData(upstream.body) ?? upstream.body;
    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.CREATED).json(
      createApiResponse(resultData, {
        correlationId,
        service: this.config.serviceName,
      }),
    );
  }

  @Post(':token/upload-image')
  @HttpCode(HttpStatus.OK)
  async uploadPublicProposalImage(
    @Param('token') rawToken: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const token = this.validateTokenOrSend400(rawToken, res, correlationId);
    if (!token) return;

    // 1. Verify token is active & unrevoked BEFORE accepting or uploading any file bytes
    const verifyRes = await this.proxy.request({
      method: 'GET',
      url: `${this.inventoryBaseUrl}/v1/procurement/public-portal/${encodeURIComponent(token)}`,
      correlationId,
      extraHeaders: this.buildInternalHeaders(),
      timeoutMs: 6000,
    });
    if (!verifyRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.FORBIDDEN).json(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Liên kết chào mẫu không hợp lệ hoặc đã bị thu hồi — không thể tải ảnh lên.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    // 2. Validate JSON body & binary size <= 5MB
    const bodyObj = asRecord(body);
    const fileName =
      typeof bodyObj?.fileName === 'string' ? bodyObj.fileName.trim() : '';
    const dataBase64 =
      typeof bodyObj?.dataBase64 === 'string' ? bodyObj.dataBase64.trim() : '';
    if (
      !fileName ||
      fileName.length > 180 ||
      dataBase64.length < 16 ||
      dataBase64.length > MAX_BASE64_STRING_CHARS
    ) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Dữ liệu ảnh tải lên không hợp lệ hoặc vượt quá giới hạn 5MB.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const fileBuffer = decodeBase64Payload(dataBase64);
    if (!fileBuffer || fileBuffer.length === 0) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Chuỗi dữ liệu ảnh Base64 không hợp lệ.',
          undefined,
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }
    if (fileBuffer.length > MAX_PORTAL_IMAGE_BYTES) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.PAYLOAD_TOO_LARGE).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Kích thước ảnh mẫu vượt quá giới hạn tối đa 5MB.',
          { maxBytes: MAX_PORTAL_IMAGE_BYTES, actualBytes: fileBuffer.length },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    // 3. Strict magic-byte check: PNG, JPEG, WEBP ONLY (rejects SVG/HTML/EXE)
    const detected = detectPortalImageMagicBytes(fileBuffer);
    if (!detected.valid) {
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.INVALID_MAGIC_BYTES,
          'Định dạng tệp không được hỗ trợ: chỉ chấp nhận ảnh chụp thực tế JPEG, PNG hoặc WEBP.',
          { reason: 'INVALID_MAGIC_BYTES' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const verifyData = unwrapUpstreamData(verifyRes.body);
    const supplierRec = asRecord(verifyData?.supplier);
    const supplierId =
      typeof supplierRec?.id === 'string' && supplierRec.id.trim()
        ? supplierRec.id.trim()
        : null;

    const baseSafe = fileName
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 48);
    const normalizedFileName = `supplier-sample-${baseSafe || crypto.randomUUID().slice(0, 8)}.${detected.ext}`;

    const mediaRes = await this.proxy.request({
      method: 'POST',
      url: `${this.config.upstreams.mediaPipelineUrl}/v1/media/upload`,
      body: {
        assetType: 'LOOKBOOK_PHOTO',
        fileName: normalizedFileName,
        mimeType: detected.mimeType,
        fileBase64: fileBuffer.toString('base64'),
        ...(supplierId ? { supplierId } : {}),
      },
      contentType: 'application/json',
      correlationId,
      timeoutMs: 25_000,
      extraHeaders: this.buildInternalHeaders(),
    });

    if (!mediaRes.ok) {
      this.sendUpstreamPortalError(
        res,
        mediaRes.status,
        correlationId,
        'Không thể lưu ảnh mẫu lên hệ thống lưu trữ TryVibe.',
        mediaRes.body,
      );
      return;
    }

    const mediaAsset = unwrapUpstreamData(mediaRes.body) ?? {};
    const bucketName =
      typeof mediaAsset.bucketName === 'string' && mediaAsset.bucketName.trim()
        ? mediaAsset.bucketName.trim()
        : 'atelier-public';
    const objectKey =
      typeof mediaAsset.originalKey === 'string' && mediaAsset.originalKey.trim()
        ? mediaAsset.originalKey.trim()
        : '';
    const variants = asRecord(mediaAsset.variants) ?? {};
    const previewEntry =
      variants.preview_url ?? variants['720w'] ?? variants['480w'];
    const variantUrl =
      typeof previewEntry === 'string'
        ? previewEntry
        : typeof asRecord(previewEntry)?.url === 'string'
          ? String(asRecord(previewEntry)?.url)
          : '';
    const resolvedUrl =
      (typeof mediaAsset.publicUrl === 'string' &&
        mediaAsset.publicUrl.trim()) ||
      (typeof mediaAsset.url === 'string' && mediaAsset.url.trim()) ||
      variantUrl ||
      (objectKey
        ? `${this.config.minioPublicUrl}/${encodeURIComponent(bucketName)}/${objectKey
            .split('/')
            .map((seg) => encodeURIComponent(seg))
            .join('/')}`
        : '');

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(
        {
          url: resolvedUrl,
          mediaUrl: resolvedUrl,
          mimeType: detected.mimeType,
          sizeBytes: fileBuffer.length,
        },
        { correlationId, service: this.config.serviceName },
      ),
    );
  }
}
