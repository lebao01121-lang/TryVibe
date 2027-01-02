import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Optional,
  Param,
  Post,
  Query,
  Res,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { AnyFilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import multer from 'multer';
import { z } from 'zod';
import {
  createApiResponse,
  ErrorCode,
  parseOptionalBoolean,
  type ApiResponse,
  type DualTierChatProofStoreResponse,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import { MediaApiException } from '../common/media-api.exception';
import {
  MEDIA_CONFIG_TOKEN,
  SERVICE_NAME,
  type MediaPipelineConfig,
} from '../config/env';
import {
  ChatImageSanitizerService,
  type BlurRegionBox,
  type ChatImageCategoryHint,
  type DetectedRotationDeg,
} from '../pipeline/chat-image-sanitizer.service';
import { renderOrderConfirmationCardPng } from '../pipeline/order-confirmation-card';
import {
  assertTimingSafeInternalSecret,
  extractActorContext,
  type UploadedFilePayload,
} from './media.controller';
import {
  MediaService,
  type CompositeModelAccessoryResult,
  type DeleteAssetResult,
  type DeletePrivateChatDocumentResult,
  type GeneratePromoPosterResult,
  type UploadModelComboResult,
  type UploadStudioAlphaAssetResult,
  type UploadStudioAssetResult,
} from './media.service';

export interface OrderConfirmationCardResponseDto {
  pngBase64: string;
  mimeType: 'image/png';
  width: number;
  height: number;
  sizeBytes: number;
  qrVersion: number;
}

const OrderConfirmationCardRequestSchema = z.object({
  orderCode: z.string().trim().min(1).max(64),
  orderType: z.string().trim().max(48).nullable().optional(),
  customerName: z.string().trim().max(160).nullable().optional(),
  maskedCustomerPhone: z.string().trim().max(40).nullable().optional(),
  statusLabelVi: z.string().trim().max(140).nullable().optional(),
  paymentMethodLabelVi: z.string().trim().max(140).nullable().optional(),
  pickupWarehouseName: z.string().trim().max(200).nullable().optional(),
  pickupWarehouseCode: z.string().trim().max(64).nullable().optional(),
  pickupAddressVi: z.string().trim().max(320).nullable().optional(),
  grandTotalVnd: z.coerce.number().nonnegative().optional(),
  totalAmountVnd: z.coerce.number().nonnegative().optional(),
  estimatedTotalVnd: z.coerce.number().nonnegative().optional(),
  depositRequiredVnd: z.coerce.number().nonnegative().nullable().optional(),
  reservationExpiresAt: z.string().trim().max(80).nullable().optional(),
  trackingUrl: z.string().trim().max(2048).nullable().optional(),
  lookupUrl: z.string().trim().max(2048).nullable().optional(),
  qrPayload: z.string().trim().max(1024).nullable().optional(),
  receiptNumber: z.string().trim().max(64).nullable().optional(),
  createdAt: z.string().trim().max(80).nullable().optional(),
  items: z
    .array(
      z.object({
        skuCode: z.string().trim().max(64).nullable().optional(),
        productName: z.string().trim().min(1).max(255),
        colorName: z.string().trim().max(64).nullable().optional(),
        sizeCode: z.string().trim().max(32).nullable().optional(),
        qty: z.coerce.number().int().positive().default(1),
        unitPriceVnd: z.coerce.number().nonnegative().default(0),
      }),
    )
    .min(1)
    .max(50),
});

export interface ChatSanitizeResponseDto {
  sanitizedImageBase64: string;
  mimeType: 'image/png';
  byteSize: number;
  width: number;
  height: number;
  exifStripped: true;
  piiRedacted: boolean;
  imageCategory: ChatImageCategoryHint;
  detectedRotationDeg: DetectedRotationDeg;
  detectedQrPayloads: string[];
  receiptVerifyTokens: string[];
  extractedOrderCodes: string[];
  extractedReceiptNumbers: string[];
  redactedRegions: string[];
  qrBoxes: BlurRegionBox[];
}

function parseOptionalStringArray(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return [trimmed];
      }
    } else {
      return trimmed
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  if (!Array.isArray(parsed)) {
    return undefined;
  }
  return parsed
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter(Boolean);
}

function decodeBase64ImageInput(rawBase64: string): Buffer {
  const trimmed = rawBase64.trim();
  const dataUriMatch = /^data:[^;]+;base64,([\s\S]+)$/i.exec(trimmed);
  const payload = (dataUriMatch ? dataUriMatch[1] : trimmed).replace(/\s+/g, '');
  return Buffer.from(payload, 'base64');
}

function parseOptionalBlurRegions(raw: unknown): BlurRegionBox[] | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Trường blurRegions phải là JSON hợp lệ. / Invalid JSON in blurRegions.',
      );
    }
  }
  if (!Array.isArray(parsed)) {
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Trường blurRegions phải là mảng tọa độ {x, y, width, height}. / blurRegions must be an array.',
    );
  }
  const boxes: BlurRegionBox[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const x = Number(rec.x);
    const y = Number(rec.y);
    const width = Number(rec.width);
    const height = Number(rec.height);
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height)
    ) {
      boxes.push({ x, y, width, height });
    }
  }
  return boxes;
}

function parseOptionalBlurSigma(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  const value = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

function decodePathObjectKey(rawKey: string | string[] | undefined): string | undefined {
  if (rawKey === undefined || rawKey === null) {
    return undefined;
  }
  try {
    const joined = Array.isArray(rawKey)
      ? rawKey.map((part) => decodeURIComponent(part)).join('/')
      : decodeURIComponent(String(rawKey));
    return joined.trim() || undefined;
  } catch {
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Đường dẫn objectKey chứa ký tự mã hóa URL không hợp lệ.',
    );
  }
}

function extractPrimaryImageBufferFromRequest(
  files: UploadedFilePayload[] | undefined,
  payload: Record<string, unknown>,
): { imageBuffer: Buffer; fileName?: string; mimeType?: string } {
  const multipartFile =
    Array.isArray(files) && files.length > 0
      ? (files.find((f) => f.fieldname === 'file' || f.fieldname === 'image') ??
        files.find((f) => f.fieldname !== 'redactedFile' && f.fieldname !== 'redactedImage'))
      : undefined;

  if (multipartFile && Buffer.isBuffer(multipartFile.buffer) && multipartFile.buffer.length > 0) {
    return {
      imageBuffer: multipartFile.buffer,
      fileName:
        typeof payload.fileName === 'string' && payload.fileName.trim()
          ? payload.fileName.trim()
          : multipartFile.originalname,
      mimeType:
        typeof payload.mimeType === 'string' && payload.mimeType.trim()
          ? payload.mimeType.trim()
          : multipartFile.mimetype,
    };
  }

  const rawBase64 =
    typeof payload.imageBase64 === 'string' && payload.imageBase64.trim().length > 0
      ? payload.imageBase64
      : typeof payload.fileBase64 === 'string' && payload.fileBase64.trim().length > 0
        ? payload.fileBase64
        : typeof payload.dataUrl === 'string' && payload.dataUrl.trim().length > 0
          ? payload.dataUrl
          : null;

  if (!rawBase64) {
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Yêu cầu phải gửi JSON kèm "imageBase64" hoặc multipart file ("file"/"image"). / Requires JSON "imageBase64" or multipart file.',
    );
  }

  return {
    imageBuffer: decodeBase64ImageInput(rawBase64),
    fileName:
      typeof payload.fileName === 'string' && payload.fileName.trim()
        ? payload.fileName.trim()
        : undefined,
    mimeType:
      typeof payload.mimeType === 'string' && payload.mimeType.trim()
        ? payload.mimeType.trim()
        : undefined,
  };
}

@Controller('internal/media')
export class InternalMediaController {
  private readonly chatImageSanitizer: ChatImageSanitizerService;

  constructor(
    @Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaPipelineConfig,
    private readonly mediaService: MediaService,
    @Optional() chatImageSanitizer?: ChatImageSanitizerService,
  ) {
    this.chatImageSanitizer = chatImageSanitizer ?? new ChatImageSanitizerService();
  }

  @Delete('assets/:assetId')
  async deleteAssetInternal(
    @Param('assetId') assetId: string,
    @Query('force') forceRaw: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<DeleteAssetResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.deleteAsset(assetId, actor, {
      force: parseOptionalBoolean(forceRaw, false),
    });
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('promo-poster')
  @HttpCode(HttpStatus.CREATED)
  async generatePromoPosterInternal(
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<GeneratePromoPosterResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.generatePromoPoster(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('order-confirmation-card')
  @HttpCode(HttpStatus.OK)
  async generateOrderConfirmationCardInternal(
    @Body() body: unknown,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<OrderConfirmationCardResponseDto>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);

    const parsed = OrderConfirmationCardRequestSchema.safeParse(body ?? {});
    if (!parsed.success) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo thẻ xác nhận đơn hàng PNG không hợp lệ. / Invalid order confirmation card payload.',
        { issues: parsed.error.flatten() },
      );
    }

    const payload = parsed.data;
    const grandTotalVnd =
      payload.grandTotalVnd ?? payload.totalAmountVnd ?? payload.estimatedTotalVnd ?? 0;
    const trackingUrl = payload.trackingUrl ?? payload.lookupUrl ?? payload.qrPayload ?? null;

    const rendered = await renderOrderConfirmationCardPng({
      orderCode: payload.orderCode,
      orderType: payload.orderType,
      customerName: payload.customerName,
      maskedCustomerPhone: payload.maskedCustomerPhone,
      statusLabelVi: payload.statusLabelVi,
      paymentMethodLabelVi: payload.paymentMethodLabelVi,
      pickupWarehouseName: payload.pickupWarehouseName,
      pickupWarehouseCode: payload.pickupWarehouseCode,
      pickupAddressVi: payload.pickupAddressVi,
      items: payload.items,
      grandTotalVnd,
      depositRequiredVnd: payload.depositRequiredVnd ?? 0,
      reservationExpiresAt: payload.reservationExpiresAt,
      trackingUrl,
      receiptNumber: payload.receiptNumber,
      createdAt: payload.createdAt,
    });

    return createApiResponse(
      {
        pngBase64: rendered.pngBase64,
        mimeType: rendered.mimeType,
        width: rendered.width,
        height: rendered.height,
        sizeBytes: rendered.sizeBytes,
        qrVersion: rendered.qrVersion,
      },
      {
        correlationId: actor.correlationId,
        service: SERVICE_NAME,
      },
    );
  }

  @Post('model-combos')
  @HttpCode(HttpStatus.CREATED)
  async uploadModelComboInternal(
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<UploadModelComboResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.uploadModelComboAsset(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('studio-alpha-assets')
  @HttpCode(HttpStatus.CREATED)
  async uploadStudioAlphaAssetInternal(
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<UploadStudioAlphaAssetResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.uploadStudioAlphaAsset(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('studio-uploads')
  @HttpCode(HttpStatus.CREATED)
  async uploadStudioAssetInternal(
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<UploadStudioAssetResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.uploadStudioAsset(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('composite-model-accessory')
  @HttpCode(HttpStatus.OK)
  async compositeModelAccessoryInternal(
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<CompositeModelAccessoryResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const data = await this.mediaService.compositeModelAccessory(body, actor);
    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('chat-sanitize')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    AnyFilesInterceptor({
      storage: multer.memoryStorage(),
      limits: {
        fileSize: 10 * 1024 * 1024,
        files: 2,
      },
    }),
  )
  async sanitizeChatImageInternal(
    @UploadedFiles() files: UploadedFilePayload[] | undefined,
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<ChatSanitizeResponseDto>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const payload = body && typeof body === 'object' ? body : {};

    const { imageBuffer } = extractPrimaryImageBufferFromRequest(files, payload);
    const blurRegions = parseOptionalBlurRegions(payload.blurRegions);
    const blurSigma = parseOptionalBlurSigma(payload.blurSigma);
    const imageCategoryHint =
      typeof payload.imageCategoryHint === 'string' ? payload.imageCategoryHint : null;
    const extractedTextHint =
      typeof payload.extractedTextHint === 'string' ? payload.extractedTextHint : null;
    const ocrText = typeof payload.ocrText === 'string' ? payload.ocrText : null;

    const sanitized = await this.chatImageSanitizer.sanitizeChatImage(imageBuffer, {
      blurRegions,
      blurSigma,
      imageCategoryHint,
      extractedTextHint,
      ocrText,
    });

    const data: ChatSanitizeResponseDto = {
      sanitizedImageBase64: sanitized.sanitizedBuffer.toString('base64'),
      mimeType: sanitized.mimeType,
      byteSize: sanitized.sanitizedBuffer.length,
      width: sanitized.width,
      height: sanitized.height,
      exifStripped: sanitized.exifStripped,
      piiRedacted: sanitized.piiRedacted,
      imageCategory: sanitized.imageCategory,
      detectedRotationDeg: sanitized.detectedRotationDeg,
      detectedQrPayloads: sanitized.detectedQrPayloads,
      receiptVerifyTokens: sanitized.receiptVerifyTokens,
      extractedOrderCodes: sanitized.extractedOrderCodes,
      extractedReceiptNumbers: sanitized.extractedReceiptNumbers,
      redactedRegions: sanitized.redactedRegions,
      qrBoxes: sanitized.qrBoxes,
    };

    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  @Post('chat-dual-store')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(
    AnyFilesInterceptor({
      storage: multer.memoryStorage(),
      limits: {
        fileSize: 10 * 1024 * 1024,
        files: 3,
      },
    }),
  )
  async storeDualTierChatProofInternal(
    @UploadedFiles() files: UploadedFilePayload[] | undefined,
    @Body() body: Record<string, unknown>,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<DualTierChatProofStoreResponse>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const actor = extractActorContext(headers, this.config.internalServiceSecret);
    const payload = body && typeof body === 'object' ? body : {};

    const { imageBuffer, fileName, mimeType } = extractPrimaryImageBufferFromRequest(
      files,
      payload,
    );

    let redactedImageBuffer: Buffer | null = null;
    const redactedMultipart = Array.isArray(files)
      ? files.find((f) => f.fieldname === 'redactedFile' || f.fieldname === 'redactedImage')
      : undefined;
    if (
      redactedMultipart &&
      Buffer.isBuffer(redactedMultipart.buffer) &&
      redactedMultipart.buffer.length > 0
    ) {
      redactedImageBuffer = redactedMultipart.buffer;
    } else if (
      typeof payload.redactedImageBase64 === 'string' &&
      payload.redactedImageBase64.trim().length > 0
    ) {
      redactedImageBuffer = decodeBase64ImageInput(payload.redactedImageBase64);
    }

    const blurRegions = parseOptionalBlurRegions(payload.blurRegions);
    const blurSigma = parseOptionalBlurSigma(payload.blurSigma);
    const redactedRegionsHint =
      parseOptionalStringArray(payload.redactedRegions) ??
      parseOptionalStringArray(payload.redactedFields);
    const storeDualOriginal = parseOptionalBoolean(payload.storeDualOriginal, true);

    const data = await this.mediaService.storeDualTierChatProof(
      {
        imageBuffer,
        redactedImageBuffer,
        fileName: fileName ?? null,
        mimeType: mimeType ?? null,
        sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
        attachmentId: typeof payload.attachmentId === 'string' ? payload.attachmentId : null,
        messageId: typeof payload.messageId === 'string' ? payload.messageId : null,
        orderCode: typeof payload.orderCode === 'string' ? payload.orderCode : null,
        extractedTextHint:
          typeof payload.extractedTextHint === 'string' ? payload.extractedTextHint : null,
        ocrText: typeof payload.ocrText === 'string' ? payload.ocrText : null,
        imageCategoryHint:
          typeof payload.imageCategoryHint === 'string' ? payload.imageCategoryHint : null,
        blurRegions,
        blurSigma,
        redactedRegionsHint,
        storeDualOriginal,
        customRedactedObjectKey:
          typeof payload.redactedObjectKey === 'string'
            ? payload.redactedObjectKey
            : typeof payload.storeObjectKey === 'string'
              ? payload.storeObjectKey
              : null,
        customOriginalObjectKey:
          typeof payload.originalObjectKey === 'string'
            ? payload.originalObjectKey
            : typeof payload.storeOriginalObjectKey === 'string'
              ? payload.storeOriginalObjectKey
              : null,
      },
      actor,
    );

    return createApiResponse(data, {
      correlationId: actor.correlationId,
      service: SERVICE_NAME,
    });
  }

  private async streamPrivateDocumentResponse(
    bucket: string | undefined,
    objectKey: string | undefined,
    headers: HeaderBag,
    res: Response,
  ): Promise<void> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const stored = await this.mediaService.getPrivateChatDocument(bucket, objectKey);

    res.setHeader('Content-Type', stored.contentType || 'image/png');
    res.setHeader('Content-Length', String(stored.buffer.length));
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Private-Bucket', stored.bucket);
    res.setHeader('X-Correlation-Id', correlationId);
    if (stored.etag) {
      res.setHeader('ETag', stored.etag);
    }
    res.status(HttpStatus.OK).send(stored.buffer);
  }

  @Get('private-documents')
  async getPrivateDocumentByQuery(
    @Query('bucket') bucket: string | undefined,
    @Query('objectKey') objectKey: string | undefined,
    @Query('key') keyAlias: string | undefined,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    await this.streamPrivateDocumentResponse(bucket, objectKey ?? keyAlias, headers, res);
  }

  @Get('private-documents/*objectKey')
  async getPrivateDocumentByPath(
    @Param('objectKey') rawPathKey: string | string[],
    @Query('bucket') bucket: string | undefined,
    @Headers() headers: HeaderBag,
    @Res() res: Response,
  ): Promise<void> {
    const objectKey = decodePathObjectKey(rawPathKey);
    await this.streamPrivateDocumentResponse(bucket, objectKey, headers, res);
  }

  @Delete('private-documents')
  @HttpCode(HttpStatus.OK)
  async deletePrivateDocumentByQuery(
    @Query('bucket') bucket: string | undefined,
    @Query('objectKey') objectKey: string | undefined,
    @Query('key') keyAlias: string | undefined,
    @Body() body: Record<string, unknown> | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<DeletePrivateChatDocumentResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const bodyBucket =
      body && typeof body.bucket === 'string' && body.bucket.trim() ? body.bucket : undefined;
    const bodyKey =
      body && typeof body.objectKey === 'string' && body.objectKey.trim()
        ? body.objectKey
        : body && typeof body.key === 'string' && body.key.trim()
          ? body.key
          : undefined;

    const data = await this.mediaService.deletePrivateChatDocument(
      bucket ?? bodyBucket,
      objectKey ?? keyAlias ?? bodyKey,
    );
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }

  @Delete('private-documents/*objectKey')
  @HttpCode(HttpStatus.OK)
  async deletePrivateDocumentByPath(
    @Param('objectKey') rawPathKey: string | string[],
    @Query('bucket') bucket: string | undefined,
    @Headers() headers: HeaderBag,
  ): Promise<ApiResponse<DeletePrivateChatDocumentResult>> {
    assertTimingSafeInternalSecret(headers, this.config.internalServiceSecret);
    const correlationId = getOrCreateCorrelationId(headers);
    const objectKey = decodePathObjectKey(rawPathKey);
    const data = await this.mediaService.deletePrivateChatDocument(bucket, objectKey);
    return createApiResponse(data, {
      correlationId,
      service: SERVICE_NAME,
    });
  }
}
