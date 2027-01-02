import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import {
  ChatChannel,
  ChatMessageVisibility,
  LoyaltyTier,
  Permission,
  Role,
  type JwtAccessPayload,
} from '@atelier/contracts';
import type { Request, Response } from 'express';
import { AdminStage8MarketingController } from '../admin/admin-stage8-marketing.controller';
import type { CacheInvalidationService } from '../common/cache-invalidation.service';
import {
  formatPromotionDiscountLabelVi,
  isWhisperOrInternalCskhMessage,
  rememberGuestSessionContactEmail,
  resolveAndDispatchCskhSupportEmailNonFatal,
} from '../common/cskh-support-email.helper';
import type { HttpProxyService, ProxyRequestOptions } from '../common/http-proxy.service';
import { DEFAULT_CSRF_ORIGINS, type BffConfig } from '../config/env';
import type { AuditLoggerService } from './audit-logger.service';
import { REQUIRED_PERMISSIONS_METADATA_KEY } from './auth-types';

function createTestConfig(): BffConfig {
  return {
    serviceName: '@atelier/bff',
    port: 4000,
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
    rabbitmqPassword: 'secret',
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    ollamaMainModel: 'qwen2.5:3b',
    ollamaFastModel: 'qwen2.5:3b',
    ollamaEmbedModel: 'nomic-embed-text',
    ollamaEmbedDim: 768,
    inventoryServiceUrl: 'http://127.0.0.1:4004',
    cartOutfitServiceUrl: 'http://127.0.0.1:4005',
    orderRmaServiceUrl: 'http://127.0.0.1:4006',
    paymentPromoServiceUrl: 'http://127.0.0.1:4007',
    notifyReviewServiceUrl: 'http://127.0.0.1:4008',
    aiTryonServiceUrl: 'http://127.0.0.1:4009',
    mcpCopilotUrl: 'http://127.0.0.1:4010',
    storefrontUrl: 'http://127.0.0.1:3000',
    revalidateSecret: 'rev-secret',
    internalServiceSecret: 'internal-test-secret',
    upstreams: {
      authCustomerUrl: 'http://127.0.0.1:4001',
      catalogLookbookUrl: 'http://127.0.0.1:4002',
      mediaPipelineUrl: 'http://127.0.0.1:4003',
      inventoryUrl: 'http://127.0.0.1:4004',
      cartOutfitUrl: 'http://127.0.0.1:4005',
      orderRmaUrl: 'http://127.0.0.1:4006',
      paymentPromoUrl: 'http://127.0.0.1:4007',
      notifyReviewUrl: 'http://127.0.0.1:4008',
      aiTryOnUrl: 'http://127.0.0.1:4009',
      mcpCopilotUrl: 'http://127.0.0.1:4010',
    },
  };
}

function createMockResponse() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let jsonBody: unknown = null;
  const res = {
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
      return res;
    },
    status: (code: number) => {
      statusCode = code;
      return res;
    },
    json: (payload: unknown) => {
      jsonBody = payload;
      return res;
    },
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => jsonBody as Record<string, unknown>,
  };
}

const ADMIN_USER: JwtAccessPayload = {
  sub: 'admin-001',
  email: 'marketing.admin@tryvibe.vn',
  roles: [Role.SUPER_ADMIN],
  permissions: [Permission.MARKETING_CAMPAIGN_MANAGE],
  permissionVersion: 1,
  supplierId: null,
  loyaltyTier: LoyaltyTier.DIAMOND,
  mfaVerified: true,
  jti: 'jti-adm-1',
  iat: 1_700_000_000,
  exp: 1_700_003_600,
};

describe('Stage A3 — BFF CSKH Support Email & Flash Sale / Promotion Broadcast Orchestration', () => {
  it('strictly blocks INTERNAL_WHISPER and @TryVibe AI / @AI / @troly commands from ever dispatching CSKH emails', async () => {
    expect(isWhisperOrInternalCskhMessage('@TryVibe AI kiểm tra đơn #ORD-123', 'PUBLIC')).toBe(
      true,
    );
    expect(isWhisperOrInternalCskhMessage('  @troly gợi ý voucher', 'PUBLIC')).toBe(true);
    expect(isWhisperOrInternalCskhMessage('Ghi chú nội bộ CSKH', ChatMessageVisibility.INTERNAL_WHISPER)).toBe(
      true,
    );
    expect(isWhisperOrInternalCskhMessage('Dạ shop đã kiểm tra đơn cho anh ạ!', 'PUBLIC')).toBe(
      false,
    );

    const requestSpy = vi.fn();
    const proxy = { request: requestSpy } as unknown as HttpProxyService;
    const config = createTestConfig();

    const blockedByVisibility = await resolveAndDispatchCskhSupportEmailNonFatal(
      { config, proxy },
      {
        sessionId: 'sess-whisper-1',
        correlationId: 'corr-1',
        eventType: 'AGENT_REPLIED',
        visibility: ChatMessageVisibility.INTERNAL_WHISPER,
        authenticatedUserEmail: 'customer@gmail.com',
        messagePreview: 'Tin nhắn thầm nội bộ không gửi cho khách',
      },
    );
    const blockedByCommand = await resolveAndDispatchCskhSupportEmailNonFatal(
      { config, proxy },
      {
        sessionId: 'sess-whisper-2',
        correlationId: 'corr-2',
        eventType: 'AGENT_REPLIED',
        visibility: ChatMessageVisibility.PUBLIC,
        authenticatedUserEmail: 'customer@gmail.com',
        messagePreview: '@TryVibe AI tóm tắt lịch sử khiếu nại',
      },
    );
    const blockedByAdminMcp = await resolveAndDispatchCskhSupportEmailNonFatal(
      { config, proxy },
      {
        sessionId: 'sess-mcp-1',
        correlationId: 'corr-3',
        eventType: 'SESSION_RESOLVED',
        authenticatedUserEmail: 'customer@gmail.com',
        sessionPayload: { data: { session: { channel: ChatChannel.ADMIN_MCP } } },
      },
    );

    expect(blockedByVisibility).toBe(false);
    expect(blockedByCommand).toBe(false);
    expect(blockedByAdminMcp).toBe(false);
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('resolves customerEmail via (a) auth-customer profile -> (b) bound order -> (c) guest handover contactEmail across all 4 CSKH milestones', async () => {
    const calls: ProxyRequestOptions[] = [];
    const proxy = {
      request: vi.fn(async (opts: ProxyRequestOptions) => {
        calls.push(opts);
        if (opts.url.includes('/internal/auth/users/user-auth-1/checkout-profile')) {
          return {
            ok: true,
            status: 200,
            body: { data: { email: 'vip.member@gmail.com', fullName: 'Nguyễn Minh Quân' } },
          };
        }
        if (opts.url.includes('/v1/orders/ORD-2026-8888')) {
          return {
            ok: true,
            status: 200,
            body: {
              data: {
                order: {
                  orderCode: 'ORD-2026-8888',
                  customerEmail: 'order.buyer@gmail.com',
                  customerName: 'Trần Quốc Bảo',
                },
              },
            },
          };
        }
        if (opts.url.endsWith('/internal/notify/cskh-support')) {
          return { ok: true, status: 200, body: { data: { sent: true } } };
        }
        return { ok: false, status: 404, body: {} };
      }),
    } as unknown as HttpProxyService;
    const config = createTestConfig();

    // (a) Authenticated userId resolved via auth-customer (:4001) on AGENT_REPLIED
    const okReply = await resolveAndDispatchCskhSupportEmailNonFatal(
      { config, proxy },
      {
        sessionId: 'sess-auth-01',
        correlationId: 'corr-a',
        eventType: 'AGENT_REPLIED',
        visibility: ChatMessageVisibility.PUBLIC,
        customerUserId: 'user-auth-1',
        agentName: 'Chuyên viên Lan',
        messagePreview: 'Dạ đơn của anh đang được đóng gói ưu tiên trong chiều nay ạ.',
      },
    );
    expect(okReply).toBe(true);

    // (b) Bound orderCode resolved via order-rma (:4006) on COMPENSATION_GRANTED
    const okComp = await resolveAndDispatchCskhSupportEmailNonFatal(
      { config, proxy },
      {
        sessionId: 'sess-ord-02',
        correlationId: 'corr-b',
        eventType: 'COMPENSATION_GRANTED',
        orderCode: 'ORD-2026-8888',
        voucherCode: 'CSKH50KABCD',
        discountLabel: 'Giảm 50.000₫ (đơn từ 300.000₫)',
        loyaltyPoints: 200,
      },
    );
    expect(okComp).toBe(true);

    // (c) Guest contactEmail remembered from HANDOVER_REQUESTED -> reused on SESSION_RESOLVED
    await rememberGuestSessionContactEmail(
      undefined,
      'sess-guest-03',
      'guest.visitor@gmail.com',
      'Khách Vãng Lai',
    );
    const okHandover = await resolveAndDispatchCskhSupportEmailNonFatal(
      { config, proxy },
      {
        sessionId: 'sess-guest-03',
        correlationId: 'corr-c1',
        eventType: 'HANDOVER_REQUESTED',
        guestContactEmail: 'guest.visitor@gmail.com',
        messagePreview: 'Cần hỗ trợ tư vấn chọn size áo Blazer',
      },
    );
    const okResolve = await resolveAndDispatchCskhSupportEmailNonFatal(
      { config, proxy },
      {
        sessionId: 'sess-guest-03',
        correlationId: 'corr-c2',
        eventType: 'SESSION_RESOLVED',
        agentName: 'cskh@tryvibe.vn',
      },
    );
    expect(okHandover).toBe(true);
    expect(okResolve).toBe(true);

    const cskhCalls = calls.filter((c) => c.url.endsWith('/internal/notify/cskh-support'));
    expect(cskhCalls).toHaveLength(4);
    expect(cskhCalls[0]?.body).toMatchObject({
      sessionId: 'sess-auth-01',
      eventType: 'AGENT_REPLIED',
      customerEmail: 'vip.member@gmail.com',
      customerName: 'Nguyễn Minh Quân',
      agentName: 'Chuyên viên Lan',
    });
    expect(cskhCalls[1]?.body).toMatchObject({
      sessionId: 'sess-ord-02',
      eventType: 'COMPENSATION_GRANTED',
      customerEmail: 'order.buyer@gmail.com',
      orderCode: 'ORD-2026-8888',
      voucherCode: 'CSKH50KABCD',
      discountLabel: 'Giảm 50.000₫ (đơn từ 300.000₫)',
      loyaltyPoints: 200,
    });
    expect(cskhCalls[2]?.body).toMatchObject({
      sessionId: 'sess-guest-03',
      eventType: 'HANDOVER_REQUESTED',
      customerEmail: 'guest.visitor@gmail.com',
    });
    expect(cskhCalls[3]?.body).toMatchObject({
      sessionId: 'sess-guest-03',
      eventType: 'SESSION_RESOLVED',
      customerEmail: 'guest.visitor@gmail.com',
      customerName: 'Khách Vãng Lai',
    });
  });

  it('hydrates Flash Sale catalog items, supports dryRunCountOnly, and logs ADMIN_FLASH_SALE_EMAIL_NOTIFIED on live send', async () => {
    const calls: ProxyRequestOptions[] = [];
    const auditSpy = vi.fn().mockResolvedValue('audit-fs-1');
    const proxy = {
      extractClientIp: () => '127.0.0.1',
      sendProxyResponse: vi.fn(),
      request: vi.fn(async (opts: ProxyRequestOptions) => {
        calls.push(opts);
        if (opts.url.endsWith('/v1/flash-sales/fs-001')) {
          return {
            ok: true,
            status: 200,
            body: {
              data: {
                id: 'fs-001',
                code: 'FS-SUMMER-26',
                name: 'Flash Sale Cuối Tuần',
                description: 'Ưu đãi 48 giờ cho áo sơ mi & quần tây',
                startsAt: '2026-12-29T08:00:00.000Z',
                endsAt: '2026-12-30T23:59:59.000Z',
                items: [
                  {
                    productId: 'prod-shirt-01',
                    skuId: 'sku-shirt-01',
                    skuCode: 'SM-LINEN-WHT-L',
                    originalPriceVnd: 590_000,
                    flashPriceVnd: 399_000,
                  },
                ],
              },
            },
          };
        }
        if (opts.url.endsWith('/v1/catalog/admin/products/prod-shirt-01')) {
          return {
            ok: true,
            status: 200,
            body: {
              data: {
                id: 'prod-shirt-01',
                name: 'Áo Sơ Mi Linen Trắng Cổ Điển',
                thumbnailUrl: '/storage/atelier-public/products/linen-shirt.webp',
              },
            },
          };
        }
        if (opts.url.endsWith('/internal/notify/flash-sale-broadcast')) {
          const reqBody = opts.body as Record<string, unknown>;
          const isDry = Boolean(reqBody.dryRunCountOnly);
          return {
            ok: true,
            status: 200,
            body: {
              data: {
                flashSaleId: 'fs-001',
                totalTargeted: 24,
                sentCount: isDry ? 0 : 24,
                suppressedCount: 0,
                scheduledQuietCount: 0,
              },
            },
          };
        }
        return { ok: false, status: 404, body: {} };
      }),
    } as unknown as HttpProxyService;

    const controller = new AdminStage8MarketingController(
      createTestConfig(),
      proxy,
      {} as CacheInvalidationService,
      { record: auditSpy } as unknown as AuditLoggerService,
    );

    const perms = Reflect.getMetadata(
      REQUIRED_PERMISSIONS_METADATA_KEY,
      AdminStage8MarketingController.prototype.notifyFlashSaleEmailBroadcast,
    );
    expect(perms).toContain(Permission.MARKETING_CAMPAIGN_MANAGE);

    // 1. Dry-run preview: returns totalTargeted=24 without writing audit log
    const dryMock = createMockResponse();
    await controller.notifyFlashSaleEmailBroadcast(
      'fs-001',
      { dryRunCountOnly: true },
      { headers: {} } as Request,
      dryMock.res,
      ADMIN_USER,
    );
    expect(dryMock.getStatus()).toBe(200);
    expect(dryMock.getBody().data).toEqual({
      flashSaleId: 'fs-001',
      totalTargeted: 24,
      sentCount: 0,
      suppressedCount: 0,
      scheduledQuietCount: 0,
    });
    expect(auditSpy).not.toHaveBeenCalled();

    // 2. Live broadcast: hydrates productName + imageUrl, defaults bypassQuietHours=true, records audit log
    const liveMock = createMockResponse();
    await controller.notifyFlashSaleEmailBroadcast(
      'fs-001',
      {},
      { headers: {} } as Request,
      liveMock.res,
      ADMIN_USER,
    );
    expect(liveMock.getStatus()).toBe(200);
    expect(liveMock.getBody().data).toEqual({
      flashSaleId: 'fs-001',
      totalTargeted: 24,
      sentCount: 24,
      suppressedCount: 0,
      scheduledQuietCount: 0,
    });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[0]).toMatchObject({
      action: 'ADMIN_FLASH_SALE_EMAIL_NOTIFIED',
      resourceType: 'flash_sale_event',
      resourceId: 'fs-001',
    });

    const broadcastCalls = calls.filter((c) =>
      c.url.endsWith('/internal/notify/flash-sale-broadcast'),
    );
    expect(broadcastCalls[1]?.body).toMatchObject({
      flashSaleId: 'fs-001',
      code: 'FS-SUMMER-26',
      bypassQuietHours: true,
      dryRunCountOnly: false,
      items: [
        {
          productName: 'Áo Sơ Mi Linen Trắng Cổ Điển',
          skuCode: 'SM-LINEN-WHT-L',
          imageUrl: '/storage/atelier-public/products/linen-shirt.webp',
          regularPriceVnd: 590_000,
          flashPriceVnd: 399_000,
        },
      ],
    });
  });

  it('rejects private 1-1 promotions with 400 Vietnamese message and broadcasts public promotions with formatted discountLabelVi', async () => {
    expect(
      formatPromotionDiscountLabelVi({
        discountType: 'PERCENTAGE',
        discountPercent: 15,
        maxDiscountVnd: 100_000,
      }),
    ).toBe('Giảm 15% (tối đa 100.000₫)');
    expect(
      formatPromotionDiscountLabelVi({
        type: 'FIXED',
        discountAmountVnd: 50_000,
      }),
    ).toBe('Giảm 50.000₫');
    expect(formatPromotionDiscountLabelVi({ discountType: 'FREESHIP' })).toBe(
      'Miễn phí vận chuyển',
    );

    const calls: ProxyRequestOptions[] = [];
    const auditSpy = vi.fn().mockResolvedValue('audit-pr-1');
    const proxy = {
      extractClientIp: () => '127.0.0.1',
      sendProxyResponse: vi.fn(),
      request: vi.fn(async (opts: ProxyRequestOptions) => {
        calls.push(opts);
        if (opts.url.endsWith('/v1/promotions/admin/promo-private-1')) {
          return {
            ok: true,
            status: 200,
            body: {
              data: {
                id: 'promo-private-1',
                code: 'CSKH50KPRIV',
                name: 'Voucher đền bù riêng tư 1-1',
                type: 'FIXED',
                discountAmountVnd: 50_000,
                isPrivate: true,
              },
            },
          };
        }
        if (opts.url.endsWith('/v1/promotions/admin/promo-vip-15')) {
          return {
            ok: true,
            status: 200,
            body: {
              data: {
                id: 'promo-vip-15',
                code: 'VIPGOLD15',
                name: 'Đặc quyền thành viên Vàng',
                discountType: 'PERCENTAGE',
                discountPercent: 15,
                maxDiscountVnd: 100_000,
                minOrderVnd: 499_000,
                minLoyaltyTier: 'GOLD',
                isPrivate: false,
                startsAt: '2026-12-29T00:00:00.000Z',
                endsAt: '2027-01-15T23:59:59.000Z',
              },
            },
          };
        }
        if (opts.url.endsWith('/internal/notify/promotion-broadcast')) {
          return {
            ok: true,
            status: 200,
            body: {
              data: {
                promotionId: 'promo-vip-15',
                totalTargeted: 11,
                sentCount: 11,
                suppressedCount: 0,
                scheduledQuietCount: 0,
              },
            },
          };
        }
        return { ok: false, status: 404, body: {} };
      }),
    } as unknown as HttpProxyService;

    const controller = new AdminStage8MarketingController(
      createTestConfig(),
      proxy,
      {} as CacheInvalidationService,
      { record: auditSpy } as unknown as AuditLoggerService,
    );

    const perms = Reflect.getMetadata(
      REQUIRED_PERMISSIONS_METADATA_KEY,
      AdminStage8MarketingController.prototype.notifyPromotionEmailBroadcast,
    );
    expect(perms).toContain(Permission.MARKETING_CAMPAIGN_MANAGE);

    // 1. Private 1-1 voucher -> 400 Bad Request with exact Vietnamese message, 0 calls to notify-review
    const privMock = createMockResponse();
    await controller.notifyPromotionEmailBroadcast(
      'promo-private-1',
      { dryRunCountOnly: false },
      { headers: {} } as Request,
      privMock.res,
      ADMIN_USER,
    );
    expect(privMock.getStatus()).toBe(400);
    const privErr = (privMock.getBody().error ?? privMock.getBody()) as Record<string, unknown>;
    expect(privErr.message).toBe('Mã ưu đãi riêng tư (1-1) không gửi phát sóng hàng loạt.');
    expect(
      calls.some((c) => c.url.endsWith('/internal/notify/promotion-broadcast')),
    ).toBe(false);

    // 2. Public VIP promotion -> calls promotion-broadcast with discountLabelVi & minLoyaltyTier + audit log
    const pubMock = createMockResponse();
    await controller.notifyPromotionEmailBroadcast(
      'promo-vip-15',
      { bypassQuietHours: true, dryRunCountOnly: false },
      { headers: {} } as Request,
      pubMock.res,
      ADMIN_USER,
    );
    expect(pubMock.getStatus()).toBe(200);
    expect(pubMock.getBody().data).toEqual({
      promotionId: 'promo-vip-15',
      totalTargeted: 11,
      sentCount: 11,
      suppressedCount: 0,
      scheduledQuietCount: 0,
    });
    const promoBroadcastCall = calls.find((c) =>
      c.url.endsWith('/internal/notify/promotion-broadcast'),
    );
    expect(promoBroadcastCall?.body).toMatchObject({
      promotionId: 'promo-vip-15',
      code: 'VIPGOLD15',
      discountLabelVi: 'Giảm 15% (tối đa 100.000₫)',
      minOrderVnd: 499_000,
      minLoyaltyTier: 'GOLD',
      bypassQuietHours: true,
      dryRunCountOnly: false,
    });
    expect(auditSpy).toHaveBeenCalledTimes(1);
    expect(auditSpy.mock.calls[0]?.[0]).toMatchObject({
      action: 'ADMIN_PROMOTION_EMAIL_NOTIFIED',
      resourceType: 'promotion',
      resourceId: 'promo-vip-15',
    });
  });
});
