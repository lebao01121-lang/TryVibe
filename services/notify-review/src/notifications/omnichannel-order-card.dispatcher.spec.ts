import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  O2OInteractionChannel,
  OrderCardDispatchResultSchema,
  OrderCardDispatchStatus,
  OrderCardFormatType,
  V10_OUTBOX_EVENT_NAMES,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import type { NotifyReviewConfig } from '../config/env';
import type { NotifyDbService } from '../db/notify-db.service';
import { OmnichannelOrderCardController } from './omnichannel-order-card.controller';
import {
  containsExternalUrl,
  OmnichannelOrderCardDispatcher,
  type OmnichannelOrderCardDispatchInput,
  type OrderCardPngRendererFn,
  type OrderCardPngRenderResponse,
} from './omnichannel-order-card.dispatcher';
import type { SendZaloZnsInput, ZaloZnsClient, ZaloZnsSendResult } from './zalo-zns.client';

const SAMPLE_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString('base64');

function createNotifyConfig(): NotifyReviewConfig {
  return {
    serviceName: '@atelier/notify-review',
    boundedContext: 'notify-review',
    port: 4008,
    nodeEnv: 'test',
    internalServiceSecret: 'test-internal-o2o-secret-2026',
    database: {
      envVar: 'NOTIFY_DATABASE_URL',
      url: 'postgresql://localhost/notify_o2o_test',
      configured: false,
      targetDatabase: 'notify_o2o_test',
      host: '127.0.0.1',
      port: 5432,
    },
    redis: { url: 'redis://localhost:6379', configured: false },
    zaloZns: {
      appId: null,
      secretKey: null,
      refreshToken: null,
      accessToken: null,
      apiUrl: 'https://zalo.test',
      oauthUrl: 'https://oauth.zalo.test',
      timeoutMs: 3_000,
      templates: {
        orderConfirmed: 'tmpl_order_confirmed_vi',
        orderPacked: 'tmpl_order_packed_vi',
        orderShipped: 'tmpl_order_shipped_vi',
        rmaUpdate: 'tmpl_rma_update_vi',
        poSubmitted: 'tmpl_po_submitted_vi',
      },
    },
    infra: {
      smtpHost: '127.0.0.1',
      smtpPort: 1025,
      smtpSecure: false,
      mailpitUiPort: 8025,
      smtpFrom: 'TryVibe Fashion Store <noreply@tryvibe.local>',
      mailpitConfigured: false,
      rabbitmqUrl: 'amqp://localhost:5672',
      rabbitmqConfigured: false,
      catalogServiceUrl: 'http://127.0.0.1:4002',
      orderRmaServiceUrl: 'http://127.0.0.1:4006',
      mediaPipelineServiceUrl: 'http://127.0.0.1:4003',
      storefrontUrl: 'https://tryvibe.vn',
      bffUrl: 'http://127.0.0.1:4000',
    },
    ollama: {
      baseUrl: 'http://127.0.0.1:11434',
      fastModel: 'qwen3.5:4b',
      keepAlive: '5m',
      sentimentTimeoutMs: 5_000,
    },
  };
}

function wrapNotifyDb(client: AtelierDbClient): NotifyDbService {
  return {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as NotifyDbService;
}

function buildBaseOrderCardInput(
  overrides: Partial<OmnichannelOrderCardDispatchInput> = {},
): OmnichannelOrderCardDispatchInput {
  return {
    orderId: randomUUID(),
    orderCode: `ORD-RSV-${randomUUID().slice(0, 8).toUpperCase()}`,
    orderType: 'RESERVE_IN_STORE',
    channel: O2OInteractionChannel.WEB_STOREFRONT,
    customerName: 'Nguyễn Minh Anh',
    customerPhone: '0901234567',
    maskedCustomerPhone: '090***4567',
    statusLabelVi: 'Đang giữ hàng tại Showroom',
    paymentMethodLabelVi: 'Giữ hàng tại Showroom · Đặt trước 0 VNĐ',
    depositRequiredVnd: 0,
    totalAmountVnd: 2_890_000,
    pickupWarehouseCode: 'HN-CG-01',
    pickupWarehouseName: 'Showroom TryVibe Cầu Giấy',
    pickupAddressVi: '188 Xuân Thủy, Cầu Giấy, Hà Nội',
    googleMapsUrl: 'https://maps.google.com/?q=21.0369,105.7824',
    reservationExpiresAt: '2026-12-25T14:30:00.000Z',
    receiptNumber: 'BL-20261224-0001',
    lookupUrl: '/tra-cuu-don-hang?code=ORD-RSV-DEMO',
    items: [
      {
        skuId: randomUUID(),
        skuCode: 'TV-BLZ-BLK-M',
        productName: 'Áo Blazer Tweed Cổ Điển',
        colorName: 'Đen Tuyền',
        sizeCode: 'M',
        qty: 1,
        unitPriceVnd: 2_890_000,
        imageUrl: 'https://tryvibe.vn/media/blazer.webp',
        tiktokShopProductId: '17294018294012',
      },
    ],
    createdAt: '2026-12-24T07:30:00.000Z',
    ...overrides,
  };
}

describe('Phase 4B — 6-Front OmnichannelOrderCardDispatcher & Controller (Isolated PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let config: NotifyReviewConfig;
  let dispatcher: OmnichannelOrderCardDispatcher;
  let controller: OmnichannelOrderCardController;
  let sendTemplateSpy: ReturnType<typeof vi.fn<(input: SendZaloZnsInput) => Promise<ZaloZnsSendResult>>>;
  let renderPngSpy: ReturnType<typeof vi.fn<OrderCardPngRendererFn>>;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-notify-o2o-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/notify_o2o_test',
      dbName: 'notify_o2o_test',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Run twice to guarantee 100% DDL idempotency
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);
    await pgClient.exec(schemaSql);
    await ensureOutboxAndProcessedEventsSchema(pgClient);

    config = createNotifyConfig();
    const dbService = wrapNotifyDb(pgClient);

    sendTemplateSpy = vi.fn(async (input: SendZaloZnsInput): Promise<ZaloZnsSendResult> => ({
      ok: true,
      status: 'LOCAL_SANDBOX',
      deliveryMode: 'LOCAL_SANDBOX_DRYRUN',
      normalizedPhone: '84901234567',
      templateId: 'tmpl_order_confirmed_vi',
      providerMessageId: null,
      errorCode: null,
      errorMessage: 'Dry-run ZBS persisted locally.',
      retryCount: 0,
      shouldDeadLetter: false,
      formattedPayload: {
        phone: '84901234567',
        template_id: 'tmpl_order_confirmed_vi',
        template_data: input.templateData,
        tracking_id: input.trackingId,
      },
    }));

    const znsClientMock = {
      isLiveConfigured: vi.fn(() => false),
      resolveTemplateId: vi.fn(() => 'tmpl_order_confirmed_vi'),
      sendTemplateMessage: sendTemplateSpy,
    } as unknown as ZaloZnsClient;

    renderPngSpy = vi.fn(async (): Promise<OrderCardPngRenderResponse> => ({
      pngBase64: SAMPLE_PNG_BASE64,
      mimeType: 'image/png',
      width: 960,
      height: 1280,
      sizeBytes: 42_180,
      qrVersion: 4,
    }));

    dispatcher = new OmnichannelOrderCardDispatcher(
      config,
      dbService,
      znsClientMock,
      renderPngSpy,
    );
    controller = new OmnichannelOrderCardController(config, dispatcher);
  }, 60_000);

  beforeEach(() => {
    sendTemplateSpy.mockClear();
    renderPngSpy.mockClear();
  });

  afterAll(async () => {
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('dispatches all 6 O2O fronts with exact formatType, schema compliance, and front-specific payloads', async () => {
    // 1. ZALO_OA -> ZALO_ZBS_TEMPLATE (calls ZaloZnsClient + TRA CỨU ĐƠN HÀNG button)
    const zaloRes = await dispatcher.dispatchOrderCard(
      buildBaseOrderCardInput({
        orderCode: 'ORD-RSV-ZALO-001',
        channel: O2OInteractionChannel.ZALO_OA,
      }),
    );
    expect(OrderCardDispatchResultSchema.safeParse(zaloRes).success).toBe(true);
    expect(zaloRes.formatType).toBe(OrderCardFormatType.ZALO_ZBS_TEMPLATE);
    expect(zaloRes.deliveryMode).toBe('LOCAL_SANDBOX_DRYRUN');
    expect(zaloRes.status).toBe(OrderCardDispatchStatus.SANDBOX_DRYRUN);
    expect(zaloRes.deduplicated).toBe(false);
    expect(sendTemplateSpy).toHaveBeenCalledTimes(1);
    const zaloButtons = zaloRes.formattedPayload.buttons as Array<{ title: string; url: string }>;
    expect(zaloButtons.some((b) => b.title === 'TRA CỨU ĐƠN HÀNG')).toBe(true);

    // 2. FACEBOOK_MESSENGER -> META_UTILITY_ORDER_MANAGEMENT (valid outside 24h window!)
    const fbMsgRes = await dispatcher.dispatchOrderCard(
      buildBaseOrderCardInput({
        orderCode: 'ORD-RSV-FBM-001',
        channel: O2OInteractionChannel.FACEBOOK_MESSENGER,
        externalRecipientId: 'psid-99887766',
      }),
    );
    expect(OrderCardDispatchResultSchema.safeParse(fbMsgRes).success).toBe(true);
    expect(fbMsgRes.formatType).toBe(OrderCardFormatType.META_UTILITY_ORDER_MANAGEMENT);
    expect(fbMsgRes.formattedPayload.messagingType).toBe('UTILITY');
    expect(fbMsgRes.formattedPayload.utilityTemplateType).toBe('ORDER_MANAGEMENT');
    expect(fbMsgRes.formattedPayload.validOutside24hWindow).toBe(true);

    // 3. FACEBOOK_COMMENT -> META_UTILITY_ORDER_MANAGEMENT + 0-URL public comment reply
    const fbCmtRes = await dispatcher.dispatchOrderCard(
      buildBaseOrderCardInput({
        orderCode: 'ORD-RSV-FBC-001',
        channel: O2OInteractionChannel.FACEBOOK_COMMENT,
        externalThreadId: 'fb_comment_123456',
        publicCommentReplyText:
          'Shop đã giữ hàng rồi ạ! Xem thêm tại https://tryvibe.vn/go/abc123 nhé!',
      }),
    );
    expect(OrderCardDispatchResultSchema.safeParse(fbCmtRes).success).toBe(true);
    expect(fbCmtRes.formatType).toBe(OrderCardFormatType.META_UTILITY_ORDER_MANAGEMENT);
    expect(fbCmtRes.formattedPayload.validOutside24hWindow).toBe(true);
    const commentMeta = fbCmtRes.formattedPayload.commentPrivateReply as {
      publicReplyZeroUrl: string;
      externalUrlsInPublicReply: number;
    };
    expect(commentMeta.externalUrlsInPublicReply).toBe(0);
    expect(containsExternalUrl(commentMeta.publicReplyZeroUrl)).toBe(false);

    // 4. WEB_STOREFRONT -> WEB_RICH_CARD (matches OrderConfirmationRichCard)
    const webRes = await dispatcher.dispatchOrderCard(
      buildBaseOrderCardInput({
        orderCode: 'ORD-RSV-WEB-001',
        channel: O2OInteractionChannel.WEB_STOREFRONT,
      }),
    );
    expect(OrderCardDispatchResultSchema.safeParse(webRes).success).toBe(true);
    expect(webRes.formatType).toBe(OrderCardFormatType.WEB_RICH_CARD);
    expect(webRes.formattedPayload.component).toBe('OrderConfirmationRichCard');
    expect(webRes.formattedPayload.badgeTitleVi).toBe('THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG');
    expect(webRes.formattedPayload.depositLabelVi).toBe('Số tiền đặt trước: 0 VNĐ');
    expect((webRes.formattedPayload.primaryCta as { labelVi: string }).labelVi).toBe(
      'TRA CỨU ĐƠN HÀNG',
    );
  });

  it('enforces STRICT 0 external URLs invariant on TIKTOK_SHOP even when URLs are embedded in fields', async () => {
    const res = await dispatcher.dispatchOrderCard(
      buildBaseOrderCardInput({
        orderCode: 'ORD-RSV-TTS-001',
        channel: O2OInteractionChannel.TIKTOK_SHOP,
        externalOrderSn: 'TTS-576900112233',
        pickupWarehouseName: 'Showroom TryVibe Cầu Giấy https://tryvibe.vn',
        pickupAddressVi:
          '188 Xuân Thủy, Cầu Giấy (Maps: https://maps.google.com/?q=21.03,105.78 hoặc www.tryvibe.vn/go/cg)',
        googleMapsUrl: 'https://maps.google.com/?q=21.03,105.78',
        lookupUrl: 'https://tryvibe.vn/tra-cuu-don-hang?code=ORD-RSV-TTS-001',
        qrPayload: 'https://tryvibe.vn/tra-cuu-don-hang?code=ORD-RSV-TTS-001',
        items: [
          {
            skuCode: 'TV-DRS-01',
            productName: 'Đầm Lụa Satin https://shopee.vn/item-123 /go/xyz',
            colorName: 'Kem',
            sizeCode: 'S',
            qty: 1,
            unitPriceVnd: 1_990_000,
            imageUrl: 'https://cdn.tryvibe.vn/img/dress.webp',
            tiktokShopProductId: '17294018294099',
          },
        ],
      }),
    );

    expect(OrderCardDispatchResultSchema.safeParse(res).success).toBe(true);
    expect(res.formatType).toBe(OrderCardFormatType.TIKTOK_SHOP_ORDER_CARD);
    expect(res.externalUrlsStripped).toBe(true);
    expect(res.cardPngUrl).toBeNull();

    const serializedFormatted = JSON.stringify(res.formattedPayload);
    const serializedPreview = JSON.stringify(res.payloadPreview);

    // STRICTLY 0 external URLs in formattedPayload & payloadPreview
    expect(containsExternalUrl(serializedFormatted)).toBe(false);
    expect(containsExternalUrl(serializedPreview)).toBe(false);
    expect(serializedFormatted).not.toMatch(/https?:\/\//i);
    expect(serializedFormatted).not.toContain('maps.google');
    expect(serializedFormatted).not.toContain('tryvibe.vn');
    expect(serializedFormatted).not.toContain('shopee.vn');
    expect(serializedFormatted).not.toContain('/go/');
    expect(serializedFormatted).not.toContain('/tra-cuu-don-hang');
    expect(res.payloadPreview?.lookupUrl).toBeNull();
    expect(res.payloadPreview?.googleMapsUrl).toBeNull();
    expect(res.payloadPreview?.qrPayload).toBeNull();
  });

  it('executes TIKTOK_BUSINESS_DM dual dispatch (media-pipeline PNG + Zalo ZBS) and handles phone-absent & partial-failure gracefully', async () => {
    // 1. Full dual dispatch (PNG + ZBS)
    const dualRes = await dispatcher.dispatchOrderCard(
      buildBaseOrderCardInput({
        orderCode: 'ORD-RSV-TTDM-001',
        channel: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
        customerPhone: '0901234567',
        externalThreadId: 'ttdm_thread_99',
      }),
    );

    expect(OrderCardDispatchResultSchema.safeParse(dualRes).success).toBe(true);
    expect(dualRes.formatType).toBe(OrderCardFormatType.TIKTOK_DM_PNG_PLUS_ZBS);
    expect(renderPngSpy).toHaveBeenCalledTimes(1);
    expect(sendTemplateSpy).toHaveBeenCalledTimes(1);
    expect(dualRes.pngPreviewBase64).toBe(SAMPLE_PNG_BASE64);
    expect(dualRes.payloadPreview?.cardPngBase64DataUri).toBe(
      `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
    );
    expect(dualRes.secondaryZbsDispatched).toBe(true);
    expect(dualRes.secondaryZbsResult?.dispatched).toBe(true);
    expect(dualRes.status).toBe(OrderCardDispatchStatus.SANDBOX_DRYRUN);

    // Verify persisted columns in PostgreSQL / PGlite
    const dbRow = await pgClient.query<{
      png_preview_base64: string | null;
      secondary_zbs_result_jsonb: Record<string, unknown> | null;
    }>(
      `SELECT png_preview_base64, secondary_zbs_result_jsonb
       FROM omnichannel_order_card_logs
       WHERE order_code = $1`,
      ['ORD-RSV-TTDM-001'],
    );
    expect(dbRow.rows).toHaveLength(1);
    expect(dbRow.rows[0].png_preview_base64).toBe(SAMPLE_PNG_BASE64);
    expect(dbRow.rows[0].secondary_zbs_result_jsonb?.dispatched).toBe(true);

    // 2. Without customerPhone -> renders PNG, skips ZBS cleanly
    renderPngSpy.mockClear();
    sendTemplateSpy.mockClear();
    const noPhoneRes = await dispatcher.dispatchOrderCard(
      buildBaseOrderCardInput({
        orderCode: 'ORD-RSV-TTDM-NOPHONE',
        channel: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
        customerPhone: null,
        maskedCustomerPhone: null,
        zaloZbsPhoneHash: null,
        zbsFallbackRequested: false,
      }),
    );
    expect(renderPngSpy).toHaveBeenCalledTimes(1);
    expect(sendTemplateSpy).not.toHaveBeenCalled();
    expect(noPhoneRes.pngPreviewBase64).toBe(SAMPLE_PNG_BASE64);
    expect(noPhoneRes.secondaryZbsDispatched).toBe(false);

    // 2b. BFF Admin Sandbox Preview payload (OmnichannelOrderCardPayloadSchema omits raw customerPhone,
    // carrying maskedCustomerPhone + zaloZbsPhoneHash + zbsFallbackRequested + isSandboxSimulation: true)
    // MUST still trigger dry-run Leg 2 ZBS preview with populated formattedPayload!
    renderPngSpy.mockClear();
    sendTemplateSpy.mockClear();
    const sandboxPreviewRes = await dispatcher.dispatchOrderCard(
      buildBaseOrderCardInput({
        orderCode: 'ORD-RSV-TTDM-SANDBOX',
        channel: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
        customerPhone: null,
        maskedCustomerPhone: '090***8899',
        zaloZbsPhoneHash: 'b'.repeat(64),
        zbsFallbackRequested: true,
        isSandboxDryRun: true,
        isSandboxSimulation: true,
        idempotencyKey: 'sandbox-preview:ORD-RSV-TTDM-SANDBOX:TIKTOK_BUSINESS_DM:corr-1',
      }),
    );
    expect(OrderCardDispatchResultSchema.safeParse(sandboxPreviewRes).success).toBe(true);
    expect(renderPngSpy).toHaveBeenCalledTimes(1);
    expect(sendTemplateSpy).toHaveBeenCalledTimes(1);
    expect(sendTemplateSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        phone: '090***8899',
        templateCode: 'ORDER_CONFIRMED_VI',
      }),
    );
    expect(sandboxPreviewRes.pngPreviewBase64).toBe(SAMPLE_PNG_BASE64);
    expect(sandboxPreviewRes.secondaryZbsDispatched).toBe(true);
    expect(sandboxPreviewRes.secondaryZbsResult?.dispatched).toBe(true);
    expect(sandboxPreviewRes.secondaryZbsResult?.formattedPayload).toBeTruthy();
    expect(sandboxPreviewRes.deliveryMode).toBe('LOCAL_SANDBOX_DRYRUN');
    expect(sandboxPreviewRes.status).toBe(OrderCardDispatchStatus.SANDBOX_DRYRUN);

    // 3. PNG renderer throws while ZBS succeeds -> PARTIAL_DISPATCHED
    renderPngSpy.mockRejectedValueOnce(new Error('media-pipeline connection refused'));
    const partialRes = await dispatcher.dispatchOrderCard(
      buildBaseOrderCardInput({
        orderCode: 'ORD-RSV-TTDM-PARTIAL',
        channel: O2OInteractionChannel.TIKTOK_BUSINESS_DM,
        customerPhone: '0901234567',
      }),
    );
    expect(partialRes.status).toBe(OrderCardDispatchStatus.PARTIAL_DISPATCHED);
    expect(partialRes.pngPreviewBase64).toBeNull();
    expect(partialRes.secondaryZbsDispatched).toBe(true);
    expect(partialRes.errorMessage).toContain('media-pipeline connection refused');
  });

  it('handles Local HTTP Outbox Relay envelope ({ eventId, routingKey, payload }) and enforces strict idempotency', async () => {
    const outboxEventId = `evt-outbox-${randomUUID().slice(0, 12)}`;
    const orderCode = 'ORD-RSV-OUTBOX-001';

    // Exact outbox payload shape emitted by `services/order-rma` InStoreReservationService
    const outboxEnvelope = {
      eventId: outboxEventId,
      routingKey: V10_OUTBOX_EVENT_NAMES.ORDER_RESERVED_IN_STORE,
      payload: {
        orderId: randomUUID(),
        orderCode,
        reservationId: 'RSV-9988',
        paymentMethod: 'RESERVE_IN_STORE',
        depositRequiredVnd: 0,
        estimatedTotalVnd: 3_450_000,
        reservationStatus: 'HOLDING',
        reservationChannel: 'TIKTOK_BUSINESS_DM',
        pickupWarehouseId: randomUUID(),
        pickupWarehouseCode: 'HCM-Q1',
        pickupWarehouseName: 'Showroom TryVibe Quận 1',
        pickupAddressVi: '45 Đồng Khởi, Quận 1, TP.HCM',
        googleMapsUrl: 'https://maps.google.com/?q=10.7769,106.7009',
        customerName: 'Lê Hoàng Bảo',
        customerPhone: '0912345678',
        maskedCustomerPhone: '091***5678',
        phoneHash: 'a'.repeat(64),
        sourceSessionId: 'sess-outbox-1',
        externalThreadId: 'tt-dm-thread-7',
        externalSenderId: 'tt-sender-7',
        holdHours: 24,
        reservationExpiresAt: '2026-12-25T15:00:00.000Z',
        lookupUrl: `/tra-cuu-don-hang?code=${orderCode}`,
        qrPayload: `https://tryvibe.vn/tra-cuu-don-hang?code=${orderCode}`,
        items: [
          {
            skuId: randomUUID(),
            skuCode: 'TV-COAT-BRN-L',
            productId: randomUUID(),
            productName: 'Áo Măng Tô Dạ Lông Cừu',
            colorName: 'Nâu Espresso',
            sizeCode: 'L',
            qty: 1,
            unitPriceVnd: 3_450_000,
          },
        ],
        createdAt: '2026-12-24T07:30:00.000Z',
      },
    };

    const headers = {
      'x-internal-service-secret': config.internalServiceSecret,
      'x-outbox-event-id': outboxEventId,
      'x-correlation-id': 'corr-outbox-1',
    };

    const first = await controller.dispatchOrderCard(outboxEnvelope, headers);
    expect(first.data).not.toBeNull();
    expect(first.data!.deduplicated).toBe(false);
    expect(first.data!.idempotencyKey).toBe(outboxEventId);
    expect(first.data!.channel).toBe(O2OInteractionChannel.TIKTOK_BUSINESS_DM);
    expect(first.data!.formatType).toBe(OrderCardFormatType.TIKTOK_DM_PNG_PLUS_ZBS);
    expect(first.data!.pngPreviewBase64).toBe(SAMPLE_PNG_BASE64);
    expect(first.data!.secondaryZbsDispatched).toBe(true);
    expect(renderPngSpy).toHaveBeenCalledTimes(1);
    expect(sendTemplateSpy).toHaveBeenCalledTimes(1);

    // Replay same outbox event -> 100% deduplicated, 0 extra PNG/ZBS calls!
    const second = await controller.dispatchOrderCard(outboxEnvelope, headers);
    expect(second.data).not.toBeNull();
    expect(second.data!.deduplicated).toBe(true);
    expect(second.data!.dispatchId).toBe(first.data!.dispatchId);
    expect(renderPngSpy).toHaveBeenCalledTimes(1);
    expect(sendTemplateSpy).toHaveBeenCalledTimes(1);

    // Default `${orderCode}:${channel}` idempotency when no x-outbox-event-id is passed
    const directPayload = buildBaseOrderCardInput({
      orderCode: 'ORD-RSV-IDEM-KEY',
      channel: O2OInteractionChannel.ZALO_OA,
    });
    const d1 = await dispatcher.dispatchOrderCard(directPayload);
    const d2 = await dispatcher.dispatchOrderCard(directPayload);
    expect(d1.deduplicated).toBe(false);
    expect(d1.idempotencyKey).toBe('ORD-RSV-IDEM-KEY:ZALO_OA');
    expect(d2.deduplicated).toBe(true);
    expect(d2.dispatchId).toBe(d1.dispatchId);
    expect(sendTemplateSpy).toHaveBeenCalledTimes(2); // 1 from outbox + 1 from d1, NOT d2!
  });

  it('enforces constant-time internal secret guard, validates payloads, and serves paginated GET /internal/notify/order-cards', async () => {
    const validPrimaryHeaders = { 'x-internal-service-secret': config.internalServiceSecret };
    const validCompatHeaders = { 'x-internal-secret': config.internalServiceSecret };

    // Missing or wrong secret -> 403 ForbiddenException
    await expect(controller.listDispatchedOrderCards('1', '10', undefined, undefined, undefined, {})).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      controller.dispatchOrderCard(buildBaseOrderCardInput(), {
        'x-internal-service-secret': 'wrong-secret',
      }),
    ).rejects.toThrow(ForbiddenException);

    // Invalid body -> 400 BadRequestException
    await expect(
      controller.dispatchOrderCard({ orderCode: 'A', items: [] }, validPrimaryHeaders),
    ).rejects.toThrow(BadRequestException);

    // Paginated GET with x-internal-secret compatibility header
    const page1 = await controller.listDispatchedOrderCards(
      '1',
      '3',
      undefined,
      undefined,
      undefined,
      validCompatHeaders,
    );
    expect(page1.data).not.toBeNull();
    expect(page1.data!.items.length).toBe(3);
    expect(page1.data!.page).toBe(1);
    expect(page1.data!.limit).toBe(3);
    expect(page1.data!.total).toBeGreaterThanOrEqual(8);
    expect(page1.data!.totalPages).toBe(Math.ceil(page1.data!.total / 3));
    expect(page1.data!.pagination.hasNextPage).toBe(true);

    // Out-of-range page clamps safely to totalPages (never empty phantom page)
    const clamped = await controller.listDispatchedOrderCards(
      '999',
      '3',
      undefined,
      undefined,
      undefined,
      validPrimaryHeaders,
    );
    expect(clamped.data).not.toBeNull();
    expect(clamped.data!.page).toBe(clamped.data!.totalPages);
    expect(clamped.data!.items.length).toBeGreaterThan(0);

    // Filter by channel & orderCode
    const filtered = await controller.listDispatchedOrderCards(
      '1',
      '10',
      undefined,
      O2OInteractionChannel.TIKTOK_SHOP,
      'ORD-RSV-TTS',
      validPrimaryHeaders,
    );
    expect(filtered.data).not.toBeNull();
    expect(filtered.data!.total).toBe(1);
    expect(filtered.data!.items[0].channel).toBe(O2OInteractionChannel.TIKTOK_SHOP);
    expect(filtered.data!.items[0].orderCode).toBe('ORD-RSV-TTS-001');
  });
});
