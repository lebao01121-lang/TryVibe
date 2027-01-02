import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AccessoryAnchorZone, ErrorCode, type AccessoryOverlayLayerDto } from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { ApiExceptionFilter } from '../common/media-api.exception';
import {
  DEFAULT_ASSETS_BUCKET,
  loadMediaPipelineConfig,
  MAX_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  MEDIA_CONFIG_TOKEN,
  type MediaPipelineConfig,
} from '../config/env';
import { MediaDbService } from '../db/media-db.service';
import { MediaEventPublisherService } from '../messaging/media-event-publisher.service';
import { detectMagicBytes } from '../pipeline/image-processor';
import { MinioStorageService } from '../storage/minio-storage.service';
import { HeroAssetLockClient } from './hero-asset-lock.client';
import { InternalMediaController } from './internal-media.controller';
import { MediaController } from './media.controller';
import { MediaService } from './media.service';
import {
  ModelStylingAssetLockClient,
  type ModelStylingMediaLockCheckInput,
  type ModelStylingMediaLockResult,
} from './model-styling-asset-lock.client';

const TEST_INTERNAL_SECRET = 'test-model-styling-internal-secret-2026';

function createOfflineTestConfig(): MediaPipelineConfig {
  return {
    serviceName: '@atelier/media-pipeline',
    boundedContext: 'media-pipeline',
    port: 0,
    nodeEnv: 'test',
    publicBaseUrl: 'http://127.0.0.1:4003/v1/media/public',
    maxUploadBytes: MAX_UPLOAD_BYTES,
    maxVideoUploadBytes: MAX_VIDEO_UPLOAD_BYTES,
    corsAllowedOrigins: ['http://localhost:3000', 'http://localhost:3001'],
    internalServiceSecret: TEST_INTERNAL_SECRET,
    database: {
      envVar: 'MEDIA_DATABASE_URL',
      url: 'postgresql://svc_media:test@127.0.0.1:5432/media_model_styling_test',
      configured: false,
      targetDatabase: 'media_model_styling_test',
      host: '127.0.0.1',
      port: 5432,
    },
    infra: {
      minioEndpoint: '127.0.0.1',
      minioPort: 19999, // intentionally offline port to verify memory-safe fallback
      minioUseSsl: false,
      minioEndpointUrl: 'http://127.0.0.1:19999',
      minioPublicUrl: 'http://127.0.0.1:19999',
      minioAccessKey: 'test',
      minioSecretKey: 'test',
      minioConfigured: true,
      bucketAssets: DEFAULT_ASSETS_BUCKET,
      buckets: {
        public: 'atelier-public',
        assets: DEFAULT_ASSETS_BUCKET,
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

function createTestAppModule(
  config: MediaPipelineConfig,
  overrides: {
    dbStub?: unknown;
    modelStylingAssetLockStub?: unknown;
  } = {},
) {
  const dbStub = overrides.dbStub ?? {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    exec: vi.fn(async () => undefined),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(dbStub)),
  };

  const eventPublisherStub = {
    publishMediaAssetProcessed: vi.fn(async () => undefined),
    isConnected: vi.fn(() => false),
  };

  const heroAssetLockStub = {
    checkAssetUsage: vi.fn(async () => ({
      assetId: '',
      inUse: false,
      activeOrScheduledCount: 0,
      campaignId: null,
      campaignName: null,
      endsAt: null,
      slotIds: [],
      slots: [],
    })),
    notifyAssetDeleted: vi.fn(async () => ({
      assetId: '',
      affectedSlotIds: [],
      pausedSlotIds: [],
      fallbackPosterSlotIds: [],
      callbackSucceeded: true,
    })),
  };

  const modelStylingAssetLockStub = overrides.modelStylingAssetLockStub ?? {
    checkAssetLock: vi.fn(async (input: ModelStylingMediaLockCheckInput) => ({
      assetId: input.assetId,
      locked: false,
      references: [],
    })),
  };

  @Module({
    controllers: [MediaController, InternalMediaController],
    providers: [
      { provide: MEDIA_CONFIG_TOKEN, useValue: config },
      { provide: APP_FILTER, useClass: ApiExceptionFilter },
      { provide: MediaDbService, useValue: dbStub },
      { provide: MediaEventPublisherService, useValue: eventPublisherStub },
      { provide: HeroAssetLockClient, useValue: heroAssetLockStub },
      { provide: ModelStylingAssetLockClient, useValue: modelStylingAssetLockStub },
      MinioStorageService,
      MediaService,
    ],
  })
  class ModelStylingMediaTestModule {}

  return ModelStylingMediaTestModule;
}

async function createSolidRgbPng(
  width: number,
  height: number,
  rgb: { r: number; g: number; b: number },
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: rgb,
    },
  })
    .png()
    .toBuffer();
}

async function createSolidJpeg(
  width: number,
  height: number,
  rgb: { r: number; g: number; b: number },
): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: rgb,
    },
  })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/**
 * Generates a real RGBA PNG with transparent outer canvas and a solid opaque colored rectangle.
 */
async function createTransparentRectPng(opts: {
  width: number;
  height: number;
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  color: { r: number; g: number; b: number; alpha: number };
}): Promise<Buffer> {
  const rect = await sharp({
    create: {
      width: opts.rectWidth,
      height: opts.rectHeight,
      channels: 4,
      background: opts.color,
    },
  })
    .png()
    .toBuffer();

  return sharp({
    create: {
      width: opts.width,
      height: opts.height,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: rect, left: opts.rectLeft, top: opts.rectTop, blend: 'over' }])
    .png()
    .toBuffer();
}

async function samplePixelRgb(
  imageBuffer: Buffer,
  x: number,
  y: number,
): Promise<{ r: number; g: number; b: number; a: number }> {
  const { data, info } = await sharp(imageBuffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const idx = (y * info.width + x) * info.channels;
  return {
    r: data[idx] ?? 0,
    g: data[idx + 1] ?? 0,
    b: data[idx + 2] ?? 0,
    a: data[idx + 3] ?? 255,
  };
}

describe('Chặng 2.2b — Tier 3 Asset Storage (atelier-assets) & CPU sharp Accessory + Hand-Occlusion Compositor', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let storageService: MinioStorageService;

  const prevMemoryFallbackEnv = process.env.MEDIA_STORAGE_MEMORY_FALLBACK;

  beforeAll(async () => {
    process.env.MEDIA_STORAGE_MEMORY_FALLBACK = 'true';
    const config = createOfflineTestConfig();
    app = await NestFactory.create<NestExpressApplication>(createTestAppModule(config), {
      logger: ['error'],
      bodyParser: false,
    });
    app.useBodyParser('json', { limit: '20mb' });
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    storageService = app.get(MinioStorageService);
  }, 60_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (prevMemoryFallbackEnv === undefined) {
      delete process.env.MEDIA_STORAGE_MEMORY_FALLBACK;
    } else {
      process.env.MEDIA_STORAGE_MEMORY_FALLBACK = prevMemoryFallbackEnv;
    }
  });

  it('configures bucketAssets default to atelier-assets, initializes idempotently offline, and keeps atelier-private-tryon strictly 403', async () => {
    const prevAssetsEnv = process.env.MINIO_BUCKET_ASSETS;
    const prevPrivateEnv = process.env.MINIO_BUCKET_PRIVATE_TRYON;
    try {
      delete process.env.MINIO_BUCKET_ASSETS;
      delete process.env.MINIO_BUCKET_PRIVATE_TRYON;
      const loaded = loadMediaPipelineConfig();
      expect(loaded.infra.bucketAssets).toBe('atelier-assets');
      expect(loaded.infra.buckets.assets).toBe('atelier-assets');
      expect(loaded.infra.buckets.privateTryOn).toBe('atelier-private-tryon');

      // Security invariant: refuse configuring MINIO_BUCKET_ASSETS to atelier-private-tryon
      process.env.MINIO_BUCKET_ASSETS = 'atelier-private-tryon';
      expect(() => loadMediaPipelineConfig()).toThrow(/Security violation/i);
    } finally {
      if (prevAssetsEnv === undefined) delete process.env.MINIO_BUCKET_ASSETS;
      else process.env.MINIO_BUCKET_ASSETS = prevAssetsEnv;
      if (prevPrivateEnv === undefined) delete process.env.MINIO_BUCKET_PRIVATE_TRYON;
      else process.env.MINIO_BUCKET_PRIVATE_TRYON = prevPrivateEnv;
    }

    expect(storageService.isUsingMemoryFallback()).toBe(true);
    expect(await storageService.ensureBuckets()).toBe(true);
    expect(storageService.listKnownBuckets()).toContain('atelier-assets');

    // Unsigned public proxy to atelier-private-tryon MUST always return 403 Forbidden
    const privateRes = await fetch(
      `${baseUrl}/v1/media/public/atelier-private-tryon/user-selfie.webp`,
    );
    expect(privateRes.status).toBe(403);

    // Missing x-internal-secret MUST return 403 Forbidden on internal endpoints
    const unauthRes = await fetch(`${baseUrl}/internal/media/model-combos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(unauthRes.status).toBe(403);
  });

  it('POST /internal/media/model-combos stores normalized WebP/PNG in atelier-assets with deterministic key, rejects bad Magic Bytes (400) and path traversal (400)', async () => {
    const comboHash = crypto
      .createHash('sha256')
      .update('ATELIER_MALE_01|top-1|bottom-1')
      .digest('hex');

    // 1. Upload 1600x2000 PNG -> downscaled cleanly to width=1280 WebP in atelier-assets
    const largeComboPng = await createSolidRgbPng(1600, 2000, { r: 240, g: 232, b: 220 });
    const res = await fetch(`${baseUrl}/internal/media/model-combos`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        studioModelCode: 'ATELIER_MALE_01',
        comboHash,
        imageBase64: largeComboPng.toString('base64'),
        format: 'webp',
      }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      data: {
        bucket: string;
        objectKey: string;
        url: string;
        width: number;
        height: number;
        byteSize: number;
        contentType: string;
      };
    };

    expect(body.data.bucket).toBe('atelier-assets');
    expect(body.data.objectKey).toBe(`model-combos/ATELIER_MALE_01/${comboHash}.webp`);
    expect(body.data.contentType).toBe('image/webp');
    expect(body.data.width).toBe(1280);
    expect(body.data.height).toBe(1600);
    expect(body.data.byteSize).toBeGreaterThan(0);
    expect(body.data.url).toContain(
      `/v1/media/public/atelier-assets/model-combos/ATELIER_MALE_01/${comboHash}.webp`,
    );

    // Stored object exists strictly in atelier-assets (and NOT atelier-private-tryon)
    const storedInAssets = await storageService.getObjectBuffer(
      'atelier-assets',
      body.data.objectKey,
    );
    expect(storedInAssets).not.toBeNull();
    expect(detectMagicBytes(storedInAssets!).format).toBe('webp');
    const storedInPrivate = await storageService.getObjectBuffer(
      'atelier-private-tryon',
      body.data.objectKey,
    );
    expect(storedInPrivate).toBeNull();

    // 2. Smaller image (768x1024) must NOT be enlarged and supports lossless PNG
    const smallComboPng = await createSolidRgbPng(768, 1024, { r: 245, g: 240, b: 230 });
    const pngRes = await fetch(`${baseUrl}/internal/media/model-combos`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        studioModelCode: 'ATELIER_MALE_01',
        comboHash,
        imageBase64: `data:image/png;base64,${smallComboPng.toString('base64')}`,
        format: 'png',
      }),
    });
    expect(pngRes.status).toBe(201);
    const pngBody = (await pngRes.json()) as {
      data: { bucket: string; objectKey: string; width: number; height: number; contentType: string };
    };
    expect(pngBody.data.bucket).toBe('atelier-assets');
    expect(pngBody.data.objectKey).toBe(`model-combos/ATELIER_MALE_01/${comboHash}.png`);
    expect(pngBody.data.width).toBe(768);
    expect(pngBody.data.height).toBe(1024);
    expect(pngBody.data.contentType).toBe('image/png');

    // 3. Reject invalid Magic Bytes (400 VALIDATION_ERROR)
    const badMagicRes = await fetch(`${baseUrl}/internal/media/model-combos`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        studioModelCode: 'ATELIER_MALE_01',
        comboHash,
        imageBase64: Buffer.from('<html>spoofed-image</html>', 'utf8').toString('base64'),
      }),
    });
    expect(badMagicRes.status).toBe(400);
    const badMagicJson = (await badMagicRes.json()) as { error: { code: string } };
    expect(badMagicJson.error.code).toBe(ErrorCode.VALIDATION_ERROR);

    // 4. Reject path traversal in studioModelCode & invalid comboHash (400 VALIDATION_ERROR)
    for (const invalidPayload of [
      {
        studioModelCode: '../atelier-private-tryon',
        comboHash,
        imageBase64: smallComboPng.toString('base64'),
      },
      {
        studioModelCode: 'ATELIER/MALE_01',
        comboHash,
        imageBase64: smallComboPng.toString('base64'),
      },
      {
        studioModelCode: 'ATELIER_MALE_01',
        comboHash: '../etc/passwd',
        imageBase64: smallComboPng.toString('base64'),
      },
      {
        studioModelCode: 'ATELIER_MALE_01',
        comboHash: comboHash.toUpperCase(),
        imageBase64: smallComboPng.toString('base64'),
      },
    ]) {
      const badRes = await fetch(`${baseUrl}/internal/media/model-combos`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': TEST_INTERNAL_SECRET,
        },
        body: JSON.stringify(invalidPayload),
      });
      expect(badRes.status).toBe(400);
      const badJson = (await badRes.json()) as { error: { code: string } };
      expect(badJson.error.code).toBe(ErrorCode.VALIDATION_ERROR);
    }
  });

  it('POST /internal/media/studio-alpha-assets accepts transparent RGBA PNG (hasAlpha: true) and rejects opaque JPEG / RGB-only PNG (400)', async () => {
    // 1. Valid RGBA PNG cutout -> 201 PASS
    const cutoutRgba = await createTransparentRectPng({
      width: 240,
      height: 240,
      rectLeft: 40,
      rectTop: 40,
      rectWidth: 160,
      rectHeight: 160,
      color: { r: 30, g: 80, b: 200, alpha: 1 },
    });

    const okRes = await fetch(`${baseUrl}/internal/media/studio-alpha-assets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetKind: 'accessory_cutout',
        assetCode: 'TOTE_BAG_NAVY_01',
        imageBase64: cutoutRgba.toString('base64'),
      }),
    });
    expect(okRes.status).toBe(201);
    const okJson = (await okRes.json()) as {
      data: {
        bucket: string;
        objectKey: string;
        url: string;
        hasAlpha: boolean;
        width: number;
        height: number;
        byteSize: number;
      };
    };
    expect(okJson.data.bucket).toBe('atelier-assets');
    expect(okJson.data.objectKey).toBe('studio-alpha/accessory_cutout/TOTE_BAG_NAVY_01.png');
    expect(okJson.data.hasAlpha).toBe(true);
    expect(okJson.data.width).toBe(240);
    expect(okJson.data.height).toBe(240);
    expect(okJson.data.byteSize).toBeGreaterThan(0);

    // Stored file is a genuine RGBA PNG
    const storedPng = await storageService.getObjectBuffer('atelier-assets', okJson.data.objectKey);
    expect(storedPng).not.toBeNull();
    const storedMeta = await sharp(storedPng!).metadata();
    expect(storedMeta.format).toBe('png');
    expect(storedMeta.hasAlpha).toBe(true);

    // 2. Opaque JPEG (no alpha channel) -> 400 VALIDATION_ERROR
    const opaqueJpeg = await createSolidJpeg(240, 240, { r: 220, g: 200, b: 180 });
    const jpegRes = await fetch(`${baseUrl}/internal/media/studio-alpha-assets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetKind: 'accessory_cutout',
        assetCode: 'OPAQUE_JPEG_BAG',
        imageBase64: opaqueJpeg.toString('base64'),
      }),
    });
    expect(jpegRes.status).toBe(400);
    const jpegJson = (await jpegRes.json()) as { error: { code: string; message: string } };
    expect(jpegJson.error.code).toBe(ErrorCode.VALIDATION_ERROR);
    expect(jpegJson.error.message.toLowerCase()).toContain('alpha');

    // 3. Opaque 3-channel RGB PNG (hasAlpha: false) -> 400 VALIDATION_ERROR
    const opaquePng = await createSolidRgbPng(200, 200, { r: 180, g: 140, b: 100 });
    const rgbPngRes = await fetch(`${baseUrl}/internal/media/studio-alpha-assets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetKind: 'foreground_hand_mask',
        assetCode: 'OPAQUE_HAND_MASK',
        imageBase64: opaquePng.toString('base64'),
      }),
    });
    expect(rgbPngRes.status).toBe(400);
    const rgbPngJson = (await rgbPngRes.json()) as { error: { code: string } };
    expect(rgbPngJson.error.code).toBe(ErrorCode.VALIDATION_ERROR);

    // 4. Path traversal assetCode -> 400 VALIDATION_ERROR
    const traversalRes = await fetch(`${baseUrl}/internal/media/studio-alpha-assets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetKind: 'foreground_hand_mask',
        assetCode: '../escape_mask',
        imageBase64: cutoutRgba.toString('base64'),
      }),
    });
    expect(traversalRes.status).toBe(400);
  });

  it('POST /internal/media/composite-model-accessory composites HAND_GRIP accessory + soft shadow + foregroundHandMask occlusion with exact pixel verification', async () => {
    const BASE_W = 400;
    const BASE_H = 600;
    const BASE_BG = { r: 245, g: 240, b: 230 };
    const BAG_COLOR = { r: 20, g: 70, b: 220, alpha: 1 };
    const HAND_MASK_COLOR = { r: 225, g: 45, b: 35, alpha: 1 };

    // 1. Base model combo image (400x600 solid warm studio ivory)
    const baseComboPng = await createSolidRgbPng(BASE_W, BASE_H, BASE_BG);

    // 2. Accessory cutout (200x200 transparent canvas with solid BLUE square in the center)
    const accessoryPng = await createTransparentRectPng({
      width: 200,
      height: 200,
      rectLeft: 20,
      rectTop: 20,
      rectWidth: 160,
      rectHeight: 160,
      color: BAG_COLOR,
    });

    // 3. Foreground hand occlusion mask (400x600 transparent canvas with solid RED hand grip patch at [180..220, 280..320])
    const handMaskPng = await createTransparentRectPng({
      width: BASE_W,
      height: BASE_H,
      rectLeft: 180,
      rectTop: 280,
      rectWidth: 40,
      rectHeight: 40,
      color: HAND_MASK_COLOR,
    });

    // Pre-upload assets via Endpoints 1 & 2 to verify end-to-end URL loading directly from atelier-assets
    const comboHash = crypto
      .createHash('sha256')
      .update('ATELIER_MALE_01|composite-test-combo')
      .digest('hex');

    const comboUploadRes = await fetch(`${baseUrl}/internal/media/model-combos`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        studioModelCode: 'ATELIER_MALE_01',
        comboHash,
        imageBase64: baseComboPng.toString('base64'),
        format: 'png',
      }),
    });
    expect(comboUploadRes.status).toBe(201);
    const comboUploadJson = (await comboUploadRes.json()) as { data: { url: string } };

    const handMaskUploadRes = await fetch(`${baseUrl}/internal/media/studio-alpha-assets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetKind: 'foreground_hand_mask',
        assetCode: 'ATELIER_MALE_01_HAND',
        imageBase64: handMaskPng.toString('base64'),
      }),
    });
    expect(handMaskUploadRes.status).toBe(201);
    const handMaskUploadJson = (await handMaskUploadRes.json()) as { data: { url: string } };

    const overlayWithHandOcclusion: AccessoryOverlayLayerDto = {
      productId: 'prod-atelier-bag-01',
      accessoryCutoutUrl: null,
      anchorZone: AccessoryAnchorZone.HAND_GRIP,
      anchorXPct: 50, // center X = 200
      anchorYPct: 50, // center Y = 300
      renderedWidthPct: 40, // target box = 160x160
      renderedHeightPct: 30, // fit: 'inside' -> 160x160 (since 40%*400=160, 30%*600=180)
      rotationDeg: 0,
      dropShadowCss: 'drop-shadow(0 10px 14px rgba(28,20,16,0.22))',
      foregroundHandMaskUrl: handMaskUploadJson.data.url,
      handOcclusionEnabled: true,
      physicalWidthCm: 28,
    };

    // 4. Composite WITH handOcclusionEnabled = true + saveToBucket = true
    const compRes = await fetch(`${baseUrl}/internal/media/composite-model-accessory`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        baseComboImageUrl: comboUploadJson.data.url,
        accessoryCutoutBase64: accessoryPng.toString('base64'),
        overlay: overlayWithHandOcclusion,
        format: 'png',
        saveToBucket: true,
        outputCode: 'comp_hand_grip_01',
      }),
    });

    expect(compRes.status).toBe(200);
    const compJson = (await compRes.json()) as {
      data: {
        contentType: string;
        width: number;
        height: number;
        handOcclusionApplied: boolean;
        imageBase64: string;
        bucket?: string;
        objectKey?: string;
        url?: string;
      };
    };

    expect(compJson.data.contentType).toBe('image/png');
    expect(compJson.data.width).toBe(BASE_W);
    expect(compJson.data.height).toBe(BASE_H);
    expect(compJson.data.handOcclusionApplied).toBe(true);
    expect(compJson.data.bucket).toBe('atelier-assets');
    expect(compJson.data.objectKey).toBe('model-composites/comp_hand_grip_01.png');
    expect(compJson.data.url).toContain(
      '/v1/media/public/atelier-assets/model-composites/comp_hand_grip_01.png',
    );

    const outputBuf = Buffer.from(compJson.data.imageBase64, 'base64');
    expect(detectMagicBytes(outputBuf).format).toBe('png');
    const outMeta = await sharp(outputBuf).metadata();
    expect(outMeta.width).toBe(BASE_W);
    expect(outMeta.height).toBe(BASE_H);

    // Pixel verification:
    // (a) Background pixel far from bag (20, 20) -> matches warm ivory BASE_BG
    const bgPixel = await samplePixelRgb(outputBuf, 20, 20);
    expect(bgPixel.r).toBe(BASE_BG.r);
    expect(bgPixel.g).toBe(BASE_BG.g);
    expect(bgPixel.b).toBe(BASE_BG.b);

    // (b) Bag pixel outside hand mask (155, 255) -> matches BLUE BAG_COLOR
    const bagPixel = await samplePixelRgb(outputBuf, 155, 255);
    expect(bagPixel.r).toBe(BAG_COLOR.r);
    expect(bagPixel.g).toBe(BAG_COLOR.g);
    expect(bagPixel.b).toBe(BAG_COLOR.b);

    // (c) Hand occlusion overlap pixel (200, 300) -> MUST match foreground HAND_MASK_COLOR on top of the bag!
    const handPixel = await samplePixelRgb(outputBuf, 200, 300);
    expect(handPixel.r).toBe(HAND_MASK_COLOR.r);
    expect(handPixel.g).toBe(HAND_MASK_COLOR.g);
    expect(handPixel.b).toBe(HAND_MASK_COLOR.b);

    // (d) Soft drop shadow pixel just below-right of bag bottom edge (200, 368) -> darker than base ivory
    const shadowPixel = await samplePixelRgb(outputBuf, 200, 368);
    expect(shadowPixel.r).toBeLessThan(BASE_BG.r);
    expect(shadowPixel.g).toBeLessThan(BASE_BG.g);
    expect(shadowPixel.b).toBeLessThan(BASE_BG.b);

    // 5. Composite WITH handOcclusionEnabled = false -> center pixel shows BLUE bag, handOcclusionApplied = false
    const noOcclusionRes = await fetch(`${baseUrl}/internal/media/composite-model-accessory`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        baseComboImageBase64: baseComboPng.toString('base64'),
        accessoryCutoutBase64: accessoryPng.toString('base64'),
        foregroundHandMaskBase64: handMaskPng.toString('base64'),
        overlay: {
          ...overlayWithHandOcclusion,
          handOcclusionEnabled: false,
        },
        format: 'png',
      }),
    });
    expect(noOcclusionRes.status).toBe(200);
    const noOcclusionJson = (await noOcclusionRes.json()) as {
      data: { handOcclusionApplied: boolean; imageBase64: string };
    };
    expect(noOcclusionJson.data.handOcclusionApplied).toBe(false);
    const noOccCenterPixel = await samplePixelRgb(
      Buffer.from(noOcclusionJson.data.imageBase64, 'base64'),
      200,
      300,
    );
    expect(noOccCenterPixel.r).toBe(BAG_COLOR.r);
    expect(noOccCenterPixel.g).toBe(BAG_COLOR.g);
    expect(noOccCenterPixel.b).toBe(BAG_COLOR.b);

    // 6. Edge-clamping & rotation safety (anchor at extreme bottom-right corner with rotationDeg = 22)
    const edgeRes = await fetch(`${baseUrl}/internal/media/composite-model-accessory`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        baseComboImageBase64: baseComboPng.toString('base64'),
        accessoryCutoutBase64: accessoryPng.toString('base64'),
        overlay: {
          ...overlayWithHandOcclusion,
          anchorXPct: 98,
          anchorYPct: 98,
          rotationDeg: 22,
          handOcclusionEnabled: false,
        },
        format: 'webp',
      }),
    });
    expect(edgeRes.status).toBe(200);
    const edgeJson = (await edgeRes.json()) as {
      data: { width: number; height: number; contentType: string; imageBase64: string };
    };
    expect(edgeJson.data.contentType).toBe('image/webp');
    expect(edgeJson.data.width).toBe(BASE_W);
    expect(edgeJson.data.height).toBe(BASE_H);
    expect(detectMagicBytes(Buffer.from(edgeJson.data.imageBase64, 'base64')).format).toBe('webp');

    // 7. Zero-PII boundary: refuse reading from atelier-private-tryon (403 FORBIDDEN)
    const piiBlockedRes = await fetch(`${baseUrl}/internal/media/composite-model-accessory`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        baseComboImageUrl: 'http://127.0.0.1:4003/v1/media/public/atelier-private-tryon/face.webp',
        accessoryCutoutBase64: accessoryPng.toString('base64'),
        overlay: {
          ...overlayWithHandOcclusion,
          handOcclusionEnabled: false,
        },
      }),
    });
    expect(piiBlockedRes.status).toBe(403);
  });
});

describe('Chặng 3.4a — Drag-Drop Studio Uploads (atelier-assets) & Reference Lock 409 Conflict (studio_models / lookbook_presets)', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let storageService: MinioStorageService;
  let db: AtelierDbClient;
  let dataDir: string;
  let checkAssetLockSpy: ReturnType<
    typeof vi.fn<(input: ModelStylingMediaLockCheckInput) => Promise<ModelStylingMediaLockResult>>
  >;

  const prevMemoryFallbackEnv = process.env.MEDIA_STORAGE_MEMORY_FALLBACK;

  beforeAll(async () => {
    process.env.MEDIA_STORAGE_MEMORY_FALLBACK = 'true';

    const uniqueDbName = `media_studio_34a_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase = path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(tempBase, { recursive: true });

    db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_media:test@127.0.0.1:5432/${uniqueDbName}`,
      dbName: uniqueDbName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    dataDir = db.dataDir ?? path.join(tempBase, uniqueDbName);

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    await db.exec(schemaSql);

    const dbWrapper = {
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        db.query<T>(sql, params),
      exec: (sql: string) => db.exec(sql),
      transaction: <T>(fn: (tx: unknown) => Promise<T>) => db.transaction(fn as never),
    };

    checkAssetLockSpy = vi.fn(async (input: ModelStylingMediaLockCheckInput) => ({
      assetId: input.assetId,
      locked: false,
      references: [],
    }));

    const config = createOfflineTestConfig();
    app = await NestFactory.create<NestExpressApplication>(
      createTestAppModule(config, {
        dbStub: dbWrapper,
        modelStylingAssetLockStub: { checkAssetLock: checkAssetLockSpy },
      }),
      {
        logger: ['error'],
        bodyParser: false,
      },
    );
    app.useBodyParser('json', { limit: '20mb' });
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    storageService = app.get(MinioStorageService);
  }, 90_000);

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (db) {
      await db.close();
    }
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
    if (prevMemoryFallbackEnv === undefined) {
      delete process.env.MEDIA_STORAGE_MEMORY_FALLBACK;
    } else {
      process.env.MEDIA_STORAGE_MEMORY_FALLBACK = prevMemoryFallbackEnv;
    }
  });

  it('POST /internal/media/studio-uploads stores crisp WebP (<=1600px) in atelier-assets for fabric_closeup, records media_assets, and rejects invalid auth/Magic Bytes', async () => {
    // 1. Missing x-internal-secret -> 403 FORBIDDEN
    const unauthRes = await fetch(`${baseUrl}/internal/media/studio-uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetPurpose: 'fabric_closeup',
        imageBase64: Buffer.from('test').toString('base64'),
      }),
    });
    expect(unauthRes.status).toBe(403);

    // 2. High-res 2000x1500 JPEG fabric_closeup -> resized to 1600x1200 WebP in atelier-assets + DB row
    const largeFabricJpeg = await createSolidJpeg(2000, 1500, { r: 215, g: 198, b: 175 });
    const uploaderId = crypto.randomUUID();
    const res = await fetch(`${baseUrl}/internal/media/studio-uploads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetPurpose: 'fabric_closeup',
        fileName: 'Cotton Coolmax Pique 225gsm.jpg',
        imageBase64: `data:image/jpeg;base64,${largeFabricJpeg.toString('base64')}`,
        uploadedBy: uploaderId,
      }),
    });

    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      data: {
        assetId: string;
        bucket: string;
        objectKey: string;
        url: string;
        width: number;
        height: number;
        byteSize: number;
        contentType: string;
        hasAlpha: boolean;
      };
    };

    expect(body.data.assetId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(body.data.bucket).toBe('atelier-assets');
    expect(body.data.objectKey).toMatch(
      /^studio-assets\/fabric_closeup\/cotton-coolmax-pique-225gsm-[0-9a-f]{8}\.webp$/,
    );
    expect(body.data.contentType).toBe('image/webp');
    expect(body.data.width).toBe(1600);
    expect(body.data.height).toBe(1200);
    expect(body.data.byteSize).toBeGreaterThan(0);
    expect(body.data.hasAlpha).toBe(false);
    expect(body.data.url).toContain(`/v1/media/public/atelier-assets/${body.data.objectKey}`);

    // Verified stored in atelier-assets (real WebP) and NEVER in atelier-private-tryon
    const stored = await storageService.getObjectBuffer('atelier-assets', body.data.objectKey);
    expect(stored).not.toBeNull();
    expect(detectMagicBytes(stored!).format).toBe('webp');
    expect(
      await storageService.getObjectBuffer('atelier-private-tryon', body.data.objectKey),
    ).toBeNull();

    // Unauthenticated GET /v1/media/:assetId MUST return 403 (SEC-COM-07)
    const unauthGetRes = await fetch(`${baseUrl}/v1/media/${body.data.assetId}`);
    expect(unauthGetRes.status).toBe(403);

    // Visible in MediaStudioTab / GET /v1/media/:assetId with x-internal-secret
    const getAssetRes = await fetch(`${baseUrl}/v1/media/${body.data.assetId}`, {
      headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
    });
    expect(getAssetRes.status).toBe(200);
    const assetJson = (await getAssetRes.json()) as {
      data: { id: string; bucketName: string; originalKey: string; status: string; publicUrl: string };
    };
    expect(assetJson.data.id).toBe(body.data.assetId);
    expect(assetJson.data.bucketName).toBe('atelier-assets');
    expect(assetJson.data.originalKey).toBe(body.data.objectKey);
    expect(assetJson.data.status).toBe('READY');
    expect(assetJson.data.publicUrl).toBe(body.data.url);

    // 3. Invalid Magic Bytes -> 400 VALIDATION_ERROR
    const badMagicRes = await fetch(`${baseUrl}/internal/media/studio-uploads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetPurpose: 'studio_model_front',
        fileName: 'spoof.png',
        imageBase64: Buffer.from('<script>alert(1)</script>', 'utf8').toString('base64'),
      }),
    });
    expect(badMagicRes.status).toBe(400);
    const badMagicJson = (await badMagicRes.json()) as { error: { code: string } };
    expect(badMagicJson.error.code).toBe(ErrorCode.VALIDATION_ERROR);
  });

  it('POST /internal/media/studio-uploads enforces hasAlpha === true (RGBA PNG) for accessory_cutout & foreground_hand_mask and rejects opaque images (400)', async () => {
    // 1. Valid RGBA PNG accessory_cutout -> 201 Created as PNG in atelier-assets
    const cutoutRgba = await createTransparentRectPng({
      width: 320,
      height: 320,
      rectLeft: 50,
      rectTop: 50,
      rectWidth: 220,
      rectHeight: 220,
      color: { r: 176, g: 138, b: 74, alpha: 1 },
    });

    const okRes = await fetch(`${baseUrl}/internal/media/studio-uploads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetPurpose: 'accessory_cutout',
        fileName: 'Túi Xách Da Nâu Atelier.png',
        imageBase64: cutoutRgba.toString('base64'),
      }),
    });

    expect(okRes.status).toBe(201);
    const okJson = (await okRes.json()) as {
      data: {
        assetId: string;
        bucket: string;
        objectKey: string;
        url: string;
        width: number;
        height: number;
        byteSize: number;
        contentType: string;
        hasAlpha: boolean;
      };
    };
    expect(okJson.data.bucket).toBe('atelier-assets');
    expect(okJson.data.objectKey).toMatch(
      /^studio-assets\/accessory_cutout\/tui-xach-da-nau-atelier-[0-9a-f]{8}\.png$/,
    );
    expect(okJson.data.contentType).toBe('image/png');
    expect(okJson.data.hasAlpha).toBe(true);
    expect(okJson.data.width).toBe(320);
    expect(okJson.data.height).toBe(320);

    const storedPng = await storageService.getObjectBuffer('atelier-assets', okJson.data.objectKey);
    expect(storedPng).not.toBeNull();
    const pngMeta = await sharp(storedPng!).metadata();
    expect(pngMeta.format).toBe('png');
    expect(pngMeta.hasAlpha).toBe(true);

    // 2. Opaque JPEG for accessory_cutout -> 400 VALIDATION_ERROR
    const opaqueJpeg = await createSolidJpeg(300, 300, { r: 210, g: 195, b: 170 });
    const opaqueJpegRes = await fetch(`${baseUrl}/internal/media/studio-uploads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetPurpose: 'accessory_cutout',
        fileName: 'opaque-bag.jpg',
        imageBase64: opaqueJpeg.toString('base64'),
      }),
    });
    expect(opaqueJpegRes.status).toBe(400);
    const opaqueJpegJson = (await opaqueJpegRes.json()) as {
      error: { code: string; message: string };
    };
    expect(opaqueJpegJson.error.code).toBe(ErrorCode.VALIDATION_ERROR);
    expect(opaqueJpegJson.error.message.toLowerCase()).toContain('alpha');

    // 3. Opaque RGB-only PNG for foreground_hand_mask -> 400 VALIDATION_ERROR
    const opaqueRgbPng = await createSolidRgbPng(300, 400, { r: 220, g: 180, b: 160 });
    const opaqueMaskRes = await fetch(`${baseUrl}/internal/media/studio-uploads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetPurpose: 'foreground_hand_mask',
        fileName: 'hand-mask-opaque.png',
        imageBase64: opaqueRgbPng.toString('base64'),
      }),
    });
    expect(opaqueMaskRes.status).toBe(400);
    const opaqueMaskJson = (await opaqueMaskRes.json()) as { error: { code: string } };
    expect(opaqueMaskJson.error.code).toBe(ErrorCode.VALIDATION_ERROR);
  });

  it('DELETE blocks with 409 Conflict (MEDIA_ASSET_IN_USE + references) when referenced by PUBLISHED lookbook_presets and deletes (200) once unreferenced', async () => {
    const presetPng = await createSolidRgbPng(800, 1200, { r: 238, g: 230, b: 216 });
    const uploadRes = await fetch(`${baseUrl}/internal/media/studio-uploads`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        assetPurpose: 'lookbook_preset_front',
        fileName: 'lookbook-thu-dong-01.png',
        imageBase64: presetPng.toString('base64'),
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as {
      data: { assetId: string; bucket: string; objectKey: string; url: string };
    };
    const { assetId, objectKey, url } = uploaded.data;

    // 1. Lock active: asset referenced by PUBLISHED lookbook_preset + studio_model -> hard 409 Conflict
    const activeReferences = [
      {
        entityType: 'LOOKBOOK_PRESET',
        entityId: 'preset-thu-dong-01',
        labelVi: 'BST Công Sở Nam The CEO Thu Đông',
        field: 'front_image_url',
      },
    ];
    checkAssetLockSpy.mockResolvedValueOnce({
      assetId,
      locked: true,
      references: activeReferences,
    });

    const blockedDeleteRes = await fetch(`${baseUrl}/internal/media/assets/${assetId}`, {
      method: 'DELETE',
      headers: {
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
    });
    expect(blockedDeleteRes.status).toBe(409);

    const blockedJson = (await blockedDeleteRes.json()) as {
      code?: string;
      references?: unknown[];
      error: {
        code: string;
        message: string;
        details?: { code?: string; references?: unknown[] };
      };
    };
    expect(blockedJson.error.code).toBe(ErrorCode.CONFLICT);
    expect(blockedJson.code).toBe('MEDIA_ASSET_IN_USE');
    expect(blockedJson.error.details?.code).toBe('MEDIA_ASSET_IN_USE');
    expect(blockedJson.error.details?.references).toEqual(activeReferences);
    expect(blockedJson.references).toEqual(activeReferences);
    expect(blockedJson.error.message).toContain('BST Công Sở Nam The CEO Thu Đông');

    expect(checkAssetLockSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        assetId,
        publicUrl: url,
        objectKey,
      }),
    );

    // Asset MUST remain intact in BOTH media_assets DB and atelier-assets MinIO!
    const stillInDbRes = await fetch(`${baseUrl}/v1/media/${assetId}`, {
      headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
    });
    expect(stillInDbRes.status).toBe(200);
    const stillInStorage = await storageService.getObjectBuffer('atelier-assets', objectKey);
    expect(stillInStorage).not.toBeNull();

    // 2. Reference detached (locked: false) -> DELETE succeeds 200 and cleans DB + MinIO
    checkAssetLockSpy.mockResolvedValueOnce({
      assetId,
      locked: false,
      references: [],
    });

    const okDeleteRes = await fetch(`${baseUrl}/internal/media/assets/${assetId}`, {
      method: 'DELETE',
      headers: {
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
    });
    expect(okDeleteRes.status).toBe(200);
    const okDeleteJson = (await okDeleteRes.json()) as {
      data: { deleted: boolean; assetId: string };
    };
    expect(okDeleteJson.data.deleted).toBe(true);
    expect(okDeleteJson.data.assetId).toBe(assetId);

    // Asset MUST be removed from BOTH media_assets DB and atelier-assets MinIO!
    const goneFromDbRes = await fetch(`${baseUrl}/v1/media/${assetId}`, {
      headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
    });
    expect(goneFromDbRes.status).toBe(404);
    const goneFromStorage = await storageService.getObjectBuffer('atelier-assets', objectKey);
    expect(goneFromStorage).toBeNull();
  });

  it('ModelStylingAssetLockClient sends POST /internal/model-styling/check-media-lock with x-internal-secret and fails safe when offline', async () => {
    // 1. Verify env.ts catalogLookbookServiceUrl config resolution
    const prevCatalogUrl = process.env.CATALOG_SERVICE_URL;
    const prevCatalogLookbookUrl = process.env.CATALOG_LOOKBOOK_SERVICE_URL;
    try {
      delete process.env.CATALOG_SERVICE_URL;
      delete process.env.CATALOG_LOOKBOOK_SERVICE_URL;
      expect(loadMediaPipelineConfig().infra.catalogLookbookServiceUrl).toBe(
        'http://127.0.0.1:4002',
      );

      process.env.CATALOG_SERVICE_URL = 'http://127.0.0.1:4102/';
      expect(loadMediaPipelineConfig().infra.catalogLookbookServiceUrl).toBe(
        'http://127.0.0.1:4102',
      );
    } finally {
      if (prevCatalogUrl === undefined) delete process.env.CATALOG_SERVICE_URL;
      else process.env.CATALOG_SERVICE_URL = prevCatalogUrl;
      if (prevCatalogLookbookUrl === undefined) delete process.env.CATALOG_LOOKBOOK_SERVICE_URL;
      else process.env.CATALOG_LOOKBOOK_SERVICE_URL = prevCatalogLookbookUrl;
    }

    // 2. Real HTTP call against ephemeral mock catalog-lookbook server
    let receivedSecret: string | undefined;
    let receivedBody: Record<string, unknown> | null = null;
    const mockServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/internal/model-styling/check-media-lock') {
        receivedSecret = req.headers['x-internal-secret'] as string | undefined;
        let raw = '';
        req.on('data', (chunk) => {
          raw += chunk.toString();
        });
        req.on('end', () => {
          receivedBody = JSON.parse(raw) as Record<string, unknown>;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              success: true,
              data: {
                locked: true,
                references: [
                  {
                    entityType: 'STUDIO_MODEL',
                    entityId: 'model-male-01',
                    labelVi: 'Người mẫu Nam YaMe 01',
                    field: 'base_front_image_url',
                  },
                ],
              },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const mockAddr = mockServer.address() as AddressInfo;

    try {
      const onlineClient = new ModelStylingAssetLockClient({
        ...createOfflineTestConfig(),
        infra: {
          ...createOfflineTestConfig().infra,
          catalogLookbookServiceUrl: `http://127.0.0.1:${mockAddr.port}`,
        },
      });

      const lockResult = await onlineClient.checkAssetLock({
        assetId: 'asset-lock-wire-test',
        publicUrl: 'http://127.0.0.1:4003/v1/media/public/atelier-assets/studio-assets/model.webp',
        objectKey: 'studio-assets/studio_model_front/model.webp',
        correlationId: 'corr-lock-wire-01',
      });

      expect(receivedSecret).toBe(TEST_INTERNAL_SECRET);
      expect(receivedBody).toEqual({
        assetId: 'asset-lock-wire-test',
        publicUrl: 'http://127.0.0.1:4003/v1/media/public/atelier-assets/studio-assets/model.webp',
        objectKey: 'studio-assets/studio_model_front/model.webp',
      });
      expect(lockResult.locked).toBe(true);
      expect(lockResult.references).toEqual([
        {
          entityType: 'STUDIO_MODEL',
          entityId: 'model-male-01',
          labelVi: 'Người mẫu Nam YaMe 01',
          field: 'base_front_image_url',
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }

    // 3. Fail-safe when catalog-lookbook is offline
    const offlineClient = new ModelStylingAssetLockClient({
      ...createOfflineTestConfig(),
      infra: {
        ...createOfflineTestConfig().infra,
        catalogLookbookServiceUrl: 'http://127.0.0.1:19998',
      },
    });
    const offlineResult = await offlineClient.checkAssetLock({
      assetId: 'asset-offline-test',
      objectKey: 'studio-assets/fabric_closeup/test.webp',
    });
    expect(offlineResult).toEqual({
      assetId: 'asset-offline-test',
      locked: false,
      references: [],
    });
  });
});
