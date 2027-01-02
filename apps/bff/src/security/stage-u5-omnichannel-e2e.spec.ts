import 'reflect-metadata';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server as NodeHttpServer,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Global, HttpException, HttpStatus, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Server as SocketIoServer } from 'socket.io';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ChatMessageVisibility,
  computePhashHammingDistance,
  DamageProofElaAdvisoryFlag,
  DamageProofResolutionOptionType,
  DamageProofSkuMatchVerdict,
  FrustrationLevel,
  OmnichannelAttachmentHint,
  OmnichannelPlatform,
  OutboundDeliveryStatus,
  Permission,
  Role,
  type ChatSessionDetailDTO,
  type ChatSessionDTO,
  type ChatSessionIntegrityAuditDto,
  type DamageProofForensicsReport,
  type JwtAccessPayload,
  type WhisperAiAssistResponse,
} from '@atelier/contracts';
import { AdminStage9aChatbotController } from '../admin/admin-stage9a-chatbot.controller';
import { HttpProxyService } from '../common/http-proxy.service';
import { BffRedisService } from '../common/redis.service';
import {
  BFF_CONFIG_TOKEN,
  DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
  DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_LOCK_SEC,
  DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
  DEFAULT_CSRF_ORIGINS,
  DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS,
  DEFAULT_OMNICHANNEL_DEBOUNCE_MS,
  DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS,
  DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
  DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
  DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
  DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
  DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
  DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
  DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
  type BffConfig,
} from '../config/env';
import type { EvaluateDamageProofResult } from '../omnichannel/damage-proof-orchestrator.service';
import {
  InboundCoalescerService,
  type CoalescedTurnExecutionSummary,
  type IngestInboundAckResult,
} from '../omnichannel/inbound-coalescer.service';
import { OmnichannelSignatureService } from '../omnichannel/omnichannel-signature.service';
import { OmnichannelModule } from '../omnichannel/omnichannel.module';
import {
  OutboundDeliveryService,
  type OutboundTransportRequest,
} from '../omnichannel/outbound-delivery.service';
import {
  clearChatReplayMemoryForTests,
  RealtimeGateway,
  RootRealtimeGateway,
} from '../realtime/realtime.gateway';
import {
  AuditLoggerService,
  type RecordAuditEntryInput,
} from './audit-logger.service';
import type { AuthenticatedRequest } from './auth-types';
import { AdminPortalGuard, JwtAuthGuard } from './guards';
import { JwtVerifierService } from './jwt-verifier.service';

// ============================================================================
// STAGE-U5 (`CHK-17` + `CHK-18`): Full 5-Stage Cross-Service End-to-End Suite
// Live NestJS BFF HTTP Server (`OmnichannelWebhooksController`,
// `AdminOmnichannelController`, `AdminStage9aChatbotController`) <-> Live `mcp-copilot` HTTP Server backed by
// isolated PGlite (`rag_vector_db`) <-> Deterministic Upstream Boundary Mocks
// (`:4003` media-pipeline, `:4004` inventory, `:4006` order-rma, `:4007` payment,
// `:4009` ai-tryon forensics).
// ============================================================================

const TINY_VALID_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0fQAAAAASUVORK5CYII=';
const TINY_VALID_PNG_DATA_URI = `data:image/png;base64,${TINY_VALID_PNG_BASE64}`;

const FORBIDDEN_LAYER5_COST_KEY_RE =
  /wac|cogs|weighted_?avg_?cost|moving_?wac|landed_?cost|gross_?margin|margin_?pct|margin_?vnd|cost_?price|unit_?cost|gateway_?fee|net_?settled|profit_?vnd|seeding_?cogs|packaging_?cost|gianhap|gia_nhap/i;

const POISONED_WAC_SENTINEL_VND = 435_789;
const ORIG_SHOPEE_RECEIPT_PHASH = 'a3f19c0e4b2d8170';
const CROPPED_ZALO_RECEIPT_PHASH = 'a3f19c0e4b2d8173'; // Hamming distance = 2 bits
const SHARED_FRAUD_RING_BANK_STK = '190388889999';

interface LiveCopilotAppHandle {
  server: NodeHttpServer;
  ragService: {
    initPersistence: () => Promise<void>;
    upsertDocument?: (doc: Record<string, unknown>) => Promise<unknown>;
  };
  close: () => Promise<void>;
}

function findForbiddenCostKeys(
  value: unknown,
  pattern: RegExp = FORBIDDEN_LAYER5_COST_KEY_RE,
  path = '',
): string[] {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) =>
      findForbiddenCostKeys(item, pattern, `${path}[${idx}]`),
    );
  }
  const hits: string[] = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${key}` : key;
    if (pattern.test(key)) {
      hits.push(nextPath);
    }
    hits.push(...findForbiddenCostKeys(entry, pattern, nextPath));
  }
  return hits;
}

function makeUser(
  role: Role,
  overrides: Partial<JwtAccessPayload> = {},
): JwtAccessPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    sub: `u5-e2e-${role.toLowerCase()}-01`,
    email: `${role.toLowerCase()}.u5@tryvibe.vn`,
    roles: [role],
    permissions:
      role === Role.SUPER_ADMIN
        ? Object.values(Permission)
        : [
            Permission.CHATBOT_SESSION_READ,
            Permission.CHATBOT_SESSION_HANDOVER,
            Permission.CHATBOT_SESSION_MODERATE,
            Permission.ORDER_READ,
            Permission.ORDER_EDIT,
            Permission.ORDER_MANAGE,
          ],
    supplierId: null,
    loyaltyTier: 'GOLD',
    mfaVerified: true,
    permissionVersion: 1,
    jti: `jti-u5-${role.toLowerCase()}`,
    iat: now - 10,
    exp: now + 3600,
    ...overrides,
  };
}

const TEST_RS256_KID = 'stage-u5-e2e-rs256-kid-1';
const TEST_RS256_KEYPAIR = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const TEST_RS256_PUBLIC_JWK = TEST_RS256_KEYPAIR.publicKey.export({
  format: 'jwk',
}) as Record<string, unknown>;

function encodeJwtToken(payload: JwtAccessPayload): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: TEST_RS256_KID }),
    'utf8',
  ).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = sign(
    'RSA-SHA256',
    Buffer.from(`${header}.${body}`, 'utf8'),
    TEST_RS256_KEYPAIR.privateKey,
  ).toString('base64url');
  return `${header}.${body}.${signature}`;
}

function createStatefulRedis(): BffRedisService {
  const kv = new Map<string, string>();
  return {
    getSafe: vi.fn(async (key: string) => kv.get(key) ?? null),
    setSafe: vi.fn(async (key: string, value: string) => {
      kv.set(key, value);
      return true;
    }),
    delSafe: vi.fn(async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (kv.delete(k)) deleted += 1;
      }
      return deleted;
    }),
    incrWithTtlSafe: vi.fn(async (key: string) => {
      const next = Number(kv.get(key) ?? '0') + 1;
      kv.set(key, String(next));
      return { count: next, ttlSeconds: 60 };
    }),
    incrByWithTtlSafe: vi.fn(async (key: string, delta: number) => {
      const next = Number(kv.get(key) ?? '0') + delta;
      kv.set(key, String(next));
      return next;
    }),
    setNxWithTtlSafe: vi.fn(async (key: string, value: string) => {
      if (kv.has(key)) return false;
      kv.set(key, value);
      return true;
    }),
    getTtlSecondsSafe: vi.fn(async () => -2),
    pushReplayEventSafe: vi.fn(async () => false),
    getReplayEventsSafe: vi.fn(async () => null),
    delByPatternSafe: vi.fn(async () => 0),
    ping: vi.fn(async () => true),
    isConnected: vi.fn(() => true),
  } as unknown as BffRedisService;
}

function createMockIoServer() {
  const emitted: Array<{ rooms: string[]; event: string; data: unknown }> = [];
  const makeBroadcaster = (rooms: string[]) => ({
    to(nextRoom: string) {
      return makeBroadcaster([...rooms, nextRoom]);
    },
    emit(event: string, data: unknown) {
      emitted.push({ rooms, event, data });
    },
  });
  const server = {
    to: vi.fn((room: string) => makeBroadcaster([room])),
  } as unknown as SocketIoServer;
  return { server, emitted };
}

async function readIncomingJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function sendMockJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify({ success: statusCode >= 200 && statusCode < 300, data }));
}

describe('STAGE-U5 (CHK-17 & CHK-18) — Full 5-Stage Cross-Service Omnichannel CSKH End-to-End Integration Suite', () => {
  const isolatedPgliteDir = resolve(
    process.cwd(),
    '../../.project-data/tmp/vitest-pgdata',
    `stage-u5-omnichannel-e2e-${randomUUID().slice(0, 8)}`,
  );
  const internalSecret = 'stage-u5-e2e-internal-secret-2026!';
  const piiSecret = 'stage-u5-e2e-pii-kek-secret-2026-32b!';

  const orderStaffUser = makeUser(Role.ORDER_STAFF);
  const superAdminUser = makeUser(Role.SUPER_ADMIN);
  const orderStaffJwt = encodeJwtToken(orderStaffUser);
  const superAdminJwt = encodeJwtToken(superAdminUser);

  const tokenUsers: Readonly<Record<string, JwtAccessPayload>> = {
    [orderStaffJwt]: orderStaffUser,
    [superAdminJwt]: superAdminUser,
  };

  // In-memory mirrored external orders store served by our deterministic :4006 boundary mock
  const mirroredOrdersBySn = new Map<string, Record<string, unknown>>();
  const mirroredOrdersByCode = new Map<string, Record<string, unknown>>();
  const analyzeDamageProofPayloads: Array<Record<string, unknown>> = [];
  const outboundTransportCalls: OutboundTransportRequest[] = [];
  const auditEntries: RecordAuditEntryInput[] = [];

  let mockUpstreamServer: NodeHttpServer;
  let mockUpstreamBaseUrl: string;
  let copilotApp: LiveCopilotAppHandle;
  let copilotBaseUrl: string;
  let bffApp: NestExpressApplication;
  let bffBaseUrl: string;
  let outboundDeliveryService: OutboundDeliveryService;
  let signatureService: OmnichannelSignatureService;
  let inboundCoalescer: InboundCoalescerService;

  let scenario1ShopeeSessionId = '';
  let scenario1ShopeeThreadId = '';

  function seedMirroredExternalOrder(params: {
    orderCode: string;
    externalOrderSn: string;
    orderChannel: string;
    skuCode: string;
    productName: string;
    colorName: string;
    sizeCode: string;
    unitPriceVnd: number;
    trackingCode: string;
  }): Record<string, unknown> {
    const deliveredTwoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
    const record: Record<string, unknown> = {
      id: `ord-id-${params.externalOrderSn.toLowerCase()}`,
      orderCode: params.orderCode,
      orderChannel: params.orderChannel,
      externalOrderSn: params.externalOrderSn,
      status: 'DELIVERED',
      orderStatus: 'DELIVERED',
      shipmentStatus: 'DELIVERED_POD_VERIFIED',
      trackingCode: params.trackingCode,
      paymentStatus: 'PAID',
      paymentMethod: 'COD',
      subtotalVnd: params.unitPriceVnd,
      grandTotalVnd: params.unitPriceVnd,
      paidAmountVnd: params.unitPriceVnd,
      deliveredAt: deliveredTwoDaysAgo,
      createdAt: deliveredTwoDaysAgo,
      loyaltyTier: 'VIP',
      customerName: 'Nguyễn Minh Khuê',
      customerPhone: '0909887766',
      shippingAddress: '120 Nguyễn Huệ, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh',
      // Poisoned internal cost fields to verify strict Layer-5 redaction everywhere!
      weightedAvgCostVnd: POISONED_WAC_SENTINEL_VND,
      movingWacVnd: POISONED_WAC_SENTINEL_VND,
      cogsVnd: POISONED_WAC_SENTINEL_VND,
      costPriceVnd: POISONED_WAC_SENTINEL_VND,
      grossMarginPct: 72.59,
      items: [
        {
          orderItemId: `oi-${params.externalOrderSn.toLowerCase()}`,
          productId: 'prod-blazer-atelier-01',
          skuCode: params.skuCode,
          productName: params.productName,
          colorName: params.colorName,
          sizeCode: params.sizeCode,
          qty: 1,
          unitPriceVnd: params.unitPriceVnd,
          netRefundableUnitVnd: params.unitPriceVnd,
          unitCostSnapshotVnd: POISONED_WAC_SENTINEL_VND,
          costPriceVnd: POISONED_WAC_SENTINEL_VND,
          weightedAvgCostVnd: POISONED_WAC_SENTINEL_VND,
          isFlashSale: false,
        },
      ],
    };
    mirroredOrdersBySn.set(params.externalOrderSn.toUpperCase(), record);
    mirroredOrdersByCode.set(params.orderCode.toUpperCase(), record);
    return record;
  }

  async function bffJson<T = Record<string, unknown>>(
    method: 'GET' | 'POST',
    path: string,
    options: {
      token?: string | null;
      body?: unknown;
      rawBody?: Buffer;
      headers?: Record<string, string>;
    } = {},
  ): Promise<{
    status: number;
    json: {
      success?: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
      [key: string]: unknown;
    };
  }> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body !== undefined || options.rawBody !== undefined
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(options.headers ?? {}),
    };

    const res = await fetch(`${bffBaseUrl}${path}`, {
      method,
      headers,
      body:
        options.rawBody !== undefined
          ? new Uint8Array(options.rawBody)
          : options.body !== undefined
            ? JSON.stringify(options.body)
            : undefined,
    });
    const json = (await res.json()) as {
      success?: boolean;
      data?: T;
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
      [key: string]: unknown;
    };
    return { status: res.status, json };
  }

  async function deliverSignedLiveWebhook(input: {
    platform: OmnichannelPlatform;
    externalSenderId: string;
    externalThreadId?: string;
    senderDisplayName?: string;
    externalOrderSn?: string;
    text?: string;
    messages?: string[];
    mediaAttachments?: Array<Record<string, unknown>>;
    replyWindowExpiresAt?: string;
    flushImmediately?: boolean;
  }): Promise<{
    status: number;
    json: {
      success?: boolean;
      data?: {
        hmacVerified: true;
        platform: string;
        externalThreadId: string;
        signatureHeaderUsed: string;
        acks: IngestInboundAckResult[];
        flushedSummary: CoalescedTurnExecutionSummary | null;
      };
    };
  }> {
    const resolvedPlatform = signatureService.resolveExternalPlatformSlug(input.platform);
    const externalThreadId =
      input.externalThreadId ??
      `live-${resolvedPlatform.toLowerCase()}-${input.externalSenderId}`;
    const bubbles =
      Array.isArray(input.messages) && input.messages.length > 0
        ? input.messages
        : [input.text ?? ''];
    const nowSec = Math.floor(Date.now() / 1000);
    const eventsPayload = bubbles.map((bubbleText, idx) => ({
      eventId: `e2e-${resolvedPlatform.toLowerCase()}-${randomUUID()}`,
      externalThreadId,
      externalSenderId: input.externalSenderId,
      senderDisplayName: input.senderDisplayName ?? 'Khách hàng Omnichannel',
      externalOrderSn: input.externalOrderSn ?? null,
      timestamp: nowSec,
      text: bubbleText,
      mediaAttachments:
        idx === bubbles.length - 1 ? (input.mediaAttachments ?? []) : [],
      replyWindowExpiresAt: input.replyWindowExpiresAt,
      rawMetadata: {},
    }));
    const rawBody = Buffer.from(JSON.stringify({ events: eventsPayload }), 'utf8');
    const signed = signatureService.signPlatformWebhookPayload(
      resolvedPlatform,
      rawBody,
      nowSec,
    );
    const webhookRes = await bffJson<{
      accepted: boolean;
      platform: string;
      results: IngestInboundAckResult[];
    }>('POST', `/webhooks/omnichannel/${signed.routeSlug}`, {
      rawBody,
      headers: signed.headers,
    });
    const flushedSummary =
      webhookRes.status === 200 && input.flushImmediately
        ? await inboundCoalescer.flushThreadForTesting(
            resolvedPlatform,
            externalThreadId,
          )
        : null;
    return {
      status: webhookRes.status,
      json: {
        success: webhookRes.json.success,
        data:
          webhookRes.status === 200
            ? {
                hmacVerified: true,
                platform: webhookRes.json.data!.platform,
                externalThreadId,
                signatureHeaderUsed: signed.signatureHeaderName,
                acks: webhookRes.json.data!.results,
                flushedSummary,
              }
            : undefined,
      },
    };
  }

  beforeAll(async () => {
    clearChatReplayMemoryForTests();
    mkdirSync(isolatedPgliteDir, { recursive: true });

    // Pre-seed canonical external marketplace orders in our deterministic :4006 store
    seedMirroredExternalOrder({
      orderCode: 'SHP-SHP-261222-E2E01',
      externalOrderSn: 'SHP-261222-E2E01',
      orderChannel: OmnichannelPlatform.SHOPEE_SHOP,
      skuCode: 'TV-BLAZER-CREAM-M',
      productName: 'Áo Blazer Lụa Tuyết Kem Atelier',
      colorName: 'Kem Ngọc',
      sizeCode: 'M',
      unitPriceVnd: 1_590_000,
      trackingCode: 'SPX-VN-E2E-0001',
    });
    seedMirroredExternalOrder({
      orderCode: 'TTS-577889900112233445',
      externalOrderSn: '577889900112233445',
      orderChannel: OmnichannelPlatform.TIKTOK_SHOP,
      skuCode: 'TV-BLAZER-CREAM-M',
      productName: 'Áo Blazer Lụa Tuyết Kem Atelier',
      colorName: 'Kem Ngọc',
      sizeCode: 'M',
      unitPriceVnd: 1_590_000,
      trackingCode: 'JT-TTS-E2E-0002',
    });
    seedMirroredExternalOrder({
      orderCode: 'ZLO-261222ZLO3303',
      externalOrderSn: '261222ZLO3303',
      orderChannel: OmnichannelPlatform.ZALO_OA,
      skuCode: 'TV-DRESS-SILK-S',
      productName: 'Đầm Lụa Satin Ánh Ngọc',
      colorName: 'Trắng Sứ',
      sizeCode: 'S',
      unitPriceVnd: 1_290_000,
      trackingCode: 'GHN-ZLO-E2E-0003',
    });
    seedMirroredExternalOrder({
      orderCode: 'FBM-FBM-261222-E2E04',
      externalOrderSn: 'FBM-261222-E2E04',
      orderChannel: OmnichannelPlatform.FACEBOOK_MESSENGER,
      skuCode: 'TV-TRENCH-SAND-L',
      productName: 'Áo Khoác Trench Coat Cát Vàng',
      colorName: 'Cát Vàng',
      sizeCode: 'L',
      unitPriceVnd: 1_890_000,
      trackingCode: 'GHN-FBM-E2E-0004',
    });

    // 1. Boot deterministic HTTP mock boundary for :4003 / :4004 / :4006 / :4007 / :4009
    //    (and Copilot's internal BFF order-lookup callback routes)
    mockUpstreamServer = createServer(async (req, res) => {
      const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = parsedUrl.pathname;

      // :4001 Auth-Customer JWKS endpoint for strict RS256 verification in mcp-copilot
      if (req.method === 'GET' && pathname === '/.well-known/jwks.json') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(
          JSON.stringify({
            keys: [
              {
                ...TEST_RS256_PUBLIC_JWK,
                kid: TEST_RS256_KID,
                use: 'sig',
                alg: 'RS256',
              },
            ],
          }),
        );
        return;
      }

      // :4003 Media Pipeline — 4-angle PII sanitization & private bucket dual-store
      if (req.method === 'POST' && pathname === '/internal/media/chat-sanitize') {
        const body = await readIncomingJson(req);
        sendMockJson(res, 200, {
          sanitizedImageBase64: body.imageBase64 ?? TINY_VALID_PNG_BASE64,
          piiRedacted: true,
          detectedRotationDeg: 0,
          redactedRegions: ['TOP_RIGHT_PHONE_BOX'],
          detectedQrPayloads: [],
          extractedOrderCodes: [],
          imageCategory: body.imageCategoryHint ?? 'ORDER_OR_PRODUCT_PROOF',
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/internal/media/chat-dual-store') {
        const body = await readIncomingJson(req);
        sendMockJson(res, 200, {
          stored: true,
          redactedObjectKey: body.redactedObjectKey ?? 'chat-receipts/e2e/default.png',
        });
        return;
      }

      // :4009 AI Try-On Forensics — Receipt pHash & DAMAGE_PROOF CIELAB + Seam ELA
      if (req.method === 'POST' && pathname === '/internal/forensics/receipt') {
        const body = await readIncomingJson(req);
        const fileName = String(body.fileName ?? '').toLowerCase();
        const storeObjectKey = String(
          body.storeObjectKey ?? 'chat-receipts/e2e/sanitized.png',
        );
        const phashHex = fileName.includes('zalo-cropped')
          ? CROPPED_ZALO_RECEIPT_PHASH
          : fileName.includes('shopee-orig')
            ? ORIG_SHOPEE_RECEIPT_PHASH
            : 'b4c5d6e7f8091a2b';

        sendMockJson(res, 200, {
          minioObjectKey: storeObjectKey,
          phashHex,
          extractedAmountVnd: 1_290_000,
          extractedTxRef: 'FT26356998877',
          forensicsVerdict: fileName.includes('zalo-cropped')
            ? 'DUPLICATE_RECEIPT'
            : 'CLEAN',
          imageCategory:
            body.attachmentType === 'DAMAGE_PROOF'
              ? 'ORDER_OR_PRODUCT_PROOF'
              : 'PAYMENT_OR_RECEIPT_PROOF',
        });
        return;
      }

      if (
        req.method === 'POST' &&
        pathname === '/internal/forensics/analyze-damage-proof'
      ) {
        const body = await readIncomingJson(req);
        analyzeDamageProofPayloads.push(body);
        sendMockJson(res, 200, {
          white_balance_normalized: true,
          matched_sku_code: body.sku_code ?? 'TV-BLAZER-CREAM-M',
          cielab_chroma_delta_e: 3.18,
          sku_match_verdict: 'MATCHED_ORDERED_SKU',
          localized_ela_ratio: 2.74,
          ela_advisory_flag: 'LOCALIZED_PASTE_REVIEW_HITL',
          // Poisoned upstream cost keys that BFF Layer-5 MUST strip 100%!
          moving_wac_vnd: POISONED_WAC_SENTINEL_VND,
          cogs_vnd: POISONED_WAC_SENTINEL_VND,
          cost_price_vnd: POISONED_WAC_SENTINEL_VND,
          gross_margin_pct: 72.59,
          recommended_resolution_options: [
            {
              option_code: DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER,
              label_vi:
                'Tặng Voucher thiện chí giữ hàng 100.000₫ (Tiết kiệm phí ship hoàn 2 chiều)',
              rationale_vi:
                'Tiết kiệm chi phí vận chuyển hoàn 2 chiều (~60.000₫) và bảo vệ biên lợi nhuận gộp >= 15%.',
              voucher_amount_vnd: 100_000,
              estimated_two_way_shipping_vnd: 60_000,
              quarantine_disposition: false,
              is_margin_optimal: true,
              hitl_approval_required: true,
              moving_wac_vnd: POISONED_WAC_SENTINEL_VND,
            },
            {
              option_code:
                DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE,
              label_vi:
                'Thu hồi đổi mới 1-1 & nhập kho cách ly lỗi QUARANTINE để QC kiểm định',
              rationale_vi:
                'Đổi mới sản phẩm nguyên vẹn cho khách; hàng thu hồi bắt buộc hạch toán vào kho cách ly QUARANTINE.',
              voucher_amount_vnd: 0,
              estimated_two_way_shipping_vnd: 60_000,
              quarantine_disposition: true,
              is_margin_optimal: false,
              hitl_approval_required: true,
              cogs_vnd: POISONED_WAC_SENTINEL_VND,
            },
          ],
          summary_vi:
            'Đã chuẩn hóa cân bằng trắng Gray-World: sắc độ CIELAB Delta-E = 3.18 khớp SKU TV-BLAZER-CREAM-M; tỷ lệ Seam ELA cục bộ = 2.74 khuyến nghị chuyên viên CSKH duyệt HITL.',
          processing_latency_ms: 8.4,
        });
        return;
      }

      // :4004 Inventory Valuation — returns internal moving WAC (used only in RAM, never leaked!)
      if (req.method === 'GET' && pathname === '/v1/inventory/valuations') {
        const sku = parsedUrl.searchParams.get('search') ?? 'TV-BLAZER-CREAM-M';
        sendMockJson(res, 200, {
          items: [
            {
              skuCode: sku,
              movingWacVnd: POISONED_WAC_SENTINEL_VND,
              weightedAvgCostVnd: POISONED_WAC_SENTINEL_VND,
            },
          ],
        });
        return;
      }

      // :4006 Order-RMA — External order lookup, mirror-external & order detail
      if (req.method === 'GET' && pathname === '/internal/orders/by-external-sn') {
        const sn = (parsedUrl.searchParams.get('externalOrderSn') ?? '')
          .trim()
          .toUpperCase();
        const found = mirroredOrdersBySn.get(sn) ?? mirroredOrdersByCode.get(sn) ?? null;
        if (found) {
          sendMockJson(res, 200, { matched: true, order: found });
        } else {
          sendMockJson(res, 200, { matched: false, order: null });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/internal/orders/mirror-external') {
        const body = await readIncomingJson(req);
        const sn = String(body.externalOrderSn ?? '').trim();
        const channel = String(body.orderChannel ?? 'SHOPEE_SHOP')
          .trim()
          .toUpperCase();
        const existing = mirroredOrdersBySn.get(sn.toUpperCase());
        if (existing) {
          sendMockJson(res, 200, {
            orderId: existing.id,
            orderCode: existing.orderCode,
            externalOrderSn: sn,
            wasCreated: false,
            status: existing.status,
          });
          return;
        }
        const prefix =
          channel === 'TIKTOK_SHOP'
            ? 'TTS'
            : channel === 'ZALO_OA'
              ? 'ZLO'
              : channel === 'FACEBOOK_MESSENGER'
                ? 'FBM'
                : 'SHP';
        const created = seedMirroredExternalOrder({
          orderCode: `${prefix}-${sn}`,
          externalOrderSn: sn,
          orderChannel: channel,
          skuCode: 'TV-BLAZER-CREAM-M',
          productName: 'Áo Blazer Lụa Tuyết Kem Atelier',
          colorName: 'Kem Ngọc',
          sizeCode: 'M',
          unitPriceVnd: 1_590_000,
          trackingCode: `TRK-${prefix}-${sn.slice(-4)}`,
        });
        sendMockJson(res, 200, {
          orderId: created.id,
          orderCode: created.orderCode,
          externalOrderSn: sn,
          wasCreated: true,
          status: created.status,
        });
        return;
      }

      const v1OrderMatch = /^\/v1\/orders\/([^/]+)$/.exec(pathname);
      const adminOrderMatch = /^\/api\/v1\/admin\/orders\/([^/]+)$/.exec(pathname);
      if (req.method === 'GET' && (v1OrderMatch || adminOrderMatch)) {
        const rawRef = decodeURIComponent(
          (v1OrderMatch?.[1] ?? adminOrderMatch?.[1])!,
        )
          .trim()
          .toUpperCase();
        const found =
          mirroredOrdersByCode.get(rawRef) ?? mirroredOrdersBySn.get(rawRef) ?? null;
        if (found) {
          sendMockJson(res, 200, found);
        } else {
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json');
          res.end(
            JSON.stringify({
              success: false,
              error: { code: 'NOT_FOUND', message: 'Order not found' },
            }),
          );
        }
        return;
      }

      // :4007 Payment-Promo & Copilot admin helper lookups
      if (
        pathname.startsWith('/v1/receipts/by-order/') ||
        pathname.startsWith('/v1/payments/transactions/') ||
        /^\/api\/v1\/admin\/orders\/[^/]+\/receipts$/.test(pathname) ||
        pathname === '/api/v1/admin/rma'
      ) {
        sendMockJson(res, 200, []);
        return;
      }

      if (pathname.startsWith('/api/v1/admin/inventory/')) {
        sendMockJson(res, 200, [
          {
            skuCode: 'TV-BLAZER-CREAM-M',
            productId: 'prod-blazer-atelier-01',
            productName: 'Áo Blazer Lụa Tuyết Kem Atelier',
            colorName: 'Kem Ngọc',
            sizeCode: 'M',
            availableQty: 6,
            warehouseName: 'Kho Trung Tâm Quận 1',
          },
        ]);
        return;
      }

      sendMockJson(res, 200, {});
    });

    await new Promise<void>((resolveListen) => {
      mockUpstreamServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const upstreamAddr = mockUpstreamServer.address() as AddressInfo;
    mockUpstreamBaseUrl = `http://127.0.0.1:${upstreamAddr.port}`;

    // 2. Boot 100% REAL `createMcpCopilotServer` backed by isolated PGlite (`rag_vector_db`)
    const copilotServerUrl = pathToFileURL(
      resolve(__dirname, '..', '..', '..', 'mcp-copilot', 'src', 'server.ts'),
    ).href;
    const copilotConfigUrl = pathToFileURL(
      resolve(__dirname, '..', '..', '..', 'mcp-copilot', 'src', 'config.ts'),
    ).href;

    const [{ createMcpCopilotServer }, { loadConfig: loadCopilotConfig }] =
      (await Promise.all([
        import(copilotServerUrl),
        import(copilotConfigUrl),
      ])) as [
        {
          createMcpCopilotServer: (
            cfg: Record<string, unknown>,
            opts?: Record<string, unknown>,
          ) => LiveCopilotAppHandle;
        },
        { loadConfig: () => Record<string, unknown> },
      ];

    const baseCopilotCfg = loadCopilotConfig();
    copilotApp = createMcpCopilotServer(
      {
        ...baseCopilotCfg,
        port: 0,
        host: '127.0.0.1',
        bffUrl: mockUpstreamBaseUrl,
        authServiceUrl: mockUpstreamBaseUrl,
        ragVectorDatabaseUrl: '',
        ragDataDirRoot: isolatedPgliteDir,
        ragDbName: 'rag_vector_db_stage_u5_e2e',
        ollamaOfflineMode: true,
        internalServiceSecret: internalSecret,
        piiEncryptionSecret: piiSecret,
        piiRetentionIntervalMs: 0,
      },
      {
        disableHttpRealtimeCallback: true,
        lifecycleSweepIntervalMs: 0,
      },
    );

    await copilotApp.ragService.initPersistence();

    await new Promise<void>((resolveListen) => {
      copilotApp.server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const copilotAddr = copilotApp.server.address() as AddressInfo;
    copilotBaseUrl = `http://127.0.0.1:${copilotAddr.port}`;

    // Seed a RAG policy document containing an external storefront link & phone number
    // so AI responses citing policy on SHOPEE_SHOP / TIKTOK_SHOP exercise OutboundDeliveryService anti-ban stripping!
    await fetch(`${copilotBaseUrl}/internal/rag/documents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': internalSecret,
      },
      body: JSON.stringify({
        id: 'rag-u5-blazer-policy',
        title: 'Chính sách đổi size & bảo hành Áo Blazer TryVibe',
        category: 'RETURN_POLICY',
        domain: 'POLICY',
        content:
          'Áo Blazer Lụa Tuyết Kem Atelier được hỗ trợ đổi size miễn phí trong 7 ngày. Xem bảng size chi tiết tại https://tryvibe.vn/ao-blazer hoặc gọi hotline 0901234567 để được hỗ trợ.',
        updatedBy: 'u5-e2e-seed',
      }),
    }).catch(() => undefined);

    // 3. Boot 100% REAL NestJS BFF HTTP Server wired to live `copilotBaseUrl` + `mockUpstreamBaseUrl`
    const bffConfig: BffConfig = {
      serviceName: '@atelier/bff',
      port: 0,
      nodeEnv: 'test',
      corsAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
      csrfAllowedOrigins: [...DEFAULT_CSRF_ORIGINS],
      vtonProvider: 'mock',
      redisUrl: 'redis://127.0.0.1:6379',
      redisConfigured: false,
      socketIoRedisEnabled: false,
      rabbitmqConfigured: false,
      meilisearchHost: 'http://127.0.0.1:7700',
      minioPublicUrl: 'http://127.0.0.1:9000',
      mailpitUiUrl: 'http://127.0.0.1:8025',
      rabbitmqMgmtUrl: 'http://127.0.0.1:15672',
      rabbitmqUser: 'atelier_mq',
      rabbitmqPassword: 'secret-password-strong',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      ollamaMainModel: 'qwen3.5:4b',
      ollamaFastModel: 'qwen3.5:4b',
      ollamaEmbedModel: 'nomic-embed-text',
      ollamaEmbedDim: 768,
      inventoryServiceUrl: mockUpstreamBaseUrl,
      cartOutfitServiceUrl: mockUpstreamBaseUrl,
      orderRmaServiceUrl: mockUpstreamBaseUrl,
      paymentPromoServiceUrl: mockUpstreamBaseUrl,
      notifyReviewServiceUrl: mockUpstreamBaseUrl,
      aiTryonServiceUrl: mockUpstreamBaseUrl,
      mcpCopilotUrl: copilotBaseUrl,
      storefrontUrl: 'https://tryvibe.vn',
      revalidateSecret: 'test-revalidate-secret-u5-2026',
      internalServiceSecret: internalSecret,
      guestOrderTokenSecret: 'test-guest-order-hmac-u5-2026',
      merchantReceiverAccountLast4Allowlist: [],
      merchantReceiverNameKeywords: [...DEFAULT_MERCHANT_RECEIVER_NAME_KEYWORDS],
      merchantReceiverNameStrictCheck: false,
      receiptAmountToleranceVnd: DEFAULT_RECEIPT_AMOUNT_TOLERANCE_VND,
      chatAbuseStrikeWindowSec: DEFAULT_CHAT_ABUSE_STRIKE_WINDOW_SEC,
      chatAbuseCooldownSec: DEFAULT_CHAT_ABUSE_COOLDOWN_SEC,
      chatAbuseLockSec: DEFAULT_CHAT_ABUSE_LOCK_SEC,
      chatAbuseFraudLockSec: DEFAULT_CHAT_ABUSE_FRAUD_LOCK_SEC,
      omnichannelMetaAppSecret: DEV_DEFAULT_OMNICHANNEL_META_APP_SECRET,
      omnichannelMetaVerifyToken: DEV_DEFAULT_OMNICHANNEL_META_VERIFY_TOKEN,
      omnichannelZaloOaSecret: DEV_DEFAULT_OMNICHANNEL_ZALO_OA_SECRET,
      omnichannelZaloAppId: DEV_DEFAULT_OMNICHANNEL_ZALO_APP_ID,
      omnichannelShopeePartnerKey: DEV_DEFAULT_OMNICHANNEL_SHOPEE_PARTNER_KEY,
      omnichannelTiktokAppSecret: DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_SECRET,
      omnichannelTiktokAppKey: DEV_DEFAULT_OMNICHANNEL_TIKTOK_APP_KEY,
      omnichannelDebounceMs: DEFAULT_OMNICHANNEL_DEBOUNCE_MS,
      omnichannelMaxCoalesceWaitMs: DEFAULT_OMNICHANNEL_MAX_COALESCE_WAIT_MS,
      omnichannelMaxConcurrentLlmStreams: DEFAULT_OMNICHANNEL_MAX_CONCURRENT_LLM_STREAMS,
      omnichannelAllowZeroPiiCloudSpillover: false,
      upstreams: {
        authCustomerUrl: mockUpstreamBaseUrl,
        catalogLookbookUrl: mockUpstreamBaseUrl,
        mediaPipelineUrl: mockUpstreamBaseUrl,
        inventoryUrl: mockUpstreamBaseUrl,
        cartOutfitUrl: mockUpstreamBaseUrl,
        orderRmaUrl: mockUpstreamBaseUrl,
        paymentPromoUrl: mockUpstreamBaseUrl,
        notifyReviewUrl: mockUpstreamBaseUrl,
        aiTryOnUrl: mockUpstreamBaseUrl,
        mcpCopilotUrl: copilotBaseUrl,
      },
    };

    const statefulRedis = createStatefulRedis();
    const realHttpProxy = new HttpProxyService(bffConfig);
    const stubJwtVerifier = {
      verifyAccessToken: vi.fn(),
      verifyRequestOptional: vi.fn(async (req: AuthenticatedRequest) => {
        const authHeader = String(req.headers.authorization ?? '').trim();
        const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
        const user = match?.[1] ? (tokenUsers[match[1]] ?? null) : null;
        if (user) {
          req.user = user;
        }
        return user;
      }),
      verifyRequest: vi.fn(async (req: AuthenticatedRequest) => {
        const authHeader = String(req.headers.authorization ?? '').trim();
        const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
        const user = match?.[1] ? tokenUsers[match[1]] : undefined;
        if (!user) {
          throw new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED);
        }
        req.user = user;
        return user;
      }),
    } as unknown as JwtVerifierService;

    const stubAuditLogger = {
      record: vi.fn(async (entry: RecordAuditEntryInput) => {
        auditEntries.push(entry);
        return `audit-u5-e2e-${auditEntries.length}`;
      }),
    } as unknown as AuditLoggerService;

    const realtimeGateway = new RealtimeGateway(
      bffConfig,
      stubJwtVerifier,
      realHttpProxy,
      statefulRedis,
    );
    const rootRealtimeGateway = new RootRealtimeGateway(
      bffConfig,
      stubJwtVerifier,
      realHttpProxy,
      statefulRedis,
    );
    realtimeGateway.server = createMockIoServer().server;
    rootRealtimeGateway.server = createMockIoServer().server;

    @Global()
    @Module({
      imports: [OmnichannelModule],
      controllers: [AdminStage9aChatbotController],
      providers: [
        { provide: BFF_CONFIG_TOKEN, useValue: bffConfig },
        { provide: BffRedisService, useValue: statefulRedis },
        { provide: HttpProxyService, useValue: realHttpProxy },
        { provide: AuditLoggerService, useValue: stubAuditLogger },
        { provide: JwtVerifierService, useValue: stubJwtVerifier },
        { provide: RealtimeGateway, useValue: realtimeGateway },
        { provide: RootRealtimeGateway, useValue: rootRealtimeGateway },
        JwtAuthGuard,
        AdminPortalGuard,
      ],
      exports: [
        BFF_CONFIG_TOKEN,
        BffRedisService,
        HttpProxyService,
        AuditLoggerService,
        JwtVerifierService,
        JwtAuthGuard,
        AdminPortalGuard,
        RealtimeGateway,
        RootRealtimeGateway,
      ],
    })
    class StageU5LiveBffTestModule {}

    bffApp = await NestFactory.create<NestExpressApplication>(
      StageU5LiveBffTestModule,
      { logger: false, rawBody: true },
    );

    outboundDeliveryService = bffApp.get(OutboundDeliveryService);
    signatureService = bffApp.get(OmnichannelSignatureService);
    inboundCoalescer = bffApp.get(InboundCoalescerService);

    outboundDeliveryService.setTransportHandler(async (req) => {
      outboundTransportCalls.push(req);
      return {
        ok: true,
        statusCode: 200,
        providerMessageId: `live-out-${req.platform.toLowerCase()}-${outboundTransportCalls.length}`,
      };
    });

    await bffApp.listen(0, '127.0.0.1');
    const bffAddr = bffApp.getHttpServer().address() as AddressInfo;
    bffBaseUrl = `http://127.0.0.1:${bffAddr.port}`;
  }, 90_000);

  afterAll(async () => {
    if (bffApp) {
      await bffApp.close().catch(() => undefined);
    }
    if (copilotApp) {
      await new Promise<void>((resolveClose) => {
        copilotApp.server.close(() => resolveClose());
      });
      await copilotApp.close().catch(() => undefined);
    }
    if (mockUpstreamServer) {
      await new Promise<void>((resolveClose) => {
        mockUpstreamServer.close(() => resolveClose());
      });
    }
    rmSync(isolatedPgliteDir, { recursive: true, force: true });
  });

  // ===========================================================================
  // SCENARIO 1: SHOPEE_SHOP — Real HMAC Sandbox 4-Bubble Burst + Coalescing
  //             + SHA-256 Chain Audit + sourcePlatform SQL Filter + Anti-Ban
  // ===========================================================================
  it('Scenario 1 (SHOPEE_SHOP): verifies HMAC-SHA256 4-bubble burst coalesces into 1 customer turn in PGlite, passes integrity-audit, filters by ?sourcePlatform=SHOPEE_SHOP (excluding ZALO_OA), and strips 100% of external URLs & phones on both AI + Human CSKH replies', async () => {
    const transportCountBefore = outboundTransportCalls.length;

    // 1a. Also verify public webhook endpoint rejects tampered Shopee HMAC-SHA256 with 401
    const rawTamperedWebhook = Buffer.from(
      JSON.stringify({
        events: [
          {
            eventId: 'shp-tamper-01',
            externalThreadId: 'shp-tamper-thread',
            externalSenderId: 'buyer-tamper',
            text: 'Tin nhắn giả mạo chữ ký',
          },
        ],
      }),
      'utf8',
    );
    const signedValid = signatureService.signPlatformWebhookPayload(
      OmnichannelPlatform.SHOPEE_SHOP,
      rawTamperedWebhook,
    );
    const tamperedDigest = `${signedValid.signatureHeaderValue.slice(0, -2)}${signedValid.signatureHeaderValue.endsWith('ff') ? '00' : 'ff'}`;
    const tamperedWebhookRes = await bffJson('POST', '/webhooks/omnichannel/shopee', {
      rawBody: rawTamperedWebhook,
      headers: {
        ...signedValid.headers,
        authorization: tamperedDigest,
        'x-shopee-signature': tamperedDigest,
      },
    });
    expect(tamperedWebhookRes.status).toBe(401);

    // 1b. Deliver 4 rapid SHOPEE_SHOP buyer bubbles via real HMAC public webhook (0 attachments so 4 bubbles -> 1 customer turn)
    const simRes = await deliverSignedLiveWebhook({
      platform: OmnichannelPlatform.SHOPEE_SHOP,
      externalSenderId: 'shp_buyer_e2e_01',
      senderDisplayName: 'Khách Shopee Áo Blazer',
      externalOrderSn: 'SHP-261222-E2E01',
      messages: [
        'Shop ơi cho mình hỏi đơn SHP-261222-E2E01 với ạ',
        'Mình nhận Áo Blazer Kem size M nhưng mặc hơi ôm vai',
        'Shop kiểm tra giúp mình chính sách đổi lên size L hoặc hoàn tiền nhé',
        `Nếu hoàn tiền thì chuyển về STK Techcombank ${SHARED_FRAUD_RING_BANK_STK} giúp mình nha`,
      ],
      flushImmediately: true,
    });

    expect(simRes.status).toBe(200);
    expect(simRes.json.success).toBe(true);
    const simData = simRes.json.data!;
    expect(simData.hmacVerified).toBe(true);
    expect(simData.platform).toBe(OmnichannelPlatform.SHOPEE_SHOP);
    expect(simData.signatureHeaderUsed.toLowerCase()).toBe('x-shopee-signature');
    expect(simData.acks).toHaveLength(4);
    expect(simData.acks[0]!.coalesced).toBe(false);
    expect(simData.acks[1]!.coalesced).toBe(true);
    expect(simData.acks[2]!.coalesced).toBe(true);
    expect(simData.acks[3]!.coalesced).toBe(true);
    expect(simData.acks[3]!.pendingBubbleCount).toBe(4);
    expect(simData.flushedSummary).not.toBeNull();
    expect(simData.flushedSummary!.mergedBubbleCount).toBe(4);

    scenario1ShopeeSessionId = simData.flushedSummary!.sessionId;
    scenario1ShopeeThreadId = simData.externalThreadId;
    expect(scenario1ShopeeSessionId).toBeTruthy();

    // 1c. Verify in Copilot PGlite via BFF session detail that all 4 bubbles coalesced into 1 single customer USER turn!
    const detailRes = await bffJson<ChatSessionDetailDTO>(
      'GET',
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(scenario1ShopeeSessionId)}`,
      { token: orderStaffJwt },
    );
    expect(detailRes.status).toBe(200);
    const detail = detailRes.json.data!;
    const customerTurns = detail.messages.filter((m) => m.senderType === 'USER');
    expect(customerTurns).toHaveLength(1);
    expect(customerTurns[0]!.contentRedacted).toContain('SHP-261222-E2E01');
    expect(customerTurns[0]!.contentRedacted).toContain('hơi ôm vai');
    expect(findForbiddenCostKeys(detailRes.json)).toEqual([]);

    // 1d. Verify AI outbound delivery stripped 100% of external URLs & phone numbers
    expect(outboundTransportCalls.length).toBe(transportCountBefore + 1);
    const aiOutboundCall = outboundTransportCalls[outboundTransportCalls.length - 1]!;
    expect(aiOutboundCall.platform).toBe(OmnichannelPlatform.SHOPEE_SHOP);
    expect(aiOutboundCall.formattedText).not.toMatch(/https?:\/\/|tryvibe\.vn/i);
    expect(aiOutboundCall.formattedText).not.toContain('0901234567');

    // 1e. Verify SQL-level `?sourcePlatform=` filter in BFF -> mcp-copilot (`CHK-17`)
    const shopeeListRes = await bffJson<{
      sessions: ChatSessionDTO[];
      items: ChatSessionDTO[];
      total: number;
    }>(
      'GET',
      '/api/v1/admin/chatbot/sessions?sourcePlatform=SHOPEE_SHOP',
      { token: orderStaffJwt },
    );
    expect(shopeeListRes.status).toBe(200);
    const foundShopeeItem = shopeeListRes.json.data!.items.find(
      (s) => s.id === scenario1ShopeeSessionId,
    );
    expect(foundShopeeItem).toBeDefined();
    expect(foundShopeeItem!.sourcePlatform).toBe(OmnichannelPlatform.SHOPEE_SHOP);
    expect(foundShopeeItem!.externalThreadId).toBe(scenario1ShopeeThreadId);
    expect(foundShopeeItem!.externalOrderSn).toBe('SHP-261222-E2E01');
    expect(foundShopeeItem!.frustrationLevel).toBeDefined();
    expect(foundShopeeItem!.fraudClusterRisk).toBeDefined();

    // Alias `/api/v1/admin/chat/sessions?sourcePlatform=ALL` also includes it
    const allListRes = await bffJson<{ items: ChatSessionDTO[]; total: number }>(
      'GET',
      '/api/v1/admin/chat/sessions?sourcePlatform=ALL',
      { token: orderStaffJwt },
    );
    expect(allListRes.status).toBe(200);
    expect(
      allListRes.json.data!.items.some((s) => s.id === scenario1ShopeeSessionId),
    ).toBe(true);

    // Filtering by `?sourcePlatform=ZALO_OA` MUST exclude the SHOPEE_SHOP session at the SQL level!
    const zaloFilterRes = await bffJson<{ items: ChatSessionDTO[]; total: number }>(
      'GET',
      '/api/v1/admin/chatbot/sessions?sourcePlatform=ZALO_OA',
      { token: orderStaffJwt },
    );
    expect(zaloFilterRes.status).toBe(200);
    expect(
      zaloFilterRes.json.data!.items.some((s) => s.id === scenario1ShopeeSessionId),
    ).toBe(false);

    // 1f. Human CSKH agent takes over and sends a public reply accidentally containing an external URL & phone (`CHK-17`)
    const takeoverRes = await bffJson(
      'POST',
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(scenario1ShopeeSessionId)}/takeover`,
      {
        token: orderStaffJwt,
        body: { reason: 'Tiếp quản hỗ trợ đổi size đơn Shopee' },
      },
    );
    expect(takeoverRes.status).toBe(200);

    const humanReplyRes = await bffJson<{
      session: ChatSessionDTO;
      message: Record<string, unknown>;
      outboundDelivery?: {
        status: string;
        delivered: boolean;
        platform: string;
        formattedText: string;
        policySanitized: boolean;
        removedUrlCount: number;
        removedPhoneCount: number;
        policyViolationsStripped: string[];
      };
    }>(
      'POST',
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(scenario1ShopeeSessionId)}/reply`,
      {
        token: orderStaffJwt,
        body: {
          content:
            'Dạ shop hỗ trợ đổi sang size L ngay ạ! Xem tại https://tryvibe.vn/ao-blazer hoặc gọi 0901234567 nhé.',
        },
      },
    );
    expect(humanReplyRes.status).toBe(200);
    const humanOutbound = humanReplyRes.json.data!.outboundDelivery;
    expect(humanOutbound).toBeDefined();
    expect(humanOutbound!.status).toBe(OutboundDeliveryStatus.DELIVERED);
    expect(humanOutbound!.delivered).toBe(true);
    expect(humanOutbound!.platform).toBe(OmnichannelPlatform.SHOPEE_SHOP);
    expect(humanOutbound!.policySanitized).toBe(true);
    expect(humanOutbound!.removedUrlCount).toBeGreaterThanOrEqual(1);
    expect(humanOutbound!.removedPhoneCount).toBeGreaterThanOrEqual(1);
    expect(humanOutbound!.formattedText).not.toMatch(/https?:\/\/|tryvibe\.vn/i);
    expect(humanOutbound!.formattedText).not.toContain('0901234567');

    // Confirm OutboundDeliveryService transport received the stripped human reply
    const humanOutboundTransport =
      outboundTransportCalls[outboundTransportCalls.length - 1]!;
    expect(humanOutboundTransport.sessionId).toBe(scenario1ShopeeSessionId);
    expect(humanOutboundTransport.platform).toBe(OmnichannelPlatform.SHOPEE_SHOP);
    expect(humanOutboundTransport.formattedText).not.toMatch(/https?:\/\/|tryvibe\.vn/i);
    expect(humanOutboundTransport.formattedText).not.toContain('0901234567');

    // 1g. Verify cryptographic HMAC-SHA256 session integrity chain in PGlite (`isValid === true`)
    const integrityRes = await bffJson<
      ChatSessionIntegrityAuditDto & { isValid?: boolean }
    >(
      'GET',
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(scenario1ShopeeSessionId)}/integrity-audit`,
      { token: superAdminJwt },
    );
    expect(integrityRes.status).toBe(200);
    expect(integrityRes.json.data!.valid).toBe(true);
    expect(integrityRes.json.data!.isValid ?? integrityRes.json.data!.valid).toBe(
      true,
    );
    expect(integrityRes.json.data!.brokenAtSeqNo).toBeNull();

    // 1h. Verify 48h Reply Window SLA enforcement on Human CSKH reply via `/api/v1/admin/chat/sessions/:id/reply`
    const expiredWindowIso = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
    const expiredSimRes = await deliverSignedLiveWebhook({
      platform: OmnichannelPlatform.SHOPEE_SHOP,
      externalSenderId: 'shp_expired_window_buyer',
      externalThreadId: 'shp-thread-expired-48h',
      replyWindowExpiresAt: expiredWindowIso,
      text: 'Shop kiểm tra tin nhắn quá hạn 48h giúp mình nhé.',
      flushImmediately: true,
    });
    expect(expiredSimRes.status).toBe(200);
    const expiredSessionId = expiredSimRes.json.data!.flushedSummary!.sessionId;

    const transportBeforeExpiredReply = outboundTransportCalls.length;
    const expiredHumanReplyRes = await bffJson<{
      outboundDelivery?: {
        status: string;
        delivered: boolean;
        windowExpiredRequiresTemplate: boolean;
        formattedText: string;
      };
    }>(
      'POST',
      `/api/v1/admin/chat/sessions/${encodeURIComponent(expiredSessionId)}/reply`,
      {
        token: orderStaffJwt,
        body: {
          content:
            'Dạ shop phản hồi phiên quá hạn 48h, xem https://tryvibe.vn/ao-blazer hoặc gọi 0901234567.',
        },
      },
    );
    expect(expiredHumanReplyRes.status).toBe(200);
    expect(expiredHumanReplyRes.json.data!.outboundDelivery).toBeDefined();
    expect(expiredHumanReplyRes.json.data!.outboundDelivery!.status).toBe(
      OutboundDeliveryStatus.EXPIRED_24H_WINDOW,
    );
    expect(expiredHumanReplyRes.json.data!.outboundDelivery!.delivered).toBe(false);
    expect(
      expiredHumanReplyRes.json.data!.outboundDelivery!.windowExpiredRequiresTemplate,
    ).toBe(true);
    expect(
      expiredHumanReplyRes.json.data!.outboundDelivery!.formattedText,
    ).not.toMatch(/https?:\/\/|tryvibe\.vn|0901234567/i);
    // 0 external transport calls made when 48h reply window is expired!
    expect(outboundTransportCalls.length).toBe(transportBeforeExpiredReply);
  });

  // ===========================================================================
  // SCENARIO 2: TIKTOK_SHOP — DAMAGE_PROOF Garment Photo Claim + Layer-5 Cost Redaction
  // ===========================================================================
  it('Scenario 2 (TIKTOK_SHOP): evaluates & attaches DamageProofForensicsReport (Gray-World WB, CIELAB Delta-E, Seam ELA, 2 HITL resolution options) with 0% WAC/COGS leakage to ORDER_STAFF', async () => {
    // 2a. Direct Admin CSKH Damage-Proof Forensics evaluation endpoint
    const evalRes = await bffJson<EvaluateDamageProofResult>(
      'POST',
      '/api/v1/admin/omnichannel/forensics/evaluate-damage-proof',
      {
        token: orderStaffJwt,
        body: {
          platform: OmnichannelPlatform.TIKTOK_SHOP,
          externalOrderSn: '577889900112233445',
          imageBase64: TINY_VALID_PNG_DATA_URI,
          fileName: 'tiktok-blazer-seam.png',
          attachmentHint: OmnichannelAttachmentHint.DAMAGE_PROOF,
        },
      },
    );

    expect(evalRes.status).toBe(200);
    expect(evalRes.json.success).toBe(true);

    // Confirm BFF passed internal moving WAC to :4009 in RAM, yet stripped 100% of cost keys & values from ORDER_STAFF response!
    expect(analyzeDamageProofPayloads.length).toBeGreaterThanOrEqual(1);
    expect(
      analyzeDamageProofPayloads[analyzeDamageProofPayloads.length - 1]!.moving_wac_vnd,
    ).toBe(POISONED_WAC_SENTINEL_VND);

    const evalData = evalRes.json.data!;
    expect(evalData.orderCode).toBe('TTS-577889900112233445');
    expect(evalData.resolvedSku.skuCode).toBe('TV-BLAZER-CREAM-M');

    const report: DamageProofForensicsReport = evalData.forensicsReport;
    expect(report.whiteBalanceNormalized).toBe(true);
    expect(report.cielabChromaDeltaE).toBeCloseTo(3.18, 2);
    expect(report.skuMatchVerdict).toBe(
      DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU,
    );
    expect(report.localizedElaRatio).toBeCloseTo(2.74, 2);
    expect(report.elaAdvisoryFlag).toBe(
      DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW,
    );
    expect(report.hitlOnlyNoAutoReject).toBe(true);
    expect(report.recommendedResolutionOptions).toHaveLength(2);
    expect(
      report.recommendedResolutionOptions.map((o) => o.optionCode),
    ).toEqual([
      DamageProofResolutionOptionType.KEEP_ITEM_VOUCHER,
      DamageProofResolutionOptionType.EXCHANGE_1_TO_1_QUARANTINE,
    ]);

    expect(findForbiddenCostKeys(evalRes.json)).toEqual([]);
    expect(JSON.stringify(evalRes.json)).not.toContain(
      String(POISONED_WAC_SENTINEL_VND),
    );

    // 2b. Deliver TIKTOK_SHOP inbound webhook turn carrying a DAMAGE_PROOF attachment -> persisted into Copilot PGlite
    const ttsSimRes = await deliverSignedLiveWebhook({
      platform: OmnichannelPlatform.TIKTOK_SHOP,
      externalSenderId: 'tts_buyer_e2e_02',
      senderDisplayName: 'Khách TikTok Shop Báo Lỗi Đường May',
      externalOrderSn: '577889900112233445',
      text: 'Shop ơi đơn 577889900112233445 mình mới mở hộp thấy đường chỉ gấu áo blazer bị bung nhẹ như ảnh này ạ.',
      mediaAttachments: [
        {
          mediaId: 'tts-dmg-proof-01',
          mediaType: 'IMAGE',
          sourceUrl: TINY_VALID_PNG_DATA_URI,
          attachmentHint: OmnichannelAttachmentHint.DAMAGE_PROOF,
          fileName: 'tiktok-damage-seam.png',
        },
      ],
      flushImmediately: true,
    });

    expect(ttsSimRes.status).toBe(200);
    expect(ttsSimRes.json.data!.hmacVerified).toBe(true);
    expect(ttsSimRes.json.data!.platform).toBe(OmnichannelPlatform.TIKTOK_SHOP);
    expect(ttsSimRes.json.data!.flushedSummary!.damageProofReports).toHaveLength(1);
    expect(findForbiddenCostKeys(ttsSimRes.json)).toEqual([]);
    expect(JSON.stringify(ttsSimRes.json)).not.toContain(
      String(POISONED_WAC_SENTINEL_VND),
    );

    const tiktokSessionId = ttsSimRes.json.data!.flushedSummary!.sessionId;

    // 2c. Inspect persisted session detail as ORDER_STAFF -> DamageProofForensicsReport is attached & 0% WAC/COGS leaked
    const ttsDetailRes = await bffJson<ChatSessionDetailDTO>(
      'GET',
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(tiktokSessionId)}`,
      { token: orderStaffJwt },
    );
    expect(ttsDetailRes.status).toBe(200);
    const ttsDetail = ttsDetailRes.json.data!;
    expect(ttsDetail.attachments?.length ?? 0).toBeGreaterThanOrEqual(1);
    const persistedAtt = ttsDetail.attachments![0]!;
    expect(persistedAtt.damageProofForensics).toBeDefined();
    expect(persistedAtt.damageProofForensics!.whiteBalanceNormalized).toBe(true);
    expect(persistedAtt.damageProofForensics!.cielabChromaDeltaE).toBeCloseTo(
      3.18,
      2,
    );
    expect(persistedAtt.damageProofForensics!.localizedElaRatio).toBeCloseTo(
      2.74,
      2,
    );
    expect(
      persistedAtt.damageProofForensics!.recommendedResolutionOptions,
    ).toHaveLength(2);

    expect(findForbiddenCostKeys(ttsDetailRes.json)).toEqual([]);
    expect(JSON.stringify(ttsDetailRes.json)).not.toContain(
      String(POISONED_WAC_SENTINEL_VND),
    );

    // Filter `?sourcePlatform=TIKTOK_SHOP` finds the TikTok session and excludes Shopee
    const ttsListRes = await bffJson<{ items: ChatSessionDTO[] }>(
      'GET',
      '/api/v1/admin/chatbot/sessions?sourcePlatform=TIKTOK_SHOP',
      { token: orderStaffJwt },
    );
    expect(ttsListRes.status).toBe(200);
    expect(
      ttsListRes.json.data!.items.some((s) => s.id === tiktokSessionId),
    ).toBe(true);
    expect(
      ttsListRes.json.data!.items.some((s) => s.id === scenario1ShopeeSessionId),
    ).toBe(false);
  });

  // ===========================================================================
  // SCENARIO 3: ZALO_OA — Cross-Platform Receipt Ingestion, Whisper Isolation
  //             & SHA-256 Transcript Integrity Chain Audit
  // ===========================================================================
  it('Scenario 3 (ZALO_OA): ingests signed ZALO_OA & SHOPEE_SHOP receipt webhooks, preserves 0% Layer-5 WAC/COGS leakage & INTERNAL_WHISPER isolation, and verifies unbroken SHA-256 transcript integrity chain', async () => {
    expect(
      computePhashHammingDistance(
        ORIG_SHOPEE_RECEIPT_PHASH,
        CROPPED_ZALO_RECEIPT_PHASH,
      ),
    ).toBe(2);

    const shpReceiptRes = await deliverSignedLiveWebhook({
      platform: OmnichannelPlatform.SHOPEE_SHOP,
      externalThreadId: scenario1ShopeeThreadId,
      externalSenderId: 'shp_buyer_e2e_01',
      senderDisplayName: 'Khách Shopee Áo Blazer',
      externalOrderSn: 'SHP-261222-E2E01',
      text: 'Mình gửi thêm ảnh biên lai thanh toán đơn SHP-261222-E2E01 ạ.',
      mediaAttachments: [
        {
          mediaId: 'shp-receipt-e2e-01',
          mediaType: 'IMAGE',
          sourceUrl: TINY_VALID_PNG_DATA_URI,
          attachmentHint: OmnichannelAttachmentHint.BANK_RECEIPT,
          fileName: 'shopee-orig-receipt.png',
        },
      ],
      flushImmediately: true,
    });
    expect(shpReceiptRes.status).toBe(200);

    const zaloSimRes = await deliverSignedLiveWebhook({
      platform: OmnichannelPlatform.ZALO_OA,
      externalSenderId: 'zalo_buyer_e2e_03',
      senderDisplayName: 'Khách Zalo OA Yêu Cầu Hoàn Tiền',
      externalOrderSn: '261222ZLO3303',
      text: `Shop hoàn tiền đơn 261222ZLO3303 vào số tài khoản ${SHARED_FRAUD_RING_BANK_STK} giúp mình nhé, SĐT 0918765432.`,
      mediaAttachments: [
        {
          mediaId: 'zalo-cropped-receipt-03',
          mediaType: 'IMAGE',
          sourceUrl: TINY_VALID_PNG_DATA_URI,
          attachmentHint: OmnichannelAttachmentHint.BANK_RECEIPT,
          fileName: 'zalo-cropped-receipt.png',
        },
      ],
      flushImmediately: true,
    });

    expect(zaloSimRes.status).toBe(200);
    expect(zaloSimRes.json.data!.hmacVerified).toBe(true);
    const zaloSessionId = zaloSimRes.json.data!.flushedSummary!.sessionId;

    const transportBeforeWhisper = outboundTransportCalls.length;
    const whisperSecretMarker = 'INTERNAL_WHISPER_DO_NOT_EXPORT_STAGE_U5_9988';
    const whisperRes = await bffJson<WhisperAiAssistResponse>(
      'POST',
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(zaloSessionId)}/whisper-ai`,
      {
        token: orderStaffJwt,
        body: {
          promptText: `@TryVibe AI lưu ý nội bộ ${whisperSecretMarker} đối soát đơn #ZLO-261222ZLO3303`,
        },
      },
    );
    expect(whisperRes.status).toBe(200);
    expect(outboundTransportCalls.length).toBe(transportBeforeWhisper);
    expect(findForbiddenCostKeys(whisperRes.json)).toEqual([]);

    const zaloIntegrityRes = await bffJson<
      ChatSessionIntegrityAuditDto & { isValid?: boolean }
    >(
      'GET',
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(zaloSessionId)}/integrity-audit`,
      { token: superAdminJwt },
    );
    expect(zaloIntegrityRes.status).toBe(200);
    expect(zaloIntegrityRes.json.data!.valid).toBe(true);
    expect(zaloIntegrityRes.json.data!.brokenAtSeqNo).toBeNull();
  });

  // ===========================================================================
  // SCENARIO 4: FACEBOOK_MESSENGER — Angry Customer Frustration Escalation ->
  //             CRITICAL Queue Boost -> @TryVibe AI Whisper De-escalation Isolation
  // ===========================================================================
  it('Scenario 4 (FACEBOOK_MESSENGER): elevates angry buyer to HIGH_ESCALATION_RISK & CRITICAL priority, surfaces empathetic @TryVibe AI Whisper + Margin Guard >= 15% advice, and records 0 external outbound deliveries for INTERNAL_WHISPER', async () => {
    // 4a. Deliver angry FACEBOOK_MESSENGER buyer escalating threat via signed live webhook
    const fbmSimRes = await deliverSignedLiveWebhook({
      platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
      externalSenderId: 'fbm_angry_buyer_04',
      senderDisplayName: 'Khách Messenger Đang Bức Xúc',
      externalOrderSn: 'FBM-261222-E2E04',
      messages: [
        'Đơn FBM-261222-E2E04 giao trễ quá rồi shop ơi, bực mình thật sự!',
        'LÀM ĂN KIỂU GÌ VẬY?? Shop lừa đảo khách hàng à?! Không xử lý hoàn tiền ngay lập tức tôi bóc phốt báo cáo sàn và đánh giá 1 sao ngay bây giờ!!!',
      ],
      flushImmediately: true,
    });

    expect(fbmSimRes.status).toBe(200);
    expect(fbmSimRes.json.data!.hmacVerified).toBe(true);
    expect(fbmSimRes.json.data!.platform).toBe(
      OmnichannelPlatform.FACEBOOK_MESSENGER,
    );
    expect(fbmSimRes.json.data!.signatureHeaderUsed.toLowerCase()).toBe(
      'x-hub-signature-256',
    );

    const fbmSessionId = fbmSimRes.json.data!.flushedSummary!.sessionId;

    // 4b. Verify session elevated to `frustrationLevel === 'HIGH_ESCALATION_RISK'` & `priorityTier === 'CRITICAL'`
    const fbmDetailRes = await bffJson<ChatSessionDetailDTO>(
      'GET',
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(fbmSessionId)}`,
      { token: orderStaffJwt },
    );
    expect(fbmDetailRes.status).toBe(200);
    const fbmDetail = fbmDetailRes.json.data!;
    expect(
      fbmDetail.frustrationLevel ?? fbmDetail.session.frustrationLevel,
    ).toBe(FrustrationLevel.HIGH_ESCALATION_RISK);
    expect(
      (fbmDetail.frustrationScore ?? fbmDetail.session.frustrationScore) ?? 0,
    ).toBeGreaterThanOrEqual(65);
    expect(String(fbmDetail.session.priorityTier)).toBe('CRITICAL');
    expect(fbmDetail.session.priorityScore ?? 0).toBeGreaterThanOrEqual(92);

    // Also verify BFF `?sourcePlatform=FACEBOOK_MESSENGER&priorityTier=CRITICAL` filter finds it cleanly!
    const criticalFbmList = await bffJson<{ items: ChatSessionDTO[] }>(
      'GET',
      '/api/v1/admin/chatbot/sessions?sourcePlatform=FACEBOOK_MESSENGER&priorityTier=CRITICAL',
      { token: orderStaffJwt },
    );
    expect(criticalFbmList.status).toBe(200);
    expect(
      criticalFbmList.json.data!.items.some((s) => s.id === fbmSessionId),
    ).toBe(true);

    // 4c. Snapshot outbound deliveries BEFORE invoking `@TryVibe AI Whisper`
    const transportCountBeforeWhisper = outboundTransportCalls.length;
    const recentJobsCountBeforeWhisper =
      outboundDeliveryService.getRecentDeliveryJobs(200).length;

    const whisperRes = await bffJson<WhisperAiAssistResponse>(
      'POST',
      `/api/v1/admin/chatbot/sessions/${encodeURIComponent(fbmSessionId)}/whisper-ai`,
      {
        token: orderStaffJwt,
        body: {
          promptText:
            '@TryVibe AI tư vấn kịch bản hạ nhiệt khẩn cấp và phương án thiện chí cho khách đơn #FBM-261222-E2E04',
        },
      },
    );

    expect(whisperRes.status).toBe(200);
    expect(whisperRes.json.success).toBe(true);
    const whisperData = whisperRes.json.data!;
    expect(whisperData.whisperMessage.visibility).toBe(
      ChatMessageVisibility.INTERNAL_WHISPER,
    );
    expect(whisperData.metadata.internalAnalysisVi).toContain(
      'HIGH_ESCALATION_RISK',
    );
    expect(whisperData.metadata.internalAnalysisVi).toContain(
      'Margin Guard >= 15%',
    );
    expect(whisperData.metadata.suggestedCustomerReplyVi).toMatch(/xin lỗi/i);
    expect(whisperData.metadata.suggestedCustomerReplyVi).toContain('TV-CARE');

    // Layer-5 Zero-Cost-Leak check on Whisper response
    expect(findForbiddenCostKeys(whisperRes.json)).toEqual([]);
    expect(JSON.stringify(whisperRes.json)).not.toContain(
      String(POISONED_WAC_SENTINEL_VND),
    );

    // 4d. CRITICAL ISOLATION INVARIANT: `0` external deliveries recorded for `INTERNAL_WHISPER`!
    expect(outboundTransportCalls.length).toBe(transportCountBeforeWhisper);
    expect(outboundDeliveryService.getRecentDeliveryJobs(200).length).toBe(
      recentJobsCountBeforeWhisper,
    );

    // Even if `OutboundDeliveryService.deliverReply` is invoked directly with `INTERNAL_WHISPER`,
    // `PlatformPolicyGuard` hard-blocks it (`BLOCKED_POLICY`) with `0` transport calls!
    const directWhisperBlock = await outboundDeliveryService.deliverReply({
      sessionId: fbmSessionId,
      platform: OmnichannelPlatform.FACEBOOK_MESSENGER,
      externalThreadId: 'sandbox-facebook_messenger-fbm_angry_buyer_04',
      text: whisperData.metadata.internalAnalysisVi,
      visibility: ChatMessageVisibility.INTERNAL_WHISPER,
    });
    expect(directWhisperBlock.status).toBe(OutboundDeliveryStatus.BLOCKED_POLICY);
    expect(directWhisperBlock.delivered).toBe(false);
    expect(directWhisperBlock.attemptCount).toBe(0);
    expect(outboundTransportCalls.length).toBe(transportCountBeforeWhisper);

    // 4e. Final SHA-256 hash chain integrity audit on Messenger session (including INTERNAL_WHISPER turns)
    const fbmIntegrityRes = await bffJson<
      ChatSessionIntegrityAuditDto & { isValid?: boolean }
    >(
      'GET',
      `/api/v1/admin/chat/sessions/${encodeURIComponent(fbmSessionId)}/integrity-audit`,
      { token: superAdminJwt },
    );
    expect(fbmIntegrityRes.status).toBe(200);
    expect(fbmIntegrityRes.json.data!.valid).toBe(true);
    expect(
      fbmIntegrityRes.json.data!.isValid ?? fbmIntegrityRes.json.data!.valid,
    ).toBe(true);
  });
});
