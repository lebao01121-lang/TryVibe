import { pipeline } from 'node:stream/promises';
import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import multer from 'multer';
import type { Request, Response } from 'express';
import {
  createApiResponse,
  ErrorCode,
  parseOptionalBoolean,
  type ApiResponse,
  type MediaAssetDto,
} from '@atelier/contracts';
import {
  assertValidInternalSecret,
  getOrCreateCorrelationId,
  hasValidInternalSecret,
  verifyInternalSecretToken,
  type HeaderBag,
} from '@atelier/observability';
import { MediaApiException } from '../common/media-api.exception';
import {
  isAllowedCorsOrigin,
  MEDIA_CONFIG_TOKEN,
  SERVICE_NAME,
  type MediaPipelineConfig,
} from '../config/env';
import {
  MediaService,
  type DeleteAssetResult,
  type GeneratePromoPosterResult,
  type ListMediaResult,
  type MediaActorContext,
  type PresignResult,
  type RegisterSeedAssetsResult,
  type SpatialMetadataMap,
  type UpdateSpatialMetadataResult,
  type ValidateGarmentServiceResult,
} from './media.service';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface UploadedFilePayload {
  fieldname: string;
  originalname: string;
  encoding: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

function readSingleHeader(headers: HeaderBag, name: string): string | null {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate !== 'string') {
    return null;
  }
  const trimmed = candidate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function extractActorContext(
  headers: HeaderBag,
  expectedInternalSecret?: string,
): MediaActorContext {
  const correlationId = getOrCreateCorrelationId(headers);
  const rawUserId = readSingleHeader(headers, 'x-user-id');
  const rawSupplierId = readSingleHeader(headers, 'x-supplier-id');
  const rawRoles =
    readSingleHeader(headers, 'x-actor-roles') ??
    readSingleHeader(headers, 'x-user-role') ??
    '';
  const roles = rawRoles
    .split(',')
    .map((r) => r.trim().toUpperCase())
    .filter((r) => r.length > 0);
  const isSuperAdmin = roles.includes('SUPER_ADMIN');
  const rawMfa = readSingleHeader(headers, 'x-mfa-verified');
  const mfaHeaderProvided = rawMfa !== null;
  const mfaVerified =
    rawMfa !== null && (rawMfa.toLowerCase() === 'true' || rawMfa === '1');
  const hasInternalSecret = hasValidInternalSecret(headers, expectedInternalSecret);

  const userId = rawUserId && UUID_REGEX.test(rawUserId) ? rawUserId : null;

  let supplierId: string | null = null;
  if (rawSupplierId !== null) {
    if (!UUID_REGEX.test(rawSupplierId)) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Header x-supplier-id phải là UUID hợp lệ. / Invalid x-supplier-id UUID header.',
      );
    }
    supplierId = rawSupplierId;
  }

  return {
    correlationId,
    userId,
    supplierId,
    roles,
    isSuperAdmin,
    mfaVerified,
    mfaHeaderProvided,
    hasInternalSecret,
  };
}

function parseOptionalNumber(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  const num = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function parseOptionalRecord(raw: unknown): Record<string, unknown> | null | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null || raw === '') {
    return null;
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return undefined;
}

function inferMimeTypeFromFileName(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.glb')) return 'model/gltf-binary';
  return 'application/octet-stream';
}

function decodeBase64Upload(rawBase64: string): { buffer: Buffer; dataUriMimeType: string | null } {
  const trimmed = rawBase64.trim();
  const dataUriMatch = /^data:([^;]+);base64,([\s\S]+)$/i.exec(trimmed);
  if (dataUriMatch) {
    const mime = dataUriMatch[1].trim();
    const cleaned = dataUriMatch[2].replace(/\s+/g, '');
    return {
      buffer: Buffer.from(cleaned, 'base64'),
      dataUriMimeType: mime || null,
    };
  }
  return {
    buffer: Buffer.from(trimmed.replace(/\s+/g, ''), 'base64'),
    dataUriMimeType: null,
  };
}

export function timingSafeSecretEquals(provided: string, expected: string): boolean {
  return verifyInternalSecretToken(provided, expected);
}

export function assertTimingSafeInternalSecret(headers: HeaderBag, expected: string): void {
  assertValidInternalSecret(headers, expected, {
    createError: () =>
      new MediaApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Thiếu hoặc sai mã xác thực nội bộ (x-internal-service-secret / x-internal-secret). / Invalid or missing internal service secret header.',
      ),
  });
}

@Controller('v1/media')
export class MediaController {
  constructor(
    @Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaPipelineConfig,
    private readonly mediaService: MediaService,
  ) {}

  private assertInternalSecret(headers: HeaderBag): void {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
  }

  @Get('internal/spatial-map')
  async getInternalSpatialMap(
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<SpatialMetadataMap>> {
    this.assertInternalSecret(headers);
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.mediaService.getSpatialMetadataMap();
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('internal/register-seed-assets')
  @HttpCode(HttpStatus.OK)
  async registerSeedAssets(
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<RegisterSeedAssetsResult>> {
    this.assertInternalSecret(headers);
    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    if (!isTestEnv) {
      throw new ForbiddenException({
        code: ErrorCode.FORBIDDEN,
        message:
          'Internal seed asset registration endpoint is disabled outside test environments.',
      });
    }
    const correlationId = getOrCreateCorrelationId(headers);
    const data = await this.mediaService.registerSeedAssets(body);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('presign')
  async presign(
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<PresignResult>> {
    this.assertInternalSecret(headers);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.presignUpload(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('upload')
  @UseInterceptors(
    AnyFilesInterceptor({
      storage: multer.memoryStorage(),
      limits: {
        fileSize: 25 * 1024 * 1024,
        files: 2,
      },
    }),
  )
  async upload(
    @UploadedFiles() files: UploadedFilePayload[] | undefined,
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MediaAssetDto>> {
    this.assertInternalSecret(headers);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const payload = body && typeof body === 'object' ? body : {};

    const multipartFile =
      Array.isArray(files) && files.length > 0
        ? (files.find((f) => f.fieldname === 'file') ?? files[0])
        : undefined;

    const assetType = typeof payload.assetType === 'string' ? payload.assetType.trim() : '';
    if (!assetType) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu trường bắt buộc assetType. / Missing required field "assetType".',
      );
    }

    let buffer: Buffer;
    let fileName: string;
    let mimeType: string;

    if (multipartFile) {
      buffer = multipartFile.buffer;
      fileName =
        (typeof payload.fileName === 'string' && payload.fileName.trim()) ||
        multipartFile.originalname ||
        'upload.bin';
      mimeType =
        (typeof payload.mimeType === 'string' && payload.mimeType.trim()) ||
        multipartFile.mimetype ||
        inferMimeTypeFromFileName(fileName);
    } else if (typeof payload.fileBase64 === 'string' && payload.fileBase64.trim().length > 0) {
      const decoded = decodeBase64Upload(payload.fileBase64);
      buffer = decoded.buffer;
      fileName =
        (typeof payload.fileName === 'string' && payload.fileName.trim()) ||
        `upload-${Date.now()}.bin`;
      mimeType =
        (typeof payload.mimeType === 'string' && payload.mimeType.trim()) ||
        decoded.dataUriMimeType ||
        inferMimeTypeFromFileName(fileName);
    } else {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Yêu cầu phải gửi multipart/form-data (trường "file") hoặc JSON kèm "fileBase64". / Upload requires multipart "file" or JSON "fileBase64".',
      );
    }

    const result = await this.mediaService.uploadAndFinalize(
      {
        assetType,
        fileName,
        mimeType,
        buffer,
        supplierId: typeof payload.supplierId === 'string' ? payload.supplierId : null,
        hangerAnchorX: parseOptionalNumber(payload.hangerAnchorX),
        hangerAnchorY: parseOptionalNumber(payload.hangerAnchorY),
        boundingBoxJsonb: parseOptionalRecord(payload.boundingBoxJsonb),
        layerZHint: parseOptionalNumber(payload.layerZHint),
        productId: typeof payload.productId === 'string' ? payload.productId : undefined,
        variantId: typeof payload.variantId === 'string' ? payload.variantId : undefined,
      },
      actor,
    );

    return createApiResponse(result, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('validate-garment')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    AnyFilesInterceptor({
      storage: multer.memoryStorage(),
      limits: {
        fileSize: 15 * 1024 * 1024,
        files: 2,
      },
    }),
  )
  async validateGarment(
    @UploadedFiles() files: UploadedFilePayload[] | undefined,
    @Body() body: unknown,
    @Req() req: Request,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ValidateGarmentServiceResult>> {
    this.assertInternalSecret(headers);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);

    const multipartFile =
      Array.isArray(files) && files.length > 0
        ? (files.find((f) => f.fieldname === 'file' || f.fieldname === 'image') ?? files[0])
        : undefined;

    let buffer: Buffer | undefined;
    let filename: string | undefined;
    let mimeType: string | undefined;
    let assetId: string | undefined;
    let bucket: string | undefined;
    let objectKey: string | undefined;

    if (multipartFile) {
      buffer = multipartFile.buffer;
      filename = multipartFile.originalname || 'garment.png';
      mimeType = multipartFile.mimetype || inferMimeTypeFromFileName(filename);
    } else if (Buffer.isBuffer(body)) {
      buffer = body;
      mimeType = readSingleHeader(headers, 'content-type') ?? 'application/octet-stream';
    } else if (Buffer.isBuffer(req.body)) {
      buffer = req.body;
      mimeType = readSingleHeader(headers, 'content-type') ?? 'application/octet-stream';
    } else if (body && typeof body === 'object' && !Array.isArray(body)) {
      const payload = body as Record<string, unknown>;
      const rawBase64 =
        typeof payload.imageBase64 === 'string' && payload.imageBase64.trim().length > 0
          ? payload.imageBase64
          : typeof payload.fileBase64 === 'string' && payload.fileBase64.trim().length > 0
            ? payload.fileBase64
            : typeof payload.dataUrl === 'string' && payload.dataUrl.trim().length > 0
              ? payload.dataUrl
              : null;

      filename =
        (typeof payload.filename === 'string' && payload.filename.trim()) ||
        (typeof payload.fileName === 'string' && payload.fileName.trim()) ||
        undefined;
      mimeType =
        (typeof payload.mimeType === 'string' && payload.mimeType.trim()) || undefined;

      if (rawBase64) {
        const decoded = decodeBase64Upload(rawBase64);
        buffer = decoded.buffer;
        mimeType = mimeType ?? decoded.dataUriMimeType ?? (filename ? inferMimeTypeFromFileName(filename) : undefined);
      } else {
        if (typeof payload.assetId === 'string' && payload.assetId.trim().length > 0) {
          assetId = payload.assetId.trim();
        }
        if (typeof payload.bucket === 'string' && payload.bucket.trim().length > 0) {
          bucket = payload.bucket.trim();
        }
        if (typeof payload.objectKey === 'string' && payload.objectKey.trim().length > 0) {
          objectKey = payload.objectKey.trim();
        }
      }
    }

    const result = await this.mediaService.validateGarment(
      {
        buffer,
        filename,
        mimeType,
        assetId,
        bucket,
        objectKey,
      },
      actor,
    );

    return createApiResponse(result, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get('public/:bucket')
  async streamPublicBucketRoot(
    @Param('bucket') bucket: string,
  ): Promise<never> {
    await this.mediaService.getPublicObject(bucket, '');
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Thiếu khóa đối tượng media. / Missing object key.',
    );
  }

  @Get('public/:bucket/*key')
  async streamPublicObject(
    @Param('bucket') bucket: string,
    @Param('key') rawKey: string | string[],
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    let objectKey: string;
    try {
      objectKey = Array.isArray(rawKey)
        ? rawKey.map((part) => decodeURIComponent(part)).join('/')
        : decodeURIComponent(String(rawKey ?? ''));
    } catch {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Đường dẫn đối tượng chứa ký tự mã hóa URL không hợp lệ. / Malformed URL-encoded object key.',
      );
    }

    const rangeHeader = readSingleHeader(headers, 'range') ?? undefined;
    const opened = await this.mediaService.openPublicObjectStream(
      bucket,
      objectKey,
      rangeHeader,
    );

    const origin = readSingleHeader(headers, 'origin');
    if (origin && isAllowedCorsOrigin(origin, this.config.corsAllowedOrigins)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    } else if (!origin) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }

    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    res.setHeader(
      'Access-Control-Expose-Headers',
      'Accept-Ranges, Content-Range, Content-Length, ETag',
    );
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', opened.contentType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    if (opened.etag) {
      res.setHeader('ETag', opened.etag);
    }

    if (opened.kind === 'unsatisfiable') {
      res.setHeader('Content-Range', `bytes */${opened.totalLength}`);
      res.status(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE).end();
      return;
    }

    res.setHeader('Content-Length', String(opened.contentLength));
    if (opened.kind === 'partial') {
      res.setHeader('Content-Range', opened.contentRange);
      res.status(HttpStatus.PARTIAL_CONTENT);
    } else {
      res.status(HttpStatus.OK);
    }

    res.on('close', () => {
      if (!opened.stream.destroyed) {
        opened.stream.destroy();
      }
    });

    try {
      await pipeline(opened.stream, res);
    } catch {
      if (!res.headersSent) {
        res.status(HttpStatus.INTERNAL_SERVER_ERROR).end();
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  @Get()
  async listAssets(
    @Query('assetType') assetType: string | undefined,
    @Query('status') status: string | undefined,
    @Query('supplierId') supplierId: string | undefined,
    @Query('page') page: string | undefined,
    @Query('pageSize') pageSize: string | undefined,
    @Query('limit') limit: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ListMediaResult>> {
    this.assertInternalSecret(headers);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const rawLimit = pageSize ?? limit;
    const data = await this.mediaService.listAssets(
      {
        assetType,
        status,
        supplierId,
        page: page ? Number.parseInt(page, 10) : undefined,
        pageSize: rawLimit ? Number.parseInt(rawLimit, 10) : undefined,
      },
      actor,
    );
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Get(':assetId')
  async getAssetById(
    @Param('assetId') assetId: string,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MediaAssetDto>> {
    this.assertInternalSecret(headers);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.getAssetById(assetId, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('promo-poster')
  @HttpCode(HttpStatus.CREATED)
  async generatePromoPoster(
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<GeneratePromoPosterResult>> {
    this.assertInternalSecret(headers);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.generatePromoPoster(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Delete(':assetId')
  async deleteAsset(
    @Param('assetId') assetId: string,
    @Query('force') forceRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<DeleteAssetResult>> {
    this.assertInternalSecret(headers);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.deleteAsset(assetId, actor, {
      force: parseOptionalBoolean(forceRaw, false),
    });
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post(':assetId/finalize')
  @HttpCode(HttpStatus.OK)
  async finalizeAsset(
    @Param('assetId') assetId: string,
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<MediaAssetDto>> {
    this.assertInternalSecret(headers);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.finalizeAsset(assetId, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Patch(':assetId/spatial-metadata')
  async updateSpatialMetadata(
    @Param('assetId') assetId: string,
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<UpdateSpatialMetadataResult>> {
    this.assertInternalSecret(headers);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.updateSpatialMetadata(assetId, body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }
}
