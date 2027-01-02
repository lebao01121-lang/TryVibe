import jsQR from 'jsqr';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { ErrorCode } from '@atelier/contracts';
import { MediaApiException } from '../common/media-api.exception';
import {
  MAX_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  type MediaPipelineConfig,
} from '../config/env';
import { InternalMediaController } from '../media/internal-media.controller';
import type { MediaService } from '../media/media.service';
import { detectMagicBytes } from './image-processor';
import {
  buildOrderConfirmationCardSvg,
  ORDER_CONFIRMATION_CARD_HEIGHT,
  ORDER_CONFIRMATION_CARD_MAX_VISIBLE_ITEMS,
  ORDER_CONFIRMATION_CARD_WIDTH,
  renderOrderConfirmationCardPng,
  type OrderConfirmationCardInput,
} from './order-confirmation-card';

const PNG_MAGIC_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function createTestConfig(): MediaPipelineConfig {
  return {
    serviceName: '@atelier/media-pipeline',
    boundedContext: 'media-pipeline',
    port: 4003,
    nodeEnv: 'test',
    publicBaseUrl: 'http://localhost:4003/v1/media/public',
    maxUploadBytes: MAX_UPLOAD_BYTES,
    maxVideoUploadBytes: MAX_VIDEO_UPLOAD_BYTES,
    corsAllowedOrigins: ['http://localhost:3000', 'http://localhost:3001'],
    internalServiceSecret: 'test-internal-card-secret-2026',
    database: {
      envVar: 'MEDIA_DATABASE_URL',
      url: 'postgresql://svc_media:test@127.0.0.1:5432/media_card_test',
      configured: false,
      targetDatabase: 'media_card_test',
      host: '127.0.0.1',
      port: 5432,
    },
    infra: {
      minioEndpoint: '127.0.0.1',
      minioPort: 9000,
      minioUseSsl: false,
      minioEndpointUrl: 'http://127.0.0.1:9000',
      minioPublicUrl: 'http://127.0.0.1:9000',
      minioAccessKey: 'test',
      minioSecretKey: 'test',
      minioConfigured: false,
      bucketAssets: 'atelier-assets',
      buckets: {
        public: 'atelier-public',
        assets: 'atelier-assets',
        garments: 'atelier-garments',
        privateTryOn: 'atelier-private-tryon',
        privateDocuments: 'atelier-documents',
      },
      paymentPromoServiceUrl: 'http://127.0.0.1:4007',
      catalogLookbookServiceUrl: 'http://127.0.0.1:4002',
      rabbitmqUrl: 'amqp://127.0.0.1:5672',
      rabbitmqConfigured: false,
    },
  };
}

function createSampleReservationInput(
  overrides: Partial<OrderConfirmationCardInput> = {},
): OrderConfirmationCardInput {
  return {
    orderCode: 'ORD-RSV-20261224-001',
    orderType: 'RESERVE_IN_STORE',
    customerName: 'Nguyễn Minh Anh',
    maskedCustomerPhone: '090***4567',
    statusLabelVi: 'Đang giữ hàng tại Showroom',
    paymentMethodLabelVi: 'Đặt giữ tại Showroom (0 VNĐ)',
    pickupWarehouseCode: 'HN-CAU-GIAY',
    pickupWarehouseName: 'Showroom TryVibe Cầu Giấy',
    pickupAddressVi: '188 Xuân Thủy, Dịch Vọng Hậu, Cầu Giấy, Hà Nội',
    items: [
      {
        skuCode: 'TV-BLZ-BLK-M',
        productName: 'Áo Blazer Tweed Cổ Điển',
        colorName: 'Đen Tuyền',
        sizeCode: 'M',
        qty: 1,
        unitPriceVnd: 2_490_000,
      },
      {
        skuCode: 'TV-DRS-IVR-S',
        productName: 'Áo Sơ Mi Nam Oxford Chống Nhăn',
        colorName: 'Trắng Ngà',
        sizeCode: 'S',
        qty: 1,
        unitPriceVnd: 1_890_000,
      },
    ],
    grandTotalVnd: 4_380_000,
    depositRequiredVnd: 0,
    reservationExpiresAt: '2026-12-25T14:30:00.000Z',
    trackingUrl: 'https://tryvibe.vn/tra-cuu-don-hang?code=ORD-RSV-20261224-001',
    ...overrides,
  };
}

describe('Order Confirmation PNG Card (960x1280 CPU-only + ISO QR)', () => {
  it('renders a genuine 960x1280 PNG with valid PNG magic bytes, Quiet Luxury branding, 0 VNĐ deposit, and scannable ISO QR code', async () => {
    const input = createSampleReservationInput();
    const built = buildOrderConfirmationCardSvg(input);

    // Quiet Luxury palette & required Vietnamese labels in SVG
    expect(built.svg).toContain('#FBF7EF');
    expect(built.svg).toContain('#1C1410');
    expect(built.svg).toContain('#B08A4A');
    expect(built.svg).toContain('TRYVIBE FASHION STORE');
    expect(built.svg).toContain('THÔNG BÁO ĐẶT HÀNG THÀNH CÔNG');
    expect(built.svg).toContain('Showroom TryVibe Cầu Giấy');
    expect(built.svg).toContain('188 Xuân Thủy');
    expect(built.svg).toContain('ORD-RSV-20261224-001');
    expect(built.svg).toContain('Số tiền đặt trước: 0 VNĐ');
    expect(built.svg).toContain('4.380.000 VNĐ');
    expect(built.svg).toContain('Hạn giữ hàng tại Showroom:');
    expect(built.svg).toContain('Quét mã để TRA CỨU ĐƠN HÀNG');
    expect(built.depositDisplayText).toBe('Số tiền đặt trước: 0 VNĐ');
    expect(built.overflowItemCount).toBe(0);

    const rendered = await renderOrderConfirmationCardPng(input);

    // PNG magic bytes (89 50 4E 47 0D 0A 1A 0A) + pipeline detector
    expect(rendered.buffer.subarray(0, 8).equals(PNG_MAGIC_BYTES)).toBe(true);
    expect(detectMagicBytes(rendered.buffer)).toEqual({
      valid: true,
      kind: 'image',
      mimeType: 'image/png',
      format: 'png',
    });

    // Exact 960x1280 dimensions
    expect(rendered.mimeType).toBe('image/png');
    expect(rendered.width).toBe(ORDER_CONFIRMATION_CARD_WIDTH);
    expect(rendered.height).toBe(ORDER_CONFIRMATION_CARD_HEIGHT);
    expect(rendered.sizeBytes).toBe(rendered.buffer.length);
    expect(rendered.sizeBytes).toBeGreaterThan(10_000);
    expect(Buffer.from(rendered.pngBase64, 'base64').equals(rendered.buffer)).toBe(true);

    const meta = await sharp(rendered.buffer).metadata();
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(960);
    expect(meta.height).toBe(1280);

    // Valid ISO QR version & real pixel-level QR scan verification via jsQR
    expect(rendered.qrVersion).toBeGreaterThanOrEqual(3);
    expect(rendered.qrMatrixSize).toBe(21 + 4 * (rendered.qrVersion - 1));

    const { data: rawRgba, info } = await sharp(rendered.buffer)
      .extract({ left: 88, top: 936, width: 244, height: 240 })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const decoded = jsQR(new Uint8ClampedArray(rawRgba), info.width, info.height);
    expect(decoded).not.toBeNull();
    expect(decoded?.data).toBe('https://tryvibe.vn/tra-cuu-don-hang?code=ORD-RSV-20261224-001');
  });

  it('caps line items at 5 visible rows with overflow count and supports non-zero deposits & relative trackingUrl fallback', async () => {
    const sevenItems = Array.from({ length: 7 }, (_, i) => ({
      skuCode: `TV-SKU-00${i + 1}`,
      productName: `Thiết Kế Cao Cấp TryVibe Mẫu #${i + 1}`,
      colorName: 'Kem',
      sizeCode: 'M',
      qty: 1,
      unitPriceVnd: 1_000_000,
    }));

    const built = buildOrderConfirmationCardSvg({
      orderCode: 'ORD-STD-2026-999',
      orderType: 'STANDARD_ORDER',
      customerName: 'Trần Gia Huy',
      items: sevenItems,
      grandTotalVnd: 7_000_000,
      depositRequiredVnd: 500_000,
      trackingUrl: null,
    });

    expect(built.visibleItems).toHaveLength(ORDER_CONFIRMATION_CARD_MAX_VISIBLE_ITEMS);
    expect(built.overflowItemCount).toBe(2);
    expect(built.svg).toContain('+2 sản phẩm khác');
    expect(built.depositDisplayText).toBe('Số tiền đặt trước: 500.000 VNĐ');
    expect(built.svg).toContain('Số tiền đặt trước: 500.000 VNĐ');
    expect(built.qrTargetUrl).toBe('/tra-cuu-don-hang?code=ORD-STD-2026-999');

    const rendered = await renderOrderConfirmationCardPng({
      orderCode: 'ORD-STD-2026-999',
      orderType: 'STANDARD_ORDER',
      customerName: 'Trần Gia Huy',
      items: sevenItems,
      grandTotalVnd: 7_000_000,
      depositRequiredVnd: 500_000,
    });
    expect(rendered.width).toBe(960);
    expect(rendered.height).toBe(1280);
    expect(rendered.qrVersion).toBeGreaterThanOrEqual(2);
  });

  it('exposes POST /internal/media/order-confirmation-card with constant-time x-internal-service-secret / x-internal-secret guard', async () => {
    const config = createTestConfig();
    const controller = new InternalMediaController(config, {} as unknown as MediaService);
    const body = createSampleReservationInput();

    // Missing secret -> 403 FORBIDDEN
    await expect(controller.generateOrderConfirmationCardInternal(body, {})).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MediaApiException &&
        err.getStatus() === 403 &&
        err.errorCode === ErrorCode.FORBIDDEN,
    );

    // Wrong secret -> 403 FORBIDDEN
    await expect(
      controller.generateOrderConfirmationCardInternal(body, {
        'x-internal-service-secret': 'wrong-secret',
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MediaApiException && err.getStatus() === 403,
    );

    // Valid x-internal-service-secret -> 200 OK with PNG card DTO
    const resPrimary = await controller.generateOrderConfirmationCardInternal(body, {
      'x-internal-service-secret': config.internalServiceSecret,
      'x-correlation-id': 'corr-card-primary',
    });
    expect(resPrimary.data).not.toBeNull();
    expect(resPrimary.data!.mimeType).toBe('image/png');
    expect(resPrimary.data!.width).toBe(960);
    expect(resPrimary.data!.height).toBe(1280);
    expect(resPrimary.data!.sizeBytes).toBeGreaterThan(10_000);
    expect(resPrimary.data!.qrVersion).toBeGreaterThanOrEqual(3);
    expect(Buffer.from(resPrimary.data!.pngBase64, 'base64').subarray(0, 8).equals(PNG_MAGIC_BYTES)).toBe(
      true,
    );

    // Valid x-internal-secret compatibility header -> also succeeds
    const resCompat = await controller.generateOrderConfirmationCardInternal(body, {
      'x-internal-secret': config.internalServiceSecret,
    });
    expect(resCompat.data).not.toBeNull();
    expect(resCompat.data!.width).toBe(960);
    expect(resCompat.data!.height).toBe(1280);

    // Invalid body (empty items) -> 400 VALIDATION_ERROR
    await expect(
      controller.generateOrderConfirmationCardInternal(
        { orderCode: 'ORD-1', items: [] },
        { 'x-internal-service-secret': config.internalServiceSecret },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MediaApiException &&
        err.getStatus() === 400 &&
        err.errorCode === ErrorCode.VALIDATION_ERROR,
    );
  });
});
