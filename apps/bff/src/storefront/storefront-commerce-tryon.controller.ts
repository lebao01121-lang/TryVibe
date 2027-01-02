import { createHash } from 'node:crypto';
import {
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  boundedMapSet,
  createApiErrorResponse,
  DECART_FREE_SETUP_URL,
  ErrorCode,
  LookbookGenerateRequestSchema,
  ParseMultilayerRequestSchema,
  Permission,
  Role,
  TryOnMotionClipRequestSchema,
  TryOnMultiLayerScanRequestSchema,
  TryOnProviderTier,
  TRYON_STREAM_MAX_SECONDS,
  TryOnStreamOfferSchema,
  TryOnStreamTokenRequestSchema,
  TryOnVisionInspectRequestSchema,
  type JwtAccessPayload,
  type LiveVideoProvider,
  type TryOnStreamTokenResponse,
} from '@atelier/contracts';
import {
  getOrCreateCorrelationId,
  verifyInternalSecretToken,
  type HeaderBag,
} from '@atelier/observability';
import type { Response } from 'express';
import {
  collectRawRequestBody,
  HttpProxyService,
} from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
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
import {
  buildMergedTryOnCapabilitiesResponse,
  computeSynthesizeCacheKey,
  enforceMaxTryOnJsonPayloadSize,
  extractTryOnConversionSignals,
  extractUpstreamCacheKey,
  fireTryOnConversionSignals,
  getDailyStreamUsage,
  incrementDailyStreamUsage,
  isUpstreamTryOnTimeout,
  isUpstreamTryOnUnreachable,
  mintOrVerifyRemoteGpuStreamToken,
  normalizeBffGarmentScanSlot,
  normalizeBffMotionReelClothType,
  normalizeBffMotionReelMode,
  normalizeBffMotionReelPreset,
  normalizeCartItemBody,
  normalizeOutfitBundleBody,
  normalizeSynthesizeRequest,
  prepareTryOnSynthesizeBody,
  readNonEmptyTryOnString,
  resolveDecartVtonModel,
  resolveEffectiveRemoteStreamVtonUrl,
  resolveLiveVideoProviderPref,
  resolveStreamDailyLimit,
  resolveStreamMaxSeconds,
  resolveTryOnQualityMode,
  sanitizeTryOnPayload,
  scrubSecretText,
  secondsUntilNextUtcMidnight,
  stripInternalWorkerSecrets,
  stripStreamTokenSecrets,
  wrapTryOnSuccessEnvelopeIfNeeded,
  type TryOnMotionReelMode,
} from './storefront-tryon.helper';

export { resolveTryOnQualityMode };

const TRYON_CAPABILITIES_TIMEOUT_MS = 5_000;
const TRYON_STREAM_TOKEN_TIMEOUT_MS = 10_000;
const TRYON_SYNTHESIZE_TIMEOUT_MS = 165_000;
const TRYON_JOB_STATUS_TIMEOUT_MS = 15_000;
const TRYON_JOB_CANCEL_TIMEOUT_MS = 10_000;
const TRYON_PARSE_MULTILAYER_TIMEOUT_MS = 25_000;
const TRYON_GARMENT_SCAN_TIMEOUT_MS = 15_000;
const TRYON_LIVE_FRAME_TIMEOUT_MS = 25_000;
const TRYON_LIVE_GARMENT_RIG_TIMEOUT_MS = 25_000;
const TRYON_DEPTH_MAP_TIMEOUT_MS = 30_000;
const TRYON_ANIMATE_STILL_TIMEOUT_MS = 45_000;
const TRYON_ANIMATE_STILL_CLOUD_I2V_TIMEOUT_MS = 95_000;
const TRYON_MULTI_LAYER_SCAN_TIMEOUT_MS = 25_000;
const TRYON_VISION_INSPECT_TIMEOUT_MS = 22_000;
const TRYON_GARMENT_SCAN_MAX_JSON_BYTES = 12 * 1024 * 1024;
const TRYON_LIVE_GARMENT_RIG_MAX_JSON_BYTES = 12 * 1024 * 1024;
const TRYON_DEPTH_MAP_MAX_JSON_BYTES = 12 * 1024 * 1024;
const TRYON_ANIMATE_STILL_MAX_JSON_BYTES = 12 * 1024 * 1024;
const TRYON_VISION_MAX_PAYLOAD_BYTES = 10 * 1024 * 1024;
const TRYON_STREAM_OFFER_TIMEOUT_MS = 15_000;
const TRYON_STREAM_MOTION_CLIP_TIMEOUT_MS = 65_000;
const TRYON_STREAM_OWNERSHIP_TIMEOUT_MS = 3_000;
const TRYON_LOOKBOOK_GENERATE_TIMEOUT_MS = 165_000;
const TRYON_DEMAND_SIGNALS_TIMEOUT_MS = 10_000;

const TRYON_UPLOAD_RATE_LIMIT_MAX = 20;
const TRYON_PARSE_RATE_LIMIT_MAX = 20;
const TRYON_MULTI_LAYER_SCAN_RATE_LIMIT_MAX = 20;
const TRYON_GARMENT_SCAN_RATE_LIMIT_MAX = 30;
const TRYON_LIVE_FRAME_RATE_LIMIT_MAX = 45;
const TRYON_LIVE_GARMENT_RIG_RATE_LIMIT_MAX = 30;
const TRYON_DEPTH_MAP_RATE_LIMIT_MAX = 20;
const TRYON_ANIMATE_STILL_RATE_LIMIT_MAX = 20;
const TRYON_VISION_INSPECT_RATE_LIMIT_MAX = 24;
const TRYON_PARSE_RATE_LIMIT_WINDOW_MS = 60_000;
const TRYON_STREAM_RATE_LIMIT_MAX = 15;
const TRYON_STREAM_RATE_LIMIT_WINDOW_MS = 60_000;
const TRYON_MOTION_CLIP_RATE_LIMIT_MAX = 10;
const TRYON_MOTION_CLIP_RATE_LIMIT_WINDOW_MS = 60_000;
const TRYON_STREAM_TOKEN_RATE_LIMIT_MAX = 6;
const TRYON_STREAM_TOKEN_RATE_LIMIT_WINDOW_MS = 60_000;
const STREAM_OWNER_TTL_MS = 15 * 60_000;
const VALID_STREAM_SESSION_ID_RE = /^[A-Za-z0-9._-]{3,128}$/;

const timingSafeOwnerStringEqual = verifyInternalSecretToken;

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
    @Optional() @Inject(BffRedisService) private readonly redis?: BffRedisService,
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
    const normalizedBody = normalizeCartItemBody(body);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.cartOutfitServiceUrl}/v1/cart/items`,
      req,
      body: normalizedBody,
      extraHeaders,
    });
    if (upstream.ok) {
      const signals = extractTryOnConversionSignals(
        body,
        upstream.body,
        false,
      );
      if (signals.length > 0) {
        fireTryOnConversionSignals({
          signals,
          req,
          extraHeaders,
          proxy: this.proxy,
          aiTryonServiceUrl: this.config.aiTryonServiceUrl,
        });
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
    const normalizedBody = normalizeOutfitBundleBody(body);
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.cartOutfitServiceUrl}/v1/cart/outfit-bundle`,
      req,
      body: normalizedBody,
      extraHeaders,
    });
    if (upstream.ok) {
      const signals = extractTryOnConversionSignals(
        body,
        upstream.body,
        true,
      );
      if (signals.length > 0) {
        fireTryOnConversionSignals({
          signals,
          req,
          extraHeaders,
          proxy: this.proxy,
          aiTryonServiceUrl: this.config.aiTryonServiceUrl,
        });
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
    res.status(200).json(
      buildMergedTryOnCapabilitiesResponse({
        upstreamOk: upstream.ok,
        upstreamBody: upstream.body,
        config: this.config,
        correlationId,
      }),
    );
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

  @Post('tryon/live-frame')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async synthesizeTryOnLiveFrame(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !await this.enforceTryOnRateLimit(
        'tryon_live_frame',
        TRYON_LIVE_FRAME_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    if (
      !this.enforceMaxJsonPayloadSize(
        req,
        body,
        TRYON_GARMENT_SCAN_MAX_JSON_BYTES,
        res,
        'Live mirror frame payload exceeds maximum 12MB limit.',
      )
    ) {
      return;
    }

    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }

    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const rec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    const rawPerson =
      rec && typeof rec.personImageDataUrl === 'string' && rec.personImageDataUrl.trim().length >= 32
        ? rec.personImageDataUrl.trim()
        : rec && typeof rec.frameDataUrl === 'string' && rec.frameDataUrl.trim().length >= 32
          ? rec.frameDataUrl.trim()
          : '';
    const garments = rec && Array.isArray(rec.garments) ? rec.garments : [];

    if (!rawPerson || garments.length === 0) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid live-frame Try-On payload: personImageDataUrl and at least 1 garment are required.',
          { field: !rawPerson ? 'personImageDataUrl' : 'garments' },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const extraHeaders = await this.resolveCallerHeaders(req);
    const preparedBody = prepareTryOnSynthesizeBody({
      ...rec,
      personImageDataUrl: rawPerson,
      privacyConsent: true,
    });
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/live-frame`,
      req,
      body: preparedBody,
      extraHeaders,
      timeoutMs: TRYON_LIVE_FRAME_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  @Post('tryon/live-garment-rig')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async extractTryOnLiveGarmentRig(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !await this.enforceTryOnRateLimit(
        'tryon_live_garment_rig',
        TRYON_LIVE_GARMENT_RIG_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    if (
      !this.enforceMaxJsonPayloadSize(
        req,
        body,
        TRYON_LIVE_GARMENT_RIG_MAX_JSON_BYTES,
        res,
        'Live garment rig payload exceeds maximum 12MB limit.',
      )
    ) {
      return;
    }

    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }

    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
    const rec =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : null;
    const garments = rec && Array.isArray(rec.garments) ? rec.garments : [];

    if (garments.length === 0) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid live-garment-rig payload: at least 1 garment is required.',
          { field: 'garments' },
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
    const preparedBody = prepareTryOnSynthesizeBody({
      ...rec,
      privacyConsent: true,
    });
    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/live-garment-rig`,
      req,
      body: preparedBody,
      extraHeaders,
      timeoutMs: TRYON_LIVE_GARMENT_RIG_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
  }

  @Post('tryon/depth-map')
  @UseGuards(CustomerAuthGuard, PrivacyConsentAndRoomAuthGuard)
  async estimateTryOnDepthMap(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !await this.enforceTryOnRateLimit(
        'tryon_depth_map',
        TRYON_DEPTH_MAP_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
      )
    ) {
      return;
    }

    if (
      !this.enforceMaxJsonPayloadSize(
        req,
        body,
        TRYON_DEPTH_MAP_MAX_JSON_BYTES,
        res,
        'Depth map payload exceeds maximum 12MB limit.',
      )
    ) {
      return;
    }

    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }

    const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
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
              : rec &&
                  typeof rec.personImageDataUrl === 'string' &&
                  rec.personImageDataUrl.trim().length > 0
                ? rec.personImageDataUrl.trim()
                : '';

    if (!rawImage) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid depth-map payload: non-empty imageBase64 or imageDataUrl is required.',
          { field: 'imageBase64' },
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

    const callerHeaders = await this.resolveCallerHeaders(req);
    const extraHeaders: Record<string, string | undefined> = {
      ...callerHeaders,
      ...(this.config.internalServiceSecret
        ? { 'x-internal-secret': this.config.internalServiceSecret }
        : {}),
    };

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/depth-map`,
      req,
      body: {
        imageBase64: rawImage,
        clothType,
        privacyConsent: true,
      },
      extraHeaders,
      timeoutMs: TRYON_DEPTH_MAP_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      this.wrapSuccessEnvelopeIfNeeded(
        stripStorefrontSensitiveFields(stripInternalWorkerSecrets(payload)),
        upstream.ok,
      ),
    );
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
      timeoutMs: TRYON_JOB_STATUS_TIMEOUT_MS,
    });
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeTryOnPayload(payload),
    );
  }

  @Get('tryon/jobs/:jobId/image')
  @UseGuards(CustomerAuthGuard)
  async getTryOnJobImage(
    @Param('jobId') jobId: string,
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const extraHeaders = await this.resolveCallerHeaders(req);
    const upstream = await this.proxy.request({
      method: 'GET',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/jobs/${encodeURIComponent(jobId)}/image`,
      req,
      binary: true,
      extraHeaders,
      timeoutMs: TRYON_JOB_STATUS_TIMEOUT_MS,
    });
    res.setHeader('Cache-Control', 'private, no-store');
    this.proxy.sendProxyResponse(res, upstream);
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
      timeoutMs: TRYON_JOB_CANCEL_TIMEOUT_MS,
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
    if (
      !await this.enforceTryOnRateLimit(
        'tryon_upload',
        TRYON_UPLOAD_RATE_LIMIT_MAX,
        TRYON_PARSE_RATE_LIMIT_WINDOW_MS,
        req,
        res,
        { keyByGuestSession: true },
      )
    ) {
      return;
    }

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
      sanitizeTryOnPayload(payload),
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
      sanitizeTryOnPayload(payload),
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
      !await this.enforceTryOnRateLimit(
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
      !await this.enforceTryOnRateLimit(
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
      !await this.enforceTryOnRateLimit(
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
      !await this.enforceTryOnRateLimit(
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
          'Invalid preset: expected editorial_sway, runway_zoom, gentle_breeze, or depth_orbit.',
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
    const minFps = 6;
    const fps = rawFps === undefined || rawFps === null ? defaultFps : Number(rawFps);
    if (!Number.isInteger(fps) || fps < minFps || fps > 30) {
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Invalid fps: expected an integer between ${minFps} and 30.`,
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

    if (isUpstreamTryOnUnreachable(upstream, this.config.serviceName)) {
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
  @UseGuards(CustomerAuthGuard)
  async inspectTryOnVision(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !await this.enforceTryOnRateLimit(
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
  @UseGuards(CustomerAuthGuard)
  async scanMultiLayerGarmentSet(
    @Body() body: unknown,
    @Req() req: BufferedTryOnRequest,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    if (
      !await this.enforceTryOnRateLimit(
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
      !await this.enforceTryOnRateLimit(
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
    const streamMaxSeconds = resolveStreamMaxSeconds();
    const resolvedModel = resolveDecartVtonModel();
    const dailyLimit = resolveStreamDailyLimit();
    const callerQuotaKey = this.resolveStreamCallerQuotaKey(req, extraHeaders);
    const nowMs = Date.now();
    const usedToday = getDailyStreamUsage(
      this.tryOnStreamDailyUsage,
      callerQuotaKey,
      nowMs,
    );

    res.setHeader('X-TryOn-Stream-Daily-Limit', String(dailyLimit));
    res.setHeader(
      'X-TryOn-Stream-Daily-Remaining',
      String(Math.max(0, dailyLimit - usedToday)),
    );

    if (usedToday >= dailyLimit) {
      const retryAfterSeconds = secondsUntilNextUtcMidnight(nowMs);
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

    const liveProviderPref = resolveLiveVideoProviderPref();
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

    const remoteTunnelUrl = resolveEffectiveRemoteStreamVtonUrl(this.config);
    const hasRemoteGpuConfigured = remoteTunnelUrl.length > 0;
    if (
      liveProviderPref === 'remote_gpu' ||
      (liveProviderPref === 'auto' && hasRemoteGpuConfigured)
    ) {
      await mintOrVerifyRemoteGpuStreamToken({
        config: this.config,
        usageStore: this.tryOnStreamDailyUsage,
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
    if (liveProviderPref === 'fal_lucy' && hasRemoteGpuConfigured) {
      await mintOrVerifyRemoteGpuStreamToken({
        config: this.config,
        usageStore: this.tryOnStreamDailyUsage,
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

    const masterApiKey = process.env.DECART_API_KEY?.trim() || '';
    if (
      (falKey.length > 0 && liveProviderPref === 'fal_lucy') ||
      (masterApiKey.length > 0 && liveProviderPref !== 'fal_lucy')
    ) {
      // Strict Local AI 0đ fail-closed policy: never invoke external paid cloud SDKs/APIs
      // and never echo master keys in responses.
      const localOnlyMessage =
        'TryVibe đang vận hành ở chế độ Local AI 0đ (không dùng dịch vụ đám mây trả phí). Bạn có thể chuyển sang chế độ Thử Ảnh Chuẩn HD nội bộ (CatVTON RTX 0đ).';

      res.status(503).json({
        ok: false,
        provider: 'none' satisfies LiveVideoProvider,
        model: resolvedModel,
        code: 'LOCAL_AI_ONLY_MODE',
        freeSetupUrl: DECART_FREE_SETUP_URL,
        fallbackMode: 'SELF_HOSTED_OFFLINE_HD',
        streamMaxSeconds,
        dailyRemaining: Math.max(0, dailyLimit - usedToday),
        dailyLimit,
        message: localOnlyMessage,
        success: false,
        data: null,
        error: {
          code: 'LOCAL_AI_ONLY_MODE',
          message: localOnlyMessage,
        },
        meta: {
          correlationId,
          timestamp: new Date().toISOString(),
          service: this.config.serviceName,
        },
      });
      return;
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

    if (isUpstreamTryOnUnreachable(upstream, this.config.serviceName) || upstream.status === 404) {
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
        const newUsedToday = incrementDailyStreamUsage(
          this.tryOnStreamDailyUsage,
          callerQuotaKey,
          nowMs,
        );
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
      !await this.enforceTryOnRateLimit(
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

    const liveProviderPref = resolveLiveVideoProviderPref();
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
      resolveEffectiveRemoteStreamVtonUrl(this.config).length > 0;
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

    if (isUpstreamTryOnUnreachable(upstream, this.config.serviceName)) {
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
      !await this.enforceTryOnRateLimit(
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

    if (isUpstreamTryOnUnreachable(upstream, this.config.serviceName)) {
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
        sanitizeTryOnPayload(stripInternalWorkerSecrets(payload)),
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
    return wrapTryOnSuccessEnvelopeIfNeeded(payload, isOk);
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
    return enforceMaxTryOnJsonPayloadSize({
      req,
      body,
      maxBytes,
      res,
      message,
      serviceName: this.config.serviceName,
    });
  }

  private async recordTryOnRateWindow(
    windowKey: string,
    windowMs: number,
  ): Promise<{ count: number; retryAfterSeconds: number }> {
    const nowMs = Date.now();
    const windowSeconds = Math.max(1, Math.round(windowMs / 1000));
    if (this.redis) {
      const slot = Math.floor(nowMs / windowMs);
      const hashed = createHash('sha256').update(windowKey).digest('hex').slice(0, 24);
      const redisKey = `rl:bff:tryon:${hashed}:${slot}`;
      const res = await this.redis.incrWithTtlSafe(redisKey, windowSeconds * 2);
      if (res !== null) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((windowMs - (nowMs % windowMs)) / 1000),
        );
        return { count: res.count, retryAfterSeconds };
      }
    }

    const cutoff = nowMs - windowMs;
    const existing = this.tryOnRateWindows.get(windowKey) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    active.push(nowMs);
    boundedMapSet(
      this.tryOnRateWindows,
      windowKey,
      active,
      2_000,
      (timestamps) => timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff,
    );
    const oldest = active[0] ?? nowMs;
    return {
      count: active.length,
      retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000)),
    };
  }

  private async enforceTryOnRateLimit(
    bucket: string,
    limit: number,
    windowMs: number,
    req: AuthenticatedRequest,
    res: Response,
    options?: { keyByGuestSession?: boolean },
  ): Promise<boolean> {
    const bypassHeader = req.headers['x-load-test-bypass'];
    if (isLoadTestBypassAllowed(this.config) && bypassHeader === '1') {
      res.setHeader('X-RateLimit-Limit', String(limit));
      res.setHeader('X-RateLimit-Remaining', String(limit));
      return true;
    }

    const clientIp = this.proxy.extractClientIp(req);
    let primary: { count: number; retryAfterSeconds: number };
    if (options?.keyByGuestSession) {
      const guestSessionId = this.extractGuestSessionId(req) ?? 'anonymous';
      const [ipGuest, ipOnly] = await Promise.all([
        this.recordTryOnRateWindow(`${bucket}:${clientIp}:${guestSessionId}`, windowMs),
        this.recordTryOnRateWindow(`${bucket}:ip:${clientIp}`, windowMs),
      ]);
      primary = ipOnly.count >= ipGuest.count ? ipOnly : ipGuest;
    } else {
      primary = await this.recordTryOnRateWindow(`${bucket}:${clientIp}`, windowMs);
    }

    const remaining = Math.max(0, limit - primary.count);
    res.setHeader('X-RateLimit-Limit', String(limit));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (primary.count > limit) {
      const retryAfterSeconds = Math.max(1, primary.retryAfterSeconds);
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
    const rolesList = rolesRaw
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean);
    const isAdmin =
      rolesList.includes(Role.SUPER_ADMIN) && req.user?.mfaVerified === true;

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
        const ownerUserId = readNonEmptyTryOnString(rec, 'userId', 'user_id', 'ownerUserId');
        const ownerGuestId = readNonEmptyTryOnString(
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

    if (!existingBinding) {
      boundedMapSet(
        this.streamSessionOwners,
        sessionId,
        {
          ownerKey: callerOwnerKey,
          recordedAtMs: nowMs,
        },
        2_000,
        (entry) => nowMs - entry.recordedAtMs > STREAM_OWNER_TTL_MS,
      );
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
        sanitizeTryOnPayload(payload),
      );
      return;
    }

    if (!this.enforcePrivacyConsentOrRespond(body, req, res)) {
      return;
    }

    const qualityCheck = resolveTryOnQualityMode(body);
    if (!qualityCheck.ok) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      res.status(400).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid qualityMode: only "fast" or "hd" is allowed.',
          { field: 'qualityMode', allowed: ['fast', 'hd'] },
          { correlationId, service: this.config.serviceName },
        ),
      );
      return;
    }

    const normalizedForFallback = normalizeSynthesizeRequest(body);
    const fallbackCacheKey = computeSynthesizeCacheKey(normalizedForFallback);
    const forwardBody = prepareTryOnSynthesizeBody(body);
    const extraHeaders = await this.resolveCallerHeaders(req);

    const upstream = await this.proxy.request({
      method: 'POST',
      url: `${this.config.aiTryonServiceUrl}/v1/tryon/synthesize`,
      req,
      body: forwardBody,
      extraHeaders,
      timeoutMs: TRYON_SYNTHESIZE_TIMEOUT_MS,
    });

    if (isUpstreamTryOnTimeout(upstream, this.config.serviceName)) {
      const correlationId = getOrCreateCorrelationId((req.headers ?? {}) as HeaderBag);
      const timeoutMsg =
        'AI Try-On service timed out while processing the request. Please retry shortly.';
      res.setHeader('X-Cache-Key', fallbackCacheKey);
      res.status(504).json({
        success: false,
        code: 'UPSTREAM_TIMEOUT',
        errorCode: 'UPSTREAM_TIMEOUT',
        message: timeoutMsg,
        data: null,
        error: {
          code: 'UPSTREAM_TIMEOUT',
          message: timeoutMsg,
          details: {
            cacheKey: fallbackCacheKey,
          },
        },
        meta: {
          correlationId,
          timestamp: new Date().toISOString(),
          service: this.config.serviceName,
        },
        sanitizedMinioPresignedUrl: null,
        resultUrl: null,
      });
      return;
    }

    if (isUpstreamTryOnUnreachable(upstream, this.config.serviceName)) {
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

    const upstreamCacheKey = extractUpstreamCacheKey(upstream.body);
    res.setHeader('X-Cache-Key', upstreamCacheKey ?? fallbackCacheKey);
    this.proxy.sendProxyResponse(res, upstream, (payload) =>
      sanitizeTryOnPayload(payload),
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

  private resolveStreamCallerQuotaKey(
    req: AuthenticatedRequest,
    extraHeaders: Record<string, string | undefined>,
  ): string {
    const userId = extraHeaders['x-user-id']?.trim();
    if (userId) return `user:${userId.toLowerCase()}`;
    const guestSessionId = extraHeaders['x-guest-session-id']?.trim();
    if (guestSessionId) return `guest:${guestSessionId}`;
    return `ip:${this.proxy.extractClientIp(req)}`;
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

  private async resolveCallerHeaders(
    req: AuthenticatedRequest,
  ): Promise<Record<string, string | undefined>> {
    delete req.headers['x-user-id'];
    delete req.headers['x-user-roles'];
    delete req.headers['x-actor-roles'];
    delete req.headers['x-supplier-id'];
    delete req.headers['x-internal-secret'];
    delete req.headers['x-mfa-verified'];

    const user = (await this.jwtVerifier.verifyRequestOptional(req)) ?? req.user ?? null;
    if (user) {
      req.user = user;
    }
    const isVerifiedSuperAdmin = Boolean(
      user?.roles?.includes(Role.SUPER_ADMIN) && user?.mfaVerified === true,
    );
    const clampedRole = user
      ? isVerifiedSuperAdmin
        ? Role.SUPER_ADMIN
        : Role.CUSTOMER
      : undefined;
    const guestSessionId = this.extractGuestSessionId(req);
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const clientIp = this.proxy.extractClientIp(req);

    return {
      'x-user-id': user?.sub,
      'x-actor-roles': clampedRole,
      'x-user-roles': clampedRole,
      'x-loyalty-tier': user?.loyaltyTier,
      'x-guest-session-id': guestSessionId,
      'x-client-ip': clientIp,
      'x-forwarded-for': clientIp,
      'x-correlation-id': correlationId,
    };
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
