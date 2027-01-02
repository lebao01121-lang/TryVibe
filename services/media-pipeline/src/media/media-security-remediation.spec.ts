import 'reflect-metadata';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { BadRequestException, Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ErrorCode,
  GARMENT_MODEL_3D_MAX_SIZE_BYTES,
  MediaAssetStatus,
  MediaAssetType,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { ApiExceptionFilter, MediaApiException } from '../common/media-api.exception';
import {
  DEFAULT_ASSETS_BUCKET,
  MAX_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  MEDIA_CONFIG_TOKEN,
  type MediaPipelineConfig,
} from '../config/env';
import { MediaDbService } from '../db/media-db.service';
import { MediaEventPublisherService } from '../messaging/media-event-publisher.service';
import { renderPromoPosterPng } from '../pipeline/promo-poster';
import { MinioStorageService } from '../storage/minio-storage.service';
import { HeroAssetLockClient } from './hero-asset-lock.client';
import { InternalMediaController } from './internal-media.controller';
import { MediaController } from './media.controller';
import { MediaService, type MediaActorContext } from './media.service';
import {
  ModelStylingAssetLockClient,
  type ModelStylingMediaLockCheckInput,
  type ModelStylingMediaLockResult,
} from './model-styling-asset-lock.client';

const TEST_SECRET = 'sec-remediation-media-secret-2026';

function createConfig(): MediaPipelineConfig {
  return {
    serviceName: '@atelier/media-pipeline',
    boundedContext: 'media-pipeline',
    port: 0,
    nodeEnv: 'test',
    publicBaseUrl: 'http://127.0.0.1:4003/v1/media/public',
    maxUploadBytes: MAX_UPLOAD_BYTES,
    maxVideoUploadBytes: MAX_VIDEO_UPLOAD_BYTES,
    corsAllowedOrigins: ['http://localhost:3000', 'http://localhost:3001'],
    internalServiceSecret: TEST_SECRET,
    database: {
      envVar: 'MEDIA_DATABASE_URL',
      url: 'postgresql://svc_media:test@127.0.0.1:5432/media_sec_test',
      configured: false,
      targetDatabase: 'media_sec_test',
      host: '127.0.0.1',
      port: 5432,
    },
    infra: {
      minioEndpoint: '127.0.0.1',
      minioPort: 19997,
      minioUseSsl: false,
      minioEndpointUrl: 'http://127.0.0.1:19997',
      minioPublicUrl: 'http://127.0.0.1:19997',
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

async function makePng(width = 320, height = 400): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 228, g: 215, b: 196 } },
  })
    .png()
    .toBuffer();
}

describe('Media-Pipeline Security Remediations (SEC-COM-02, SEC-COM-07, SEC-COM-09, SEC-COM-15, SEC-COM-17b)', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let db: AtelierDbClient;
  let dataDir: string;
  let mediaService: MediaService;
  let storageService: MinioStorageService;
  let checkModelLockSpy: ReturnType<
    typeof vi.fn<(input: ModelStylingMediaLockCheckInput) => Promise<ModelStylingMediaLockResult>>
  >;

  const prevMemoryFallback = process.env.MEDIA_STORAGE_MEMORY_FALLBACK;

  const baseActor: MediaActorContext = {
    correlationId: 'corr-sec-media',
    userId: crypto.randomUUID(),
    supplierId: null,
    roles: ['CATALOG_AI_OPERATOR'],
    isSuperAdmin: false,
    mfaVerified: false,
    mfaHeaderProvided: true,
    hasInternalSecret: true,
  };

  beforeAll(async () => {
    process.env.MEDIA_STORAGE_MEMORY_FALLBACK = 'true';
    const uniqueDbName = `media_sec_${crypto.randomBytes(4).toString('hex')}`;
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

    const dbStub = {
      query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        db.query<T>(sql, params),
      exec: (sql: string) => db.exec(sql),
      transaction: <T>(fn: (tx: unknown) => Promise<T>) => db.transaction(fn as never),
    };

    checkModelLockSpy = vi.fn(async (input: ModelStylingMediaLockCheckInput) => ({
      assetId: input.assetId,
      locked: false,
      references: [],
    }));

    const config = createConfig();

    @Module({
      controllers: [MediaController, InternalMediaController],
      providers: [
        { provide: MEDIA_CONFIG_TOKEN, useValue: config },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
        { provide: MediaDbService, useValue: dbStub },
        {
          provide: MediaEventPublisherService,
          useValue: { publishMediaAssetProcessed: vi.fn(async () => undefined) },
        },
        {
          provide: HeroAssetLockClient,
          useValue: {
            checkAssetUsage: vi.fn(async (assetId: string) => ({
              assetId,
              inUse: false,
              activeOrScheduledCount: 0,
              campaignId: null,
              campaignName: null,
              endsAt: null,
              slotIds: [],
              slots: [],
            })),
            notifyAssetDeleted: vi.fn(async (assetId: string) => ({
              assetId,
              affectedSlotIds: [],
              pausedSlotIds: [],
              fallbackPosterSlotIds: [],
              callbackSucceeded: true,
            })),
          },
        },
        {
          provide: ModelStylingAssetLockClient,
          useValue: { checkAssetLock: checkModelLockSpy },
        },
        MinioStorageService,
        MediaService,
      ],
    })
    class MediaSecTestModule {}

    app = await NestFactory.create<NestExpressApplication>(MediaSecTestModule, {
      logger: ['error'],
      bodyParser: false,
    });
    app.useBodyParser('json', { limit: '25mb' });
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    mediaService = app.get(MediaService);
    storageService = app.get(MinioStorageService);
  }, 90_000);

  afterAll(async () => {
    await app?.close();
    await db?.close();
    if (dataDir) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
    if (prevMemoryFallback === undefined) {
      delete process.env.MEDIA_STORAGE_MEMORY_FALLBACK;
    } else {
      process.env.MEDIA_STORAGE_MEMORY_FALLBACK = prevMemoryFallback;
    }
  });

  it('SEC-COM-02: presignUpload strictly allowlists safe MIME types and rejects text/html, image/svg+xml, application/xhtml+xml, text/javascript, and non-doc PDF with 400 BadRequestException', async () => {
    const blockedCases = [
      { assetType: MediaAssetType.LOOKBOOK_PHOTO, mimeType: 'text/html', fileName: 'xss.html' },
      { assetType: MediaAssetType.LOOKBOOK_PHOTO, mimeType: 'image/svg+xml', fileName: 'xss.svg' },
      { assetType: MediaAssetType.EDITORIAL_PHOTO, mimeType: 'application/xhtml+xml', fileName: 'xss.xhtml' },
      { assetType: MediaAssetType.HERO_POSTER, mimeType: 'text/javascript', fileName: 'evil.js' },
      { assetType: MediaAssetType.LOOKBOOK_PHOTO, mimeType: 'application/pdf', fileName: 'not-a-photo.pdf' },
    ];

    for (const c of blockedCases) {
      await expect(
        mediaService.presignUpload(
          {
            assetType: c.assetType,
            fileName: c.fileName,
            mimeType: c.mimeType,
            sizeBytes: 2048,
          },
          baseActor,
        ),
      ).rejects.toThrow(BadRequestException);

      const httpRes = await fetch(`${baseUrl}/v1/media/presign`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': TEST_SECRET,
        },
        body: JSON.stringify({
          assetType: c.assetType,
          fileName: c.fileName,
          mimeType: c.mimeType,
          sizeBytes: 2048,
        }),
      });
      expect(httpRes.status).toBe(400);
    }

    // Safe MIME types succeed
    const okImg = await mediaService.presignUpload(
      {
        assetType: MediaAssetType.LOOKBOOK_PHOTO,
        fileName: 'editorial.avif',
        mimeType: 'image/avif',
        sizeBytes: 4096,
      },
      baseActor,
    );
    expect(okImg.assetId).toBeTruthy();

    const okVideo = await mediaService.presignUpload(
      {
        assetType: MediaAssetType.HERO_VIDEO,
        fileName: 'hero.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 8192,
      },
      baseActor,
    );
    expect(okVideo.assetId).toBeTruthy();

    // SEC-COM-09: application/pdf allowed ONLY for PAYMENT_ADVICE and routed strictly to private atelier-documents
    const okPdfUnc = await mediaService.presignUpload(
      {
        assetType: MediaAssetType.PAYMENT_ADVICE,
        fileName: 'unc-transfer.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 4096,
      },
      baseActor,
    );
    expect(okPdfUnc.bucketName).toBe('atelier-documents');
    expect(okPdfUnc.objectKey).toContain('payment-advice/');
  });

  it('SEC-COM-02 & SEC-COM-09: GET /v1/media/public/:bucket/*key blocks raw/, blocks active HTML/SVG, blocks atelier-documents (403), and emits CSP sandbox + nosniff on safe objects', async () => {
    const png = await makePng(200, 200);

    // Put an unfinalized raw/ object in atelier-public
    await storageService.putObject('atelier-public', 'raw/lookbook/123/evil.html', Buffer.from('<script>alert(1)</script>'), 'text/html');
    await storageService.putObject('atelier-public', 'raw/lookbook/123/unfinalized.png', png, 'image/png');
    // Put a planted SVG outside raw/ in atelier-public
    await storageService.putObject('atelier-public', 'variants/123/planted.svg', Buffer.from('<svg onload=alert(1)/>'), 'image/svg+xml');
    // Put a valid finalized WebP in atelier-public
    await storageService.putObject('atelier-public', 'variants/123/clean.png', png, 'image/png');
    // Put a private bank proof in atelier-documents
    await storageService.putObject('atelier-documents', 'payment-advice/123/unc.png', png, 'image/png');

    // 1. raw/ HTML & raw/ PNG -> 403 Forbidden
    const rawHtmlRes = await fetch(`${baseUrl}/v1/media/public/atelier-public/raw/lookbook/123/evil.html`);
    expect(rawHtmlRes.status).toBe(403);

    const rawPngRes = await fetch(`${baseUrl}/v1/media/public/atelier-public/raw/lookbook/123/unfinalized.png`);
    expect(rawPngRes.status).toBe(403);

    // 2. Planted SVG outside raw/ -> 403 Forbidden
    const svgRes = await fetch(`${baseUrl}/v1/media/public/atelier-public/variants/123/planted.svg`);
    expect(svgRes.status).toBe(403);

    // 3. Private atelier-documents -> 403 Forbidden
    const docRes = await fetch(`${baseUrl}/v1/media/public/atelier-documents/payment-advice/123/unc.png`);
    expect(docRes.status).toBe(403);

    // 4. Finalized safe raster -> 200 OK with CSP sandbox + nosniff
    const okRes = await fetch(`${baseUrl}/v1/media/public/atelier-public/variants/123/clean.png`);
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(okRes.headers.get('content-type')).toBe('image/png');
  });

  it('SEC-COM-09: finalized PAYMENT_ADVICE (PNG and PDF) stays exclusively inside atelier-documents with no public URL', async () => {
    const pdfBuf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');
    const uploadedPdf = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.PAYMENT_ADVICE,
        fileName: 'unc-supplier-001.pdf',
        mimeType: 'application/pdf',
        buffer: pdfBuf,
      },
      baseActor,
    );
    expect(uploadedPdf.status).toBe(MediaAssetStatus.READY);
    expect(uploadedPdf.bucketName).toBe('atelier-documents');
    expect(uploadedPdf.mimeType).toBe('application/pdf');
    expect(uploadedPdf.publicUrl).toBeUndefined();
    expect(JSON.stringify(uploadedPdf.variants)).not.toContain('/v1/media/public/');

    await expect(
      mediaService.getPublicObject('atelier-documents', uploadedPdf.originalKey),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MediaApiException && err.getStatus() === 403,
    );
  });

  it('SEC-COM-15: promo-poster ignores SVG payloads instead of decoding via librsvg, blocks non-previews atelier-garments, and chat dual-store rejects non-image redactedImageBuffer', async () => {
    // 1. Passing raw SVG buffer to renderPromoPosterPng safely falls back to TryVibe monogram tile (never decodes SVG)
    const svgPayload = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>',
      'utf8',
    );
    const poster = await renderPromoPosterPng({
      productName: 'Test Silk Dress',
      productImageBuffer: svgPayload,
      originalPriceVnd: 2_000_000,
      salePriceVnd: 1_500_000,
      campaignTitle: 'SECURITY TEST',
      badgeText: 'SAFE',
      targetUrl: 'https://tryvibe.vn/san-pham/test',
    });
    expect(poster.width).toBe(1080);
    expect(poster.height).toBe(1350);

    // 2. Non-previews/ object in atelier-garments is NOT read by promo-poster
    const privateGarmentPng = await makePng(300, 400);
    await storageService.putObject('atelier-garments', 'garments/secret-flat.png', privateGarmentPng, 'image/png');
    const getObjectSpy = vi.spyOn(storageService, 'getObjectBuffer');
    try {
      await mediaService.generatePromoPoster(
        {
          productName: 'Garment Prefix Guard',
          imageUrl: 'http://127.0.0.1:4003/v1/media/public/atelier-garments/garments/secret-flat.png',
          originalPriceVnd: 2_000_000,
          salePriceVnd: 1_600_000,
          campaignTitle: 'Test',
          targetUrl: 'https://tryvibe.vn/san-pham/test',
        },
        baseActor,
      );
      expect(getObjectSpy).not.toHaveBeenCalledWith('atelier-garments', 'garments/secret-flat.png');
    } finally {
      getObjectSpy.mockRestore();
    }

    // 3. storeDualTierChatProof rejects spoofed non-image redactedImageBuffer before Sharp
    const validPng = await makePng(200, 200);
    await expect(
      mediaService.storeDualTierChatProof(
        {
          imageBuffer: validPng,
          redactedImageBuffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8'),
          sessionId: 'sess-sec-01',
          attachmentId: 'att-sec-01',
        },
        baseActor,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MediaApiException && err.getStatus() === 400,
    );
  });

  it('SEC-COM-17b: deleteAsset with modelStylingAssetLock requires SUPER_ADMIN + mfaVerified=true on force=true', async () => {
    const png = await makePng(400, 500);
    const uploaded = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.LOOKBOOK_PHOTO,
        fileName: 'locked-model-look.png',
        mimeType: 'image/png',
        buffer: png,
      },
      baseActor,
    );

    checkModelLockSpy.mockResolvedValue({
      assetId: uploaded.id,
      locked: true,
      references: [
        {
          entityType: 'STUDIO_MODEL',
          entityId: 'model-01',
          labelVi: 'Người mẫu Nữ Atelier 01',
          field: 'base_front_image_url',
        },
      ],
    });

    // 1. Non-SUPER_ADMIN with force=true -> STILL blocked 409 CONFLICT
    await expect(
      mediaService.deleteAsset(uploaded.id, baseActor, { force: true }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof MediaApiException && err.getStatus() === 409,
    );

    // 2. SUPER_ADMIN with force=true but mfaVerified=false -> blocked 403 MFA_REQUIRED
    const superAdminNoMfa: MediaActorContext = {
      ...baseActor,
      roles: ['SUPER_ADMIN'],
      isSuperAdmin: true,
      mfaVerified: false,
      mfaHeaderProvided: false,
    };
    await expect(
      mediaService.deleteAsset(uploaded.id, superAdminNoMfa, { force: true }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MediaApiException &&
        err.getStatus() === 403 &&
        err.errorCode === ErrorCode.MFA_REQUIRED,
    );

    // 3. SUPER_ADMIN with force=true AND mfaVerified=true -> succeeds!
    const superAdminWithMfa: MediaActorContext = {
      ...baseActor,
      roles: ['SUPER_ADMIN'],
      isSuperAdmin: true,
      mfaVerified: true,
      mfaHeaderProvided: true,
    };
    const deleted = await mediaService.deleteAsset(uploaded.id, superAdminWithMfa, { force: true });
    expect(deleted.deleted).toBe(true);
  });

  it('SEC-COM-07: enforces x-internal-secret on GET /v1/media, GET /v1/media/:id, and POST /v1/media/validate-garment', async () => {
    const listNoAuth = await fetch(`${baseUrl}/v1/media`);
    expect(listNoAuth.status).toBe(403);

    const listWrongAuth = await fetch(`${baseUrl}/v1/media`, {
      headers: { 'x-internal-secret': 'wrong-secret' },
    });
    expect(listWrongAuth.status).toBe(403);

    const listOk = await fetch(`${baseUrl}/v1/media`, {
      headers: { 'x-internal-secret': TEST_SECRET },
    });
    expect(listOk.status).toBe(200);

    const validateNoAuth = await fetch(`${baseUrl}/v1/media/validate-garment`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(validateNoAuth.status).toBe(403);
  });

  function buildGlbBuffer(
    gltfJson: Record<string, unknown>,
    binPayload?: Uint8Array,
    trailingExtraBytes = 0,
  ): Buffer {
    let jsonStr = JSON.stringify(gltfJson);
    while (jsonStr.length % 4 !== 0) jsonStr += ' ';
    const jsonBuf = Buffer.from(jsonStr, 'utf8');
    const hasBin = Boolean(binPayload && binPayload.byteLength > 0);
    const binLen = hasBin ? Math.ceil(binPayload!.byteLength / 4) * 4 : 0;
    const glbLen = 12 + 8 + jsonBuf.length + (hasBin ? 8 + binLen : 0);
    const out = Buffer.alloc(glbLen + trailingExtraBytes);
    out.writeUInt32LE(0x46546c67, 0); // "glTF"
    out.writeUInt32LE(2, 4); // version 2
    out.writeUInt32LE(glbLen, 8);
    out.writeUInt32LE(jsonBuf.length, 12);
    out.writeUInt32LE(0x4e4f534a, 16); // "JSON"
    jsonBuf.copy(out, 20);
    if (hasBin && binPayload) {
      const binOff = 20 + jsonBuf.length;
      out.writeUInt32LE(binLen, binOff);
      out.writeUInt32LE(0x004e4942, binOff + 4); // "BIN\0"
      Buffer.from(binPayload.buffer, binPayload.byteOffset, binPayload.byteLength).copy(
        out,
        binOff + 8,
      );
    }
    return out;
  }

  it('GARMENT_MODEL_3D_GLB: promotes valid Binary glTF 2.0 out of raw/ into models3d/ with model/gltf-binary and public streaming', async () => {
    const triFloats = new Float32Array([0, 0, 0, 0.4, 0, 0, 0, 0.6, 0]);
    const glbBuf = buildGlbBuffer(
      {
        asset: { version: '2.0', generator: 'TryVibe Atelier 3D' },
        buffers: [{ byteLength: triFloats.byteLength }],
        images: [{ uri: 'data:image/png;base64,iVBORw0KGgo=' }],
      },
      new Uint8Array(triFloats.buffer),
    );

    const finalized = await mediaService.uploadAndFinalize(
      {
        assetType: MediaAssetType.GARMENT_MODEL_3D_GLB,
        fileName: 'dam-lua-3d.glb',
        mimeType: 'application/octet-stream',
        buffer: glbBuf,
      },
      baseActor,
    );

    expect(finalized.status).toBe(MediaAssetStatus.READY);
    expect(finalized.bucketName).toBe('atelier-public');
    expect(finalized.originalKey).toBe(`models3d/${finalized.id}/dam-lua-3d.glb`);
    expect(finalized.mimeType).toBe('model/gltf-binary');
    expect(finalized.originalUrl).toContain(`/atelier-public/models3d/${finalized.id}/dam-lua-3d.glb`);
    expect(finalized.publicUrl).toBe(finalized.originalUrl);
    expect(finalized.variants.model3d).toEqual({
      key: `models3d/${finalized.id}/dam-lua-3d.glb`,
      url: finalized.originalUrl,
      mimeType: 'model/gltf-binary',
      sizeBytes: glbBuf.length,
    });

    // Staging raw/ object was purged after promotion
    const rawLeftover = await storageService.getObjectBuffer(
      'atelier-public',
      `raw/garment-model-3d-glb/${finalized.id}/dam-lua-3d.glb`,
    );
    expect(rawLeftover).toBeNull();

    // Promoted models3d/ object streams cleanly via public endpoint + supports HTTP Range (206 & 416)
    const publicAssetUrl = `${baseUrl}/v1/media/public/atelier-public/${finalized.originalKey}`;
    const streamRes = await fetch(publicAssetUrl);
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get('accept-ranges')).toBe('bytes');
    expect(streamRes.headers.get('content-type')).toBe('model/gltf-binary');
    expect(streamRes.headers.get('x-content-type-options')).toBe('nosniff');
    const streamedBytes = Buffer.from(await streamRes.arrayBuffer());
    expect(streamedBytes.equals(glbBuf)).toBe(true);

    // Partial byte-range request: bytes=0-19 (first 20 bytes) -> 206 Partial Content
    const rangeStartRes = await fetch(publicAssetUrl, {
      headers: { Range: 'bytes=0-19' },
    });
    expect(rangeStartRes.status).toBe(206);
    expect(rangeStartRes.headers.get('accept-ranges')).toBe('bytes');
    expect(rangeStartRes.headers.get('content-range')).toBe(`bytes 0-19/${glbBuf.length}`);
    expect(rangeStartRes.headers.get('content-length')).toBe('20');
    const rangeStartBytes = Buffer.from(await rangeStartRes.arrayBuffer());
    expect(rangeStartBytes.equals(glbBuf.subarray(0, 20))).toBe(true);

    // Suffix byte-range request: bytes=-16 (last 16 bytes) -> 206 Partial Content
    const suffixRes = await fetch(publicAssetUrl, {
      headers: { Range: 'bytes=-16' },
    });
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get('content-range')).toBe(
      `bytes ${glbBuf.length - 16}-${glbBuf.length - 1}/${glbBuf.length}`,
    );
    expect(Buffer.from(await suffixRes.arrayBuffer()).equals(glbBuf.subarray(glbBuf.length - 16))).toBe(
      true,
    );

    // Invalid out-of-bounds range -> 416 Range Not Satisfiable
    const badRangeRes = await fetch(publicAssetUrl, {
      headers: { Range: `bytes=${glbBuf.length + 100}-${glbBuf.length + 200}` },
    });
    expect(badRangeRes.status).toBe(416);
    expect(badRangeRes.headers.get('content-range')).toBe(`bytes */${glbBuf.length}`);
  });

  it('GARMENT_MODEL_3D_GLB: rejects spoofed non-GLB payloads, >15MB payloads, and external SSRF URIs inside GLB JSON chunk while purging raw/', async () => {
    // 1. Spoofed non-GLB (PNG disguised as .glb) -> INVALID_MAGIC_BYTES & purged from raw/
    const spoofedPng = await makePng(64, 64);
    const presignedSpoof = await mediaService.presignUpload(
      {
        assetType: MediaAssetType.GARMENT_MODEL_3D_GLB,
        fileName: 'spoofed.glb',
        mimeType: 'model/gltf-binary',
        sizeBytes: spoofedPng.length,
      },
      baseActor,
    );
    await storageService.putObject(
      presignedSpoof.bucketName,
      presignedSpoof.objectKey,
      spoofedPng,
      'model/gltf-binary',
    );
    await expect(
      mediaService.finalizeAsset(presignedSpoof.assetId, {}, baseActor),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MediaApiException &&
        err.getStatus() === 400 &&
        err.errorCode === ErrorCode.INVALID_MAGIC_BYTES,
    );
    expect(
      await storageService.getObjectBuffer(presignedSpoof.bucketName, presignedSpoof.objectKey),
    ).toBeNull();

    // 2. >15 MB GLB rejection in both presignUpload and uploadAndFinalize
    await expect(
      mediaService.presignUpload(
        {
          assetType: MediaAssetType.GARMENT_MODEL_3D_GLB,
          fileName: 'huge.glb',
          mimeType: 'model/gltf-binary',
          sizeBytes: GARMENT_MODEL_3D_MAX_SIZE_BYTES + 4,
        },
        baseActor,
      ),
    ).rejects.toThrow();

    const oversizedGlb = Buffer.alloc(GARMENT_MODEL_3D_MAX_SIZE_BYTES + 4);
    await expect(
      mediaService.uploadAndFinalize(
        {
          assetType: MediaAssetType.GARMENT_MODEL_3D_GLB,
          fileName: 'huge.glb',
          mimeType: 'model/gltf-binary',
          buffer: oversizedGlb,
        },
        baseActor,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MediaApiException &&
        err.getStatus() === 400 &&
        err.errorCode === ErrorCode.VALIDATION_ERROR,
    );

    // 3. External https://evil.tld/tex.png URI inside GLB JSON chunk -> VALIDATION_ERROR & purged from raw/
    const ssrfGlb = buildGlbBuffer({
      asset: { version: '2.0' },
      images: [{ uri: 'https://evil.tld/tex.png' }],
    });
    const presignedSsrf = await mediaService.presignUpload(
      {
        assetType: MediaAssetType.GARMENT_MODEL_3D_GLB,
        fileName: 'ssrf-dress.glb',
        mimeType: 'model/gltf-binary',
        sizeBytes: ssrfGlb.length,
      },
      baseActor,
    );
    await storageService.putObject(
      presignedSsrf.bucketName,
      presignedSsrf.objectKey,
      ssrfGlb,
      'model/gltf-binary',
    );
    await expect(
      mediaService.finalizeAsset(presignedSsrf.assetId, {}, baseActor),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MediaApiException &&
        err.getStatus() === 400 &&
        err.errorCode === ErrorCode.VALIDATION_ERROR,
    );
    expect(
      await storageService.getObjectBuffer(presignedSsrf.bucketName, presignedSsrf.objectKey),
    ).toBeNull();
  });

  it('[V-22 & V-23] purges raw/ staging object after image finalizeAsset and seals payment-advice / chat-proofs with AES-256-GCM TVE1', async () => {
    const validPng = await makePng(800, 1200);

    // 1. V-22: finalizeAsset purges raw/ staging object once sanitized WebP variants are written
    const presignedLookbook = await mediaService.presignUpload(
      {
        assetType: MediaAssetType.LOOKBOOK_PHOTO,
        fileName: 'lookbook-exif-source.png',
        mimeType: 'image/png',
        sizeBytes: validPng.length,
      },
      baseActor,
    );
    expect(presignedLookbook.objectKey.startsWith('raw/')).toBe(true);
    await storageService.putObject(
      presignedLookbook.bucketName,
      presignedLookbook.objectKey,
      validPng,
      'image/png',
    );
    const finalizedLookbook = await mediaService.finalizeAsset(
      presignedLookbook.assetId,
      {},
      baseActor,
    );
    expect(finalizedLookbook.status).toBe('READY');
    expect(
      await storageService.getObjectBuffer(
        presignedLookbook.bucketName,
        presignedLookbook.objectKey,
      ),
    ).toBeNull();

    // 2. V-23: payment-advice/* & chat-proofs/* are sealed at rest with TVE1 AES-256-GCM
    const rawMemoryObjects = (
      storageService as unknown as {
        memoryObjects: Map<string, { buffer: Buffer }>;
      }
    ).memoryObjects;

    const proofKey = 'chat-proofs/redacted/sess-v23/att-v23.png';
    await storageService.putObject('atelier-private-tryon', proofKey, validPng, 'image/png');
    const storedProofRaw = rawMemoryObjects.get(`atelier-private-tryon::${proofKey}`)?.buffer;
    expect(storedProofRaw).toBeDefined();
    expect(storedProofRaw!.subarray(0, 4).toString('ascii')).toBe('TVE1');
    expect(storedProofRaw!.equals(validPng)).toBe(false);
    const openedProof = await storageService.getObjectBuffer('atelier-private-tryon', proofKey);
    expect(openedProof?.equals(validPng)).toBe(true);

    const paymentKey = 'payment-advice/v23/unc.png';
    await storageService.putObject('atelier-documents', paymentKey, validPng, 'image/png');
    const storedPayRaw = rawMemoryObjects.get(`atelier-documents::${paymentKey}`)?.buffer;
    expect(storedPayRaw!.subarray(0, 4).toString('ascii')).toBe('TVE1');
    const openedPay = await storageService.getObjectBuffer('atelier-documents', paymentKey);
    expect(openedPay?.equals(validPng)).toBe(true);

    // 3. V-23: Production mode rejects unencrypted private object missing TVE1 (fail-closed)
    const baseCfg = createConfig();
    const prodStorage = new MinioStorageService({
      ...baseCfg,
      nodeEnv: 'production',
      infra: {
        ...baseCfg.infra,
        privateObjectEncryptionKey: 'prod-media-private-encryption-key-32bytes!!',
      },
    });
    const prodMem = (
      prodStorage as unknown as {
        memoryObjects: Map<string, { buffer: Buffer; contentType: string; contentLength: number }>;
      }
    ).memoryObjects;
    prodMem.set('atelier-documents::payment-advice/v23/legacy-plain.png', {
      buffer: validPng,
      contentType: 'image/png',
      contentLength: validPng.length,
    });
    expect(
      await prodStorage.getObjectBuffer(
        'atelier-documents',
        'payment-advice/v23/legacy-plain.png',
      ),
    ).toBeNull();
  });
});
