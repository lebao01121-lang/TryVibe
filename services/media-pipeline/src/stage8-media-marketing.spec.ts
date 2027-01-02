import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ErrorCode, MediaAssetStatus, MediaAssetType } from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { MediaApiException } from './common/media-api.exception';
import {
  MAX_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  type MediaPipelineConfig,
} from './config/env';
import type { MediaDbService } from './db/media-db.service';
import type {
  AssetCampaignUsageResult,
  HeroAssetLockClient,
  OnAssetDeletedCallbackResult,
} from './media/hero-asset-lock.client';
import { assertTimingSafeInternalSecret } from './media/media.controller';
import { MediaService, type MediaActorContext } from './media/media.service';
import type { MediaEventPublisherService } from './messaging/media-event-publisher.service';
import { detectMagicBytes } from './pipeline/image-processor';
import { encodeIsoQrMatrix } from './pipeline/qr-encoder';
import type { MinioStorageService } from './storage/minio-storage.service';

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
    internalServiceSecret: 'test-internal-secret',
    database: {
      envVar: 'MEDIA_DATABASE_URL',
      url: 'postgresql://svc_media:test@127.0.0.1:5432/media_s8_test',
      configured: false,
      targetDatabase: 'media_s8_test',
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
      minioConfigured: true,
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

function createFakeMp4Buffer(size = 64): Buffer {
  const buf = Buffer.alloc(Math.max(24, size), 0);
  // ISO Base Media box size = 24
  buf.writeUInt32BE(24, 0);
  // 'ftyp' at offset 4..7
  buf.write('ftyp', 4, 'ascii');
  // brand 'isom'
  buf.write('isom', 8, 'ascii');
  return buf;
}

function createFakeWebmBuffer(size = 64): Buffer {
  const buf = Buffer.alloc(Math.max(16, size), 0);
  // EBML magic bytes: 1A 45 DF A3
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  return buf;
}

async function createRealPngBuffer(width = 400, height = 500): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 235, g: 224, b: 205 },
    },
  })
    .png()
    .toBuffer();
}

describe('Stage 8 Media-Pipeline — Video Magic Bytes (<=25MB), Reference Lock 409 vs SUPER_ADMIN Force, Payment Advice Upload & Promo Poster + ISO QR', () => {
  let db: AtelierDbClient;
  let dataDir: string;
  let mediaService: MediaService;
  const objectStore = new Map<string, { buffer: Buffer; contentType: string }>();

  let checkAssetUsageSpy: ReturnType<
    typeof vi.fn<(assetId: string, correlationId?: string) => Promise<AssetCampaignUsageResult>>
  >;
  let notifyAssetDeletedSpy: ReturnType<
    typeof vi.fn<
      (
        assetId: string,
        opts?: { deletedBy?: string | null; force?: boolean; correlationId?: string },
      ) => Promise<OnAssetDeletedCallbackResult>
    >
  >;

  const baseActor: MediaActorContext = {
    correlationId: 'corr-stage8-test',
    userId: crypto.randomUUID(),
    supplierId: null,
    roles: ['CATALOG_AI_OPERATOR'],
    isSuperAdmin: false,
    mfaVerified: false,
    mfaHeaderProvided: false,
    hasInternalSecret: true,
  };

  beforeAll(async () => {
    const uniqueDbName = `media_s8_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase = path.resolve(__dirname, '../../../.project-data/tmp');
    fs.mkdirSync(tempBase, { recursive: true });

    db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_media:test@127.0.0.1:5432/${uniqueDbName}`,
      dbName: uniqueDbName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    dataDir = db.dataDir ?? path.join(tempBase, uniqueDbName);

    const schemaSql = fs.readFileSync(path.resolve(__dirname, './db/schema.sql'), 'utf8');
    // Verify 100% idempotent migration
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    const dbWrapper = {
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        db.query<T>(sql, params),
      exec: (sql: string) => db.exec(sql),
      transaction: <T>(fn: (tx: unknown) => Promise<T>) => db.transaction(fn as never),
    } as unknown as MediaDbService;

    const storageMock = {
      putObject: vi.fn(async (bucket: string, key: string, body: Buffer, contentType: string) => {
        objectStore.set(`${bucket}::${key}`, { buffer: Buffer.from(body), contentType });
      }),
      getObjectBuffer: vi.fn(async (bucket: string, key: string) => {
        return objectStore.get(`${bucket}::${key}`)?.buffer ?? null;
      }),
      getObjectWithMeta: vi.fn(async (bucket: string, key: string) => {
        const entry = objectStore.get(`${bucket}::${key}`);
        if (!entry) return null;
        return {
          buffer: entry.buffer,
          contentType: entry.contentType,
          contentLength: entry.buffer.length,
        };
      }),
      deleteObject: vi.fn(async (bucket: string, key: string) => {
        objectStore.delete(`${bucket}::${key}`);
      }),
      presignPutObject: vi.fn(async (bucket: string, key: string) => {
        return `http://127.0.0.1:9000/${bucket}/${key}?presigned=1`;
      }),
    } as unknown as MinioStorageService;

    const eventPublisherMock = {
      publishMediaAssetProcessed: vi.fn(async () => undefined),
    } as unknown as MediaEventPublisherService;

    checkAssetUsageSpy = vi.fn(async (assetId: string) => ({
      assetId,
      inUse: false,
      activeOrScheduledCount: 0,
      campaignId: null,
      campaignName: null,
      endsAt: null,
      slotIds: [],
      slots: [],
    }));

    notifyAssetDeletedSpy = vi.fn(async (assetId: string) => ({
      assetId,
      affectedSlotIds: [],
      pausedSlotIds: [],
      fallbackPosterSlotIds: [],
      callbackSucceeded: true,
    }));

    const lockClientMock = {
      checkAssetUsage: checkAssetUsageSpy,
      notifyAssetDeleted: notifyAssetDeletedSpy,
    } as unknown as HeroAssetLockClient;

    mediaService = new MediaService(
      createTestConfig(),
      dbWrapper,
      storageMock,
      eventPublisherMock,
      lockClientMock,
    );
  }, 90_000);

  afterAll(async () => {
    await db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('validates MP4 (ftyp at offset 4) and WebM (EBML 1A 45 DF A3) Magic Bytes, rejects spoofed videos, and enforces <= 25MB limit', async () => {
    // 1. Valid MP4 upload -> READY
    const mp4 = createFakeMp4Buffer(128);
    expect(detectMagicBytes(mp4)).toEqual({
      valid: true,
      kind: 'video',
      mimeType: 'video/mp4',
      format: 'mp4',
    });
    const uploadedMp4 = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.HERO_VIDEO,
        fileName: 'halloween-stage-desktop.mp4',
        mimeType: 'video/mp4',
        buffer: mp4,
      },
      baseActor,
    );
    expect(uploadedMp4.status).toBe(MediaAssetStatus.READY);
    expect(uploadedMp4.mimeType).toBe('video/mp4');
    expect(uploadedMp4.publicUrl).toContain('/v1/media/public/');

    // 2. Valid WebM upload -> READY
    const webm = createFakeWebmBuffer(128);
    expect(detectMagicBytes(webm)).toEqual({
      valid: true,
      kind: 'video',
      mimeType: 'video/webm',
      format: 'webm',
    });
    const uploadedWebm = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.HERO_VIDEO,
        fileName: 'halloween-stage-mobile.webm',
        mimeType: 'video/webm',
        buffer: webm,
      },
      baseActor,
    );
    expect(uploadedWebm.status).toBe(MediaAssetStatus.READY);
    expect(uploadedWebm.mimeType).toBe('video/webm');

    // 3. Spoofed .mp4 (plain text / HTML payload disguised as video/mp4) -> 400 INVALID_MAGIC_BYTES + purged
    const spoofed = Buffer.from('<html>not-a-real-mp4-video</html>', 'utf8');
    await expect(
      mediaService.uploadAndFinalize(
        {
          assetType: MediaAssetType.HERO_VIDEO,
          fileName: 'evil.mp4',
          mimeType: 'video/mp4',
          buffer: spoofed,
        },
        baseActor,
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof MediaApiException && err.errorCode === ErrorCode.INVALID_MAGIC_BYTES;
    });

    // 4. Oversized video > 25MB -> 400 VALIDATION_ERROR
    const oversizedVideo = createFakeMp4Buffer(MAX_VIDEO_UPLOAD_BYTES + 1);
    await expect(
      mediaService.uploadAndFinalize(
        {
          assetType: MediaAssetType.HERO_VIDEO,
          fileName: 'too-large.mp4',
          mimeType: 'video/mp4',
          buffer: oversizedVideo,
        },
        baseActor,
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof MediaApiException && err.errorCode === ErrorCode.VALIDATION_ERROR;
    });

    // 5. Direct upload of payment_advice (UNC -> private atelier-documents), HERO_POSTER, and EDITORIAL_PHOTO images
    const realPng = await createRealPngBuffer(600, 400);
    const uncAsset = await mediaService.uploadAndFinalize(
      {
        assetType: 'payment_advice',
        fileName: 'unc-kol-thang10.png',
        mimeType: 'image/png',
        buffer: realPng,
      },
      baseActor,
    );
    expect(uncAsset.status).toBe(MediaAssetStatus.READY);
    expect(uncAsset.assetType).toBe(MediaAssetType.PAYMENT_ADVICE);
    expect(uncAsset.bucketName).toBe('atelier-documents');
    expect(uncAsset.publicUrl).toBeUndefined();
    await expect(
      mediaService.getPublicObject('atelier-documents', uncAsset.originalKey),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MediaApiException && err.getStatus() === 403,
    );

    const posterAsset = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.HERO_POSTER,
        fileName: 'halloween-poster.png',
        mimeType: 'image/png',
        buffer: realPng,
      },
      baseActor,
    );
    expect(posterAsset.status).toBe(MediaAssetStatus.READY);
    expect(posterAsset.assetType).toBe(MediaAssetType.HERO_POSTER);
  });

  it('Reference Lock blocks deleting active campaign asset with 409 ASSET_IN_ACTIVE_CAMPAIGN and allows SUPER_ADMIN force=true with callback & cache metadata', async () => {
    const video = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.HERO_VIDEO,
        fileName: 'campaign-takeover.mp4',
        mimeType: 'video/mp4',
        buffer: createFakeMp4Buffer(256),
      },
      baseActor,
    );

    const activeCampaignId = crypto.randomUUID();
    const slotId = crypto.randomUUID();
    const endsAt = '2026-10-31T23:59:59.000Z';

    checkAssetUsageSpy.mockResolvedValue({
      assetId: video.id,
      inUse: true,
      activeOrScheduledCount: 1,
      campaignId: activeCampaignId,
      campaignName: 'Đêm Hội Halloween Atelier 2026',
      endsAt,
      slotIds: [slotId],
      slots: [
        {
          slotId,
          campaignId: activeCampaignId,
          campaignName: 'Đêm Hội Halloween Atelier 2026',
          status: 'ACTIVE',
          endsAt,
          mediaRole: 'desktop_video',
        },
      ],
    });

    // 1. Standard delete without force -> 409 ASSET_IN_ACTIVE_CAMPAIGN
    let caught409: MediaApiException | null = null;
    try {
      await mediaService.deleteAsset(video.id, baseActor, { force: false });
    } catch (err: unknown) {
      caught409 = err as MediaApiException;
    }
    expect(caught409).toBeInstanceOf(MediaApiException);
    expect(caught409?.getStatus()).toBe(409);
    expect(caught409?.errorCode).toBe('ASSET_IN_ACTIVE_CAMPAIGN');
    expect(caught409?.details?.campaignName).toBe('Đêm Hội Halloween Atelier 2026');
    expect(caught409?.details?.endsAt).toBe(endsAt);
    expect(caught409?.details?.slotIds).toEqual([slotId]);

    // 2. Non-SUPER_ADMIN passing force=true -> STILL blocked 409!
    await expect(
      mediaService.deleteAsset(video.id, baseActor, { force: true }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof MediaApiException &&
        err.getStatus() === 409 &&
        err.errorCode === 'ASSET_IN_ACTIVE_CAMPAIGN'
      );
    });

    // 3. SUPER_ADMIN passing force=true but x-mfa-verified=false -> 403 MFA_REQUIRED
    const superAdminNoMfa: MediaActorContext = {
      ...baseActor,
      roles: ['SUPER_ADMIN'],
      isSuperAdmin: true,
      mfaHeaderProvided: true,
      mfaVerified: false,
    };
    await expect(
      mediaService.deleteAsset(video.id, superAdminNoMfa, { force: true }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof MediaApiException &&
        err.getStatus() === 403 &&
        err.errorCode === ErrorCode.MFA_REQUIRED
      );
    });

    // 3b. SUPER_ADMIN passing force=true with x-mfa-verified header OMITTED (mfaHeaderProvided=false) -> MUST STILL throw 403 MFA_REQUIRED
    const superAdminMissingMfaHeader: MediaActorContext = {
      ...baseActor,
      roles: ['SUPER_ADMIN'],
      isSuperAdmin: true,
      mfaHeaderProvided: false,
      mfaVerified: false,
    };
    await expect(
      mediaService.deleteAsset(video.id, superAdminMissingMfaHeader, { force: true }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof MediaApiException &&
        err.getStatus() === 403 &&
        err.errorCode === ErrorCode.MFA_REQUIRED
      );
    });

    // 4. SUPER_ADMIN with 2FA + force=true -> deletes MinIO + DB, triggers on-asset-deleted callback
    notifyAssetDeletedSpy.mockResolvedValueOnce({
      assetId: video.id,
      affectedSlotIds: [slotId],
      pausedSlotIds: [slotId],
      fallbackPosterSlotIds: [],
      callbackSucceeded: true,
    });

    const superAdminWithMfa: MediaActorContext = {
      ...baseActor,
      roles: ['SUPER_ADMIN'],
      isSuperAdmin: true,
      mfaHeaderProvided: true,
      mfaVerified: true,
    };

    const deleteRes = await mediaService.deleteAsset(video.id, superAdminWithMfa, { force: true });
    expect(deleteRes.deleted).toBe(true);
    expect(deleteRes.forced).toBe(true);
    expect(deleteRes.affectedSlotIds).toEqual([slotId]);
    expect(deleteRes.pausedSlotIds).toEqual([slotId]);
    expect(deleteRes.invalidateHomeStageCache).toBe(true);
    expect(deleteRes.cacheKeysToInvalidate).toContain('storefront:home-stage*');
    expect(deleteRes.auditAction).toBe('FORCE_DELETE_ACTIVE_ASSET');
    expect(notifyAssetDeletedSpy).toHaveBeenCalledWith(
      video.id,
      expect.objectContaining({ force: true }),
    );

    // Asset no longer exists in DB or MinIO
    expect(objectStore.has(`${video.bucketName}::${video.originalKey}`)).toBe(false);
    await expect(mediaService.getAssetById(video.id, superAdminWithMfa)).rejects.toThrow();

    // 5. Phase 3C: Deleting LOOKBOOK_PHOTO (raw in atelier-assets) & TRYON_FLAT_3_4 (raw in atelier-garments)
    // purges generated public WebP variants (960w, 1600w, 720w, flat_preview_768x1024) from atelier-public!
    checkAssetUsageSpy.mockResolvedValue({
      assetId: 'none',
      inUse: false,
      activeOrScheduledCount: 0,
      slotIds: [],
      campaignId: null,
      campaignName: null,
      endsAt: null,
      slots: [],
    });
    const pngBuf = await createRealPngBuffer(800, 1200);
    const lookbookAsset = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.LOOKBOOK_PHOTO,
        fileName: 'phase3c-lookbook.png',
        mimeType: 'image/png',
        buffer: pngBuf,
      },
      baseActor,
    );
    expect(objectStore.has(`atelier-public::variants/${lookbookAsset.id}/960w.webp`)).toBe(true);
    expect(objectStore.has(`atelier-public::variants/${lookbookAsset.id}/1600w.webp`)).toBe(true);
    await mediaService.deleteAsset(lookbookAsset.id, baseActor);
    expect(objectStore.has(`${lookbookAsset.bucketName}::${lookbookAsset.originalKey}`)).toBe(false);
    expect(objectStore.has(`atelier-public::variants/${lookbookAsset.id}/960w.webp`)).toBe(false);
    expect(objectStore.has(`atelier-public::variants/${lookbookAsset.id}/1600w.webp`)).toBe(false);

    const flatAsset = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.TRYON_FLAT_3_4,
        fileName: 'phase3c-flat.png',
        mimeType: 'image/png',
        buffer: pngBuf,
      },
      baseActor,
    );
    expect(objectStore.has(`atelier-garments::garments/${flatAsset.id}/flat_768x1024.webp`)).toBe(
      true,
    );
    expect(objectStore.has(`atelier-public::variants/${flatAsset.id}/720w.webp`)).toBe(true);
    expect(
      objectStore.has(`atelier-public::variants/${flatAsset.id}/flat_preview_768x1024.webp`),
    ).toBe(true);
    await mediaService.deleteAsset(flatAsset.id, baseActor);
    expect(objectStore.has(`${flatAsset.bucketName}::${flatAsset.originalKey}`)).toBe(false);
    expect(objectStore.has(`atelier-garments::garments/${flatAsset.id}/flat_768x1024.webp`)).toBe(
      false,
    );
    expect(objectStore.has(`atelier-public::variants/${flatAsset.id}/720w.webp`)).toBe(false);
    expect(
      objectStore.has(`atelier-public::variants/${flatAsset.id}/flat_preview_768x1024.webp`),
    ).toBe(false);
  });

  it('generates framed TryVibe Promo Poster PNG with real ISO/IEC 18004 QR code and stores in MinIO', async () => {
    const targetUrl =
      'https://tryvibe.vn/san-pham/ao-so-mi-lua-to-tam?utm_source=facebook&utm_campaign=thu-dong-2026';

    // 1. Verify ISO QR matrix invariants (finder patterns, timing patterns, dark module)
    const qr = encodeIsoQrMatrix(targetUrl);
    expect(qr.version).toBeGreaterThanOrEqual(4);
    expect(qr.size).toBe(21 + 4 * (qr.version - 1));
    // Top-left finder center (3,3) must be dark, inner ring (2,2..4) must be dark, white ring at (1,1) light
    expect(qr.modules[3 * qr.size + 3]).toBe(1);
    expect(qr.modules[0 * qr.size + 0]).toBe(1);
    expect(qr.modules[1 * qr.size + 1]).toBe(0);
    // Dark module at (8, 4*version + 9) per ISO/IEC 18004 Section 7.9
    expect(qr.modules[(4 * qr.version + 9) * qr.size + 8]).toBe(1);

    // 2. Upload a real product image to MinIO first so promo-poster reads it directly
    const prodImg = await createRealPngBuffer(800, 1000);
    const prodAsset = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.LOOKBOOK_PHOTO,
        fileName: 'silk-shirt.png',
        mimeType: 'image/png',
        buffer: prodImg,
      },
      baseActor,
    );

    // 3. Generate Promo Poster
    const poster = await mediaService.generatePromoPoster(
      {
        productName: 'Áo Polo Nam Dệt Kim Pique Bông Ai Cập',
        imageUrl: prodAsset.publicUrl,
        originalPriceVnd: 2_450_000,
        salePriceVnd: 1_715_000,
        campaignTitle: 'Đêm Hội Thu Đông 2026',
        badgeText: 'FLASH SALE -30%',
        targetUrl,
        voucherCode: 'TRYVIBE30',
      },
      baseActor,
    );

    expect(poster.assetId).toBeTruthy();
    expect(poster.url).toContain('/v1/media/public/');
    expect(poster.width).toBe(1080);
    expect(poster.height).toBe(1350);
    expect(poster.mimeType).toBe('image/png');
    expect(poster.qrTargetUrl).toBe(targetUrl);
    expect(poster.sizeBytes).toBeGreaterThan(5_000);

    // Verify stored PNG in MinIO is a genuine decodable 1080x1350 PNG
    const stored = objectStore.get(`${poster.bucketName}::${poster.objectKey}`);
    expect(stored).toBeDefined();
    expect(detectMagicBytes(stored!.buffer).format).toBe('png');
    const meta = await sharp(stored!.buffer).metadata();
    expect(meta.width).toBe(1080);
    expect(meta.height).toBe(1350);
  });

  it('blocks SSRF internal/metadata URLs in promo-poster fetch and enforces timing-safe x-internal-secret', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      for (const ssrfUrl of [
        'http://127.0.0.1:4000/internal/secret',
        'http://169.254.169.254/latest/meta-data/iam/security-credentials/',
        'http://localhost:9000/atelier-private-tryon/portrait.webp',
        'http://10.0.0.1/admin',
      ]) {
        const poster = await mediaService.generatePromoPoster(
          {
            productName: 'SSRF Guard Test',
            imageUrl: ssrfUrl,
            originalPriceVnd: 1_000_000,
            salePriceVnd: 800_000,
            campaignTitle: 'Test',
            targetUrl: 'https://tryvibe.vn/san-pham/test',
          },
          baseActor,
        );
        expect(poster.assetId).toBeTruthy();
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }

    expect(() => assertTimingSafeInternalSecret({}, 'expected-secret-123456')).toThrow(
      MediaApiException,
    );
    expect(() =>
      assertTimingSafeInternalSecret({ 'x-internal-secret': 'wrong-secret' }, 'expected-secret-123456'),
    ).toThrow(MediaApiException);
    expect(() =>
      assertTimingSafeInternalSecret(
        { 'x-internal-secret': 'expected-secret-123456' },
        'expected-secret-123456',
      ),
    ).not.toThrow();
  });
});
