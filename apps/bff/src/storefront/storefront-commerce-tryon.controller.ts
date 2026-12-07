import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { createDecartClient } from '@decartai/sdk';
import {
  createApiErrorResponse,
  DECART_DEFAULT_VTON_MODEL,
  DECART_FREE_SETUP_URL,
  ErrorCode,
  FAL_BILLING_SETUP_URL,
  FAL_DEFAULT_REALTIME_VTON_MODEL,
  isSanitizedTryOnResultUrl,
  LookbookGenerateRequestSchema,
  ParseMultilayerRequestSchema,
  Permission,
  Role,
  TRYON_DEFAULT_MAX_STREAM_SECONDS,
  TRYON_DEFAULT_RETENTION_SECONDS,
  TRYON_STREAM_MAX_SECONDS,
  TRYON_ZERO_TRUST_SHIELDS,
  TryOnCapabilitiesSchema,
  TryOnMotionClipRequestSchema,
  TryOnMultiLayerScanRequestSchema,
  TryOnProviderTier,
  TryOnStreamOfferSchema,
  TryOnStreamTokenRequestSchema,
  TryOnVisionInspectRequestSchema,
  type JwtAccessPayload,
  type LiveVideoProvider,
  type TryOnCapabilitiesDTO,
  type TryOnStreamTokenResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Response } from 'express';
import {
  collectRawRequestBody,
  HttpProxyService,
  type ProxyResponseResult,
} from '../common/http-proxy.service';
import {
  buildCanonicalQueryString,
  redactBffLayer5Fields,
  stripStorefrontSensitiveFields,
} from '../common/sanitize';
import { BFF_CONFIG_TOKEN, type BffConfig } from '../config/env';
import {
  CurrentUser,
  RequireAnyPermission,
  type AuthenticatedRequest,
} from '../security/auth-types';
import {
  AdminPortalGuard,
  buildPrivacyConsentRequiredException,
  CustomerAuthGuard,
  hasValidPrivacyConsent,
  JwtAuthGuard,
  PrivacyConsentAndRoomAuthGuard,
  type BufferedTryOnRequest,
} from '../security/guards';
import { JwtVerifierService } from '../security/jwt-verifier.service';
import { isLoadTestBypassAllowed } from '../security/client-ip';
import { validateLiveVideoTunnelUrl } from '../admin/admin-live-video-tunnel.controller';

type TryOnLightingPreset = 'morning' | 'atelier' | 'evening';

const TRYON_LIGHTING_PRESETS: ReadonlySet<TryOnLightingPreset> = new Set([
  'morning',
  'atelier',
  'evening',
]);
const TRYON_CAPABILITIES_TIMEOUT_MS = 5_000;
const TRYON_SYNTHESIZE_TIMEOUT_MS = 105_000;
const TRYON_PARSE_MULTILAYER_TIMEOUT_MS = 25_000;
const TRYON_GARMENT_SCAN_TIMEOUT_MS = 15_000;
const TRYON_ANIMATE_STILL_TIMEOUT_MS = 45_000;
const TRYON_ANIMATE_STILL_CLOUD_I2V_TIMEOUT_MS = 95_000;
const TRYON_MULTI_LAYER_SCAN_TIMEOUT_MS = 25_000;
const TRYON_VISION_INSPECT_TIMEOUT_MS = 22_000;
const TRYON_GARMENT_SCAN_MAX_JSON_BYTES = 12 * 1024 * 1024;
const TRYON_ANIMATE_STILL_MAX_JSON_BYTES = 12 * 1024 * 1024;
const TRYON_VISION_MAX_PAYLOAD_BYTES = 10 * 1024 * 1024;
const TRYON_STREAM_OFFER_TIMEOUT_MS = 15_000;
const TRYON_STREAM_MOTION_CLIP_TIMEOUT_MS = 65_000;
const TRYON_STREAM_TOKEN_TIMEOUT_MS = 10_000;
const TRYON_REMOTE_GPU_HEALTH_TIMEOUT_MS = 4_000;
const TRYON_STREAM_TOKEN_TTL_SECONDS = 60;
const TRYON_STREAM_OWNERSHIP_TIMEOUT_MS = 3_000;
const TRYON_LOOKBOOK_GENERATE_TIMEOUT_MS = 110_000;
const TRYON_DEMAND_SIGNALS_TIMEOUT_MS = 10_000;
const TRYON_SIGNAL_TIMEOUT_MS = 5_000;

const TRYON_PARSE_RATE_LIMIT_MAX = 20;
const TRYON_MULTI_LAYER_SCAN_RATE_LIMIT_MAX = 20;
const TRYON_GARMENT_SCAN_RATE_LIMIT_MAX = 30;
const TRYON_ANIMATE_STILL_RATE_LIMIT_MAX = 20;
const TRYON_VISION_INSPECT_RATE_LIMIT_MAX = 24;
const TRYON_PARSE_RATE_LIMIT_WINDOW_MS = 60_000;

type TryOnGarmentScanSlot = 'upper' | 'lower' | 'onePiece' | 'outerwear';
const TRYON_GARMENT_SCAN_SLOTS: ReadonlySet<TryOnGarmentScanSlot> = new Set([
  'upper',
  'lower',
  'onePiece',
  'outerwear',
]);

function normalizeBffGarmentScanSlot(
  rawSlot: unknown,
): TryOnGarmentScanSlot | null | 'INVALID' {
  if (rawSlot === undefined || rawSlot === null) {
    return null;
  }
  if (typeof rawSlot !== 'string') {
    return 'INVALID';
  }
  const trimmed = rawSlot.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (TRYON_GARMENT_SCAN_SLOTS.has(trimmed as TryOnGarmentScanSlot)) {
    return trimmed as TryOnGarmentScanSlot;
  }
  const lower = trimmed.toLowerCase().replace(/-/g, '_');
  if (lower === 'upper' || lower === 'top') {
    return 'upper';
  }
  if (lower === 'lower' || lower === 'bottom' || lower === 'pants' || lower === 'skirt') {
    return 'lower';
  }
  if (lower === 'onepiece' || lower === 'one_piece' || lower === 'overall' || lower === 'dress') {
    return 'onePiece';
  }
  if (lower === 'outerwear' || lower === 'jacket' || lower === 'coat' || lower === 'blazer') {
    return 'outerwear';
  }
  return 'INVALID';
}

type TryOnMotionReelPreset = 'editorial_sway' | 'runway_zoom' | 'gentle_breeze';
type TryOnMotionReelClothType = 'upper' | 'lower' | 'overall' | 'outerwear' | 'ao_dai';
type TryOnMotionReelMode = 'offline_2_5d' | 'cloud_i2v' | 'auto';

const TRYON_MOTION_REEL_PRESETS: ReadonlySet<TryOnMotionReelPreset> = new Set([
  'editorial_sway',
  'runway_zoom',
  'gentle_breeze',
]);

const TRYON_MOTION_REEL_MODES: ReadonlySet<TryOnMotionReelMode> = new Set([
  'offline_2_5d',
  'cloud_i2v',
  'auto',
]);

function normalizeBffMotionReelMode(
  rawMode: unknown,
): TryOnMotionReelMode | null | 'INVALID' {
  if (rawMode === undefined || rawMode === null) {
    return null;
  }
  if (typeof rawMode !== 'string') {
    return 'INVALID';
  }
  const cleaned = rawMode.trim().toLowerCase().replace(/-/g, '_');
  if (cleaned.length === 0) {
    return null;
  }
  return TRYON_MOTION_REEL_MODES.has(cleaned as TryOnMotionReelMode)
    ? (cleaned as TryOnMotionReelMode)
    : 'INVALID';
}

function normalizeBffMotionReelPreset(
  rawPreset: unknown,
): TryOnMotionReelPreset | 'INVALID' {
  if (rawPreset === undefined || rawPreset === null) {
    return 'editorial_sway';
  }
  if (typeof rawPreset !== 'string') {
    return 'INVALID';
  }
  const cleaned = rawPreset.trim().toLowerCase().replace(/-/g, '_');
  if (cleaned.length === 0) {
    return 'editorial_sway';
  }
  return TRYON_MOTION_REEL_PRESETS.has(cleaned as TryOnMotionReelPreset)
    ? (cleaned as TryOnMotionReelPreset)
    : 'INVALID';
}

function normalizeBffMotionReelClothType(
  rawClothType: unknown,
): TryOnMotionReelClothType | 'INVALID' {
  if (rawClothType === undefined || rawClothType === null) {
    return 'upper';
  }
  if (typeof rawClothType !== 'string') {
    return 'INVALID';
  }
  const cleaned = rawClothType.trim().toLowerCase().replace(/-/g, '_');
  if (cleaned.length === 0) {
    return 'upper';
  }
  if (cleaned === 'upper' || cleaned === 'top' || cleaned === 'tops') {
    return 'upper';
  }
  if (cleaned === 'lower' || cleaned === 'bottom' || cleaned === 'pants' || cleaned === 'skirt') {
    return 'lower';
  }
  if (
    cleaned === 'overall' ||
    cleaned === 'onepiece' ||
    cleaned === 'one_piece' ||
    cleaned === 'dress'
  ) {
    return 'overall';
  }
  if (
    cleaned === 'outerwear' ||
    cleaned === 'jacket' ||
    cleaned === 'coat' ||
    cleaned === 'blazer'
  ) {
    return 'outerwear';
  }
  if (cleaned === 'ao_dai' || cleaned === 'aodai') {
    return 'ao_dai';
  }
  return 'INVALID';
}
const TRYON_STREAM_RATE_LIMIT_MAX = 15;
const TRYON_STREAM_RATE_LIMIT_WINDOW_MS = 60_000;
const TRYON_MOTION_CLIP_RATE_LIMIT_MAX = 10;
const TRYON_MOTION_CLIP_RATE_LIMIT_WINDOW_MS = 60_000;
const TRYON_STREAM_TOKEN_RATE_LIMIT_MAX = 6;
const TRYON_STREAM_TOKEN_RATE_LIMIT_WINDOW_MS = 60_000;
const TRYON_STREAM_DEFAULT_DAILY_LIMIT = 12;
const STREAM_OWNER_TTL_MS = 15 * 60_000;
const VALID_STREAM_SESSION_ID_RE = /^[A-Za-z0-9._-]{3,128}$/;

const SECRET_RESPONSE_KEYS = new Set([
  'workersecret',
  'internalsecret',
  'x-tryon-worker-secret',
  'x_tryon_worker_secret',
  'x-internal-secret',
  'x_internal_secret',
  'remotestreamtoken',
  'remote_stream_token',
  'remotestreamvtonsecret',
  'remote_stream_vton_secret',
  'remotestreamvtonurl',
  'remote_stream_vton_url',
  'workerendpoint',
  'worker_endpoint',
  'internalurl',
  'internal_url',
  'apikey',
  'api_key',
  'masterapikey',
  'master_api_key',
  'decartapikey',
  'decart_api_key',
  'falkey',
  'fal_key',
  'secret',
  'authorization',
]);

const STREAM_TOKEN_SECRET_RESPONSE_KEYS = new Set([
  'workersecret',
  'internalsecret',
  'x-tryon-worker-secret',
  'x_tryon_worker_secret',
  'x-internal-secret',
  'x_internal_secret',
  'remotestreamtoken',
  'remote_stream_token',
  'remotestreamvtonsecret',
  'remote_stream_vton_secret',
  'remotestreamvtonurl',
  'remote_stream_vton_url',
  'workerendpoint',
  'worker_endpoint',
  'internalurl',
  'internal_url',
  'masterapikey',
  'master_api_key',
  'decartapikey',
  'decart_api_key',
  'falkey',
  'fal_key',
  'secret',
  'authorization',
]);

function scrubSecretText(
  raw: string,
  secrets: readonly (string | undefined)[],
): string {
  let sanitized = raw;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      sanitized = sanitized.split(trimmed).join('[REDACTED]');
    }
  }
  return sanitized
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/x-api-key['":\s=]+[A-Za-z0-9._\-+/=]{8,}/gi, 'x-api-key=[REDACTED]');
}

function stripStreamTokenSecrets(
  value: unknown,
  masterSecrets: readonly (string | undefined)[],
  depth = 0,
): unknown {
  if (depth > 8 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return scrubSecretText(value, masterSecrets);
  }
  if (typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      stripStreamTokenSecrets(item, masterSecrets, depth + 1),
    );
  }
  const output: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.trim().toLowerCase();
    if (
      STREAM_TOKEN_SECRET_RESPONSE_KEYS.has(normalized) ||
      normalized.endsWith('secret')
    ) {
      continue;
    }
    if (
      (normalized === 'apikey' || normalized === 'api_key') &&
      typeof val === 'string'
    ) {
      const trimmedVal = val.trim();
      const matchesMaster = masterSecrets.some((secret) => {
        const s = secret?.trim();
        return Boolean(s && s.length >= 6 && (trimmedVal === s || trimmedVal.includes(s)));
      });
      if (matchesMaster) {
        continue;
      }
    }
    output[key] = stripStreamTokenSecrets(val, masterSecrets, depth + 1);
  }
  return output;
}

function timingSafeOwnerStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function stripInternalWorkerSecrets(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripInternalWorkerSecrets(item, depth + 1));
  }
  const output: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.trim().toLowerCase();
    if (SECRET_RESPONSE_KEYS.has(normalized) || normalized.endsWith('secret')) {
      continue;
    }
    output[key] = stripInternalWorkerSecrets(val, depth + 1);
  }
  return output;
}

interface TryOnConversionSignalMetadata {
  productId: string;
  skuId?: string;
  variantId?: string;
  skuCode?: string;
  sizeCode?: string;
  sessionId?: string;
}

const TRYON_SLOT_TO_OUTFIT_SLOT: Record<string, string> = {
  upper: 'TOP',
  top: 'TOP',
  lower: 'BOTTOM',
  bottom: 'BOTTOM',
  onepiece: 'ONE_PIECE',
  one_piece: 'ONE_PIECE',
  outerwear: 'OUTERWEAR',
  accessory: 'ACCESSORY',
};

interface TryOnSynthesizeGarmentPayload {
  productId: string;
  variantId: string;
  slot: string;
  cleanGarmentUrl768x1024?: string;
  colorHex?: string;
}

interface TryOnSynthesizeRequestPayload {
  personFrameHash: string;
  lightingPreset: TryOnLightingPreset;
  poseLandmarks?: unknown[];
  garments: TryOnSynthesizeGarmentPayload[];
  personImageDataUrl?: string;
}

@Controller(['bff/v1/storefront', 'bff/v1'])
export class StorefrontCommerceTryOnController {
  private readonly tryOnRateWindows = new Map<string, number[]>();
  private readonly tryOnStreamDailyUsage = new Map<
    string,
    { dayKey: string; count: number }
  >();
  private readonly streamSessionOwners = new Map<
    string,
    { ownerKey: string; recordedAtMs: number }
  >();

  constructor(
    @Inject(BFF_CONFIG_TOKEN) private readonly config: BffConfig,
    @Inject(HttpProxyService) private readonly proxy: HttpProxyService,
    @Inject(JwtVerifierService) private readonly jwtVerifier: JwtVerifierService,
  ) {}

  // ============================================================================
  // Inventory Availability (proxied to inventory:4004)
  // ============================================================================

  @Post('inventory/batch-availability')
  async batchAvailability(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.inventoryServiceUrl}/v1/inventory/availability/batch`,
      req,
      body,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ============================================================================
  // Cart & Mix-Match Outfit Studio (proxied to cart-outfit:4005)
  // ============================================================================

  @Get('cart')
  @UseGuards(CustomerAuthGuard)
  async getCart(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.cartOutfitServiceUrl}/v1/cart`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('cart/items')
  @UseGuards(CustomerAuthGuard)
  async addCartItem(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const normalizedBody = this.normalizeCartItemBody(body);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.cartOutfitServiceUrl}/v1/cart/items`,
      req,
      body: normalizedBody,
      extraHeaders,
    });
    if (upstream.ok) {
      const signals = this.extractTryOnConversionSignals(
        body,
        upstream.body,
        false,
      );
      if (signals.length > 0) {
        this.fireTryOnConversionSignals(signals, req, extraHeaders);
      }
    }
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('cart/outfit-bundle')
  @UseGuards(CustomerAuthGuard)
  async addOutfitBundle(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const normalizedBody = this.normalizeOutfitBundleBody(body);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.cartOutfitServiceUrl}/v1/cart/outfit-bundle`,
      req,
      body: normalizedBody,
      extraHeaders,
    });
    if (upstream.ok) {
      const signals = this.extractTryOnConversionSignals(
        body,
        upstream.body,
        true,
      );
      if (signals.length > 0) {
        this.fireTryOnConversionSignals(signals, req, extraHeaders);
      }
    }
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Patch('cart/items/:itemId')
  @UseGuards(CustomerAuthGuard)
  async updateCartItem(
    @Param('itemId') itemId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'PATCH',
      url: `${this.config.cartOutfitServiceUrl}/v1/cart/items/${encodeURIComponent(itemId)}`,
      req,
      body,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Delete('cart/items/:itemId')
  @UseGuards(CustomerAuthGuard)
  async deleteCartItem(
    @Param('itemId') itemId: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.cartOutfitServiceUrl}/v1/cart/items/${encodeURIComponent(itemId)}`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Put('cart/packaging')
  @UseGuards(CustomerAuthGuard)
  async updateCartPackaging(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'PUT',
      url: `${this.config.cartOutfitServiceUrl}/v1/cart/packaging`,
      req,
      body,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('cart/merge')
  @UseGuards(CustomerAuthGuard)
  async mergeCart(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const guestFromHeader = this.extractGuestSessionId(req);
    const guestFromBody =
      body && typeof body === 'object' && typeof (body as Record<string, unknown>).guestSessionId === 'string'
        ? ((body as Record<string, unknown>).guestSessionId as string).trim()
        : undefined;
    const guestSessionId = guestFromBody || guestFromHeader;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.cartOutfitServiceUrl}/v1/cart/merge`,
      req,
      body:
        body && typeof body === 'object'
          ? { ...(body as Record<string, unknown>), ...(guestSessionId ? { guestSessionId } : {}) }
          : guestSessionId
            ? { guestSessionId }
            : {},
      extraHeaders: {
        'x-user-id': user.sub,
        'x-loyalty-tier': user.loyaltyTier,
        ...(guestSessionId ? { 'x-guest-session-id': guestSessionId } : {}),
        'x-client-ip': this.proxy.extractClientIp(req),
      },
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('outfit-studio/preview')
  @UseGuards(CustomerAuthGuard)
  async previewOutfitStudio(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.forwardOutfitPreview(body, req, res);
  }

  @Post('outfits/preview')
  @UseGuards(CustomerAuthGuard)
  async previewOutfitAlias(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.forwardOutfitPreview(body, req, res);
  }

  @Post('outfits')
  @UseGuards(CustomerAuthGuard)
  async createSavedOutfit(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.cartOutfitServiceUrl}/v1/outfits`,
      req,
      body,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('outfits/share/:shareCode')
  async getSharedOutfit(
    @Param('shareCode') shareCode: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.cartOutfitServiceUrl}/v1/outfits/share/${encodeURIComponent(shareCode)}`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('outfits/me')
  @UseGuards(CustomerAuthGuard)
  async listMyOutfits(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.cartOutfitServiceUrl}/v1/outfits/me`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ============================================================================
  // AI Virtual Try-On (proxied to ai-tryon:4009 & Tri-Engine Zero-Trust VTON)
  // ============================================================================

  @Get('tryon/capabilities')
  @UseGuards(CustomerAuthGuard)
  async getTryOnCapabilities(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/capabilities`,
      req,
      extraHeaders,
      timeoutMs: TRYON_CAPABILITIES_TIMEOUT_MS,
    });

    const parsedUpstream = upstream.ok
      ? this.extractValidCapabilities(upstream.body)
      : null;

    if (parsedUpstream) {
      const merged = this.mergeBffLiveVideoCapabilities(parsedUpstream);
      const upstreamRaw =
        upstream.body && typeof upstream.body === 'object' && !Array.isArray(upstream.body)
          ? (upstream.body as Record<string, unknown>)
          : {};
      const upstreamData =
        upstreamRaw.data &&
        typeof upstreamRaw.data === 'object' &&
        !Array.isArray(upstreamRaw.data)
          ? (upstreamRaw.data as Record<string, unknown>)
          : upstreamRaw;
      const offlineMotionReelReady =
        typeof upstreamData.offlineMotionReelReady === 'boolean'
          ? upstreamData.offlineMotionReelReady
          : typeof upstreamRaw.offlineMotionReelReady === 'boolean'
            ? upstreamRaw.offlineMotionReelReady
            : Boolean(merged.localWorkerOnline && merged.weightsReady);
      const cloudI2vReady =
        typeof upstreamData.cloudI2vReady === 'boolean'
          ? upstreamData.cloudI2vReady
          : typeof upstreamRaw.cloudI2vReady === 'boolean'
            ? upstreamRaw.cloudI2vReady
            : false;
      const payloadWithMotion = {
        ...merged,
        offlineMotionReelReady,
        cloudI2vReady,
      };
      res.status(200).json({
        ...payloadWithMotion,
        success: true,
        data: payloadWithMotion,
        error: null,
        meta: {
          correlationId,
          timestamp: new Date().toISOString(),
          service: this.config.serviceName,
        },
      });
      return;
    }

    const fallback = {
      ...this.mergeBffLiveVideoCapabilities(this.buildUnconfiguredCapabilities()),
      offlineMotionReelReady: false,
      cloudI2vReady: false,
    };
    res.status(200).json({
      ...fallback,
      success: true,
      data: fallback,
      error: null,
      meta: {
        correlationId,
        timestamp: new Date().toISOString(),
        service: this.config.serviceName,
        upstreamDegraded: true,
      },
    });
  }

  @Post('tryon/synthesize')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async synthesizeTryOn(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.forwardTryOnSynthesize(body, req, res);
  }

  @Post('tryon/jobs')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async createTryOnJob(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    await this.forwardTryOnSynthesize(body, req, res);
  }

  @Get('tryon/jobs/:jobId')
  @UseGuards(CustomerAuthGuard)
  async getTryOnJob(
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/jobs/${encodeURIComponent(jobId)}`,
      req,
      extraHeaders,
      timeoutMs: TRYON_SYNTHESIZE_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTryOnPayload(payload),
    );
  }

  @Post('tryon/jobs/:jobId/cancel')
  @UseGuards(CustomerAuthGuard)
  async cancelTryOnJob(
    @Param('jobId') jobId: string,
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/jobs/${encodeURIComponent(jobId)}/cancel`,
      req,
      body: body ?? {},
      extraHeaders,
      timeoutMs: TRYON_SYNTHESIZE_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('tryon/upload-url')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async createTryOnUploadUrl(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/upload-url`,
      req,
      body,
      extraHeaders,
      timeoutMs: TRYON_SYNTHESIZE_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('tryon/upload')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async uploadTryOnImage(
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    const contentType = req.headers['content-type'] ?? 'application/json';
    const lowerContentType = contentType.toLowerCase();
    const isRawUpload =
      lowerContentType.includes('multipart/form-data') ||
      lowerContentType.startsWith('image/') ||
      lowerContentType.includes('application/octet-stream');

    if (isRawUpload) {
      let rawBody: Buffer;
      try {
        rawBody = req._collectedRawBody ?? req.rawBody ?? (await collectRawRequestBody(req));
        req._collectedRawBody = rawBody;
      } catch (error) {
        res.status(413).json({
          success: false,
          data: null,
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message:
              error instanceof Error
                ? error.message
                : 'Uploaded try-on image exceeds maximum allowed size.',
          },
        });
        return;
      }

      if (!this.enforcePrivacyConsentOrRespond(req.body, req, res, rawBody)) {
        return;
      }

      const extraHeaders = await this.resolveCallerHeaders(req);
      const upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.aiTryonServiceUrl}/v1/tryon/upload`,
        req,
        rawBody,
        contentType,
        extraHeaders,
        timeoutMs: TRYON_SYNTHESIZE_TIMEOUT_MS,
      });
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        stripStorefrontSensitiveFields(payload),
      );
      return;
    }

    if (!this.enforcePrivacyConsentOrRespond(req.body, req, res)) {
      return;
    }

    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/upload`,
      req,
      body: req.body,
      contentType: 'application/json',
      extraHeaders,
      timeoutMs: TRYON_SYNTHESIZE_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('tryon/sessions')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async createTryOnSession(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/sessions`,
      req,
      body,
      extraHeaders,
      timeoutMs: 30_000,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTryOnPayload(payload),
    );
  }

  @Get('tryon/sessions/:sessionId')
  @UseGuards(CustomerAuthGuard)
  async getTryOnSession(
    @Param('sessionId') sessionId: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/sessions/${encodeURIComponent(sessionId)}`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTryOnPayload(payload),
    );
  }

  @Get('tryon/quota')
  @UseGuards(CustomerAuthGuard)
  async getTryOnQuota(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/quota`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('tryon/bookmarks')
  @UseGuards(CustomerAuthGuard)
  async listTryOnBookmarks(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/bookmarks`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('tryon/bookmarks')
  @UseGuards(CustomerAuthGuard)
  async createTryOnBookmark(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/bookmarks`,
      req,
      body,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Delete('tryon/bookmarks/:id')
  @UseGuards(CustomerAuthGuard)
  async deleteTryOnBookmark(
    @Param('id') id: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'DELETE',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/bookmarks/${encodeURIComponent(id)}`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Post('tryon/signals')
  @UseGuards(CustomerAuthGuard)
  async createTryOnSignal(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/signals`,
      req,
      body,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  @Get('tryon/signals')
  @UseGuards(CustomerAuthGuard)
  async listTryOnSignals(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/signals${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  // ============================================================================
  // Stage 2: Offline Multilayer Garment Parser (SegFormer ONNX)
  // ============================================================================

  @Post('tryon/garment/parse-multilayer')
  @UseGuards(CustomerAuthGuard)
  async parseMultilayerGarment(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (
      !this.enforceTryOnRateLimit(
        'tryon_parse_multilayer',
        TRYON_PARSE_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    const contentType = req.headers['content-type'] ?? 'application/json';
    const lowerContentType = contentType.toLowerCase();

    if (lowerContentType.includes('multipart/form-data')) {
      let rawBody: Buffer;
      try {
        rawBody =
          req._collectedRawBody ?? req.rawBody ?? (await collectRawRequestBody(req));
        req._collectedRawBody = rawBody;
      } catch (error) {
        const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
        res.status(413).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            error instanceof Error
              ? error.message
              : 'Uploaded garment image exceeds maximum allowed size.',
            undefined,
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }

      const extraHeaders = await this.resolveCallerHeaders(req);
      const upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.aiTryonServiceUrl}/v1/tryon/garment/parse-multilayer`,
        req,
        rawBody,
        contentType,
        extraHeaders,
        timeoutMs: TRYON_PARSE_MULTILAYER_TIMEOUT_MS,
      });
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
      );
      return;
    }

    const parsed = ParseMultilayerRequestSchema.safeParse(body);
    if (!parsed.success) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid multilayer garment parse payload: provide imageDataUrl or imageUrl and optional maxSuggestions (1-10).',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const forwardBody = {
      ...(parsed.data.imageDataUrl ? { imageDataUrl: parsed.data.imageDataUrl } : {}),
      ...(parsed.data.imageUrl ? { imageUrl: parsed.data.imageUrl } : {}),
      maxSuggestions: parsed.data.maxSuggestions ?? 3,
    };

    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/garment/parse-multilayer`,
      req,
      body: forwardBody,
      extraHeaders,
      timeoutMs: TRYON_PARSE_MULTILAYER_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  // ============================================================================
  // Stage 2C: Camera Garment Scan-to-Wear & CatVTON Fitted RGBA Layer Extractor
  // ============================================================================

  @Post('tryon/garment/scan')
  @UseGuards(CustomerAuthGuard)
  async scanGarment(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !this.enforceTryOnRateLimit(
        'tryon_garment_scan',
        TRYON_GARMENT_SCAN_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const rawBodyBytes = req.rawBody?.byteLength ?? 0;
    if (rawBodyBytes > TRYON_GARMENT_SCAN_MAX_JSON_BYTES) {
      res.status(413).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Garment scan JSON payload exceeds maximum 12MB limit.',
          { maxBytes: TRYON_GARMENT_SCAN_MAX_JSON_BYTES, receivedBytes: rawBodyBytes },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    const rawImage =
      rec && typeof rec.imageBase64 === 'string' && rec.imageBase64.trim().length > 0
        ? rec.imageBase64.trim()
        : rec && typeof rec.imageDataUrl === 'string' && rec.imageDataUrl.trim().length > 0
          ? rec.imageDataUrl.trim()
          : rec && typeof rec.image_b64 === 'string' && rec.image_b64.trim().length > 0
            ? rec.image_b64.trim()
            : '';

    if (!rawImage) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid garment scan payload: non-empty imageBase64 and optional hintSlot (upper | lower | onePiece | outerwear) are required.',
          { field: 'imageBase64' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if (Buffer.byteLength(rawImage, 'utf8') > TRYON_GARMENT_SCAN_MAX_JSON_BYTES) {
      res.status(413).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Garment scan base64 image exceeds maximum 12MB payload limit.',
          { maxBytes: TRYON_GARMENT_SCAN_MAX_JSON_BYTES },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawHint = rec ? (rec.hintSlot !== undefined ? rec.hintSlot : rec.hint_slot) : undefined;
    const normalizedHint = normalizeBffGarmentScanSlot(rawHint);
    if (normalizedHint === 'INVALID') {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid hintSlot: expected upper, lower, onePiece, or outerwear.',
          { field: 'hintSlot' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/garment/scan`,
      req,
      body: {
        imageBase64: rawImage,
        hintSlot: normalizedHint,
      },
      extraHeaders,
      timeoutMs: TRYON_GARMENT_SCAN_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  @Post('tryon/garment/extract-fitted-layer')
  @UseGuards(CustomerAuthGuard)
  async extractFittedGarmentLayer(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !this.enforceTryOnRateLimit(
        'tryon_extract_fitted_layer',
        TRYON_GARMENT_SCAN_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const rawBodyBytes = req.rawBody?.byteLength ?? 0;
    if (rawBodyBytes > TRYON_GARMENT_SCAN_MAX_JSON_BYTES) {
      res.status(413).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Fitted garment layer JSON payload exceeds maximum 12MB limit.',
          { maxBytes: TRYON_GARMENT_SCAN_MAX_JSON_BYTES, receivedBytes: rawBodyBytes },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    const rawImage =
      rec && typeof rec.imageBase64 === 'string' && rec.imageBase64.trim().length > 0
        ? rec.imageBase64.trim()
        : rec && typeof rec.imageDataUrl === 'string' && rec.imageDataUrl.trim().length > 0
          ? rec.imageDataUrl.trim()
          : rec && typeof rec.image_b64 === 'string' && rec.image_b64.trim().length > 0
            ? rec.image_b64.trim()
            : '';

    if (!rawImage) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid extract-fitted-layer payload: non-empty imageBase64 and slot (upper | lower | onePiece | outerwear) are required.',
          { field: 'imageBase64' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if (Buffer.byteLength(rawImage, 'utf8') > TRYON_GARMENT_SCAN_MAX_JSON_BYTES) {
      res.status(413).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Fitted garment layer base64 image exceeds maximum 12MB payload limit.',
          { maxBytes: TRYON_GARMENT_SCAN_MAX_JSON_BYTES },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const normalizedSlot = normalizeBffGarmentScanSlot(rec?.slot);
    if (normalizedSlot === null || normalizedSlot === 'INVALID') {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid or missing slot: expected upper, lower, onePiece, or outerwear.',
          { field: 'slot' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/garment/extract-fitted-layer`,
      req,
      body: {
        imageBase64: rawImage,
        slot: normalizedSlot,
      },
      extraHeaders,
      timeoutMs: TRYON_GARMENT_SCAN_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  // ============================================================================
  // Stage 2A: 100% Offline 0-VND 2.5D Lookbook Motion Reel Proxy (RAM-Only)
  // ============================================================================

  @Post('tryon/animate-still')
  @UseGuards(CustomerAuthGuard)
  async animateStillMotionReel(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !this.enforceTryOnRateLimit(
        'tryon_animate_still',
        TRYON_ANIMATE_STILL_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const rawBodyBytes = req.rawBody?.byteLength ?? 0;
    if (rawBodyBytes > TRYON_ANIMATE_STILL_MAX_JSON_BYTES) {
      res.status(413).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Animate-still motion reel JSON payload exceeds maximum 12MB limit.',
          { maxBytes: TRYON_ANIMATE_STILL_MAX_JSON_BYTES, receivedBytes: rawBodyBytes },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    const rawImage =
      rec && typeof rec.imageBase64 === 'string' && rec.imageBase64.trim().length > 0
        ? rec.imageBase64.trim()
        : rec && typeof rec.imageDataUrl === 'string' && rec.imageDataUrl.trim().length > 0
          ? rec.imageDataUrl.trim()
          : rec && typeof rec.image_base64 === 'string' && rec.image_base64.trim().length > 0
            ? rec.image_base64.trim()
            : rec && typeof rec.image_b64 === 'string' && rec.image_b64.trim().length > 0
              ? rec.image_b64.trim()
              : '';

    if (!rawImage) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid animate-still payload: non-empty imageBase64 is required.',
          { field: 'imageBase64' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if (Buffer.byteLength(rawImage, 'utf8') > TRYON_ANIMATE_STILL_MAX_JSON_BYTES) {
      res.status(413).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Animate-still base64 image exceeds maximum 12MB payload limit.',
          { maxBytes: TRYON_ANIMATE_STILL_MAX_JSON_BYTES },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const normalizedMode = normalizeBffMotionReelMode(rec?.mode);
    if (normalizedMode === 'INVALID') {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid mode: expected offline_2_5d, cloud_i2v, or auto.',
          { field: 'mode' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }
    const effectiveMode: TryOnMotionReelMode = normalizedMode ?? 'offline_2_5d';

    const rawMotionPrompt =
      rec && rec.motionPrompt !== undefined
        ? rec.motionPrompt
        : rec?.motion_prompt;
    let motionPrompt: string | undefined;
    if (rawMotionPrompt !== undefined && rawMotionPrompt !== null) {
      if (typeof rawMotionPrompt !== 'string') {
        res.status(400).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Invalid motionPrompt: expected a string up to 240 characters.',
            { field: 'motionPrompt' },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      const trimmedPrompt = rawMotionPrompt.trim();
      if (trimmedPrompt.length > 240) {
        res.status(400).json(
          createApiErrorResponse(
            ErrorCode.VALIDATION_ERROR,
            'Invalid motionPrompt: maximum 240 characters allowed.',
            { field: 'motionPrompt', maxLength: 240 },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
      if (trimmedPrompt.length > 0) {
        motionPrompt = trimmedPrompt;
      }
    }

    const preset = normalizeBffMotionReelPreset(rec?.preset);
    if (preset === 'INVALID') {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid preset: expected editorial_sway, runway_zoom, or gentle_breeze.',
          { field: 'preset' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawClothType =
      rec && rec.clothType !== undefined ? rec.clothType : rec?.cloth_type;
    const clothType = normalizeBffMotionReelClothType(rawClothType);
    if (clothType === 'INVALID') {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid clothType: expected upper, lower, overall, outerwear, or ao_dai.',
          { field: 'clothType' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawDuration =
      rec && rec.durationSeconds !== undefined ? rec.durationSeconds : rec?.duration_seconds;
    const durationSeconds =
      rawDuration === undefined || rawDuration === null ? 3.0 : Number(rawDuration);
    if (!Number.isFinite(durationSeconds) || durationSeconds < 1.5 || durationSeconds > 5.0) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid durationSeconds: expected a number between 1.5 and 5.0.',
          { field: 'durationSeconds' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawFps = rec?.fps;
    const defaultFps = effectiveMode === 'cloud_i2v' ? 12 : 18;
    const minFps = effectiveMode === 'offline_2_5d' ? 10 : 6;
    const fps = rawFps === undefined || rawFps === null ? defaultFps : Number(rawFps);
    if (!Number.isInteger(fps) || fps < minFps || fps > 24) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Invalid fps: expected an integer between ${minFps} and 24.`,
          { field: 'fps' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const rawFormat =
      rec && rec.outputFormat !== undefined ? rec.outputFormat : rec?.output_format;
    const defaultFormat = effectiveMode === 'cloud_i2v' ? 'mp4' : 'webp';
    const outputFormat =
      rawFormat === undefined || rawFormat === null
        ? defaultFormat
        : typeof rawFormat === 'string'
          ? rawFormat.trim().toLowerCase() || defaultFormat
          : '';
    const formatValid =
      effectiveMode === 'offline_2_5d'
        ? outputFormat === 'webp'
        : outputFormat === 'mp4' || outputFormat === 'webp';
    if (!formatValid) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          effectiveMode === 'offline_2_5d'
            ? 'Invalid outputFormat: only webp is supported for offline 2.5D motion reels.'
            : 'Invalid outputFormat: expected mp4 or webp for Cloud Neural I2V.',
          { field: 'outputFormat' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const callerHeaders = await this.resolveCallerHeaders(req);
    const extraHeaders: Record<string, string | undefined> = {
      ...callerHeaders,
      ...(this.config.internalServiceSecret
        ? { 'x-internal-secret': this.config.internalServiceSecret }
        : {}),
    };

    const timeoutMs =
      effectiveMode === 'cloud_i2v' || effectiveMode === 'auto'
        ? TRYON_ANIMATE_STILL_CLOUD_I2V_TIMEOUT_MS
        : TRYON_ANIMATE_STILL_TIMEOUT_MS;

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/animate-still`,
      req,
      body: {
        imageBase64: rawImage,
        clothType,
        preset,
        durationSeconds,
        fps,
        outputFormat,
        ...(normalizedMode ? { mode: normalizedMode } : {}),
        ...(motionPrompt ? { motionPrompt } : {}),
      },
      extraHeaders,
      timeoutMs,
    });

    if (this.isUpstreamUnreachable(upstream)) {
      const message =
        'Dịch vụ tạo Ảnh Động 2.5D offline hiện tạm bận. Ảnh thử đồ tĩnh HD của bạn vẫn được giữ nguyên.';
      res.status(503).json({
        ok: false,
        code: 'LOCAL_VTON_UNAVAILABLE',
        message,
        success: false,
        data: null,
        error: {
          code: 'LOCAL_VTON_UNAVAILABLE',
          message,
        },
        meta: {
          correlationId,
          timestamp: new Date().toISOString(),
          service: this.config.serviceName,
        },
      });
      return;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  // ============================================================================
  // Pillar 2: Local Ollama Multimodal Vision Inspect (Zero-PII RAM-Only Proxy)
  // ============================================================================

  @Post('tryon/vision-inspect')
  async inspectTryOnVision(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !this.enforceTryOnRateLimit(
        'tryon_vision_inspect',
        TRYON_VISION_INSPECT_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
        { keyByGuestSession: true },
      )
    ) {
      return;
    }

    if (
      !this.enforceMaxJsonPayloadSize(
        req,
        body,
        TRYON_VISION_MAX_PAYLOAD_BYTES,
        res,
        'Vision inspect payload exceeds maximum allowed size of 10MB.',
      )
    ) {
      return;
    }

    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const parsed = TryOnVisionInspectRequestSchema.safeParse(body);
    if (!parsed.success) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid vision inspect payload: valid task (PORTRAIT_PREFLIGHT | GARMENT_ANALYZE | RESULT_STYLIST) and imageDataUrl are required.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if (
      (parsed.data.task === 'PORTRAIT_PREFLIGHT' ||
        parsed.data.task === 'RESULT_STYLIST') &&
      parsed.data.privacyConsent !== true
    ) {
      res.status(403).json({
        ...createApiErrorResponse(
          ErrorCode.PRIVACY_CONSENT_REQUIRED,
          'Explicit privacy consent (privacyConsent: true) is required before inspecting portrait or try-on result images.',
          {
            shield: 'PrivacyConsentAndRoomAuthGuard',
            requiredField: 'privacyConsent',
            task: parsed.data.task,
          },
          { correlationId, service: this.config.serviceName },
        ),
        code: ErrorCode.PRIVACY_CONSENT_REQUIRED,
        errorCode: ErrorCode.PRIVACY_CONSENT_REQUIRED,
      });
      return;
    }

    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/vision-inspect`,
      req,
      body: parsed.data,
      extraHeaders,
      timeoutMs: TRYON_VISION_INSPECT_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  @Post('tryon/scan-garment-set')
  async scanMultiLayerGarmentSet(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !this.enforceTryOnRateLimit(
        'tryon_scan_garment_set',
        TRYON_MULTI_LAYER_SCAN_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
        { keyByGuestSession: true },
      )
    ) {
      return;
    }

    if (
      !this.enforceMaxJsonPayloadSize(
        req,
        body,
        TRYON_VISION_MAX_PAYLOAD_BYTES,
        res,
        'Garment set scan payload exceeds maximum allowed size of 10MB.',
      )
    ) {
      return;
    }

    const correlationId = getOrCreateCorrelationId(
      (req.headers ?? {}) as HeaderBag,
    );
    const parsed = TryOnMultiLayerScanRequestSchema.safeParse(body);
    if (!parsed.success) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid multi-layer garment set scan payload: valid imageDataUrl and optional targetSlots (1-3) are required.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/scan-garment-set`,
      req,
      body: parsed.data,
      extraHeaders,
      timeoutMs: TRYON_MULTI_LAYER_SCAN_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  // ============================================================================
  // Stage 2A: Decart Lucy VTON Ephemeral Client Token & Free-Credit Saver Gateway
  // ============================================================================

  @Post('tryon/stream/token')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async mintTryOnStreamToken(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    res.setHeader('Cache-Control', 'no-store');

    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }

    const parsed = TryOnStreamTokenRequestSchema.safeParse(body);
    if (
      !parsed.success ||
      (parsed.data.sessionId !== undefined &&
        !VALID_STREAM_SESSION_ID_RE.test(parsed.data.sessionId))
    ) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid live stream token request payload: privacyConsent=true and optional valid sessionId/clothType are required.',
          parsed.success ? { field: 'sessionId' } : { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    if (parsed.data.privacyConsent !== true) {
      const exc = buildPrivacyConsentRequiredException(req, this.config.serviceName);
      res.status(exc.getStatus()).json(exc.getResponse());
      return;
    }

    if (
      !this.enforceTryOnRateLimit(
        'tryon_stream_token',
        TRYON_STREAM_TOKEN_RATE_LIMIT_MAX,
        TRYON_STREAM_TOKEN_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    const extraHeaders = await this.resolveCallerHeaders(req);
    const streamMaxSeconds = this.resolveStreamMaxSeconds();
    const resolvedModel = this.resolveDecartVtonModel();
    const dailyLimit = this.resolveStreamDailyLimit();
    const callerQuotaKey = this.resolveStreamCallerQuotaKey(req, extraHeaders);
    const nowMs = Date.now();
    const usedToday = this.getDailyStreamUsage(callerQuotaKey, nowMs);

    res.setHeader('X-TryOn-Stream-Daily-Limit', String(dailyLimit));
    res.setHeader(
      'X-TryOn-Stream-Daily-Remaining',
      String(Math.max(0, dailyLimit - usedToday)),
    );

    if (usedToday >= dailyLimit) {
      const retryAfterSeconds = this.secondsUntilNextUtcMidnight(nowMs);
      res.setHeader('Retry-After', String(retryAfterSeconds));
      const limitMessage = `Đã đạt giới hạn tiết kiệm Free Credit hôm nay (${dailyLimit} phiên Live Mirror/ngày). Bạn vẫn có thể dùng chế độ Ảnh HD Offline RTX 3050 Ti (0đ).`;
      res.status(429).json({
        ...createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          limitMessage,
          {
            code: 'TRYON_STREAM_DAILY_LIMIT_EXCEEDED',
            dailyLimit,
            dailyRemaining: 0,
            retryAfterSeconds,
            fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
          },
          { correlationId, service: this.config.serviceName },
        ),
        ok: false,
        provider: 'none' satisfies LiveVideoProvider,
        model: resolvedModel,
        code: 'TRYON_STREAM_DAILY_LIMIT_EXCEEDED',
        freeSetupUrl: DECART_FREE_SETUP_URL,
        fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
        streamMaxSeconds,
        dailyRemaining: 0,
        dailyLimit,
        message: limitMessage,
      });
      return;
    }

    const liveProviderPref = this.resolveLiveVideoProviderPref();
    if (liveProviderPref === 'disabled') {
      this.sendStreamTokenUnconfigured(
        res,
        correlationId,
        resolvedModel,
        streamMaxSeconds,
        dailyLimit,
        Math.max(0, dailyLimit - usedToday),
        'Chế độ Gương Video Động đang tắt (TRYON_LIVE_VIDEO_PROVIDER=disabled). Hệ thống giữ chế độ Ảnh HD Offline RTX 3050 Ti 0đ.',
      );
      return;
    }

    const remoteTunnelUrl = this.resolveEffectiveRemoteStreamVtonUrl();
    const hasRemoteGpuConfigured = remoteTunnelUrl.length > 0;
    if (
      liveProviderPref === 'remote_gpu' ||
      (liveProviderPref === 'auto' && hasRemoteGpuConfigured)
    ) {
      await this.mintOrVerifyRemoteGpuStreamToken({
        res,
        correlationId,
        remoteTunnelUrl,
        streamMaxSeconds,
        dailyLimit,
        usedToday,
        callerQuotaKey,
        nowMs,
      });
      return;
    }

    const falKey = process.env.FAL_KEY?.trim() || '';
    const falModel = this.resolveFalRealtimeVtonModel();
    if (liveProviderPref === 'fal_lucy' && falKey.length === 0 && hasRemoteGpuConfigured) {
      await this.mintOrVerifyRemoteGpuStreamToken({
        res,
        correlationId,
        remoteTunnelUrl,
        streamMaxSeconds,
        dailyLimit,
        usedToday,
        callerQuotaKey,
        nowMs,
      });
      return;
    }

    if (falKey.length > 0 && liveProviderPref === 'fal_lucy') {
      try {
        const falResp = await fetch('https://rest.alpha.fal.ai/tokens/', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            Authorization: `Key ${falKey}`,
          },
          body: JSON.stringify({
            allowed_apps: [falModel],
            token_expiration: TRYON_STREAM_TOKEN_TTL_SECONDS,
          }),
          signal: AbortSignal.timeout(10_000),
        });

        const rawText = (await falResp.text()).trim();
        if (falResp.ok) {
          const ephemeralJwt = rawText.replace(/^"|"$/g, '').trim();
          if (
            !ephemeralJwt ||
            ephemeralJwt === falKey ||
            ephemeralJwt.includes(falKey)
          ) {
            throw new Error('fal.ai returned an invalid or unsafe realtime token.');
          }

          const newUsedToday = this.incrementDailyStreamUsage(callerQuotaKey, nowMs);
          const dailyRemaining = Math.max(0, dailyLimit - newUsedToday);
          res.setHeader('X-TryOn-Stream-Daily-Remaining', String(dailyRemaining));

          const expiresAt = new Date(
            nowMs + TRYON_STREAM_TOKEN_TTL_SECONDS * 1000,
          ).toISOString();

          const payload: TryOnStreamTokenResponse = {
            ok: true,
            provider: 'fal_lucy',
            model: falModel,
            apiKey: ephemeralJwt,
            expiresAt,
            streamMaxSeconds,
            dailyRemaining,
            dailyLimit,
          };

          res.status(200).json({
            ...payload,
            success: true,
            data: payload,
            error: null,
            meta: {
              correlationId,
              timestamp: new Date().toISOString(),
              service: this.config.serviceName,
            },
          });
          return;
        }

        // Auto-fallback to remote_gpu when FAL_KEY returns 403 and Kaggle tunnel is configured
        if (falResp.status === 403 && hasRemoteGpuConfigured) {
          await this.mintOrVerifyRemoteGpuStreamToken({
            res,
            correlationId,
            remoteTunnelUrl,
            streamMaxSeconds,
            dailyLimit,
            usedToday,
            callerQuotaKey,
            nowMs,
          });
          return;
        }

        const safeBody = scrubSecretText(rawText, [falKey]).toLowerCase();
        const isExhausted =
          falResp.status === 403 &&
          (safeBody.includes('exhausted') ||
            safeBody.includes('balance') ||
            safeBody.includes('locked'));
        const errCode = isExhausted
          ? 'FAL_BALANCE_EXHAUSTED'
          : 'FAL_TOKEN_MINT_FAILED';
        const safeMessage = isExhausted
          ? 'Tài khoản fal.ai hiện đang hết số dư ($0.00). Hãy kết nối Kaggle Dual-T4 Video Tunnel trong Admin AI Ops hoặc dùng ngay Ảnh HD Offline RTX 3050 Ti 0đ.'
          : `Không thể khởi tạo phiên Gương Video Động qua fal.ai (HTTP ${falResp.status}). Vui lòng kiểm tra cấu hình hoặc dùng Ảnh HD Offline RTX 3050 Ti 0đ.`;

        res.status(503).json({
          ok: false,
          provider: 'fal_lucy' satisfies LiveVideoProvider,
          model: falModel,
          code: errCode,
          freeSetupUrl: FAL_BILLING_SETUP_URL,
          fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
          streamMaxSeconds,
          dailyRemaining: Math.max(0, dailyLimit - usedToday),
          dailyLimit,
          message: safeMessage,
          success: false,
          data: null,
          error: {
            code: errCode,
            message: safeMessage,
          },
          meta: {
            correlationId,
            timestamp: new Date().toISOString(),
            service: this.config.serviceName,
          },
        });
        return;
      } catch (error) {
        const rawErr =
          error instanceof Error ? error.message : 'fal realtime token mint failed';
        const safeErr = scrubSecretText(rawErr, [falKey]);
        const safeMessage = `Kết nối cấp phiên Video AI fal.ai tạm thời gián đoạn (${safeErr.slice(0, 80)}). Bạn có thể chuyển sang Ảnh HD Offline RTX 3050 Ti 0đ.`;

        res.status(503).json({
          ok: false,
          provider: 'fal_lucy' satisfies LiveVideoProvider,
          model: falModel,
          code: 'FAL_TOKEN_MINT_FAILED',
          freeSetupUrl: FAL_BILLING_SETUP_URL,
          fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
          streamMaxSeconds,
          dailyRemaining: Math.max(0, dailyLimit - usedToday),
          dailyLimit,
          message: safeMessage,
          success: false,
          data: null,
          error: {
            code: 'FAL_TOKEN_MINT_FAILED',
            message: safeMessage,
          },
          meta: {
            correlationId,
            timestamp: new Date().toISOString(),
            service: this.config.serviceName,
          },
        });
        return;
      }
    }

    const masterApiKey = process.env.DECART_API_KEY?.trim() || '';
    if (masterApiKey.length > 0 && liveProviderPref !== 'fal_lucy') {
      try {
        const decartClient = createDecartClient({ apiKey: masterApiKey });
        const token = await decartClient.tokens.create({
          expiresIn: TRYON_STREAM_TOKEN_TTL_SECONDS,
          allowedModels: [resolvedModel],
          constraints: {
            realtime: {
              maxSessionDuration: streamMaxSeconds,
            },
          },
          metadata: {
            source: 'tryvibe-bff',
            ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
            ...(parsed.data.clothType ? { clothType: parsed.data.clothType } : {}),
          },
        });

        const ephemeralKey =
          typeof token?.apiKey === 'string' ? token.apiKey.trim() : '';
        if (
          !ephemeralKey ||
          ephemeralKey === masterApiKey ||
          ephemeralKey.includes(masterApiKey)
        ) {
          throw new Error('Decart SDK returned an invalid or unsafe client token.');
        }

        const newUsedToday = this.incrementDailyStreamUsage(callerQuotaKey, nowMs);
        const dailyRemaining = Math.max(0, dailyLimit - newUsedToday);
        res.setHeader('X-TryOn-Stream-Daily-Remaining', String(dailyRemaining));

        const expiresAt =
          typeof token.expiresAt === 'string' && token.expiresAt.trim().length > 0
            ? token.expiresAt.trim()
            : new Date(
                nowMs + TRYON_STREAM_TOKEN_TTL_SECONDS * 1000,
              ).toISOString();

        const payload: TryOnStreamTokenResponse = {
          ok: true,
          provider: 'decart_lucy',
          model: resolvedModel,
          apiKey: ephemeralKey,
          expiresAt,
          streamMaxSeconds,
          dailyRemaining,
          dailyLimit,
        };

        res.status(200).json({
          ...payload,
          success: true,
          data: payload,
          error: null,
          meta: {
            correlationId,
            timestamp: new Date().toISOString(),
            service: this.config.serviceName,
          },
        });
        return;
      } catch (error) {
        // Strictly scrub master key from any error metadata and never echo raw provider secrets
        const rawErr =
          error instanceof Error ? error.message : 'Decart client token mint failed';
        const safeErr = scrubSecretText(rawErr, [masterApiKey]);
        const isAuthErr = /\b(401|403|unauthorized|invalid api key)\b/i.test(safeErr);
        const safeMessage = isAuthErr
          ? 'DECART_API_KEY không hợp lệ hoặc đã hết Free Credit tại https://platform.decart.ai. Vui lòng kiểm tra lại key trong .env hoặc dùng Ảnh HD Offline RTX 3050 Ti (0đ).'
          : 'Không thể khởi tạo phiên Gương Video Động từ Decart lúc này. Bạn có thể thử lại hoặc chuyển ngay sang Ảnh HD Offline RTX 3050 Ti (0đ).';

        res.status(503).json({
          ok: false,
          provider: 'none' satisfies LiveVideoProvider,
          model: resolvedModel,
          code: 'DECART_TOKEN_MINT_FAILED',
          freeSetupUrl: DECART_FREE_SETUP_URL,
          fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
          streamMaxSeconds,
          dailyRemaining: Math.max(0, dailyLimit - usedToday),
          dailyLimit,
          message: safeMessage,
          success: false,
          data: null,
          error: {
            code: 'DECART_TOKEN_MINT_FAILED',
            message: safeMessage,
          },
          meta: {
            correlationId,
            timestamp: new Date().toISOString(),
            service: this.config.serviceName,
          },
        });
        return;
      }
    }

    // Fallback: proxy to ai-tryon:4009/v1/tryon/stream/token if configured there
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/stream/token`,
      req,
      body: {
        ...(parsed.data.sessionId ? { sessionId: parsed.data.sessionId } : {}),
        ...(parsed.data.clothType ? { clothType: parsed.data.clothType } : {}),
        privacyConsent: true,
        streamMaxSeconds,
      },
      extraHeaders,
      timeoutMs: TRYON_STREAM_TOKEN_TIMEOUT_MS,
    });

    if (this.isUpstreamUnreachable(upstream) || upstream.status === 404) {
      this.sendStreamTokenUnconfigured(
        res,
        correlationId,
        resolvedModel,
        streamMaxSeconds,
        dailyLimit,
        Math.max(0, dailyLimit - usedToday),
      );
      return;
    }

    const masterSecrets = [
      masterApiKey,
      process.env.REMOTE_STREAM_VTON_SECRET,
      this.config.internalServiceSecret,
    ];
    const sanitizedBody = stripStreamTokenSecrets(upstream.body, masterSecrets);
    const bodyObj =
      sanitizedBody && typeof sanitizedBody === 'object' && !Array.isArray(sanitizedBody)
        ? (sanitizedBody as Record<string, unknown>)
        : null;
    const inner =
      bodyObj?.data && typeof bodyObj.data === 'object' && !Array.isArray(bodyObj.data)
        ? (bodyObj.data as Record<string, unknown>)
        : bodyObj;

    if (upstream.ok && inner && inner.ok !== false) {
      const upstreamApiKey =
        typeof inner.apiKey === 'string' && inner.apiKey.trim().length > 0
          ? inner.apiKey.trim()
          : undefined;
      if (upstreamApiKey) {
        const newUsedToday = this.incrementDailyStreamUsage(callerQuotaKey, nowMs);
        const dailyRemaining = Math.max(0, dailyLimit - newUsedToday);
        res.setHeader('X-TryOn-Stream-Daily-Remaining', String(dailyRemaining));

        const providerCandidate =
          inner.provider === 'decart_lucy' ||
          inner.provider === 'remote_gpu' ||
          inner.provider === 'none'
            ? (inner.provider as LiveVideoProvider)
            : 'decart_lucy';
        const upstreamModel =
          typeof inner.model === 'string' && inner.model.trim().length > 0
            ? inner.model.trim()
            : resolvedModel;
        const upstreamMaxSeconds =
          typeof inner.streamMaxSeconds === 'number' &&
          Number.isFinite(inner.streamMaxSeconds) &&
          inner.streamMaxSeconds > 0
            ? Math.min(Math.floor(inner.streamMaxSeconds), TRYON_STREAM_MAX_SECONDS)
            : streamMaxSeconds;

        const payload: TryOnStreamTokenResponse = {
          ok: true,
          provider: providerCandidate,
          model: upstreamModel,
          apiKey: upstreamApiKey,
          expiresAt:
            typeof inner.expiresAt === 'string' ? inner.expiresAt : undefined,
          streamMaxSeconds: upstreamMaxSeconds,
          dailyRemaining,
          dailyLimit,
        };
        res.status(200).json({
          ...payload,
          success: true,
          data: payload,
          error: null,
          meta: {
            correlationId,
            timestamp: new Date().toISOString(),
            service: this.config.serviceName,
          },
        });
        return;
      }
    }

    const upstreamCode =
      typeof inner?.code === 'string' && inner.code.trim().length > 0
        ? inner.code.trim()
        : typeof bodyObj?.code === 'string' && bodyObj.code.trim().length > 0
          ? bodyObj.code.trim()
          : 'DECART_API_KEY_NOT_CONFIGURED';
    const upstreamMsg =
      typeof inner?.message === 'string' && inner.message.trim().length > 0
        ? scrubSecretText(inner.message.trim(), masterSecrets)
        : typeof bodyObj?.message === 'string' && bodyObj.message.trim().length > 0
          ? scrubSecretText(bodyObj.message.trim(), masterSecrets)
          : undefined;
    const statusToReturn = upstream.status >= 400 ? upstream.status : 503;

    res.status(statusToReturn).json({
      ok: false,
      provider: 'none' satisfies LiveVideoProvider,
      model:
        typeof inner?.model === 'string' && inner.model.trim().length > 0
          ? inner.model.trim()
          : resolvedModel,
      code: upstreamCode,
      freeSetupUrl:
        typeof inner?.freeSetupUrl === 'string' && inner.freeSetupUrl.trim().length > 0
          ? inner.freeSetupUrl.trim()
          : DECART_FREE_SETUP_URL,
      fallbackMode:
        typeof inner?.fallbackMode === 'string' && inner.fallbackMode.trim().length > 0
          ? inner.fallbackMode.trim()
          : 'SELF_HOSTED_OFFLINE_HD',
      streamMaxSeconds,
      dailyRemaining: Math.max(0, dailyLimit - usedToday),
      dailyLimit,
      message:
        upstreamMsg ??
        'Chưa cấu hình DECART_API_KEY cho Gương Video Động 25–30 FPS. Đăng ký miễn phí tại https://platform.decart.ai và dán DECART_API_KEY vào .env, hoặc dùng Ảnh HD Offline RTX 3050 Ti (0đ).',
      success: false,
      data: null,
      error: {
        code: upstreamCode,
        message:
          upstreamMsg ??
          'Chưa cấu hình DECART_API_KEY cho Gương Video Động 25–30 FPS.',
      },
      meta: {
        correlationId,
        timestamp: new Date().toISOString(),
        service: this.config.serviceName,
      },
    });
  }

  // ============================================================================
  // Stage 4: Live WebRTC Video Mirror Signaling Offer (0:40 Hard Cap)
  // ============================================================================

  @Post('tryon/stream/offer')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async negotiateTryOnStreamOffer(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }

    if (
      !this.enforceTryOnRateLimit(
        'tryon_stream_offer',
        TRYON_STREAM_RATE_LIMIT_MAX,
        TRYON_STREAM_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    const parsed = TryOnStreamOfferSchema.safeParse(body);
    if (!parsed.success || !VALID_STREAM_SESSION_ID_RE.test(parsed.data.sessionId)) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Invalid WebRTC stream offer payload: valid sessionId, SDP offer, and maxDurationSeconds <= ${TRYON_STREAM_MAX_SECONDS} are required.`,
          parsed.success ? { field: 'sessionId' } : { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const extraHeaders = await this.resolveCallerHeaders(req);
    const ownership = await this.verifyStreamSessionOwnership(
      parsed.data.sessionId,
      req,
      extraHeaders,
    );
    if (!ownership.ok) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      const errCode =
        ownership.status === 401
          ? ErrorCode.UNAUTHORIZED
          : ownership.status === 503
            ? ErrorCode.DEPENDENCY_UNAVAILABLE
            : ErrorCode.FORBIDDEN;
      res.status(ownership.status).json(
        createApiErrorResponse(
          errCode,
          ownership.reason,
          {
            shield: 'PrivacyConsentAndRoomAuthGuard',
            sessionId: parsed.data.sessionId,
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const liveProviderPref = this.resolveLiveVideoProviderPref();
    if (liveProviderPref === 'disabled') {
      res.status(503).json({
        ok: false,
        code: 'REMOTE_STREAM_GPU_REQUIRED',
        message:
          'Chế độ Gương Video Động đang tắt. Hệ thống giữ chế độ Ảnh HD Offline RTX 3050 Ti 0đ.',
        fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
        streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      });
      return;
    }

    const hasRemoteGpuConfigured =
      this.resolveEffectiveRemoteStreamVtonUrl().length > 0;
    const cappedMaxSeconds = Math.min(
      parsed.data.maxDurationSeconds ?? TRYON_STREAM_MAX_SECONDS,
      TRYON_STREAM_MAX_SECONDS,
    );
    const forwardBody = {
      ...parsed.data,
      type: parsed.data.type ?? 'offer',
      privacyConsent: true,
      maxDurationSeconds: cappedMaxSeconds,
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      ...(liveProviderPref === 'remote_gpu' || hasRemoteGpuConfigured
        ? { preferredProvider: 'remote_gpu' as const }
        : {}),
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/stream/offer`,
      req,
      body: forwardBody,
      extraHeaders,
      timeoutMs: TRYON_STREAM_OFFER_TIMEOUT_MS,
    });

    if (this.isUpstreamUnreachable(upstream)) {
      res.status(503).json({
        ok: false,
        code: 'REMOTE_STREAM_GPU_REQUIRED',
        message:
          'Dịch vụ Live Video Mirror cần kết nối Kaggle Dual-T4 Tunnel (16–32 GB VRAM). Hệ thống đang giữ chế độ Ảnh HD Offline RTX 3050 Ti 0đ.',
        fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
        streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      });
      return;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  // ============================================================================
  // Stage 2B / 4: Motion Clip Try-On Proxy (`CatV2TON` / `MagicTryOn` 3–5s MP4)
  // ============================================================================

  @Post('tryon/stream/motion-clip')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async generateTryOnMotionClip(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }

    if (
      !this.enforceTryOnRateLimit(
        'tryon_stream_motion_clip',
        TRYON_MOTION_CLIP_RATE_LIMIT_MAX,
        TRYON_MOTION_CLIP_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    const parsed = TryOnMotionClipRequestSchema.safeParse(body);
    if (
      !parsed.success ||
      (parsed.data.sessionId !== undefined &&
        !VALID_STREAM_SESSION_ID_RE.test(parsed.data.sessionId))
    ) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid motion-clip Try-On payload: privacyConsent=true, framesB64/videoB64, and garmentImageB64/garmentImageUrl are required.',
          parsed.success ? { field: 'sessionId' } : { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const extraHeaders = await this.resolveCallerHeaders(req);
    if (parsed.data.sessionId) {
      const ownership = await this.verifyStreamSessionOwnership(
        parsed.data.sessionId,
        req,
        extraHeaders,
      );
      if (!ownership.ok) {
        const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
        const errCode =
          ownership.status === 401
            ? ErrorCode.UNAUTHORIZED
            : ownership.status === 503
              ? ErrorCode.DEPENDENCY_UNAVAILABLE
              : ErrorCode.FORBIDDEN;
        res.status(ownership.status).json(
          createApiErrorResponse(
            errCode,
            ownership.reason,
            {
              shield: 'PrivacyConsentAndRoomAuthGuard',
              sessionId: parsed.data.sessionId,
            },
            { correlationId, service: this.config.serviceName },
          ),
        );
        return;
      }
    }

    const forwardBody = {
      ...parsed.data,
      privacyConsent: true,
      engine: parsed.data.engine ?? 'catv2ton',
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/stream/motion-clip`,
      req,
      body: forwardBody,
      extraHeaders,
      timeoutMs: TRYON_STREAM_MOTION_CLIP_TIMEOUT_MS,
    });

    if (this.isUpstreamUnreachable(upstream)) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      const message =
        'Chức năng dựng Motion Clip (CatV2TON / MagicTryOn 3–5 giây) cần máy chủ GPU rời 24 GB+ VRAM (REMOTE_STREAM_VTON_URL). Trên laptop RTX 3050 Ti 4 GB, bạn hãy dùng chế độ Ảnh HD Offline CatVTON (0đ).';
      res.status(503).json({
        ok: false,
        code: 'REMOTE_STREAM_GPU_REQUIRED',
        message,
        fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
        streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
        success: false,
        data: null,
        error: {
          code: 'REMOTE_STREAM_GPU_REQUIRED',
          message,
        },
        meta: {
          correlationId,
          timestamp: new Date().toISOString(),
          service: this.config.serviceName,
        },
      });
      return;
    }

    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  // ============================================================================
  // Stage 4: Admin Portal AI Lookbook Studio & NHAP_AI Demand Signals
  // ============================================================================

  @Post('admin/tryon/lookbook/generate')
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequireAnyPermission(
    Permission.CATALOG_MEDIA_PROCESS,
    Permission.CATALOG_AI_APPROVE,
    Permission.CATALOG_PRODUCT_WRITE,
  )
  async generateAdminTryOnLookbook(
    @Body() body: unknown,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const parsed = LookbookGenerateRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid AI Lookbook generation request payload.',
          { issues: parsed.error.issues },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const extraHeaders = this.buildVerifiedAdminHeaders(req, user);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/lookbook/generate`,
      req,
      body: parsed.data,
      extraHeaders,
      timeoutMs: TRYON_LOOKBOOK_GENERATE_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        redactBffLayer5Fields(
          this.sanitizeTryOnPayload(stripInternalWorkerSecrets(payload)),
          user.roles,
        ),
        upstream.ok,
      ),
    );
  }

  @Get('admin/tryon/demand-signals')
  @UseGuards(JwtAuthGuard, AdminPortalGuard)
  @RequireAnyPermission(
    Permission.TRYON_SIGNALS_READ,
    Permission.INVENTORY_PO_CREATE,
    Permission.COPILOT_ACCESS,
  )
  async getAdminTryOnDemandSignals(
    @Query() query: Record<string, unknown>,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @CurrentUser() user: JwtAccessPayload,
  ): Promise<void> {
    const extraHeaders = this.buildVerifiedAdminHeaders(req, user);
    const qs = buildCanonicalQueryString(query);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/demand-signals${qs ? `?${qs}` : ''}`,
      req,
      extraHeaders,
      timeoutMs: TRYON_DEMAND_SIGNALS_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        redactBffLayer5Fields(stripInternalWorkerSecrets(payload), user.roles),
        upstream.ok,
      ),
    );
  }

  private wrapSuccessEnvelopeIfNeeded(payload: unknown, isOk: boolean): unknown {
    if (!isOk || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return payload;
    }
    const rec = payload as Record<string, unknown>;
    if (typeof rec.success === 'boolean' && 'data' in rec) {
      return rec;
    }
    const inner =
      rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
        ? (rec.data as Record<string, unknown>)
        : rec;
    return {
      ...inner,
      success: rec.ok !== false,
      data: inner,
      error: null,
    };
  }

  private buildVerifiedAdminHeaders(
    req: AuthenticatedRequest,
    user: JwtAccessPayload,
  ): Record<string, string | undefined> {
    delete req.headers['x-internal-secret'];
    delete req.headers['x-user-id'];
    delete req.headers['x-actor-roles'];
    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);
    return {
      'x-user-id': user.sub,
      'x-actor-roles': user.roles.join(','),
      'x-internal-secret': this.config.internalServiceSecret,
      'x-client-ip': clientIp,
      'x-forwarded-for': clientIp,
      'x-correlation-id': correlationId,
    };
  }

  private enforceMaxJsonPayloadSize(
    req: BufferedTryOnRequest,
    body: unknown,
    maxBytes: number,
    res: Response,
    message: string,
  ): boolean {
    const rawLenHeader = req.headers?.['content-length'];
    const parsedContentLength =
      typeof rawLenHeader === 'string'
        ? Number.parseInt(rawLenHeader, 10)
        : Array.isArray(rawLenHeader) && rawLenHeader[0]
          ? Number.parseInt(rawLenHeader[0], 10)
          : Number.NaN;

    const bufferedBytes =
      req._collectedRawBody?.byteLength ?? req.rawBody?.byteLength ?? 0;

    let effectiveBytes = Math.max(
      bufferedBytes,
      Number.isFinite(parsedContentLength) && parsedContentLength > 0
        ? parsedContentLength
        : 0,
    );

    if (effectiveBytes <= maxBytes && body !== undefined && body !== null) {
      try {
        const serialized = typeof body === 'string' ? body : JSON.stringify(body);
        effectiveBytes = Math.max(effectiveBytes, Buffer.byteLength(serialized, 'utf8'));
      } catch {
        // Ignore serialization errors; schema validation will handle malformed bodies
      }
    }

    if (effectiveBytes > maxBytes) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      res.status(413).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          message,
          { maxBytes, actualBytes: effectiveBytes },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return false;
    }

    return true;
  }

  private enforceTryOnRateLimit(
    bucket: string,
    limit: number,
    windowMs: number,
    req: AuthenticatedRequest,
    res: Response,
    options?: { keyByGuestSession?: boolean },
  ): boolean {
    const bypassHeader = req.headers['x-load-test-bypass'];
    if (isLoadTestBypassAllowed(this.config) && bypassHeader === '1') {
      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', String(limit));
      return true;
    }

    const clientIp = this.proxy.extractClientIp(req);
    const nowMs = Date.now();
    const cutoff = nowMs - windowMs;

    const recordWindow = (windowKey: string): number[] => {
      const existing = this.tryOnRateWindows.get(windowKey) ?? [];
      const active = existing.filter((ts) => ts > cutoff);
      active.push(nowMs);
      this.tryOnRateWindows.set(windowKey, active);
      return active;
    };

    let primaryActive: number[];
    let effectiveCount: number;
    if (options?.keyByGuestSession) {
      const guestSessionId = this.extractGuestSessionId(req) ?? 'anonymous';
      const activeIpGuest = recordWindow(`${bucket}:${clientIp}:${guestSessionId}`);
      const activeIp = recordWindow(`${bucket}:ip:${clientIp}`);
      primaryActive = activeIp.length >= activeIpGuest.length ? activeIp : activeIpGuest;
      effectiveCount = primaryActive.length;
    } else {
      primaryActive = recordWindow(`${bucket}:${clientIp}`);
      effectiveCount = primaryActive.length;
    }

    if (this.tryOnRateWindows.size > 500) {
      for (const [k, timestamps] of this.tryOnRateWindows.entries()) {
        if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) {
          this.tryOnRateWindows.delete(k);
        }
      }
    }

    const remaining = Math.max(0, limit - effectiveCount);
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (effectiveCount > limit) {
      const oldest = primaryActive[0] ?? nowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      res.status(429).json(
        createApiErrorResponse(
          ErrorCode.RATE_LIMITED,
          `Rate limit exceeded for ${bucket} (${limit} requests per ${Math.round(windowMs / 1000)}s). Retry after ${retryAfterSeconds}s.`,
          {
            bucket,
            limit,
            windowSeconds: Math.round(windowMs / 1000),
            retryAfterSeconds,
          },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return false;
    }

    return true;
  }

  private async verifyStreamSessionOwnership(
    sessionId: string,
    req: AuthenticatedRequest,
    extraHeaders: Record<string, string | undefined>,
  ): Promise<{ ok: true } | { ok: false; status: 401 | 403 | 503; reason: string }> {
    const userId = extraHeaders['x-user-id']?.trim() || null;
    const guestSessionId = extraHeaders['x-guest-session-id']?.trim() || null;
    const rolesRaw = extraHeaders['x-actor-roles'] ?? '';
    const isAdmin =
      rolesRaw.includes(Role.SUPER_ADMIN) || rolesRaw.includes(Role.CATALOG_AI_OPERATOR);

    if (!userId && !guestSessionId) {
      return {
        ok: false,
        status: 401,
        reason:
          'Authenticated user session or X-Guest-Session-Id is required to negotiate WebRTC Try-On streaming.',
      };
    }

    const callerOwnerKey = userId
      ? `user:${userId.toLowerCase()}`
      : `guest:${guestSessionId as string}`;

    // Check existing in-memory stream session binding first (blocks cross-session hijacking)
    const nowMs = Date.now();
    const existingBinding = this.streamSessionOwners.get(sessionId);
    if (existingBinding) {
      if (nowMs - existingBinding.recordedAtMs > STREAM_OWNER_TTL_MS) {
        this.streamSessionOwners.delete(sessionId);
      } else if (
        !isAdmin &&
        !timingSafeOwnerStringEqual(existingBinding.ownerKey, callerOwnerKey)
      ) {
        return {
          ok: false,
          status: 403,
          reason: 'FORBIDDEN: WebRTC stream session belongs to another caller.',
        };
      }
    }

    // Verify against ai-tryon session ownership when sessionId maps to a persisted Try-On session
    const sessionRes = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/sessions/${encodeURIComponent(sessionId)}`,
      req,
      extraHeaders: {
        ...extraHeaders,
        'x-internal-secret': this.config.internalServiceSecret,
      },
      timeoutMs: TRYON_STREAM_OWNERSHIP_TIMEOUT_MS,
    });

    if (sessionRes.status === 401 || sessionRes.status === 403) {
      return {
        ok: false,
        status: 403,
        reason: 'FORBIDDEN: Caller does not own the requested Try-On session.',
      };
    }

    // FAIL-CLOSED: never allow stream ownership verification to succeed on upstream 5xx/timeout/errors.
    // Only HTTP 404 (session not persisted yet) may proceed to bind a brand-new ephemeral stream session.
    if (!sessionRes.ok && sessionRes.status !== 404) {
      return {
        ok: false,
        status: sessionRes.status >= 500 ? 503 : 403,
        reason:
          'FORBIDDEN: Unable to verify Try-On stream session ownership because upstream verification failed (fail-closed).',
      };
    }

    if (sessionRes.ok) {
      if (!sessionRes.body || typeof sessionRes.body !== 'object') {
        if (!isAdmin) {
          return {
            ok: false,
            status: 403,
            reason: 'FORBIDDEN: Invalid upstream Try-On session ownership payload (fail-closed).',
          };
        }
      } else {
        const root = sessionRes.body as Record<string, unknown>;
        const rec =
          root.data && typeof root.data === 'object' && !Array.isArray(root.data)
            ? (root.data as Record<string, unknown>)
            : root;
        const ownerUserId = this.readNonEmptyString(rec, 'userId', 'user_id', 'ownerUserId');
        const ownerGuestId = this.readNonEmptyString(
          rec,
          'guestSessionId',
          'guest_session_id',
          'ownerGuestSessionId',
        );
        if (!isAdmin) {
          if (!ownerUserId && !ownerGuestId) {
            return {
              ok: false,
              status: 403,
              reason: 'FORBIDDEN: Try-On session lacks verifiable owner metadata (fail-closed).',
            };
          }
          if (
            ownerUserId &&
            (!userId || !timingSafeOwnerStringEqual(userId.toLowerCase(), ownerUserId.toLowerCase()))
          ) {
            return {
              ok: false,
              status: 403,
              reason: 'FORBIDDEN: Caller does not own the requested Try-On session.',
            };
          }
          if (
            ownerGuestId &&
            (!guestSessionId || !timingSafeOwnerStringEqual(guestSessionId, ownerGuestId))
          ) {
            return {
              ok: false,
              status: 403,
              reason: 'FORBIDDEN: Caller does not own the requested guest Try-On session.',
            };
          }
        }
      }
    }

    if (this.streamSessionOwners.size > 500) {
      for (const [k, entry] of this.streamSessionOwners.entries()) {
        if (nowMs - entry.recordedAtMs > STREAM_OWNER_TTL_MS) {
          this.streamSessionOwners.delete(k);
        }
      }
    }
    if (!existingBinding) {
      this.streamSessionOwners.set(sessionId, {
        ownerKey: callerOwnerKey,
        recordedAtMs: nowMs,
      });
    }

    return { ok: true };
  }

  private async forwardOutfitPreview(
    body: unknown,
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.cartOutfitServiceUrl}/v1/outfits/preview`,
      req,
      body,
      extraHeaders,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      stripStorefrontSensitiveFields(payload),
    );
  }

  private async forwardTryOnSynthesize(
    body: unknown,
    req: BufferedTryOnRequest,
    res: Response,
  ): Promise<void> {
    const contentType = req.headers['content-type'] ?? 'application/json';
    const lowerContentType = contentType.toLowerCase();

    if (lowerContentType.includes('multipart/form-data')) {
      let rawBody: Buffer;
      try {
        rawBody = req._collectedRawBody ?? req.rawBody ?? (await collectRawRequestBody(req));
        req._collectedRawBody = rawBody;
      } catch (error) {
        res.status(413).json({
          success: false,
          data: null,
          error: {
            code: 'PAYLOAD_TOO_LARGE',
            message:
              error instanceof Error
                ? error.message
                : 'Uploaded try-on payload exceeds maximum allowed size.',
          },
        });
        return;
      }

      if (!this.enforcePrivacyConsentOrRespond(body ?? req.body, req, res, rawBody)) {
        return;
      }

      const extraHeaders = await this.resolveCallerHeaders(req);
      const upstream = await this.proxy.request({
        method: 'POST',
        url: `${this.config.aiTryonServiceUrl}/v1/tryon/synthesize`,
        req,
        rawBody,
        contentType,
        extraHeaders,
        timeoutMs: TRYON_SYNTHESIZE_TIMEOUT_MS,
      });
      this.proxy.sendProxyResponse(res, upstream, (payload) =>
        this.sanitizeTryOnPayload(payload),
      );
      return;
    }

    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }

    const normalizedForFallback = this.normalizeSynthesizeRequest(body);
    const fallbackCacheKey = this.computeSynthesizeCacheKey(normalizedForFallback);
    const forwardBody = this.prepareTryOnSynthesizeBody(body);
    const extraHeaders = await this.resolveCallerHeaders(req);

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/synthesize`,
      req,
      body: forwardBody,
      extraHeaders,
      timeoutMs: TRYON_SYNTHESIZE_TIMEOUT_MS,
    });

    if (this.isUpstreamUnreachable(upstream)) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      res.setHeader('X-Cache-Key', fallbackCacheKey);
      res.status(503).json({
        ...createApiErrorResponse(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Generative AI Try-On engine is currently offline or unconfigured.',
          {
            activeTier: TryOnProviderTier.UNCONFIGURED,
            cacheKey: fallbackCacheKey,
          },
          { correlationId, service: this.config.serviceName },
        ),
        activeTier: TryOnProviderTier.UNCONFIGURED,
        sanitizedMinioPresignedUrl: null,
        resultUrl: null,
      });
      return;
    }

    const upstreamCacheKey = this.extractUpstreamCacheKey(upstream.body);
    res.setHeader('X-Cache-Key', upstreamCacheKey ?? fallbackCacheKey);
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.sanitizeTryOnPayload(payload),
    );
  }

  private enforcePrivacyConsentOrRespond(
    body: unknown,
    req: BufferedTryOnRequest,
    res: Response,
    rawBodyOverride?: Buffer,
  ): boolean {
    const candidateReq: BufferedTryOnRequest =
      req.body !== undefined || body === undefined
        ? req
        : ({ ...req, body } as BufferedTryOnRequest);

    if (hasValidPrivacyConsent(candidateReq, rawBodyOverride)) {
      return true;
    }

    const exc = buildPrivacyConsentRequiredException(req, this.config.serviceName);
    res.status(exc.getStatus()).json(exc.getResponse());
    return false;
  }

  private resolveLiveVideoProviderPref():
    | 'auto'
    | 'decart_lucy'
    | 'fal_lucy'
    | 'remote_gpu'
    | 'disabled' {
    const raw = (process.env.TRYON_LIVE_VIDEO_PROVIDER ?? 'auto')
      .trim()
      .toLowerCase();
    if (raw === 'disabled' || raw === 'none' || raw === 'off' || raw === 'false') {
      return 'disabled';
    }
    if (raw === 'decart_lucy' || raw === 'decart') {
      return 'decart_lucy';
    }
    if (raw === 'fal_lucy' || raw === 'fal_realtime' || raw === 'fal') {
      return 'fal_lucy';
    }
    if (raw === 'remote_gpu') {
      return 'remote_gpu';
    }
    return 'auto';
  }

  private resolveDecartVtonModel(): string {
    return process.env.DECART_VTON_MODEL?.trim() || DECART_DEFAULT_VTON_MODEL;
  }

  private resolveFalRealtimeVtonModel(): string {
    return (
      process.env.FAL_REALTIME_VTON_MODEL?.trim() ||
      FAL_DEFAULT_REALTIME_VTON_MODEL
    );
  }

  private resolveRemoteGpuLiveModel(): string {
    return process.env.REMOTE_STREAM_VTON_MODEL?.trim() || 'catvton-lcm-dual-t4-live';
  }

  private resolveEffectiveRemoteStreamVtonUrl(): string {
    const raw = (process.env.REMOTE_STREAM_VTON_URL ?? '').trim();
    if (!raw) {
      return '';
    }
    const check = validateLiveVideoTunnelUrl(raw, { nodeEnv: this.config.nodeEnv });
    return check.ok ? check.normalizedUrl : '';
  }

  private async mintOrVerifyRemoteGpuStreamToken(params: {
    res: Response;
    correlationId: string;
    remoteTunnelUrl: string;
    streamMaxSeconds: number;
    dailyLimit: number;
    usedToday: number;
    callerQuotaKey: string;
    nowMs: number;
  }): Promise<void> {
    const remoteModel = this.resolveRemoteGpuLiveModel();
    const currentRemaining = Math.max(0, params.dailyLimit - params.usedToday);

    if (!params.remoteTunnelUrl) {
      const unconfMessage =
        'Chưa kết nối Kaggle Dual-T4 Video Tunnel (REMOTE_STREAM_VTON_URL). Vui lòng dán cấu hình tunnel trong Admin AI Ops hoặc dùng ngay Ảnh HD Offline RTX 3050 Ti 0đ.';
      params.res.status(503).json({
        ok: false,
        provider: 'none' satisfies LiveVideoProvider,
        model: remoteModel,
        code: 'REMOTE_STREAM_GPU_REQUIRED',
        fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
        streamMaxSeconds: params.streamMaxSeconds,
        dailyRemaining: currentRemaining,
        dailyLimit: params.dailyLimit,
        message: unconfMessage,
        success: false,
        data: null,
        error: {
          code: 'REMOTE_STREAM_GPU_REQUIRED',
          message: unconfMessage,
        },
        meta: {
          correlationId: params.correlationId,
          timestamp: new Date().toISOString(),
          service: this.config.serviceName,
        },
      });
      return;
    }

    let tunnelHealthy = false;
    try {
      const healthResp = await fetch(`${params.remoteTunnelUrl}/health`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'ngrok-skip-browser-warning': 'true',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(TRYON_REMOTE_GPU_HEALTH_TIMEOUT_MS),
      });
      if (healthResp.ok) {
        const rawText = (await healthResp.text()).trim();
        if (!rawText) {
          tunnelHealthy = true;
        } else {
          try {
            const parsed = JSON.parse(rawText) as Record<string, unknown>;
            tunnelHealthy = parsed?.ok !== false && parsed?.healthy !== false;
          } catch {
            tunnelHealthy = true;
          }
        }
      }
    } catch {
      tunnelHealthy = false;
    }

    if (!tunnelHealthy) {
      const offlineMessage =
        'Kaggle Dual-T4 Video Tunnel hiện đang ngoại tuyến hoặc đã hết phiên. Vui lòng cập nhật link tunnel mới trong Admin AI Ops hoặc dùng ngay Ảnh HD Offline RTX 3050 Ti 0đ.';
      params.res.status(503).json({
        ok: false,
        provider: 'none' satisfies LiveVideoProvider,
        model: remoteModel,
        code: 'REMOTE_STREAM_GPU_REQUIRED',
        fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
        streamMaxSeconds: params.streamMaxSeconds,
        dailyRemaining: currentRemaining,
        dailyLimit: params.dailyLimit,
        message: offlineMessage,
        success: false,
        data: null,
        error: {
          code: 'REMOTE_STREAM_GPU_REQUIRED',
          message: offlineMessage,
        },
        meta: {
          correlationId: params.correlationId,
          timestamp: new Date().toISOString(),
          service: this.config.serviceName,
        },
      });
      return;
    }

    const newUsedToday = this.incrementDailyStreamUsage(
      params.callerQuotaKey,
      params.nowMs,
    );
    const dailyRemaining = Math.max(0, params.dailyLimit - newUsedToday);
    params.res.setHeader('X-TryOn-Stream-Daily-Remaining', String(dailyRemaining));

    const ephemeralSessionToken = `rtk_${randomBytes(16).toString('hex')}`;
    const expiresAt = new Date(
      params.nowMs + TRYON_STREAM_TOKEN_TTL_SECONDS * 1000,
    ).toISOString();

    const payload: TryOnStreamTokenResponse = {
      ok: true,
      provider: 'remote_gpu',
      model: remoteModel,
      apiKey: ephemeralSessionToken,
      expiresAt,
      streamMaxSeconds: params.streamMaxSeconds,
      dailyRemaining,
      dailyLimit: params.dailyLimit,
    };

    params.res.status(200).json({
      ...payload,
      success: true,
      data: payload,
      error: null,
      meta: {
        correlationId: params.correlationId,
        timestamp: new Date().toISOString(),
        service: this.config.serviceName,
      },
    });
  }

  private resolveStreamMaxSeconds(): number {
    const raw = process.env.TRYON_STREAM_MAX_SECONDS?.trim();
    if (!raw) {
      return TRYON_STREAM_MAX_SECONDS;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return TRYON_STREAM_MAX_SECONDS;
    }
    return Math.min(parsed, TRYON_STREAM_MAX_SECONDS);
  }

  private resolveStreamDailyLimit(): number {
    const raw = process.env.TRYON_STREAM_DAILY_LIMIT?.trim();
    if (!raw) {
      return TRYON_STREAM_DEFAULT_DAILY_LIMIT;
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return TRYON_STREAM_DEFAULT_DAILY_LIMIT;
    }
    return Math.min(parsed, 1_000);
  }

  private resolveStreamCallerQuotaKey(
    req: AuthenticatedRequest,
    extraHeaders: Record<string, string | undefined>,
  ): string {
    const userId = extraHeaders['x-user-id']?.trim();
    if (userId) {
      return `user:${userId.toLowerCase()}`;
    }
    const guestSessionId = extraHeaders['x-guest-session-id']?.trim();
    if (guestSessionId) {
      return `guest:${guestSessionId}`;
    }
    return `ip:${this.proxy.extractClientIp(req)}`;
  }

  private getCurrentUtcDayKey(nowMs: number): string {
    return new Date(nowMs).toISOString().slice(0, 10);
  }

  private secondsUntilNextUtcMidnight(nowMs: number): number {
    const now = new Date(nowMs);
    const nextMidnightMs = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + 1,
      0,
      0,
      0,
      0,
    );
    return Math.max(1, Math.ceil((nextMidnightMs - nowMs) / 1000));
  }

  private getDailyStreamUsage(callerKey: string, nowMs: number): number {
    const dayKey = this.getCurrentUtcDayKey(nowMs);
    const existing = this.tryOnStreamDailyUsage.get(callerKey);
    if (!existing || existing.dayKey !== dayKey) {
      return 0;
    }
    return existing.count;
  }

  private incrementDailyStreamUsage(callerKey: string, nowMs: number): number {
    const dayKey = this.getCurrentUtcDayKey(nowMs);
    const existing = this.tryOnStreamDailyUsage.get(callerKey);
    const nextCount = existing && existing.dayKey === dayKey ? existing.count + 1 : 1;
    this.tryOnStreamDailyUsage.set(callerKey, { dayKey, count: nextCount });

    if (this.tryOnStreamDailyUsage.size > 1_000) {
      for (const [key, entry] of this.tryOnStreamDailyUsage.entries()) {
        if (entry.dayKey !== dayKey) {
          this.tryOnStreamDailyUsage.delete(key);
        }
      }
    }
    return nextCount;
  }

  private sendStreamTokenUnconfigured(
    res: Response,
    correlationId: string,
    model: string,
    streamMaxSeconds: number,
    dailyLimit: number,
    dailyRemaining: number,
    customMessage?: string,
  ): void {
    const message =
      customMessage ??
      'Chưa cấu hình DECART_API_KEY cho Gương Video Động 25–30 FPS. Đăng ký miễn phí tại https://platform.decart.ai và dán DECART_API_KEY vào .env, hoặc dùng Ảnh HD Offline RTX 3050 Ti (0đ).';
    res.status(503).json({
      ok: false,
      provider: 'none' satisfies LiveVideoProvider,
      model,
      code: 'DECART_API_KEY_NOT_CONFIGURED',
      freeSetupUrl: DECART_FREE_SETUP_URL,
      fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
      streamMaxSeconds,
      dailyRemaining,
      dailyLimit,
      message,
      success: false,
      data: null,
      error: {
        code: 'DECART_API_KEY_NOT_CONFIGURED',
        message,
      },
      meta: {
        correlationId,
        timestamp: new Date().toISOString(),
        service: this.config.serviceName,
      },
    });
  }

  private mergeBffLiveVideoCapabilities(
    base: TryOnCapabilitiesDTO,
  ): TryOnCapabilitiesDTO {
    const liveProviderPref = this.resolveLiveVideoProviderPref();
    const resolvedModel = this.resolveDecartVtonModel();
    const streamMaxSeconds = Math.min(
      base.streamMaxSeconds ?? TRYON_STREAM_MAX_SECONDS,
      this.resolveStreamMaxSeconds(),
    );
    const maxStreamSeconds = Math.min(
      base.maxStreamSeconds ?? TRYON_DEFAULT_MAX_STREAM_SECONDS,
      streamMaxSeconds,
    );
    const hasBffDecartKey = Boolean(process.env.DECART_API_KEY?.trim());
    const hasBffFalKey = Boolean(process.env.FAL_KEY?.trim());
    const resolvedFalModel = this.resolveFalRealtimeVtonModel();

    if (liveProviderPref === 'disabled') {
      const nextTier =
        base.activeTier === TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC
          ? base.hdImageVtonAvailable
            ? TryOnProviderTier.TIER2_CLOUD_HD_IMAGE
            : TryOnProviderTier.UNCONFIGURED
          : base.activeTier;
      return {
        ...base,
        activeTier: nextTier,
        realtimeVideoAvailable: false,
        streamVtonAvailable: false,
        maxStreamSeconds,
        streamMaxSeconds,
        liveVideoProvider: 'none',
        liveVideoModel: base.liveVideoModel || resolvedModel,
        liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
      };
    }

    const hasRemoteGpuConfigured =
      this.resolveEffectiveRemoteStreamVtonUrl().length > 0;
    const upstreamRemoteGpuLive =
      base.liveVideoProvider === 'remote_gpu' &&
      Boolean(base.streamVtonAvailable || base.realtimeVideoAvailable);

    if (
      liveProviderPref === 'remote_gpu' ||
      (liveProviderPref === 'auto' && hasRemoteGpuConfigured) ||
      (liveProviderPref === 'fal_lucy' && !hasBffFalKey && hasRemoteGpuConfigured)
    ) {
      if (hasRemoteGpuConfigured || upstreamRemoteGpuLive) {
        const cleanedProviders = base.activeProviders.filter(
          (provider) => provider !== 'fal_lucy' && provider !== 'decart_lucy',
        );
        const mergedProviders = cleanedProviders.includes('remote_gpu')
          ? cleanedProviders
          : ['remote_gpu', ...cleanedProviders];
        const remoteModel =
          base.liveVideoModel &&
          base.liveVideoModel !== FAL_DEFAULT_REALTIME_VTON_MODEL &&
          base.liveVideoModel !== DECART_DEFAULT_VTON_MODEL
            ? base.liveVideoModel
            : this.resolveRemoteGpuLiveModel();

        return {
          ...base,
          activeTier: TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC,
          realtimeVideoAvailable: true,
          streamVtonAvailable: true,
          activeProviders: mergedProviders,
          maxStreamSeconds,
          streamMaxSeconds,
          liveVideoProvider: 'remote_gpu',
          liveVideoModel: remoteModel,
          liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
        };
      }

      const nextTier =
        base.activeTier === TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC
          ? base.hdImageVtonAvailable
            ? TryOnProviderTier.TIER2_CLOUD_HD_IMAGE
            : TryOnProviderTier.UNCONFIGURED
          : base.activeTier;
      return {
        ...base,
        activeTier: nextTier,
        realtimeVideoAvailable: false,
        streamVtonAvailable: false,
        activeProviders: base.activeProviders.filter(
          (provider) =>
            provider !== 'fal_lucy' &&
            provider !== 'decart_lucy' &&
            provider !== 'remote_gpu',
        ),
        maxStreamSeconds,
        streamMaxSeconds,
        liveVideoProvider: 'none',
        liveVideoModel: this.resolveRemoteGpuLiveModel(),
        liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
      };
    }

    if (liveProviderPref === 'fal_lucy' && hasBffFalKey) {
      const mergedProviders = base.activeProviders.includes('fal_lucy')
        ? [...base.activeProviders]
        : ['fal_lucy', ...base.activeProviders];
      return {
        ...base,
        activeTier: TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC,
        realtimeVideoAvailable: true,
        streamVtonAvailable: true,
        activeProviders: mergedProviders,
        maxStreamSeconds,
        streamMaxSeconds,
        liveVideoProvider: 'fal_lucy',
        liveVideoModel: resolvedFalModel,
        liveVideoFreeSetupUrl: FAL_BILLING_SETUP_URL,
      };
    }

    if (hasBffDecartKey && liveProviderPref !== 'fal_lucy') {
      const mergedProviders = base.activeProviders.includes('decart_lucy')
        ? [...base.activeProviders]
        : ['decart_lucy', ...base.activeProviders];
      return {
        ...base,
        activeTier: TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC,
        realtimeVideoAvailable: true,
        streamVtonAvailable: true,
        activeProviders: mergedProviders,
        maxStreamSeconds,
        streamMaxSeconds,
        liveVideoProvider: 'decart_lucy',
        liveVideoModel: base.liveVideoModel || resolvedModel,
        liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
      };
    }

    const upstreamLiveAvailable = Boolean(
      base.streamVtonAvailable || base.realtimeVideoAvailable,
    );
    const inferredProvider: LiveVideoProvider =
      base.liveVideoProvider ??
      (upstreamLiveAvailable
        ? base.activeProviders.includes('decart_lucy')
          ? 'decart_lucy'
          : 'remote_gpu'
        : 'none');

    return {
      ...base,
      streamVtonAvailable: base.streamVtonAvailable ?? upstreamLiveAvailable,
      maxStreamSeconds,
      streamMaxSeconds,
      liveVideoProvider: inferredProvider,
      liveVideoModel: base.liveVideoModel || resolvedModel,
      liveVideoFreeSetupUrl: base.liveVideoFreeSetupUrl || DECART_FREE_SETUP_URL,
    };
  }

  private buildUnconfiguredCapabilities(): TryOnCapabilitiesDTO {
    return {
      activeTier: TryOnProviderTier.UNCONFIGURED,
      realtimeVideoAvailable: false,
      hdImageVtonAvailable: false,
      activeProviders: [],
      maxStreamSeconds: TRYON_DEFAULT_MAX_STREAM_SECONDS,
      retentionSeconds: TRYON_DEFAULT_RETENTION_SECONDS,
      requiresPrivacyConsent: true,
      securityShieldsActive: [...TRYON_ZERO_TRUST_SHIELDS],
      localWorkerOnline: false,
      weightsReady: false,
      loraLoaded: false,
      vramFreeMb: 0,
      gpuName: '',
      streamVtonAvailable: false,
      streamMaxSeconds: TRYON_STREAM_MAX_SECONDS,
      liveVideoProvider: 'none',
      liveVideoModel: this.resolveDecartVtonModel(),
      liveVideoFreeSetupUrl: DECART_FREE_SETUP_URL,
    };
  }

  private extractValidCapabilities(body: unknown): TryOnCapabilitiesDTO | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return null;
    }
    const rec = body as Record<string, unknown>;
    const candidate =
      rec.data && typeof rec.data === 'object' && !Array.isArray(rec.data)
        ? (rec.data as Record<string, unknown>)
        : rec;

    const parsed = TryOnCapabilitiesSchema.safeParse(candidate);
    if (!parsed.success) {
      return null;
    }
    return parsed.data;
  }

  /**
   * Defense-in-depth sanitizer ensuring raw third-party external AI provider URLs
   * are NEVER forwarded directly to clients, and mirroring clean MinIO URLs into
   * `sanitizedMinioPresignedUrl`.
   */
  private sanitizeTryOnPayload(payload: unknown): unknown {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return payload;
    }

    const sanitizeRecord = (rec: Record<string, unknown>): Record<string, unknown> => {
      const copy: Record<string, unknown> = { ...rec };
      const urlKeys = [
        'sanitizedMinioPresignedUrl',
        'resultUrl',
        'resultImageUrl',
      ] as const;

      for (const key of urlKeys) {
        const val = copy[key];
        if (
          typeof val === 'string' &&
          val.trim().length > 0 &&
          /^https?:\/\//i.test(val.trim()) &&
          !isSanitizedTryOnResultUrl(val.trim())
        ) {
          copy[key] = null;
        }
      }

      const cleanCandidate =
        (typeof copy.sanitizedMinioPresignedUrl === 'string' &&
        copy.sanitizedMinioPresignedUrl.trim().length > 0
          ? copy.sanitizedMinioPresignedUrl.trim()
          : null) ??
        (typeof copy.resultUrl === 'string' && copy.resultUrl.trim().length > 0
          ? copy.resultUrl.trim()
          : null) ??
        (typeof copy.resultImageUrl === 'string' &&
        copy.resultImageUrl.trim().length > 0
          ? copy.resultImageUrl.trim()
          : null);

      if (
        copy.sanitizedMinioPresignedUrl === undefined &&
        cleanCandidate &&
        (/^https?:\/\//i.test(cleanCandidate) ? isSanitizedTryOnResultUrl(cleanCandidate) : true)
      ) {
        copy.sanitizedMinioPresignedUrl = cleanCandidate;
      }

      return copy;
    };

    const top = sanitizeRecord(payload as Record<string, unknown>);
    if (top.data && typeof top.data === 'object' && !Array.isArray(top.data)) {
      top.data = sanitizeRecord(top.data as Record<string, unknown>);
    }
    return top;
  }

  private prepareTryOnSynthesizeBody(raw: unknown): unknown {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return raw;
    }

    const input = raw as Record<string, unknown>;
    const prepared: Record<string, unknown> = { ...input };

    // Preserve all caller fields verbatim (including privacyConsent, mode, personObjectKey, poseLandmarks, etc.)
    // while bridging legacy alias keys non-destructively.
    if (
      prepared.personImageDataUrl === undefined &&
      typeof input.personImageBase64 === 'string' &&
      input.personImageBase64.trim().length > 0
    ) {
      prepared.personImageDataUrl = input.personImageBase64.trim();
    }

    if (Array.isArray(input.garments)) {
      prepared.garments = input.garments.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return item;
        }
        const record = item as Record<string, unknown>;
        const garmentCopy: Record<string, unknown> = { ...record };
        const hasGarmentImageUrl =
          typeof record.garmentImageUrl === 'string' &&
          record.garmentImageUrl.trim().length > 0;
        const hasCleanUrl =
          typeof record.cleanGarmentUrl768x1024 === 'string' &&
          record.cleanGarmentUrl768x1024.trim().length > 0;

        if (!hasGarmentImageUrl && hasCleanUrl) {
          garmentCopy.garmentImageUrl = (
            record.cleanGarmentUrl768x1024 as string
          ).trim();
        } else if (!hasCleanUrl && hasGarmentImageUrl) {
          garmentCopy.cleanGarmentUrl768x1024 = (
            record.garmentImageUrl as string
          ).trim();
        }
        return garmentCopy;
      });
    }

    return prepared;
  }

  private extractUpstreamCacheKey(body: unknown): string | null {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return null;
    }
    const record = body as Record<string, unknown>;
    if (typeof record.cacheKey === 'string' && record.cacheKey.trim().length > 0) {
      return record.cacheKey.trim();
    }
    if (
      record.data &&
      typeof record.data === 'object' &&
      !Array.isArray(record.data)
    ) {
      const dataRecord = record.data as Record<string, unknown>;
      if (
        typeof dataRecord.cacheKey === 'string' &&
        dataRecord.cacheKey.trim().length > 0
      ) {
        return dataRecord.cacheKey.trim();
      }
    }
    return null;
  }

  private isUpstreamUnreachable(upstream: ProxyResponseResult): boolean {
    if (
      upstream.status !== 503 ||
      !upstream.body ||
      typeof upstream.body !== 'object' ||
      Array.isArray(upstream.body)
    ) {
      return false;
    }
    const record = upstream.body as Record<string, unknown>;
    const err =
      record.error && typeof record.error === 'object'
        ? (record.error as Record<string, unknown>)
        : undefined;
    const meta =
      record.meta && typeof record.meta === 'object'
        ? (record.meta as Record<string, unknown>)
        : undefined;
    return (
      err?.code === 'DEPENDENCY_UNAVAILABLE' &&
      meta?.service === this.config.serviceName
    );
  }

  private async resolveCallerHeaders(
    req: AuthenticatedRequest,
  ): Promise<Record<string, string | undefined>> {
    // Strip any client-spoofed privileged headers before injecting verified JWT claims
    delete req.headers['x-user-id'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];

    const user = await this.jwtVerifier.verifyRequestOptional(req);
    const guestSessionId = this.extractGuestSessionId(req);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);

    return {
      'x-user-id': user?.sub,
      'x-actor-roles': user ? user.roles.join(',') : undefined,
      'x-loyalty-tier': user?.loyaltyTier,
      'x-guest-session-id': guestSessionId,
      'x-client-ip': clientIp,
      'x-forwarded-for': clientIp,
      'x-correlation-id': correlationId,
    };
  }

  private hasExplicitTryOnFlag(record: Record<string, unknown>): boolean {
    return (
      record.fromAiTryOn === true ||
      record.tuPhongThuDoAi === true ||
      record.fromAiTryon === true
    );
  }

  private readNonEmptyString(
    record: Record<string, unknown>,
    ...keys: readonly string[]
  ): string | undefined {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim();
      }
    }
    return undefined;
  }

  private indexCartItemsBySku(
    cartResponseBody: unknown,
  ): Map<string, Record<string, unknown>> {
    const map = new Map<string, Record<string, unknown>>();
    if (
      !cartResponseBody ||
      typeof cartResponseBody !== 'object' ||
      Array.isArray(cartResponseBody)
    ) {
      return map;
    }

    const root = cartResponseBody as Record<string, unknown>;
    const payload =
      root.data && typeof root.data === 'object' && !Array.isArray(root.data)
        ? (root.data as Record<string, unknown>)
        : root;

    if (!Array.isArray(payload.items)) {
      return map;
    }

    for (const rawItem of payload.items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        continue;
      }
      const item = rawItem as Record<string, unknown>;
      const skuId = this.readNonEmptyString(item, 'skuId');
      if (skuId) {
        map.set(skuId, item);
      }
    }
    return map;
  }

  private extractTryOnConversionSignals(
    rawBody: unknown,
    cartResponseBody: unknown,
    isBundle: boolean,
  ): TryOnConversionSignalMetadata[] {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return [];
    }

    const input = rawBody as Record<string, unknown>;
    const cartBySku = this.indexCartItemsBySku(cartResponseBody);
    const topLevelSessionId = this.readNonEmptyString(
      input,
      'sessionId',
      'tryOnSessionId',
      'tryonSessionId',
    );
    const candidates: Record<string, unknown>[] = [];

    if (isBundle) {
      if (!Array.isArray(input.items)) {
        return [];
      }
      const bundleFlag = this.hasExplicitTryOnFlag(input);
      for (const rawItem of input.items) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          continue;
        }
        const itemRecord = rawItem as Record<string, unknown>;
        if (bundleFlag || this.hasExplicitTryOnFlag(itemRecord)) {
          candidates.push(itemRecord);
        }
      }
    } else if (this.hasExplicitTryOnFlag(input)) {
      candidates.push(input);
    }

    const signals: TryOnConversionSignalMetadata[] = [];
    const seen = new Set<string>();

    for (const item of candidates) {
      const skuId = this.readNonEmptyString(item, 'skuId');
      const matchedCartItem = skuId ? cartBySku.get(skuId) : undefined;
      const variantId =
        this.readNonEmptyString(item, 'variantId') ??
        (matchedCartItem
          ? this.readNonEmptyString(matchedCartItem, 'variantId')
          : undefined);
      const productId =
        this.readNonEmptyString(item, 'productId') ??
        (matchedCartItem
          ? this.readNonEmptyString(matchedCartItem, 'productId')
          : undefined) ??
        variantId ??
        skuId;

      if (!productId) {
        continue;
      }

      const skuCode =
        this.readNonEmptyString(item, 'skuCode') ??
        (matchedCartItem
          ? this.readNonEmptyString(matchedCartItem, 'skuCode')
          : undefined);
      const sizeCode =
        this.readNonEmptyString(item, 'sizeCode') ??
        (matchedCartItem
          ? this.readNonEmptyString(matchedCartItem, 'sizeCode')
          : undefined);
      const sessionId =
        this.readNonEmptyString(
          item,
          'sessionId',
          'tryOnSessionId',
          'tryonSessionId',
        ) ?? topLevelSessionId;

      const dedupeKey = `${productId}|${skuId ?? ''}|${variantId ?? ''}`;
      if (seen.has(dedupeKey)) {
        continue;
      }
      seen.add(dedupeKey);

      signals.push({
        productId,
        ...(skuId ? { skuId } : {}),
        ...(variantId ? { variantId } : {}),
        ...(skuCode ? { skuCode } : {}),
        ...(sizeCode ? { sizeCode } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
    }

    return signals;
  }

  private fireTryOnConversionSignals(
    signals: readonly TryOnConversionSignalMetadata[],
    req: AuthenticatedRequest,
    extraHeaders: Record<string, string | undefined>,
  ): void {
    // Strictly non-blocking fire-and-forget anonymous metadata telemetry (zero personal image!)
    void Promise.allSettled(
      signals.map(async (signal) => {
        const anonymousPayload: Record<string, unknown> = {
          productId: signal.productId,
          ...(signal.skuId ? { skuId: signal.skuId } : {}),
          ...(signal.variantId ? { variantId: signal.variantId } : {}),
          ...(signal.skuCode ? { skuCode: signal.skuCode } : {}),
          ...(signal.sizeCode ? { sizeCode: signal.sizeCode } : {}),
          ...(signal.sessionId ? { sessionId: signal.sessionId } : {}),
        };

        const primaryRes = await this.proxy.request({
          method: 'POST',
          url: `${this.config.aiTryonServiceUrl}/v1/tryon/signals`,
          req,
          body: {
            ...anonymousPayload,
            eventType: 'THEM_GIO_SAU_THU',
          },
          extraHeaders,
          timeoutMs: TRYON_SIGNAL_TIMEOUT_MS,
        });

        if (
          !primaryRes.ok &&
          (primaryRes.status === 400 || primaryRes.status === 422)
        ) {
          await this.proxy.request({
            method: 'POST',
            url: `${this.config.aiTryonServiceUrl}/v1/tryon/signals`,
            req,
            body: {
              ...anonymousPayload,
              signalType: 'ADD_TO_CART_AFTER_TRYON',
              eventType: 'ADD_TO_CART_AFTER_TRYON',
            },
            extraHeaders,
            timeoutMs: TRYON_SIGNAL_TIMEOUT_MS,
          });
        }
      }),
    );
  }

  private normalizeCartItemBody(raw: unknown): unknown {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return raw;
    }

    const input = raw as Record<string, unknown>;
    const normalized: Record<string, unknown> = { ...input };

    // Map optional Try-On attribution aliases (`fromAiTryOn`, `tuPhongThuDoAi`) to canonical `fromAiTryon`
    // and strip non-canonical alias keys so downstream cart validation never rejects with HTTP 400.
    const hasTryOnFlag =
      'fromAiTryon' in input ||
      'fromAiTryOn' in input ||
      'tuPhongThuDoAi' in input;
    if (hasTryOnFlag) {
      normalized.fromAiTryon =
        Boolean(input.fromAiTryon) ||
        Boolean(input.fromAiTryOn) ||
        Boolean(input.tuPhongThuDoAi);
    }
    delete normalized.fromAiTryOn;
    delete normalized.tuPhongThuDoAi;

    // Normalize optional `quantity` alias to canonical `qty`
    if (normalized.qty === undefined && input.quantity !== undefined) {
      const parsedQty =
        typeof input.quantity === 'number'
          ? input.quantity
          : Number.parseInt(String(input.quantity), 10);
      if (Number.isInteger(parsedQty) && parsedQty >= 1 && parsedQty <= 99) {
        normalized.qty = parsedQty;
      }
    }
    delete normalized.quantity;

    // Map Try-On garment slot aliases (`upper`, `lower`, `onePiece`, `outerwear`) to canonical `OutfitSlot`
    if (typeof input.slot === 'string') {
      const mappedSlot = TRYON_SLOT_TO_OUTFIT_SLOT[input.slot.trim().toLowerCase()];
      if (mappedSlot) {
        normalized.slot = mappedSlot;
      }
    }

    return normalized;
  }

  private normalizeOutfitBundleBody(raw: unknown): unknown {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return raw;
    }

    const input = raw as Record<string, unknown>;
    if (!Array.isArray(input.items)) {
      return raw;
    }

    const topLevelTryOn = this.hasExplicitTryOnFlag(input);
    const normalized: Record<string, unknown> = {
      ...input,
      items: input.items.map((item) => {
        if (
          topLevelTryOn &&
          item &&
          typeof item === 'object' &&
          !Array.isArray(item)
        ) {
          return this.normalizeCartItemBody({
            ...(item as Record<string, unknown>),
            fromAiTryon: true,
          });
        }
        return this.normalizeCartItemBody(item);
      }),
    };
    delete normalized.fromAiTryOn;
    delete normalized.tuPhongThuDoAi;
    delete normalized.fromAiTryon;

    return normalized;
  }

  private normalizeSynthesizeRequest(raw: unknown): TryOnSynthesizeRequestPayload {
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};

    const personFrameHash =
      typeof body.personFrameHash === 'string' &&
      body.personFrameHash.trim().length > 0
        ? body.personFrameHash.trim()
        : 'anonymous';

    const rawPreset =
      typeof body.lightingPreset === 'string'
        ? body.lightingPreset.trim().toLowerCase()
        : 'atelier';
    const lightingPreset: TryOnLightingPreset = TRYON_LIGHTING_PRESETS.has(
      rawPreset as TryOnLightingPreset,
    )
      ? (rawPreset as TryOnLightingPreset)
      : 'atelier';

    const poseLandmarks = Array.isArray(body.poseLandmarks)
      ? body.poseLandmarks
      : undefined;

    const rawGarments = Array.isArray(body.garments) ? body.garments : [];
    const garments: TryOnSynthesizeGarmentPayload[] = rawGarments
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      )
      .map((item) => {
        const cleanUrl =
          typeof item.cleanGarmentUrl768x1024 === 'string' &&
          item.cleanGarmentUrl768x1024.trim().length > 0
            ? item.cleanGarmentUrl768x1024.trim()
            : typeof item.garmentImageUrl === 'string' &&
                item.garmentImageUrl.trim().length > 0
              ? item.garmentImageUrl.trim()
              : undefined;
        const colorHex =
          typeof item.colorHex === 'string' && item.colorHex.trim().length > 0
            ? item.colorHex.trim()
            : undefined;

        return {
          productId:
            typeof item.productId === 'string' ? item.productId.trim() : '',
          variantId:
            typeof item.variantId === 'string' ? item.variantId.trim() : '',
          slot: typeof item.slot === 'string' ? item.slot.trim() : 'upper',
          ...(cleanUrl ? { cleanGarmentUrl768x1024: cleanUrl } : {}),
          ...(colorHex ? { colorHex } : {}),
        };
      });

    const personImageDataUrl =
      typeof body.personImageDataUrl === 'string' &&
      body.personImageDataUrl.trim().length > 0
        ? body.personImageDataUrl.trim()
        : typeof body.personImageBase64 === 'string' &&
            body.personImageBase64.trim().length > 0
          ? body.personImageBase64.trim()
          : undefined;

    return {
      personFrameHash,
      lightingPreset,
      ...(poseLandmarks ? { poseLandmarks } : {}),
      garments,
      ...(personImageDataUrl ? { personImageDataUrl } : {}),
    };
  }

  private computeSynthesizeCacheKey(
    payload: TryOnSynthesizeRequestPayload,
  ): string {
    const sortedGarments = payload.garments
      .map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        slot: item.slot.toLowerCase(),
        cleanGarmentUrl768x1024: item.cleanGarmentUrl768x1024 ?? '',
        colorHex: (item.colorHex ?? '').toLowerCase(),
      }))
      .sort((a, b) =>
        `${a.slot}|${a.productId}|${a.variantId}|${a.colorHex}|${a.cleanGarmentUrl768x1024}`.localeCompare(
          `${b.slot}|${b.productId}|${b.variantId}|${b.colorHex}|${b.cleanGarmentUrl768x1024}`,
        ),
      );

    return createHash('sha256')
      .update(
        JSON.stringify({
          personFrameHash: payload.personFrameHash,
          garments: sortedGarments,
          lightingPreset: payload.lightingPreset,
        }),
      )
      .digest('hex');
  }

  private extractGuestSessionId(req: AuthenticatedRequest): string | undefined {
    const raw = req.headers['x-guest-session-id'];
    const val = Array.isArray(raw) ? raw[0] : raw;
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    return undefined;
  }
}
