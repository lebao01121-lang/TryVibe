import {
  AbuseRestrictionLevel,
  BRAND_IDENTITY,
  CHAT_SOCKET_EVENTS,
  ChatAttachmentType,
  ChatCompensationActionType,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatFeedbackRating,
  ChatImageProofCategory,
  ChatPriorityTier,
  ChatSessionDekStatus,
  ConversationalIntentCategory,
  CopilotActionCardType,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileIdentityState,
  CustomerOrderProfileRecommendedAction,
  ErrorCode,
  ErpReceiptCrossCheckMatchStatus,
  HTTP_HEADERS,
  InStoreReservationAntiHoardViolationCode,
  O2OInteractionChannel,
  OrderReturnEligibilityReason,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  ReceiptOcrMode,
  ReceiptVerificationOutcome,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  SmartHandoverTrigger,
  VerifiedOrderProofMatchedBy,
  asRecord,
  normalizeAbuseStrikeSnapshot,
  normalizeCompensationResult,
  normalizeCustomerLegitimacyVerdict,
  normalizeCustomerOrderProfile,
  normalizeCustomerOrderSnapshotItem,
  normalizeErpReceiptCrossCheck,
  normalizeExtractedPurchaseReferences,
  normalizeHandoverSummaryCard,
  normalizeReceiptSemanticExtraction,
  normalizeReceiptVerificationSummary,
  normalizeRecommendedResolution,
  normalizeSizeExchangeSessionContext,
  normalizeSuggestedPolicy,
  normalizeVerifiedOrderProofContext,
  type AbuseStrikeSnapshot,
  type ChatAmbientViewingProduct,
  type ChatCompensationResult,
  type ChatHandoverSummaryCard,
  type ChatReceiptAttachment,
  type ChatRecommendedResolution,
  type ChatSessionDetailDto,
  type CreateInStoreReservationRequest,
  type CustomerConfirmResolvedInput,
  type CustomerOrderProfile,
  type CustomerOrderSnapshotItem,
  type ErpReceiptCrossCheck,
  type ExtractedPurchaseReferences,
  type GuestOrderOtpSendResponse,
  type GuestOrderVerifyResponse,
  type InStoreReservationResponse,
  type OrderReturnPolicyEvaluation,
  type QuickSizeExchangeSubmit,
  type QuickSizeExchangeSubmitResponse,
  type ReceiptSemanticExtraction,
  type ReceiptVerificationSummary,
  type SizeExchangeAlternativeColor,
  type SizeExchangeAlternativeSize,
  type SizeExchangeCandidateCard,
  type SizeExchangeSelectableItem,
  type SizeExchangeSessionContext,
  type VerifiedOrderProofContext,
  type VerifiedOrderProofItem,
  type VerifyOrderProofRequest,
  type VerifyOrderProofResponse,
} from '@atelier/contracts';
import {
  apiFetch,
  getStoredSession,
  type ApiFetchResult,
} from '@/lib/api-client';
import { getOrCreateGuestSessionId } from '@/lib/guest-session';
import {
  interpretQuickSizeExchangeResponse,
  normalizeStorefrontChatErrorMessage,
  pickStr,
  sanitizeCustomerFacingCopy,
  type StorefrontChatMessageRequestPayload,
  type SubmitQuickSizeExchangeInput,
  type SubmitQuickSizeExchangeResult,
} from './storefront-chat-cards';
import type { VerifiedGuestOrderScope } from './storefront-chat-normalizers';

export * from './storefront-chat-cards';
export * from './storefront-chat-normalizers';

const ACTIVE_SESSION_POINTER_KEY = 'atelier_storefront_chat_active_session_id';
const VERIFIED_GUEST_ORDER_PREFIX = 'atelier_storefront_chat_verified_order_v1:';

export function loadActiveChatSessionId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const stored = window.localStorage.getItem(ACTIVE_SESSION_POINTER_KEY);
    if (stored && stored.trim().length > 0) {
      return stored.trim();
    }
  } catch {
    // Ignore restricted storage environments
  }
  return null;
}

export function saveActiveChatSessionId(sessionId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (sessionId && sessionId.trim().length > 0) {
      window.localStorage.setItem(ACTIVE_SESSION_POINTER_KEY, sessionId.trim());
    } else {
      window.localStorage.removeItem(ACTIVE_SESSION_POINTER_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function loadVerifiedGuestOrderScope(
  sessionId: string | null,
): VerifiedGuestOrderScope | null {
  if (typeof window === 'undefined' || !sessionId?.trim()) return null;
  const key = `${VERIFIED_GUEST_ORDER_PREFIX}${sessionId.trim()}`;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<VerifiedGuestOrderScope>;
    if (
      !parsed ||
      typeof parsed.guestOrderToken !== 'string' ||
      !parsed.guestOrderToken.trim() ||
      typeof parsed.orderCode !== 'string' ||
      !parsed.orderCode.trim() ||
      typeof parsed.expiresAt !== 'string'
    ) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    const expiresMs = Date.parse(parsed.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
      window.sessionStorage.removeItem(key);
      return null;
    }
    return {
      guestOrderToken: parsed.guestOrderToken.trim(),
      orderCode: parsed.orderCode.trim().toUpperCase(),
      maskedEmail:
        typeof parsed.maskedEmail === 'string' ? parsed.maskedEmail.trim() : '',
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

export function saveVerifiedGuestOrderScope(
  sessionId: string,
  scope: VerifiedGuestOrderScope | null,
): void {
  if (typeof window === 'undefined' || !sessionId.trim()) return;
  const key = `${VERIFIED_GUEST_ORDER_PREFIX}${sessionId.trim()}`;
  try {
    if (scope) {
      window.sessionStorage.setItem(key, JSON.stringify(scope));
    } else {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore restricted sessionStorage errors
  }
}

export function clearVerifiedGuestOrderScope(sessionId: string | null): void {
  if (typeof window === 'undefined' || !sessionId?.trim()) return;
  try {
    window.sessionStorage.removeItem(
      `${VERIFIED_GUEST_ORDER_PREFIX}${sessionId.trim()}`,
    );
  } catch {
    // Ignore storage errors
  }
}

export async function listStorefrontChatSessions(): Promise<
  ApiFetchResult<Record<string, unknown>>
> {
  return apiFetch<Record<string, unknown>>(
    '/bff/v1/storefront/chat/sessions?limit=30',
    {
      method: 'GET',
      timeoutMs: 12_000,
    },
  );
}

export async function createStorefrontChatSession(input?: {
  title?: string;
  attributedOrderCode?: string;
  orderCode?: string;
}): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId = getOrCreateGuestSessionId();
  const normalizedOrderCode =
    input?.attributedOrderCode?.trim().toUpperCase() ||
    input?.orderCode?.trim().toUpperCase() ||
    undefined;
  return apiFetch<Record<string, unknown>>('/bff/v1/storefront/chat/sessions', {
    method: 'POST',
    timeoutMs: 12_000,
    body: JSON.stringify({
      ...(input?.title ? { title: input.title } : {}),
      ...(normalizedOrderCode
        ? { attributedOrderCode: normalizedOrderCode }
        : {}),
      guestSessionId,
    }),
  });
}

export async function getStorefrontChatSession(
  sessionId: string,
): Promise<ApiFetchResult<ChatSessionDetailDto | Record<string, unknown>>> {
  return apiFetch<ChatSessionDetailDto | Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'GET',
      timeoutMs: 12_000,
    },
  );
}

export async function deleteStorefrontChatSession(
  sessionId: string,
): Promise<ApiFetchResult<Record<string, unknown>>> {
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'DELETE',
      timeoutMs: 12_000,
    },
  );
}

// ============================================================================
// Just-in-Time Body Profile & Ambient Viewing Product Context Helpers
// ============================================================================

export async function sendStorefrontChatMessage(
  sessionId: string,
  payload: StorefrontChatMessageRequestPayload,
): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId = getOrCreateGuestSessionId();
  const headers: Record<string, string> = {};
  if (payload.guestOrderToken?.trim()) {
    headers[HTTP_HEADERS.GUEST_ORDER_TOKEN] = payload.guestOrderToken.trim();
  }
  const normalizedOrderCode = payload.orderCode?.trim().toUpperCase();
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: 'POST',
      timeoutMs: 38_000,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      body: JSON.stringify({
        message: payload.message,
        guestSessionId,
        ...(payload.bodyProfile ? { bodyProfile: payload.bodyProfile } : {}),
        ...(payload.savedBodyProfile
          ? { savedBodyProfile: payload.savedBodyProfile }
          : {}),
        ...(payload.ambientViewingProduct
          ? { ambientViewingProduct: payload.ambientViewingProduct }
          : {}),
        ...(payload.complaintCategory
          ? { complaintCategory: payload.complaintCategory }
          : {}),
        ...(normalizedOrderCode ? { orderCode: normalizedOrderCode } : {}),
      }),
    },
  );
}

export async function sendGuestOrderOtp(payload: {
  sessionId: string;
  orderCode: string;
  contact: string;
}): Promise<ApiFetchResult<GuestOrderOtpSendResponse>> {
  return apiFetch<GuestOrderOtpSendResponse>(
    '/bff/v1/storefront/chat/orders/otp/send',
    {
      method: 'POST',
      skipAuthRefresh: true,
      timeoutMs: 15_000,
      body: JSON.stringify({
        sessionId: payload.sessionId.trim(),
        orderCode: payload.orderCode.trim().toUpperCase(),
        contact: payload.contact.trim(),
      }),
    },
  );
}

export async function verifyGuestOrderOtp(payload: {
  sessionId: string;
  orderCode: string;
  otp: string;
}): Promise<ApiFetchResult<GuestOrderVerifyResponse>> {
  return apiFetch<GuestOrderVerifyResponse>(
    '/bff/v1/storefront/chat/orders/otp/verify',
    {
      method: 'POST',
      skipAuthRefresh: true,
      timeoutMs: 12_000,
      body: JSON.stringify({
        sessionId: payload.sessionId.trim(),
        orderCode: payload.orderCode.trim().toUpperCase(),
        otp: payload.otp.trim(),
      }),
    },
  );
}

export async function uploadStorefrontChatAttachment(
  sessionId: string,
  payload: {
    file: File;
    attachmentType?: ChatAttachmentType;
    orderCode?: string;
    caption?: string;
    guestOrderToken?: string | null;
  },
): Promise<ApiFetchResult<Record<string, unknown>>> {
  const formData = new FormData();
  formData.append('file', payload.file);
  formData.append(
    'attachmentType',
    payload.attachmentType ?? ChatAttachmentType.AUTO,
  );
  if (payload.orderCode?.trim()) {
    formData.append('orderCode', payload.orderCode.trim().toUpperCase());
  }
  if (payload.caption?.trim()) {
    formData.append('caption', payload.caption.trim());
  }

  const headers: Record<string, string> = {};
  if (payload.guestOrderToken?.trim()) {
    headers[HTTP_HEADERS.GUEST_ORDER_TOKEN] = payload.guestOrderToken.trim();
  }

  const res = await apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/attachments`,
    {
      method: 'POST',
      timeoutMs: 35_000,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      body: formData,
    },
  );

  if (!res.ok) {
    const normalizedMessage = normalizeStorefrontChatErrorMessage(
      res.error?.message,
      {
        status: res.status,
        code: res.error?.code,
        fallback:
          res.error?.message ??
          'Không thể tải lên ảnh minh chứng lúc này. Vui lòng thử lại.',
      },
    );
    if (normalizedMessage !== res.error?.message) {
      return {
        ...res,
        error: {
          code: res.error?.code ?? ErrorCode.DEPENDENCY_UNAVAILABLE,
          message: normalizedMessage,
          ...(res.error?.details ? { details: res.error.details } : {}),
        },
      };
    }
  }

  return res;
}

export async function resumeStorefrontChatAi(
  sessionId: string,
  token?: string,
): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId = getOrCreateGuestSessionId();
  const headers: Record<string, string> = {};
  if (token?.trim()) {
    headers[HTTP_HEADERS.AUTHORIZATION] = `Bearer ${token.trim()}`;
  }
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/resume-ai`,
    {
      method: 'POST',
      timeoutMs: 12_000,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      body: JSON.stringify({ guestSessionId }),
    },
  );
}

export async function submitStorefrontChatFeedback(
  sessionId: string,
  payload: {
    messageId?: string;
    traceId?: string;
    rating: ChatFeedbackRating;
    reason?: string;
  },
): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId = getOrCreateGuestSessionId();
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/feedback`,
    {
      method: 'POST',
      timeoutMs: 12_000,
      body: JSON.stringify({
        ...(payload.messageId ? { messageId: payload.messageId } : {}),
        ...(payload.traceId ? { traceId: payload.traceId } : {}),
        rating: payload.rating,
        ...(payload.reason ? { reason: payload.reason } : {}),
        guestSessionId,
      }),
    },
  );
}

export interface RequestStorefrontHandoverPayload {
  reason?: string;
  complaintCategory?: ChatComplaintCategory;
  orderCode?: string;
  guestOrderToken?: string | null;
}

export async function requestStorefrontChatHandover(
  sessionId: string,
  reasonOrOptions?: string | RequestStorefrontHandoverPayload,
): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId = getOrCreateGuestSessionId();
  const opts: RequestStorefrontHandoverPayload =
    typeof reasonOrOptions === 'string'
      ? { reason: reasonOrOptions }
      : (reasonOrOptions ?? {});
  const headers: Record<string, string> = {};
  if (opts.guestOrderToken?.trim()) {
    headers[HTTP_HEADERS.GUEST_ORDER_TOKEN] = opts.guestOrderToken.trim();
  }
  const normalizedOrderCode = opts.orderCode?.trim().toUpperCase();
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/handover`,
    {
      method: 'POST',
      timeoutMs: 12_000,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      body: JSON.stringify({
        reason:
          opts.reason?.trim() ||
          `Khách hàng yêu cầu kết nối trực tiếp với chuyên viên tư vấn ${BRAND_IDENTITY.fullName}.`,
        ...(opts.complaintCategory
          ? { complaintCategory: opts.complaintCategory }
          : {}),
        ...(normalizedOrderCode ? { orderCode: normalizedOrderCode } : {}),
        guestSessionId,
      }),
    },
  );
}

export async function confirmChatSessionResolved(
  sessionId: string,
  payload?: Partial<CustomerConfirmResolvedInput>,
): Promise<ApiFetchResult<Record<string, unknown>>> {
  const guestSessionId =
    payload?.guestSessionId?.trim() || getOrCreateGuestSessionId();
  return apiFetch<Record<string, unknown>>(
    `/bff/v1/storefront/chat/sessions/${encodeURIComponent(sessionId)}/confirm-resolved`,
    {
      method: 'POST',
      timeoutMs: 12_000,
      body: JSON.stringify({
        satisfied: payload?.satisfied ?? true,
        ...(payload?.note?.trim() ? { note: payload.note.trim() } : {}),
        guestSessionId,
      }),
    },
  );
}

export async function claimGuestStorefrontChatSessions(): Promise<
  ApiFetchResult<Record<string, unknown>>
> {
  // Rely strictly on the HttpOnly signed `atelier_guest_session` cookie; never send unsigned localStorage UUIDs.
  return apiFetch<Record<string, unknown>>(
    '/bff/v1/storefront/chat/sessions/claim-guest',
    {
      method: 'POST',
      skipAuthRefresh: true,
      timeoutMs: 12_000,
      body: JSON.stringify({}),
    },
  );
}

// ============================================================================
// Stage 4: Quick Size Exchange Submit & Back-in-Stock Subscription Wrappers
// ============================================================================

export async function submitQuickSizeExchange(
  payload: SubmitQuickSizeExchangeInput,
): Promise<SubmitQuickSizeExchangeResult> {
  const body: QuickSizeExchangeSubmit = {
    orderCode: payload.orderCode.trim().toUpperCase(),
    orderItemId: payload.orderItemId.trim(),
    targetSkuId: payload.targetSkuId.trim(),
    targetSize: payload.targetSize.trim().toUpperCase(),
    qty:
      typeof payload.qty === 'number' &&
      Number.isFinite(payload.qty) &&
      payload.qty >= 1
        ? Math.min(20, Math.round(payload.qty))
        : 1,
    ...(payload.fitDirection ? { fitDirection: payload.fitDirection } : {}),
    ...(payload.reasonNote?.trim()
      ? { reasonNote: payload.reasonNote.trim().slice(0, 300) }
      : {}),
    ...(payload.sessionId?.trim()
      ? { sessionId: payload.sessionId.trim() }
      : {}),
  };

  const res = await apiFetch<QuickSizeExchangeSubmitResponse>(
    '/bff/v1/storefront/chat/submit-size-exchange',
    {
      method: 'POST',
      timeoutMs: 15_000,
      body: JSON.stringify(body),
    },
  );
  return interpretQuickSizeExchangeResponse(res);
}

export interface SubscribeBackInStockFromChatInput {
  skuId: string;
  productId?: string | null;
  skuCode?: string | null;
  sizeCode?: string | null;
  email?: string | null;
  phone?: string | null;
  sourceChannel?: string;
}

export interface SubscribeBackInStockFromChatResult
  extends ApiFetchResult<{ subscribed?: boolean; message?: string }> {
  needsEmail: boolean;
  friendlyMessageVi: string;
}

export async function subscribeBackInStockFromChat(
  payload: SubscribeBackInStockFromChatInput,
): Promise<SubscribeBackInStockFromChatResult> {
  const stored = getStoredSession();
  const explicitEmail = payload.email?.trim().toLowerCase() || '';
  const sessionEmail = stored?.user?.email?.trim().toLowerCase() || '';
  const effectiveEmail = explicitEmail || sessionEmail || undefined;

  if (!effectiveEmail && !stored?.accessToken) {
    const msg =
      'Vui lòng nhập email hợp lệ để TryVibe Fashion Store báo ngay khi sản phẩm về hàng.';
    return {
      ok: false,
      status: 400,
      data: null,
      error: { code: ErrorCode.VALIDATION_ERROR, message: msg },
      headers: null,
      needsEmail: true,
      friendlyMessageVi: msg,
    };
  }

  const res = await apiFetch<{ subscribed?: boolean; message?: string }>(
    '/bff/v1/storefront/alerts/back-in-stock',
    {
      method: 'POST',
      skipAuthRefresh: !stored?.accessToken,
      timeoutMs: 12_000,
      body: JSON.stringify({
        skuId: payload.skuId.trim(),
        ...(payload.productId?.trim()
          ? { productId: payload.productId.trim() }
          : {}),
        ...(payload.skuCode?.trim() ? { skuCode: payload.skuCode.trim() } : {}),
        ...(payload.sizeCode?.trim()
          ? { sizeCode: payload.sizeCode.trim().toUpperCase() }
          : {}),
        ...(effectiveEmail ? { email: effectiveEmail } : {}),
        ...(payload.phone?.trim() ? { phone: payload.phone.trim() } : {}),
        sourceChannel: (payload.sourceChannel?.trim() || 'CHATBOT_SIZE_EXCHANGE').slice(0, 64),
      }),
    },
  );

  if (res.ok) {
    const sizeText = payload.sizeCode?.trim()
      ? ` Size ${payload.sizeCode.trim().toUpperCase()}`
      : '';
    const defaultSuccess = `Đã đăng ký nhận thông báo${sizeText}. ${BRAND_IDENTITY.fullName} sẽ báo ngay khi sản phẩm có hàng lại!`;
    return {
      ...res,
      needsEmail: false,
      friendlyMessageVi: sanitizeCustomerFacingCopy(
        res.data?.message,
        defaultSuccess,
      ),
    };
  }

  const isEmailValidationError =
    res.status === 400 &&
    !effectiveEmail;
  const fallbackErr = isEmailValidationError
    ? 'Vui lòng nhập email hợp lệ để nhận thông báo khi sản phẩm có hàng lại.'
    : 'Chưa thể đăng ký nhận thông báo lúc này. Quý khách vui lòng thử lại sau giây lát.';
  return {
    ...res,
    needsEmail: isEmailValidationError,
    friendlyMessageVi: sanitizeCustomerFacingCopy(
      res.error?.message,
      fallbackErr,
    ),
  };
}

// ============================================================================
// Phase 5C (TryVibe v10.0): O2O Showroom Availability & 0-VND Order Card API
// ============================================================================

export interface SubmitInStoreReservationInput {
  pickupWarehouseId: string;
  pickupWarehouseCode?: string | null;
  customerPhone: string;
  customerName?: string | null;
  customerEmail?: string | null;
  sourceSessionId?: string | null;
  holdHours?: number;
  customerNote?: string | null;
  idempotencyKey?: string | null;
  items: Array<{ skuId: string; qty?: number }>;
}

export interface SubmitInStoreReservationResult
  extends ApiFetchResult<InStoreReservationResponse> {
  violationCode: string | null;
  friendlyErrorVi: string | null;
}

/**
 * Maps Anti-Hoarding 400/403/409 responses from `/reservations/in-store` into
 * clear, polite Vietnamese customer copy without leaking backend/SQL jargon.
 */
export function mapInStoreReservationErrorVi(input: {
  status?: number | null;
  code?: string | null;
  violationCode?: string | null;
  message?: string | null;
  details?: Record<string, unknown> | null;
}): {
  violationCode: string | null;
  friendlyErrorVi: string;
} {
  const detailsRec = asRecord(input.details);
  const rawViolation =
    (typeof input.violationCode === 'string' && input.violationCode.trim()) ||
    (detailsRec &&
      pickStr(detailsRec, 'violationCode', 'contractViolationCode')) ||
    (typeof input.code === 'string' && input.code.trim()) ||
    '';
  const normalizedCode = rawViolation.toUpperCase();

  switch (normalizedCode) {
    case InStoreReservationAntiHoardViolationCode.MAX_ACTIVE_HOLDS_EXCEEDED:
      return {
        violationCode: normalizedCode,
        friendlyErrorVi:
          'Mỗi số điện thoại chỉ được giữ tối đa 2 phiếu giữ mẫu đang mở cùng lúc. Quý khách vui lòng hoàn tất hoặc hủy bớt phiếu cũ để đặt thêm ạ.',
      };
    case InStoreReservationAntiHoardViolationCode.MAX_SKUS_PER_HOLD_EXCEEDED:
      return {
        violationCode: normalizedCode,
        friendlyErrorVi:
          'Mỗi phiếu giữ mẫu 0₫ tại showroom chỉ hỗ trợ tối đa 3 sản phẩm (SKU). Quý khách vui lòng chọn tối đa 3 sản phẩm nhé.',
      };
    case InStoreReservationAntiHoardViolationCode.FLASH_SALE_BLOCKED:
      return {
        violationCode: normalizedCode,
        friendlyErrorVi:
          'Sản phẩm đang chạy chương trình Flash Sale nên chưa áp dụng giữ mẫu 0₫ tại showroom. Quý khách có thể đặt mua trực tuyến để giữ ưu đãi ngay ạ.',
      };
    case 'LOW_STOCK_HOLD_BLOCKED':
    case InStoreReservationAntiHoardViolationCode.BRANCH_LOW_STOCK_BELOW_THRESHOLD:
    case ErrorCode.INSUFFICIENT_STOCK:
      return {
        violationCode: normalizedCode,
        friendlyErrorVi:
          'Chi nhánh hiện còn dưới 2 sản phẩm khả dụng nên chưa thể giữ mẫu 0₫. Quý khách có thể chọn showroom lân cận hoặc ghé trực tiếp cửa hàng để thử ngay ạ.',
      };
    case InStoreReservationAntiHoardViolationCode.NO_SHOW_TEMP_BLOCKED:
      return {
        violationCode: normalizedCode,
        friendlyErrorVi:
          'Số điện thoại hoặc tài khoản hiện tạm khóa đặt giữ mẫu 0₫ trong 7 ngày do có phiếu giữ mẫu quá hạn chưa ghé nhận. Quý khách vẫn có thể ghé trực tiếp showroom mua sắm bình thường ạ.',
      };
    case InStoreReservationAntiHoardViolationCode.INVALID_SHOWROOM_WAREHOUSE:
      return {
        violationCode: normalizedCode,
        friendlyErrorVi:
          'Chi nhánh showroom này hiện tạm ngưng nhận giữ mẫu trực tuyến. Quý khách vui lòng chọn chi nhánh lân cận ạ.',
      };
    case ErrorCode.CSRF_INVALID:
      return {
        violationCode: normalizedCode,
        friendlyErrorVi:
          'Phiên bảo mật vừa được làm mới. Quý khách vui lòng tải lại trang rồi thao tác giữ mẫu lại giúp TryVibe nhé.',
      };
    default:
      break;
  }

  const fallbackByStatus =
    input.status === 409
      ? 'Chưa thể giữ mẫu 0₫ lúc này do giới hạn giữ mẫu hoặc tồn kho chi nhánh vừa thay đổi. Quý khách vui lòng chọn chi nhánh khác hoặc thử lại sau ạ.'
      : input.status === 403
        ? 'Tài khoản hoặc số điện thoại hiện tạm thời chưa thể tạo phiếu giữ mẫu 0₫. Quý khách vui lòng liên hệ CSKH hoặc ghé trực tiếp showroom ạ.'
        : input.status === 400
          ? 'Thông tin giữ mẫu chưa hợp lệ (vui lòng kiểm tra lại số điện thoại và sản phẩm đã chọn).'
          : 'Chưa thể tạo phiếu giữ mẫu 0₫ lúc này. Quý khách vui lòng thử lại sau giây lát ạ.';

  const normalized = normalizeStorefrontChatErrorMessage(input.message, {
    status: input.status,
    code: input.code,
    fallback: fallbackByStatus,
  });

  return {
    violationCode: normalizedCode || null,
    friendlyErrorVi: sanitizeCustomerFacingCopy(normalized, fallbackByStatus),
  };
}

/**
 * Builds a clean zero-price-field `CreateInStoreReservationRequest` payload.
 * Never attaches client price, amount, total, subtotal, discount, deposit, or cost keys.
 */
export function buildInStoreReservationRequestPayload(
  input: SubmitInStoreReservationInput,
): CreateInStoreReservationRequest {
  const storedUser = getStoredSession()?.user;
  const fallbackName =
    input.customerName?.trim() ||
    storedUser?.fullName?.trim() ||
    'Khách hàng Showroom';
  const cleanedPhone = input.customerPhone.trim().replace(/\s+/g, '');
  const safeHoldHours =
    typeof input.holdHours === 'number' && Number.isFinite(input.holdHours)
      ? Math.min(48, Math.max(1, Math.round(input.holdHours)))
      : 24;

  const normalizedItems = input.items
    .filter((item) => typeof item.skuId === 'string' && item.skuId.trim().length > 0)
    .slice(0, 3)
    .map((item) => ({
      skuId: item.skuId.trim(),
      qty:
        typeof item.qty === 'number' && Number.isFinite(item.qty) && item.qty >= 1
          ? Math.min(3, Math.round(item.qty))
          : 1,
    }));

  return {
    pickupWarehouseId: input.pickupWarehouseId.trim(),
    ...(input.pickupWarehouseCode?.trim()
      ? { pickupWarehouseCode: input.pickupWarehouseCode.trim() }
      : {}),
    reservationChannel: O2OInteractionChannel.WEB_STOREFRONT,
    customerName: fallbackName.slice(0, 120),
    customerPhone: cleanedPhone.slice(0, 20),
    ...(input.customerEmail?.trim()
      ? { customerEmail: input.customerEmail.trim().toLowerCase() }
      : storedUser?.email?.trim()
        ? { customerEmail: storedUser.email.trim().toLowerCase() }
        : {}),
    ...(input.sourceSessionId?.trim()
      ? { sourceSessionId: input.sourceSessionId.trim() }
      : {}),
    holdHours: safeHoldHours,
    ...(input.customerNote?.trim()
      ? { customerNote: input.customerNote.trim().slice(0, 300) }
      : {}),
    ...(input.idempotencyKey?.trim()
      ? { idempotencyKey: input.idempotencyKey.trim().slice(0, 128) }
      : {}),
    items: normalizedItems,
  };
}

export async function submitInStoreReservation(
  input: SubmitInStoreReservationInput,
  options?: {
    endpoint?: string;
    csrfToken?: string | null;
  },
): Promise<SubmitInStoreReservationResult> {
  const payload = buildInStoreReservationRequestPayload(input);
  const endpoint =
    options?.endpoint?.trim() || '/bff/v1/storefront/reservations/in-store';
  const explicitCsrf = options?.csrfToken?.trim();

  const res = await apiFetch<InStoreReservationResponse>(endpoint, {
    method: 'POST',
    timeoutMs: 15_000,
    ...(explicitCsrf
      ? { headers: { [HTTP_HEADERS.CSRF_TOKEN]: explicitCsrf } }
      : {}),
    body: JSON.stringify(payload),
  });

  if (res.ok && res.data) {
    return {
      ...res,
      violationCode: null,
      friendlyErrorVi: null,
    };
  }

  const mapped = mapInStoreReservationErrorVi({
    status: res.status,
    code: res.error?.code,
    message: res.error?.message,
    details: asRecord(res.error?.details),
  });

  return {
    ...res,
    violationCode: mapped.violationCode,
    friendlyErrorVi: mapped.friendlyErrorVi,
  };
}

export {
  AbuseRestrictionLevel,
  CHAT_SOCKET_EVENTS,
  ChatAttachmentType,
  ChatCompensationActionType,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatImageProofCategory,
  ChatPriorityTier,
  ChatSessionDekStatus,
  ConversationalIntentCategory,
  CopilotActionCardType,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileIdentityState,
  CustomerOrderProfileRecommendedAction,
  ErpReceiptCrossCheckMatchStatus,
  OrderReturnEligibilityReason,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptMissingRequiredField,
  ReceiptOcrMode,
  ReceiptVerificationOutcome,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  SmartHandoverTrigger,
  VerifiedOrderProofMatchedBy,
  normalizeAbuseStrikeSnapshot,
  normalizeCompensationResult,
  normalizeCustomerLegitimacyVerdict,
  normalizeCustomerOrderProfile,
  normalizeCustomerOrderSnapshotItem,
  normalizeErpReceiptCrossCheck,
  normalizeExtractedPurchaseReferences,
  normalizeHandoverSummaryCard,
  normalizeReceiptSemanticExtraction,
  normalizeReceiptVerificationSummary,
  normalizeRecommendedResolution,
  normalizeSizeExchangeSessionContext,
  normalizeSuggestedPolicy,
  normalizeVerifiedOrderProofContext,
};
export type {
  AbuseStrikeSnapshot,
  ChatAmbientViewingProduct,
  ChatCompensationResult,
  ChatHandoverSummaryCard,
  ChatReceiptAttachment,
  ChatRecommendedResolution,
  CustomerConfirmResolvedInput,
  CustomerOrderProfile,
  CustomerOrderSnapshotItem,
  ErpReceiptCrossCheck,
  ExtractedPurchaseReferences,
  GuestOrderOtpSendResponse,
  GuestOrderVerifyResponse,
  OrderReturnPolicyEvaluation,
  QuickSizeExchangeSubmit,
  QuickSizeExchangeSubmitResponse,
  ReceiptSemanticExtraction,
  ReceiptVerificationSummary,
  SizeExchangeAlternativeColor,
  SizeExchangeAlternativeSize,
  SizeExchangeCandidateCard,
  SizeExchangeSelectableItem,
  SizeExchangeSessionContext,
  VerifiedOrderProofContext,
  VerifiedOrderProofItem,
  VerifyOrderProofRequest,
  VerifyOrderProofResponse,
};
