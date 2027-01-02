import { randomUUID } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { z } from 'zod';
import {
  computeModelComboHash,
  CreateSavedOutfitRequestDtoSchema,
  ErrorCode,
  isValidUuid,
  ModelComboHashSchema,
  ModelGender,
  ModelGenderSchema,
  OutfitHotspotPinDtoSchema,
  OutfitOccasionSchema,
  OutfitSlot,
  OutfitSlotAssignmentDtoSchema,
  OutfitSlotItemRefSchema,
  OutfitSlotSchema,
  OutfitBundleReplacementSuggestionDtoSchema,
  OutfitBundleSkippedUnavailableReasonSchema,
  toIso,
  type AddOutfitBundleResponseDto,
  type CustomerSavedOutfitDto,
  type OutfitBundleAddedItemDto,
  type OutfitBundleCartSummaryDto,
  type OutfitBundleSkippedUnavailableItemDto,
  type OutfitHotspotPinDto,
  type OutfitOccasion,
  type OutfitSlotAssignmentDto,
  type OutfitSlotItemRef,
  type OutfitSlotSkuMap,
} from '@atelier/contracts';
import { CartRedisService } from '../cache/cart-redis.service';
import {
  UpstreamClientService,
  type CatalogSkuSnapshot,
} from '../clients/upstream.client';
import { CartApiException } from '../common/cart-api.exception';
import {
  CART_CONFIG_TOKEN,
  type CartOutfitConfig,
} from '../config/env';
import { CartDbService } from '../db/cart-db.service';
import {
  ensureLockedCartRow,
  generateOutfitShareCode,
  mapCartItemRowToPersisted,
  mapSnapshotRowsToPricingCartItems,
  type CartItemWithSnapshotRow,
  type CartOwnerTarget,
} from './cart-shared.util';
import { computeCartTotals } from './pricing';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CustomerSavedOutfitRecordDto extends CustomerSavedOutfitDto {
  userId: string;
  modelGender: ModelGender;
  sourcePresetId: string | null;
  isGenderPinned: boolean;
  updatedAt: string;
}

export interface InternalOutfitBundleAddedItemDto extends OutfitBundleAddedItemDto {
  titleSnapshot: string;
  imageUrl?: string | null;
}

export interface InternalOutfitBundleCartSummaryDto extends OutfitBundleCartSummaryDto {
  cartId: string;
  totalItemCount: number;
  totalQuantity: number;
}

export interface InternalAddOutfitBundleResponseDto
  extends Omit<AddOutfitBundleResponseDto, 'addedItems' | 'cartSummary'> {
  bundleGroupId: string | null;
  addedItems: InternalOutfitBundleAddedItemDto[];
  skippedUnavailableItems: OutfitBundleSkippedUnavailableItemDto[];
  cartSummary: InternalOutfitBundleCartSummaryDto;
}

interface CustomerSavedOutfitRow {
  id: string;
  user_id: string;
  share_code: string | null;
  title_vi: string;
  occasion: string | null;
  source_preset_id: string | null;
  studio_model_id: string;
  model_gender: string;
  is_gender_pinned: boolean;
  combo_hash: string;
  preview_image_url: string | null;
  slots_jsonb: unknown;
  hotspots_jsonb: unknown;
  note_vi: string | null;
  is_public: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

const InternalOutfitBundleItemSchema = z.object({
  productId: z.string().trim().regex(UUID_REGEX, 'productId must be a valid UUID'),
  skuId: z.string().trim().regex(UUID_REGEX, 'skuId must be a valid UUID'),
  variantId: z
    .string()
    .trim()
    .regex(UUID_REGEX, 'variantId must be a valid UUID')
    .nullable()
    .optional(),
  sizeCode: z.string().trim().min(1).max(32).nullable().optional(),
  colorName: z.string().trim().min(1).max(80).nullable().optional(),
  slot: OutfitSlotSchema.optional().default(OutfitSlot.TOP),
  qty: z.coerce.number().int().positive().max(99).default(1),
  unitPriceVnd: z.coerce.number().int().nonnegative().optional(),
  priceVnd: z.coerce.number().int().nonnegative().optional(),
  titleSnapshot: z.string().trim().min(1).max(240).optional(),
  productName: z.string().trim().min(1).max(240).optional(),
  title: z.string().trim().min(1).max(240).optional(),
  imageUrl: z.string().trim().nullable().optional(),
  selectedForPurchase: z.boolean().optional().default(true),
  fromAiTryon: z.boolean().optional().default(false),
});

const LooseSkippedUnavailableItemSchema = z.object({
  slot: OutfitSlotSchema.optional().default(OutfitSlot.ACCESSORY),
  productId: z.string().trim().min(1),
  skuId: z.string().trim().min(1),
  productName: z.string().nullable().optional(),
  titleSnapshot: z.string().nullable().optional(),
  sizeCode: z.string().nullable().optional(),
  requestedQty: z.coerce.number().int().positive().optional().default(1),
  availableQty: z.coerce.number().int().nonnegative().optional().default(0),
  reasonCode: OutfitBundleSkippedUnavailableReasonSchema.optional().default('OUT_OF_STOCK'),
  reasonVi: z
    .string()
    .trim()
    .min(1)
    .optional()
    .default('Sản phẩm hiện tạm hết tồn kho khả dụng.'),
  suggestions: z.array(OutfitBundleReplacementSuggestionDtoSchema).optional().default([]),
});

const InternalAddOutfitBundleRequestSchema = z.object({
  userId: z.string().trim().regex(UUID_REGEX, 'userId must be a valid UUID'),
  studioModelId: z.string().trim().min(1).nullable().optional(),
  comboHash: ModelComboHashSchema.nullable().optional(),
  lookbookPresetId: z.string().trim().min(1).nullable().optional(),
  bundleGroupId: z.string().trim().min(1).max(64).nullable().optional(),
  packagingOptionId: z.string().trim().min(1).max(64).nullable().optional(),
  giftNote: z.string().max(140).nullable().optional(),
  items: z.array(InternalOutfitBundleItemSchema).max(20).default([]),
  skippedUnavailableItems: z
    .array(LooseSkippedUnavailableItemSchema)
    .optional()
    .default([]),
});

const SavedOutfitSlotArraySchema = z.array(OutfitSlotItemRefSchema);

function parseJsonColumn(raw: unknown): unknown {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  return raw;
}

function buildAssignmentFromSlotItems(items: OutfitSlotItemRef[]): OutfitSlotAssignmentDto {
  let topProductId: string | null = null;
  let bottomProductId: string | null = null;
  let onePieceProductId: string | null = null;
  let outerwearProductId: string | null = null;
  let accessoryProductId: string | null = null;
  const defaultSkuIds: OutfitSlotSkuMap = {};

  for (const item of items) {
    if (item.slot === OutfitSlot.TOP) {
      topProductId = item.productId;
      if (item.skuId) defaultSkuIds.TOP = item.skuId;
    } else if (item.slot === OutfitSlot.BOTTOM) {
      bottomProductId = item.productId;
      if (item.skuId) defaultSkuIds.BOTTOM = item.skuId;
    } else if (item.slot === OutfitSlot.ONE_PIECE) {
      onePieceProductId = item.productId;
      if (item.skuId) defaultSkuIds.ONE_PIECE = item.skuId;
    } else if (item.slot === OutfitSlot.OUTERWEAR) {
      outerwearProductId = item.productId;
      if (item.skuId) defaultSkuIds.OUTERWEAR = item.skuId;
    } else if (item.slot === OutfitSlot.ACCESSORY) {
      accessoryProductId = item.productId;
      if (item.skuId) defaultSkuIds.ACCESSORY = item.skuId;
    }
  }

  return {
    topProductId,
    bottomProductId,
    onePieceProductId,
    outerwearProductId,
    accessoryProductId,
    ...(Object.keys(defaultSkuIds).length > 0 ? { defaultSkuIds } : {}),
    items,
  };
}

function normalizeSavedOutfitSlotsInput(rawSlots: unknown): OutfitSlotAssignmentDto {
  if (Array.isArray(rawSlots)) {
    const parsedItems = SavedOutfitSlotArraySchema.safeParse(rawSlots);
    if (!parsedItems.success) {
      throw new CartApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Danh sách khe trang phục (slots) không hợp lệ. / Invalid saved outfit slots array.',
        { issues: parsedItems.error.issues },
      );
    }
    return buildAssignmentFromSlotItems(parsedItems.data);
  }

  const parsedAssignment = OutfitSlotAssignmentDtoSchema.safeParse(rawSlots);
  if (!parsedAssignment.success) {
    throw new CartApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Cấu trúc khe trang phục (slots) không hợp lệ. / Invalid saved outfit slots object.',
      { issues: parsedAssignment.error.issues },
    );
  }

  const assignment = parsedAssignment.data;
  const items: OutfitSlotItemRef[] = Array.isArray(assignment.items)
    ? [...assignment.items]
    : [];

  let topProductId = assignment.topProductId ?? null;
  let bottomProductId = assignment.bottomProductId ?? null;
  let onePieceProductId = assignment.onePieceProductId ?? null;
  let outerwearProductId = assignment.outerwearProductId ?? null;
  let accessoryProductId = assignment.accessoryProductId ?? null;
  const defaultSkuIds: OutfitSlotSkuMap = { ...(assignment.defaultSkuIds ?? {}) };

  if (items.length > 0) {
    for (const item of items) {
      if (item.slot === OutfitSlot.TOP) {
        topProductId = topProductId ?? item.productId;
        if (!defaultSkuIds.TOP && item.skuId) defaultSkuIds.TOP = item.skuId;
      } else if (item.slot === OutfitSlot.BOTTOM) {
        bottomProductId = bottomProductId ?? item.productId;
        if (!defaultSkuIds.BOTTOM && item.skuId) defaultSkuIds.BOTTOM = item.skuId;
      } else if (item.slot === OutfitSlot.ONE_PIECE) {
        onePieceProductId = onePieceProductId ?? item.productId;
        if (!defaultSkuIds.ONE_PIECE && item.skuId) defaultSkuIds.ONE_PIECE = item.skuId;
      } else if (item.slot === OutfitSlot.OUTERWEAR) {
        outerwearProductId = outerwearProductId ?? item.productId;
        if (!defaultSkuIds.OUTERWEAR && item.skuId) defaultSkuIds.OUTERWEAR = item.skuId;
      } else if (item.slot === OutfitSlot.ACCESSORY) {
        accessoryProductId = accessoryProductId ?? item.productId;
        if (!defaultSkuIds.ACCESSORY && item.skuId) defaultSkuIds.ACCESSORY = item.skuId;
      }
    }
  } else {
    const slotPairs: Array<[OutfitSlot, string | null, string | null | undefined]> = [
      [OutfitSlot.TOP, topProductId, defaultSkuIds.TOP],
      [OutfitSlot.BOTTOM, bottomProductId, defaultSkuIds.BOTTOM],
      [OutfitSlot.ONE_PIECE, onePieceProductId, defaultSkuIds.ONE_PIECE],
      [OutfitSlot.OUTERWEAR, outerwearProductId, defaultSkuIds.OUTERWEAR],
      [OutfitSlot.ACCESSORY, accessoryProductId, defaultSkuIds.ACCESSORY],
    ];
    for (const [slot, productId, skuId] of slotPairs) {
      if (productId) {
        items.push({
          slot,
          productId,
          ...(skuId ? { skuId } : {}),
          selectedForPurchase: true,
        });
      }
    }
  }

  return {
    topProductId,
    bottomProductId,
    onePieceProductId,
    outerwearProductId,
    accessoryProductId,
    ...(Object.keys(defaultSkuIds).length > 0 ? { defaultSkuIds } : {}),
    items,
  };
}

function hydrateStoredSlotsJsonb(raw: unknown): OutfitSlotAssignmentDto {
  const parsed = parseJsonColumn(raw);
  if (Array.isArray(parsed)) {
    const safeItems = SavedOutfitSlotArraySchema.safeParse(parsed);
    return buildAssignmentFromSlotItems(safeItems.success ? safeItems.data : []);
  }
  const safeObj = OutfitSlotAssignmentDtoSchema.safeParse(parsed);
  if (safeObj.success) {
    return safeObj.data;
  }
  return {
    topProductId: null,
    bottomProductId: null,
    onePieceProductId: null,
    outerwearProductId: null,
    accessoryProductId: null,
    items: [],
  };
}

function hydrateStoredHotspots(raw: unknown): OutfitHotspotPinDto[] {
  const parsed = parseJsonColumn(raw);
  const safe = z.array(OutfitHotspotPinDtoSchema).safeParse(parsed);
  return safe.success ? safe.data : [];
}

function hydrateOccasion(raw: string | null): OutfitOccasion | null {
  if (!raw) return null;
  const parsed = OutfitOccasionSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function hydrateModelGender(raw: string | null | undefined): ModelGender {
  const parsed = ModelGenderSchema.safeParse(raw);
  return parsed.success ? parsed.data : ModelGender.FEMALE;
}

@Injectable()
export class ModelStylingCartService {
  constructor(
    @Inject(CART_CONFIG_TOKEN) private readonly config: CartOutfitConfig,
    private readonly db: CartDbService,
    private readonly redis: CartRedisService,
    private readonly upstream: UpstreamClientService,
  ) {}

  private mapSavedOutfitRow(row: CustomerSavedOutfitRow): CustomerSavedOutfitRecordDto {
    const slots = hydrateStoredSlotsJsonb(row.slots_jsonb);
    const hotspots = hydrateStoredHotspots(row.hotspots_jsonb);
    const modelGender = hydrateModelGender(row.model_gender);
    const shareCode =
      typeof row.share_code === 'string' && row.share_code.trim().length > 0
        ? row.share_code.trim()
        : `STYL${row.id.replace(/-/g, '').slice(0, 6).toUpperCase()}`;

    const comboHash = ModelComboHashSchema.safeParse(row.combo_hash).success
      ? row.combo_hash
      : computeModelComboHash({
          studioModelId: row.studio_model_id,
          topProductId: slots.topProductId ?? null,
          bottomProductId: slots.bottomProductId ?? null,
          onePieceProductId: slots.onePieceProductId ?? null,
          outerwearProductId: slots.outerwearProductId ?? null,
        });

    return {
      id: row.id,
      userId: row.user_id,
      shareCode,
      titleVi: row.title_vi,
      occasion: hydrateOccasion(row.occasion),
      sourcePresetId: row.source_preset_id ?? null,
      studioModelId: row.studio_model_id,
      modelGender,
      isGenderPinned: Boolean(row.is_gender_pinned),
      comboHash,
      slots,
      previewImageUrl: row.preview_image_url ?? null,
      hotspots,
      noteVi: row.note_vi ?? null,
      isPublic: Boolean(row.is_public),
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  }

  private assertValidUserId(rawUserId: unknown): string {
    if (!isValidUuid(rawUserId)) {
      throw new CartApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'userId phải là UUID hợp lệ. / userId must be a valid UUID.',
      );
    }
    return rawUserId.trim();
  }

  // ============================================================================
  // 1. GET /internal/saved-outfits?userId=<uuid>
  // ============================================================================

  async listSavedOutfits(
    rawUserId: string | undefined,
  ): Promise<{ items: CustomerSavedOutfitRecordDto[] }> {
    const userId = this.assertValidUserId(rawUserId);

    const res = await this.db.query<CustomerSavedOutfitRow>(
      `
      SELECT id, user_id, share_code, title_vi, occasion, source_preset_id,
             studio_model_id, model_gender, is_gender_pinned, combo_hash,
             preview_image_url, slots_jsonb, hotspots_jsonb, note_vi, is_public,
             created_at, updated_at
      FROM customer_saved_outfits
      WHERE user_id = $1
      ORDER BY updated_at DESC, created_at DESC
      LIMIT 100
      `,
      [userId],
    );

    return {
      items: res.rows.map((row) => this.mapSavedOutfitRow(row)),
    };
  }

  // ============================================================================
  // 2. POST /internal/saved-outfits
  // ============================================================================

  async createSavedOutfit(
    rawBody: unknown,
  ): Promise<{ outfit: CustomerSavedOutfitRecordDto }> {
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      throw new CartApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu lưu bộ phối không hợp lệ. / Invalid saved outfit payload.',
      );
    }

    const record = rawBody as Record<string, unknown>;
    const userId = this.assertValidUserId(record.userId);

    if (!isValidUuid(record.studioModelId)) {
      throw new CartApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'studioModelId phải là UUID hợp lệ. / studioModelId must be a valid UUID.',
      );
    }
    const studioModelId = record.studioModelId.trim();

    let sourcePresetId: string | null = null;
    if (
      record.sourcePresetId !== undefined &&
      record.sourcePresetId !== null &&
      record.sourcePresetId !== ''
    ) {
      if (!isValidUuid(record.sourcePresetId)) {
        throw new CartApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'sourcePresetId phải là UUID hợp lệ khi được cung cấp. / sourcePresetId must be a valid UUID.',
        );
      }
      sourcePresetId = record.sourcePresetId.trim();
    }

    const normalizedSlots = normalizeSavedOutfitSlotsInput(record.slots);

    const parsedContract = CreateSavedOutfitRequestDtoSchema.safeParse({
      titleVi: record.titleVi,
      occasion: record.occasion ?? null,
      studioModelId,
      slots: normalizedSlots,
      previewImageUrl: record.previewImageUrl ?? null,
      noteVi: record.noteVi ?? null,
      isPublic: record.isPublic ?? false,
    });

    if (!parsedContract.success) {
      throw new CartApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu lưu bộ phối không khớp contract CreateSavedOutfitRequestDtoSchema.',
        { issues: parsedContract.error.issues },
      );
    }

    let modelGender: ModelGender = ModelGender.FEMALE;
    if (record.modelGender !== undefined && record.modelGender !== null) {
      const parsedGender = ModelGenderSchema.safeParse(record.modelGender);
      if (!parsedGender.success) {
        throw new CartApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'modelGender phải là FEMALE hoặc MALE.',
          { issues: parsedGender.error.issues },
        );
      }
      modelGender = parsedGender.data;
    }

    let isGenderPinned = false;
    if (record.isGenderPinned !== undefined && record.isGenderPinned !== null) {
      const parsedPinned = z.boolean().safeParse(record.isGenderPinned);
      if (!parsedPinned.success) {
        throw new CartApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'isGenderPinned phải là kiểu boolean.',
        );
      }
      isGenderPinned = parsedPinned.data;
    }

    let comboHash: string;
    if (record.comboHash !== undefined && record.comboHash !== null && record.comboHash !== '') {
      const parsedHash = ModelComboHashSchema.safeParse(record.comboHash);
      if (!parsedHash.success) {
        throw new CartApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'comboHash phải là chuỗi SHA-256 hex 64 ký tự viết thường.',
          { issues: parsedHash.error.issues },
        );
      }
      comboHash = parsedHash.data;
    } else {
      comboHash = computeModelComboHash({
        studioModelId,
        topProductId: normalizedSlots.topProductId ?? null,
        bottomProductId: normalizedSlots.bottomProductId ?? null,
        onePieceProductId: normalizedSlots.onePieceProductId ?? null,
        outerwearProductId: normalizedSlots.outerwearProductId ?? null,
      });
    }

    let hotspots: OutfitHotspotPinDto[] = [];
    if (record.hotspots !== undefined && record.hotspots !== null) {
      const parsedHotspots = z.array(OutfitHotspotPinDtoSchema).safeParse(record.hotspots);
      if (!parsedHotspots.success) {
        throw new CartApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Danh sách hotspots không hợp lệ.',
          { issues: parsedHotspots.error.issues },
        );
      }
      hotspots = parsedHotspots.data;
    }

    const dto = parsedContract.data;
    const id = randomUUID();
    const shareCode = generateOutfitShareCode('STYL');

    const inserted = await this.db.query<CustomerSavedOutfitRow>(
      `
      INSERT INTO customer_saved_outfits (
        id,
        user_id,
        share_code,
        title_vi,
        occasion,
        source_preset_id,
        studio_model_id,
        model_gender,
        is_gender_pinned,
        combo_hash,
        preview_image_url,
        slots_jsonb,
        hotspots_jsonb,
        note_vi,
        is_public,
        created_at,
        updated_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15, NOW(), NOW()
      )
      RETURNING id, user_id, share_code, title_vi, occasion, source_preset_id,
                studio_model_id, model_gender, is_gender_pinned, combo_hash,
                preview_image_url, slots_jsonb, hotspots_jsonb, note_vi, is_public,
                created_at, updated_at
      `,
      [
        id,
        userId,
        shareCode,
        dto.titleVi,
        dto.occasion ?? null,
        sourcePresetId,
        studioModelId,
        modelGender,
        isGenderPinned,
        comboHash,
        dto.previewImageUrl ?? null,
        JSON.stringify(normalizedSlots),
        JSON.stringify(hotspots),
        dto.noteVi ?? null,
        dto.isPublic,
      ],
    );

    const row = inserted.rows[0];
    if (!row) {
      throw new CartApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        ErrorCode.INTERNAL_ERROR,
        'Không thể lưu bộ phối đồ khách hàng. / Failed to persist customer saved outfit.',
      );
    }

    return {
      outfit: this.mapSavedOutfitRow(row),
    };
  }

  // ============================================================================
  // 3. DELETE /internal/saved-outfits/:id?userId=<uuid> (Strict Anti-IDOR)
  // ============================================================================

  async deleteSavedOutfit(
    rawId: string,
    rawUserId: string | undefined,
  ): Promise<{ deleted: true; id: string }> {
    const userId = this.assertValidUserId(rawUserId);

    if (!isValidUuid(rawId)) {
      throw new CartApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy bộ phối đã lưu "${rawId}". / Saved outfit not found.`,
        { id: rawId },
      );
    }
    const id = rawId.trim();

    const lookup = await this.db.query<{ id: string; user_id: string }>(
      `
      SELECT id, user_id
      FROM customer_saved_outfits
      WHERE id = $1
      LIMIT 1
      `,
      [id],
    );

    const row = lookup.rows[0];
    if (!row) {
      throw new CartApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy bộ phối đã lưu "${id}". / Saved outfit not found.`,
        { id },
      );
    }

    if (row.user_id.toLowerCase() !== userId.toLowerCase()) {
      throw new CartApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền xóa bộ phối đồ của khách hàng khác. / Cross-user saved outfit deletion denied.',
        { id },
      );
    }

    await this.db.query(
      `
      DELETE FROM customer_saved_outfits
      WHERE id = $1 AND user_id = $2
      `,
      [row.id, row.user_id],
    );

    return {
      deleted: true,
      id: row.id,
    };
  }

  // ============================================================================
  // 4. POST /internal/cart/outfit-bundle
  // ============================================================================

  async addOutfitBundleInternal(
    rawBody: unknown,
    correlationId: string,
  ): Promise<InternalAddOutfitBundleResponseDto> {
    const parsed = InternalAddOutfitBundleRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new CartApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu thêm cả bộ phối vào giỏ hàng không hợp lệ. / Invalid internal outfit bundle payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const userId = input.userId;
    const ownerKey = `user:${userId}`;
    const redisKey = `cart:user:${userId}`;

    // Preserve all skippedUnavailableItems with replacement suggestions intact
    const skippedUnavailableItems: OutfitBundleSkippedUnavailableItemDto[] =
      input.skippedUnavailableItems.map((skipped) => ({
        slot: skipped.slot,
        productId: skipped.productId,
        skuId: skipped.skuId,
        productName: skipped.productName ?? skipped.titleSnapshot ?? null,
        sizeCode: skipped.sizeCode ?? null,
        requestedQty: skipped.requestedQty,
        availableQty: skipped.availableQty,
        reasonCode: skipped.reasonCode,
        reasonVi: skipped.reasonVi,
        suggestions: skipped.suggestions,
      }));

    // Coalesce valid selectable items by skuId to avoid unique index conflicts within one request
    interface NormalizedBundleInputItem {
      productId: string;
      skuId: string;
      variantId: string | null;
      sizeCode: string | null;
      colorName: string | null;
      slot: OutfitSlot;
      qty: number;
      unitPriceVnd: number | null;
      titleSnapshot: string | null;
      imageUrl: string | null;
      fromAiTryon: boolean;
    }

    const coalescedMap = new Map<string, NormalizedBundleInputItem>();
    for (const rawItem of input.items) {
      if (rawItem.selectedForPurchase === false || rawItem.qty <= 0) {
        continue;
      }
      const resolvedUnitPrice =
        rawItem.unitPriceVnd !== undefined
          ? rawItem.unitPriceVnd
          : rawItem.priceVnd !== undefined
            ? rawItem.priceVnd
            : null;
      const resolvedTitle =
        rawItem.titleSnapshot ?? rawItem.productName ?? rawItem.title ?? null;

      const existing = coalescedMap.get(rawItem.skuId);
      if (existing) {
        existing.qty = Math.min(99, existing.qty + rawItem.qty);
        existing.fromAiTryon = existing.fromAiTryon || Boolean(rawItem.fromAiTryon);
        if (existing.unitPriceVnd === null && resolvedUnitPrice !== null) {
          existing.unitPriceVnd = resolvedUnitPrice;
        }
        if (!existing.titleSnapshot && resolvedTitle) {
          existing.titleSnapshot = resolvedTitle;
        }
        if (!existing.variantId && rawItem.variantId) {
          existing.variantId = rawItem.variantId;
        }
      } else {
        coalescedMap.set(rawItem.skuId, {
          productId: rawItem.productId,
          skuId: rawItem.skuId,
          variantId: rawItem.variantId ?? null,
          sizeCode: rawItem.sizeCode ?? null,
          colorName: rawItem.colorName ?? null,
          slot: rawItem.slot,
          qty: Math.min(99, rawItem.qty),
          unitPriceVnd: resolvedUnitPrice,
          titleSnapshot: resolvedTitle,
          imageUrl: rawItem.imageUrl ?? null,
          fromAiTryon: Boolean(rawItem.fromAiTryon),
        });
      }
    }

    const validItems = Array.from(coalescedMap.values());

    // Only call catalog-lookbook if an item omitted unitPriceVnd or titleSnapshot
    const skusNeedingLookup = validItems
      .filter((item) => item.unitPriceVnd === null || item.titleSnapshot === null)
      .map((item) => item.skuId);

    let catalogSnapMap = new Map<string, CatalogSkuSnapshot>();
    if (skusNeedingLookup.length > 0) {
      const snapRes = await this.upstream.fetchSkusSnapshot(
        skusNeedingLookup,
        correlationId,
      );
      catalogSnapMap = snapRes.map;
    }

    const bundleGroupId: string | null =
      validItems.length === 0
        ? null
        : input.bundleGroupId
          ? input.bundleGroupId
          : input.comboHash
            ? `outfit-${input.comboHash.slice(0, 12)}`
            : input.lookbookPresetId
              ? `preset-${input.lookbookPresetId.slice(0, 12)}`
              : 'model-styling-bundle';

    const owner: CartOwnerTarget = {
      ownerKey,
      redisKey,
      userId,
      guestSessionId: null,
    };
    const priceOverrideBySku = new Map<string, number>();

    const txResult = await this.db.transaction(async (tx) => {
      const cartRow = await ensureLockedCartRow(tx, owner);

      const addedItems: InternalOutfitBundleAddedItemDto[] = [];

      for (const item of validItems) {
        const snap = catalogSnapMap.get(item.skuId);
        const authoritativeVariantId =
          item.variantId ??
          (snap?.variantId && isValidUuid(snap.variantId) ? snap.variantId : item.skuId);
        const unitPriceVnd =
          item.unitPriceVnd !== null
            ? Math.max(0, Math.round(item.unitPriceVnd))
            : snap
              ? Math.max(0, Math.round(snap.effectivePriceVnd))
              : 0;
        const productName =
          item.titleSnapshot ?? snap?.productName ?? 'Thiết kế TryVibe';
        const sizeCode = item.sizeCode ?? snap?.sizeCode ?? null;
        const colorName = item.colorName ?? snap?.colorName ?? null;
        const imageUrl = item.imageUrl ?? snap?.imageUrl ?? null;

        priceOverrideBySku.set(item.skuId, unitPriceVnd);

        const existingRes = await tx.query<CartItemWithSnapshotRow>(
          `
          SELECT id, cart_id, sku_id, product_id, variant_id, slot, qty,
                 bundle_group_id, from_ai_tryon, unit_price_vnd_snapshot,
                 title_snapshot, size_code_snapshot, color_name_snapshot,
                 image_url_snapshot, created_at
          FROM cart_items
          WHERE cart_id = $1
            AND sku_id = $2
            AND COALESCE(bundle_group_id, '') = COALESCE($3, '')
          LIMIT 1
          `,
          [cartRow.id, item.skuId, bundleGroupId],
        );

        const existing = existingRes.rows[0];
        if (existing) {
          const nextQty = Math.min(99, Number(existing.qty) + item.qty);
          const mergedFromAi = Boolean(existing.from_ai_tryon || item.fromAiTryon);
          const nextUnitPrice =
            unitPriceVnd > 0
              ? unitPriceVnd
              : Math.max(0, Number(existing.unit_price_vnd_snapshot ?? 0));

          await tx.query(
            `
            UPDATE cart_items
            SET qty = $2,
                product_id = $3,
                variant_id = $4,
                slot = $5,
                from_ai_tryon = $6,
                unit_price_vnd_snapshot = $7,
                title_snapshot = COALESCE($8, title_snapshot),
                size_code_snapshot = COALESCE($9, size_code_snapshot),
                color_name_snapshot = COALESCE($10, color_name_snapshot),
                image_url_snapshot = COALESCE($11, image_url_snapshot)
            WHERE id = $1
            `,
            [
              existing.id,
              nextQty,
              item.productId,
              authoritativeVariantId,
              item.slot,
              mergedFromAi,
              nextUnitPrice,
              productName,
              sizeCode,
              colorName,
              imageUrl,
            ],
          );
        } else {
          await tx.query(
            `
            INSERT INTO cart_items (
              id, cart_id, sku_id, product_id, variant_id, slot, qty,
              bundle_group_id, from_ai_tryon, unit_price_vnd_snapshot,
              title_snapshot, size_code_snapshot, color_name_snapshot, image_url_snapshot
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
            `,
            [
              randomUUID(),
              cartRow.id,
              item.skuId,
              item.productId,
              authoritativeVariantId,
              item.slot,
              item.qty,
              bundleGroupId,
              item.fromAiTryon,
              unitPriceVnd,
              productName,
              sizeCode,
              colorName,
              imageUrl,
            ],
          );
        }

        addedItems.push({
          slot: item.slot,
          productId: item.productId,
          skuId: item.skuId,
          productName,
          titleSnapshot: productName,
          ...(sizeCode ? { sizeCode } : {}),
          ...(colorName ? { colorName } : {}),
          ...(imageUrl ? { imageUrl } : {}),
          qty: item.qty,
          unitPriceVnd,
          lineTotalVnd: unitPriceVnd * item.qty,
          bundleGroupId,
        });
      }

      const nextPackaging =
        input.packagingOptionId !== undefined
          ? input.packagingOptionId
          : cartRow.packaging_option_id;
      const nextGiftNote =
        input.giftNote !== undefined ? (input.giftNote ?? '') : (cartRow.gift_note ?? '');

      await tx.query(
        `
        UPDATE carts
        SET packaging_option_id = $2, gift_note = $3, updated_at = NOW()
        WHERE id = $1
        `,
        [cartRow.id, nextPackaging, nextGiftNote],
      );

      const allItemsRes = await tx.query<CartItemWithSnapshotRow>(
        `
        SELECT id, cart_id, sku_id, product_id, variant_id, slot, qty,
               bundle_group_id, from_ai_tryon, unit_price_vnd_snapshot,
               title_snapshot, size_code_snapshot, color_name_snapshot,
               image_url_snapshot, created_at
        FROM cart_items
        WHERE cart_id = $1
        ORDER BY created_at ASC, id ASC
        `,
        [cartRow.id],
      );

      const cartItemsForPricing = mapSnapshotRowsToPricingCartItems(
        allItemsRes.rows,
        catalogSnapMap,
        priceOverrideBySku,
      );

      const totals = computeCartTotals(
        cartItemsForPricing,
        0,
        this.config.freeShipThresholdVnd,
      );

      const persistedState = {
        cartId: cartRow.id,
        ownerKey,
        userId,
        guestSessionId: null,
        packagingOptionId: nextPackaging ?? null,
        giftNote: nextGiftNote,
        items: allItemsRes.rows.map(mapCartItemRowToPersisted),
        updatedAt: new Date().toISOString(),
      };

      const cartSummary: InternalOutfitBundleCartSummaryDto = {
        cartId: cartRow.id,
        cartKey: redisKey,
        totalItemCount: allItemsRes.rows.length,
        totalQuantity: totals.totalQty,
        totalQty: totals.totalQty,
        subtotalVnd: totals.subtotalVnd,
        comboDiscountPct: totals.comboDiscountPct,
        comboDiscountVnd: totals.comboDiscountVnd,
        totalVnd: totals.totalVnd,
        freeShipThresholdVnd: totals.freeShipThresholdVnd,
        remainingForFreeShipVnd: totals.remainingForFreeShipVnd,
      };

      return {
        addedItems,
        cartSummary,
        persistedState,
      };
    });

    await this.redis.setJson(
      redisKey,
      txResult.persistedState,
      this.config.cartRedisTtlSeconds,
    );

    return {
      bundleGroupId,
      addedItems: txResult.addedItems,
      skippedUnavailableItems,
      cartSummary: txResult.cartSummary,
    };
  }
}
