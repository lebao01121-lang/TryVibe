import { z } from 'zod';
import type { ChatSessionStatus } from './chatbot-sessions';

const SizeExchangeChatSessionStatusSchema: z.ZodType<ChatSessionStatus> = z.enum([
  'ACTIVE',
  'WAITING_EVIDENCE',
  'ESCALATED_TO_HUMAN',
  'AGENT_HANDLING',
  'AUTO_RESOLVED',
  'RESOLVED',
  'FLAGGED_ABUSE',
  'ARCHIVED',
]);

// ============================================================================
// End-to-End Chatbot Size Exchange (`SIZE_EXCHANGE`) Contracts
// Intentionally omits ALL Layer-5 cost / WAC / COGS / margin fields.
// ============================================================================

export const SizeExchangeFitDirection = {
  LARGER: 'LARGER',
  SMALLER: 'SMALLER',
  EXACT: 'EXACT',
} as const;
export type SizeExchangeFitDirection =
  (typeof SizeExchangeFitDirection)[keyof typeof SizeExchangeFitDirection];
export const SizeExchangeFitDirectionSchema = z.enum([
  SizeExchangeFitDirection.LARGER,
  SizeExchangeFitDirection.SMALLER,
  SizeExchangeFitDirection.EXACT,
]);

export const SizeExchangeResolutionStatus = {
  READY_TO_EXCHANGE: 'READY_TO_EXCHANGE',
  NEEDS_ITEM_SELECTION: 'NEEDS_ITEM_SELECTION',
  TARGET_SIZE_OUT_OF_STOCK: 'TARGET_SIZE_OUT_OF_STOCK',
  FREESIZE_OR_BOUNDARY: 'FREESIZE_OR_BOUNDARY',
  OUT_OF_EXCHANGE_WINDOW: 'OUT_OF_EXCHANGE_WINDOW',
  ALREADY_HAS_ACTIVE_RMA: 'ALREADY_HAS_ACTIVE_RMA',
  ORDER_NOT_DELIVERED: 'ORDER_NOT_DELIVERED',
  NO_DELIVERED_ORDERS: 'NO_DELIVERED_ORDERS',
} as const;
export type SizeExchangeResolutionStatus =
  (typeof SizeExchangeResolutionStatus)[keyof typeof SizeExchangeResolutionStatus];
export const SizeExchangeResolutionStatusSchema = z.enum([
  SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
  SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION,
  SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK,
  SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY,
  SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW,
  SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA,
  SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED,
  SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS,
]);

export const ALL_SIZE_EXCHANGE_RESOLUTION_STATUSES: readonly SizeExchangeResolutionStatus[] = [
  SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
  SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION,
  SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK,
  SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY,
  SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW,
  SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA,
  SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED,
  SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS,
] as const;

export const SizeExchangeMeasurementsSchema = z.object({
  heightCm: z.coerce.number().min(100).max(240).nullable().optional(),
  weightKg: z.coerce.number().min(20).max(220).nullable().optional(),
  chestCm: z.coerce.number().min(45).max(190).nullable().optional(),
  bustCm: z.coerce.number().min(45).max(190).nullable().optional(),
  waistCm: z.coerce.number().min(35).max(180).nullable().optional(),
  hipCm: z.coerce.number().min(45).max(200).nullable().optional(),
  footLengthCm: z.coerce.number().min(18).max(33).nullable().optional(),
});
export type SizeExchangeMeasurements = z.infer<typeof SizeExchangeMeasurementsSchema>;

export const EvaluateSizeExchangeRequestSchema = z.object({
  orderCode: z.string().trim().min(1).max(64).optional(),
  orderItemId: z.string().trim().min(1).max(128).optional(),
  productKeyword: z.string().trim().min(1).max(160).optional(),
  fitDirection: SizeExchangeFitDirectionSchema.optional(),
  stepCount: z.union([z.literal(1), z.literal(2)]).optional(),
  explicitTargetSize: z.string().trim().min(1).max(32).nullable().optional(),
  measurements: SizeExchangeMeasurementsSchema.nullable().optional(),
  sessionId: z.string().trim().min(1).max(128).optional(),
});
export type EvaluateSizeExchangeRequest = z.infer<typeof EvaluateSizeExchangeRequestSchema>;
export type EvaluateSizeExchangeRequestDto = EvaluateSizeExchangeRequest;
export type EvaluateSizeExchangeRequestDTO = EvaluateSizeExchangeRequest;

export const SizeExchangeSelectableItemSchema = z.object({
  orderId: z.string().min(1).nullable().optional(),
  orderCode: z.string().min(1),
  orderItemId: z.string().min(1),
  productId: z.string().min(1),
  productName: z.string().min(1),
  productSlug: z.string().min(1).nullable().optional(),
  productImageUrl: z.string().nullable().optional(),
  colorName: z.string().nullable().optional(),
  currentSkuId: z.string().min(1).nullable().optional(),
  currentSkuCode: z.string().min(1).nullable().optional(),
  currentSize: z.string().min(1),
  qty: z.number().int().positive().optional(),
  remainingExchangeableQty: z.number().int().nonnegative().optional(),
  deliveredAt: z.string().nullable().optional(),
  daysSinceDelivery: z.number().int().nonnegative().nullable().optional(),
  remainingReturnDays: z.number().int().nullable().optional(),
});
export type SizeExchangeSelectableItem = z.infer<typeof SizeExchangeSelectableItemSchema>;

export const SizeExchangeAlternativeSizeSchema = z.object({
  skuId: z.string().min(1),
  skuCode: z.string().min(1),
  sizeCode: z.string().min(1),
  availableQty: z.number().int().nonnegative(),
  priceDifferenceVnd: z.number().int().default(0),
  isRecommended: z.boolean().optional(),
});
export type SizeExchangeAlternativeSize = z.infer<typeof SizeExchangeAlternativeSizeSchema>;

export const SizeExchangeAlternativeColorSchema = z.object({
  variantId: z.string().min(1).nullable().optional(),
  colorName: z.string().min(1),
  colorHex: z.string().min(4).max(16).nullable().optional(),
  imageUrl: z.string().nullable().optional(),
  skuId: z.string().min(1),
  skuCode: z.string().min(1),
  sizeCode: z.string().min(1),
  availableQty: z.number().int().nonnegative(),
  priceDifferenceVnd: z.number().int().default(0),
});
export type SizeExchangeAlternativeColor = z.infer<typeof SizeExchangeAlternativeColorSchema>;

export const SizeExchangeCandidateCardSchema = z.object({
  type: z.literal('SIZE_EXCHANGE_CARD'),
  resolutionStatus: SizeExchangeResolutionStatusSchema,
  orderId: z.string().min(1).nullable().optional(),
  orderCode: z.string().min(1).nullable().optional(),
  orderItemId: z.string().min(1).nullable().optional(),
  productId: z.string().min(1).nullable().optional(),
  productName: z.string().min(1).nullable().optional(),
  productSlug: z.string().min(1).nullable().optional(),
  productImageUrl: z.string().nullable().optional(),
  colorName: z.string().nullable().optional(),
  currentSkuId: z.string().min(1).nullable().optional(),
  currentSkuCode: z.string().min(1).nullable().optional(),
  currentSize: z.string().nullable().optional(),
  targetSize: z.string().nullable().optional(),
  targetSkuId: z.string().min(1).nullable().optional(),
  targetSkuCode: z.string().min(1).nullable().optional(),
  availableQty: z.number().int().nonnegative().default(0),
  sameColorInStock: z.boolean().default(false),
  isFreeSize: z.boolean().default(false),
  boundaryReached: z.boolean().default(false),
  boundaryDirection: z.enum(['MIN', 'MAX']).nullable().optional().default(null),
  remainingReturnDays: z.number().int().nullable().default(null),
  daysSinceDelivery: z.number().int().nonnegative().nullable().default(null),
  exchangeWindowDays: z.number().int().positive().default(14),
  remainingExchangeableQty: z.number().int().nonnegative().default(0),
  priceDifferenceVnd: z.number().int().default(0),
  fitDirection: SizeExchangeFitDirectionSchema.nullable().default(null),
  existingRmaCode: z.string().nullable().optional(),
  existingRmaStatus: z.string().nullable().optional(),
  selectableItems: z.array(SizeExchangeSelectableItemSchema).default([]),
  alternativeSizesInStock: z.array(SizeExchangeAlternativeSizeSchema).default([]),
  alternativeColorsInStock: z.array(SizeExchangeAlternativeColorSchema).default([]),
  policySummaryVi: z.string().default(''),
  submittedRmaCode: z.string().nullable().optional(),
  submittedRmaStatus: z.string().nullable().optional(),
});
export type SizeExchangeCandidateCard = z.infer<typeof SizeExchangeCandidateCardSchema>;
export type SizeExchangeCandidateCardDto = SizeExchangeCandidateCard;
export type SizeExchangeCandidateCardDTO = SizeExchangeCandidateCard;

export const EvaluateSizeExchangeResponseSchema = z.object({
  resolutionStatus: SizeExchangeResolutionStatusSchema,
  card: SizeExchangeCandidateCardSchema,
  reasonCode: z.string().trim().min(1).max(96),
  summaryVi: z.string(),
});
export type EvaluateSizeExchangeResponse = z.infer<typeof EvaluateSizeExchangeResponseSchema>;
export type EvaluateSizeExchangeResponseDto = EvaluateSizeExchangeResponse;
export type EvaluateSizeExchangeResponseDTO = EvaluateSizeExchangeResponse;

export const QuickSizeExchangeSubmitSchema = z.object({
  orderCode: z.string().trim().min(1).max(64),
  orderItemId: z.string().trim().min(1).max(128),
  targetSkuId: z.string().trim().min(1).max(128),
  targetSize: z.string().trim().min(1).max(32),
  qty: z.coerce.number().int().positive().max(20).default(1),
  fitDirection: SizeExchangeFitDirectionSchema.optional(),
  reasonNote: z.string().trim().max(300).optional(),
  sessionId: z.string().trim().min(1).max(128).optional(),
});
export type QuickSizeExchangeSubmit = z.infer<typeof QuickSizeExchangeSubmitSchema>;
export type QuickSizeExchangeSubmitInput = QuickSizeExchangeSubmit;
export type QuickSizeExchangeSubmitRequest = QuickSizeExchangeSubmit;
export type QuickSizeExchangeSubmitDto = QuickSizeExchangeSubmit;
export type QuickSizeExchangeSubmitDTO = QuickSizeExchangeSubmit;

export const QuickSizeExchangeSubmitResponseSchema = z.object({
  rmaId: z.string().min(1),
  rmaCode: z.string().min(1),
  rmaType: z.literal('SIZE_EXCHANGE'),
  status: z.string().min(1),
  orderCode: z.string().min(1),
  fromSize: z.string().min(1),
  targetSize: z.string().min(1),
  targetSkuId: z.string().min(1),
  createdAt: z.string().min(1),
  detailHref: z.string().min(1),
  summaryVi: z.string().min(1),
  autoDispatched: z.boolean().optional(),
  assignedAgentId: z.string().nullable().optional(),
  assignedAgentName: z.string().nullable().optional(),
  sessionStatus: SizeExchangeChatSessionStatusSchema.nullable().optional(),
});
export type QuickSizeExchangeSubmitResponse = z.infer<
  typeof QuickSizeExchangeSubmitResponseSchema
>;
export type QuickSizeExchangeSubmitResponseDto = QuickSizeExchangeSubmitResponse;
export type QuickSizeExchangeSubmitResponseDTO = QuickSizeExchangeSubmitResponse;

/**
 * Lightweight Size Exchange dossier persisted on `chat_sessions` / metadata so
 * Admin Portal (`:3001`) right-column ERP dossier and `@TryVibe AI` whisper
 * immediately surface the customer's exact exchange state and RMA code.
 */
export const SizeExchangeSessionContextSchema = z.object({
  orderCode: z.string().trim().min(1).max(64).nullable().optional().default(null),
  productName: z.string().trim().max(240).nullable().optional().default(null),
  colorName: z.string().trim().max(80).nullable().optional().default(null),
  currentSize: z.string().trim().max(32).nullable().optional().default(null),
  targetSize: z.string().trim().max(32).nullable().optional().default(null),
  targetAvailableQty: z.number().int().nonnegative().nullable().optional().default(null),
  resolutionStatus: SizeExchangeResolutionStatusSchema,
  rmaCode: z.string().trim().max(64).nullable().optional().default(null),
  rmaStatus: z.string().trim().max(64).nullable().optional().default(null),
  remainingReturnDays: z.number().int().nullable().optional().default(null),
  daysSinceDelivery: z.number().int().nonnegative().nullable().optional().default(null),
  exchangeWindowDays: z.number().int().positive().nullable().optional().default(null),
  fitDirection: SizeExchangeFitDirectionSchema.nullable().optional().default(null),
  updatedAt: z.string().min(1),
});
export type SizeExchangeSessionContext = z.infer<typeof SizeExchangeSessionContextSchema>;
export type SizeExchangeSessionContextDto = SizeExchangeSessionContext;
export type SizeExchangeSessionContextDTO = SizeExchangeSessionContext;
