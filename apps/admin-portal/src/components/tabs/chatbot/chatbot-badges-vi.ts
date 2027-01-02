'use client';

import {
  AbuseRestrictionLevel,
  AdminChatbotSessionsSortBy,
  ChatAgentChannelScope,
  ChatAgentPresenceStatus,
  ChatAttachmentType,
  ChatChannel,
  ChatCompensationActionType,
  ChatComplaintCategory,
  ChatErpVerificationStatus,
  ChatHandoverEventType,
  ChatImageProofCategory,
  ChatIntegrityChainReason,
  ChatModelRoutingTier,
  ChatPriorityTier,
  ChatQualityLabel,
  ChatResolvedByRole,
  ChatSessionDekStatus,
  ChatSessionStatus,
  ConversationalIntentCategory,
  CustomerLegitimacyVerdict,
  DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
  ErpReceiptCrossCheckMatchStatus,
  OrderReturnEligibilityReason,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptOcrMode,
  ReceiptVerificationOutcome,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  VerifiedOrderProofMatchedBy,
  DamageProofElaAdvisoryFlag,
  DamageProofSkuMatchVerdict,
  FrustrationLevel,
  OmnichannelPlatform,
  getOmnichannelPlatformPolicyMeta,
  normalizeOmnichannelPlatform,
  type ChatMessageDto,
  type ChatReceiptAttachment,
  type ChatSessionDto,
  type ChatSessionIntegrityAuditDto,
  type CustomerOrderProfile,
  type OrderReturnPolicyEvaluation,
  type SizeExchangeSessionContext,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import {
  formatVnd,
} from '@/lib/admin-format';
import {
  type HandoverRiskLevel,
  computeSlaBadgeInfo,
  formatDateTimeVi,
  formatMaskedAccountLast4,
  sanitizeSafeTransactionRef,
  type AdminProjectedAttachment,
  type AdminProjectedVerifiedOrderContext,
  normalizeChatSessionDispatchMode,
  isClosedChatSessionStatus,
  normalizeFrustrationLevelValue,
} from './chatbot-permissions-sla';

export const CHAT_CHANNEL_LABELS_VI: Record<ChatChannel, string> = {
  [ChatChannel.STOREFRONT]: 'Storefront Khách hàng',
  [ChatChannel.ADMIN_MCP]: 'Trợ lý Điều hành TryVibe AI',
  [ChatChannel.PARTNER]: 'Đối tác B2B',
};

export const CHAT_CHANNEL_SHORT_VI: Record<ChatChannel, string> = {
  [ChatChannel.STOREFRONT]: 'Storefront',
  [ChatChannel.ADMIN_MCP]: 'TryVibe AI Điều hành',
  [ChatChannel.PARTNER]: 'Đối tác B2B',
};

export const CHAT_STATUS_LABELS_VI: Record<ChatSessionStatus, string> = {
  [ChatSessionStatus.ACTIVE]: 'AI đang hoạt động',
  [ChatSessionStatus.WAITING_EVIDENCE]: 'Chờ bổ sung ảnh',
  [ChatSessionStatus.ESCALATED_TO_HUMAN]: 'Chờ nhân viên tiếp quản',
  [ChatSessionStatus.AGENT_HANDLING]: 'Nhân viên đang hỗ trợ',
  [ChatSessionStatus.AUTO_RESOLVED]: 'AI đã tự giải quyết',
  [ChatSessionStatus.RESOLVED]: 'Đã đóng phiên',
  [ChatSessionStatus.FLAGGED_ABUSE]: 'Gắn cờ Lạm dụng',
  [ChatSessionStatus.ARCHIVED]: 'Đã lưu trữ (90d)',
};

export const CHAT_QUALITY_LABELS_VI: Record<ChatQualityLabel, string> = {
  [ChatQualityLabel.CHINH_XAC]: 'Chính xác (Đạt chuẩn)',
  [ChatQualityLabel.AO_GIAC]: 'Ảo giác (Hallucination)',
  [ChatQualityLabel.THIEU_TRI_THUC_RAG]: 'Thiếu tri thức RAG',
  [ChatQualityLabel.SAI_CHINH_SACH]: 'Sai chính sách / Quy trình',
};

export const CHAT_HANDOVER_EVENT_LABELS_VI: Record<ChatHandoverEventType, string> = {
  [ChatHandoverEventType.USER_REQUESTED]: 'Khách hàng yêu cầu gặp nhân viên',
  [ChatHandoverEventType.AUTO_LOW_CONFIDENCE]: 'Tự động bàn giao (Độ tin cậy thấp)',
  [ChatHandoverEventType.AUTO_FRUSTRATION_RMA]: 'Tự động bàn giao (Khiếu nại / RMA)',
  [ChatHandoverEventType.AUTO_MAX_TURNS_UNRESOLVED]:
    'Thoát hiểm: Quá 3 lượt chưa giải quyết',
  [ChatHandoverEventType.AUTO_HIGH_VALUE_ORDER]:
    'Thoát hiểm: Đơn hàng giá trị cao (≥ 5 triệu)',
  [ChatHandoverEventType.AUTO_ERP_DISCREPANCY_CONFIRMED]:
    'ERP xác nhận sự cố (Đã thanh toán nhưng hủy đơn)',
  [ChatHandoverEventType.AUTO_RESOLVED_BY_AI]:
    'AI tự giải quyết & đóng phiên (Nhánh A)',
  [ChatHandoverEventType.EVIDENCE_REQUESTED]:
    'AI yêu cầu bổ sung ảnh minh chứng (Nhánh B)',
  [ChatHandoverEventType.COMPENSATION_EXECUTED]:
    'Đã xác nhận đền bù 1-chạm (Đơn & Voucher)',
  [ChatHandoverEventType.AGENT_CLAIMED]: 'Nhân viên đã tiếp quản (Khóa AI)',
  [ChatHandoverEventType.AGENT_TRANSFERRED]: 'Chuyển phiên sang nhân viên khác',
  [ChatHandoverEventType.RELEASED_TO_AI]: 'Trả phiên lại cho AI tự động',
  [ChatHandoverEventType.SESSION_RESOLVED]: 'Đã giải quyết & Đóng phiên',
  [ChatHandoverEventType.FORCE_CLOSED]: 'Buộc đóng phiên (Kiểm duyệt)',
  [ChatHandoverEventType.AUTO_ASSIGNED_ROUND_ROBIN]: 'Tự phân bổ Round-Robin',
  [ChatHandoverEventType.EVIDENCE_REMINDER_SENT]: 'Đã tự nhắc bổ sung ảnh (15p)',
  [ChatHandoverEventType.AUTO_CLOSED_INACTIVE]: 'Tự đóng gọn do hết hạn chờ',
  [ChatHandoverEventType.SLA_WARNING_TRIGGERED]: 'Cảnh báo SLA sắp quá hạn (< 2p)',
  [ChatHandoverEventType.ABUSE_SESSION_LOCKED]:
    'Tự động khóa phiên do spam/giả mạo chứng từ',
  [ChatHandoverEventType.AUTO_ASSIGNED_DIRECT_PUSH]:
    'Tự động phân công chuyên viên trực tuyến',
  [ChatHandoverEventType.AUTO_REASSIGNED_SLA_TIMEOUT]:
    'Tự động điều chuyển do quá hạn SLA 3 phút',
};

export const CHAT_AGENT_PRESENCE_LABELS_VI: Record<
  ChatAgentPresenceStatus,
  string
> = {
  [ChatAgentPresenceStatus.ONLINE]: 'Trực tuyến',
  [ChatAgentPresenceStatus.AWAY]: 'Tạm nghỉ',
  [ChatAgentPresenceStatus.OFFLINE]: 'Ngoại tuyến',
};

export const CHAT_AGENT_PRESENCE_DESCRIPTIONS_VI: Record<
  ChatAgentPresenceStatus,
  string
> = {
  [ChatAgentPresenceStatus.ONLINE]: 'Đang nhận ca tự động',
  [ChatAgentPresenceStatus.AWAY]: 'Tạm nghỉ không nhận ca tự động mới',
  [ChatAgentPresenceStatus.OFFLINE]: 'Ngoại tuyến',
};

export const CHAT_AGENT_CHANNEL_SCOPE_LABELS_VI: Record<
  ChatAgentChannelScope,
  string
> = {
  [ChatAgentChannelScope.STOREFRONT_ONLY]: 'Chỉ Storefront',
  [ChatAgentChannelScope.ALL_CHANNELS]: 'Đa kênh (Tất cả)',
};


export function getAgentPresenceBadgeClasses(
  status: ChatAgentPresenceStatus,
  darkMode: boolean,
): string {
  switch (status) {
    case ChatAgentPresenceStatus.ONLINE:
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case ChatAgentPresenceStatus.AWAY:
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/75 text-amber-200'
        : 'border-amber-600/40 bg-amber-50 text-amber-900';
    case ChatAgentPresenceStatus.OFFLINE:
    default:
      return darkMode
        ? 'border-[#B08A4A]/25 bg-[#231912] text-[#C2B3A3]'
        : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#7A6A5B]';
  }
}


export const CHAT_PII_LABELS_VI: Record<string, string> = {
  EMAIL: 'Email',
  PHONE: 'SĐT',
  ADDRESS: 'Địa chỉ',
  CCCD: 'CCCD/CMND',
  BANK_CARD: 'Thẻ ngân hàng',
  BANK_ACCOUNT: 'STK ngân hàng',
  BANK_BALANCE: 'Số dư tài khoản',
};

export const RECEIPT_FORENSICS_VERDICT_LABELS_VI: Record<
  ReceiptForensicsVerdict,
  string
> = {
  [ReceiptForensicsVerdict.CLEAN]: 'Hợp lệ (Sạch)',
  [ReceiptForensicsVerdict.DUPLICATE_RECEIPT]: 'Trùng biên lai (pHash)',
  [ReceiptForensicsVerdict.EXIF_SUSPICIOUS]: 'Nghi vấn EXIF',
  [ReceiptForensicsVerdict.AMOUNT_MISMATCH]: 'Lệch số tiền',
  [ReceiptForensicsVerdict.UNVERIFIED_OFFLINE]: 'Chưa OCR (Offline)',
  [ReceiptForensicsVerdict.IMAGE_QUALITY_POOR]:
    'Ảnh mờ / thiếu sáng — cần chụp lại',
  [ReceiptForensicsVerdict.NON_RECEIPT_IMAGE]: 'Không phải biên lai',
  [ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT]: 'Biên lai thiếu thông tin',
  [ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH]: 'Khớp đối soát ERP',
  [ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT]: 'Nghi giả mạo / tái dùng',
  [ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED]: 'CCCD/Giấy tờ đã che mờ',
};

export const VERIFIED_ORDER_MATCHED_BY_LABELS_VI: Record<
  VerifiedOrderProofMatchedBy,
  string
> = {
  [VerifiedOrderProofMatchedBy.ORDER_CODE]: 'Mã đơn hàng',
  [VerifiedOrderProofMatchedBy.RECEIPT_NUMBER]: 'Số biên lai (BL)',
  [VerifiedOrderProofMatchedBy.EINVOICE_NUMBER]: 'Số hóa đơn điện tử',
  [VerifiedOrderProofMatchedBy.RECEIPT_TOKEN]: 'Mã QR biên lai',
  [VerifiedOrderProofMatchedBy.TRANSFER_MEMO]: 'Nội dung chuyển khoản',
};

export const ORDER_RETURN_ELIGIBILITY_REASON_LABELS_VI: Record<
  OrderReturnEligibilityReason,
  string
> = {
  [OrderReturnEligibilityReason.ELIGIBLE]: 'Đủ điều kiện đổi trả',
  [OrderReturnEligibilityReason.WINDOW_EXPIRED]: 'Quá hạn đổi trả',
  [OrderReturnEligibilityReason.NOT_DELIVERED_YET]: 'Đơn chưa giao thành công',
  [OrderReturnEligibilityReason.ORDER_CANCELLED]: 'Đơn hàng đã hủy',
  [OrderReturnEligibilityReason.NO_RETURNABLE_ITEMS]:
    'Không có sản phẩm áp dụng đổi trả',
  [OrderReturnEligibilityReason.FULLY_CLAIMED_BY_RMA]:
    'Đã dùng hết số lượng đổi trả',
  [OrderReturnEligibilityReason.ORDER_NOT_FOUND]: 'Chưa tìm thấy đơn hàng',
};

export const SIZE_EXCHANGE_RESOLUTION_STATUS_LABELS_VI: Record<
  SizeExchangeResolutionStatus,
  string
> = {
  [SizeExchangeResolutionStatus.READY_TO_EXCHANGE]:
    'Sẵn sàng đổi size (Còn hàng)',
  [SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION]:
    'Chờ khách chọn sản phẩm',
  [SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK]:
    'Size muốn đổi tạm hết hàng',
  [SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY]:
    'Freesize / Đã chạm biên size',
  [SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW]: 'Quá hạn đổi size',
  [SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA]:
    'Đã có yêu cầu đổi/trả (RMA)',
  [SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED]:
    'Đơn hàng chưa giao xong',
  [SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS]:
    'Chưa có đơn hàng đã giao',
};

export const SIZE_EXCHANGE_FIT_DIRECTION_LABELS_VI: Record<
  SizeExchangeFitDirection,
  string
> = {
  [SizeExchangeFitDirection.LARGER]: 'Mặc chật (Tăng size)',
  [SizeExchangeFitDirection.SMALLER]: 'Mặc rộng (Giảm size)',
  [SizeExchangeFitDirection.EXACT]: 'Chỉ định size cụ thể',
};

export interface AdminSizeExchangeWindowDisplay {
  label: string;
  tone: 'ok' | 'urgent' | 'expired';
}

export function formatAdminSizeExchangeWindowVi(
  ctx: Pick<
    SizeExchangeSessionContext,
    | 'resolutionStatus'
    | 'remainingReturnDays'
    | 'daysSinceDelivery'
    | 'exchangeWindowDays'
  >,
): AdminSizeExchangeWindowDisplay | null {
  const windowDays =
    typeof ctx.exchangeWindowDays === 'number' &&
    Number.isFinite(ctx.exchangeWindowDays) &&
    ctx.exchangeWindowDays > 0
      ? Math.round(ctx.exchangeWindowDays)
      : 7;

  if (
    typeof ctx.daysSinceDelivery === 'number' &&
    Number.isFinite(ctx.daysSinceDelivery) &&
    Math.round(ctx.daysSinceDelivery) > windowDays
  ) {
    const overdueDays = Math.round(ctx.daysSinceDelivery) - windowDays;
    return {
      label: `Quá hạn ${overdueDays} ngày`,
      tone: 'expired',
    };
  }

  if (
    typeof ctx.remainingReturnDays === 'number' &&
    Number.isFinite(ctx.remainingReturnDays) &&
    Math.round(ctx.remainingReturnDays) < 0
  ) {
    return {
      label: `Quá hạn ${Math.abs(Math.round(ctx.remainingReturnDays))} ngày`,
      tone: 'expired',
    };
  }

  if (
    ctx.resolutionStatus ===
    SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW
  ) {
    return {
      label: 'Quá hạn đổi size',
      tone: 'expired',
    };
  }

  if (
    typeof ctx.remainingReturnDays === 'number' &&
    Number.isFinite(ctx.remainingReturnDays)
  ) {
    const rounded = Math.round(ctx.remainingReturnDays);
    if (rounded === 0) {
      return {
        label: 'Hạn cuối hôm nay',
        tone: 'urgent',
      };
    }
    return {
      label: `Còn ${rounded} ngày`,
      tone: rounded <= 2 ? 'urgent' : 'ok',
    };
  }

  if (
    typeof ctx.daysSinceDelivery === 'number' &&
    Number.isFinite(ctx.daysSinceDelivery)
  ) {
    const remaining = windowDays - Math.round(ctx.daysSinceDelivery);
    if (remaining === 0) {
      return {
        label: 'Hạn cuối hôm nay',
        tone: 'urgent',
      };
    }
    return {
      label: `Còn ${remaining} ngày`,
      tone: remaining <= 2 ? 'urgent' : 'ok',
    };
  }

  return null;
}

export function getSizeExchangeStatusBadgeClasses(
  status: SizeExchangeResolutionStatus,
  darkMode: boolean,
): string {
  switch (status) {
    case SizeExchangeResolutionStatus.READY_TO_EXCHANGE:
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case SizeExchangeResolutionStatus.ALREADY_HAS_ACTIVE_RMA:
      return darkMode
        ? 'border-[#EBCF8F]/50 bg-[#B08A4A]/25 text-[#EBCF8F]'
        : 'border-[#B08A4A]/50 bg-[#F4EBDA] text-[#7D5B22]';
    case SizeExchangeResolutionStatus.TARGET_SIZE_OUT_OF_STOCK:
    case SizeExchangeResolutionStatus.OUT_OF_EXCHANGE_WINDOW:
      return darkMode
        ? 'border-rose-400/55 bg-rose-950/80 text-rose-200'
        : 'border-rose-600/45 bg-rose-50 text-rose-800';
    case SizeExchangeResolutionStatus.FREESIZE_OR_BOUNDARY:
    case SizeExchangeResolutionStatus.ORDER_NOT_DELIVERED:
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/75 text-amber-200'
        : 'border-amber-600/45 bg-amber-50 text-amber-900';
    case SizeExchangeResolutionStatus.NEEDS_ITEM_SELECTION:
    case SizeExchangeResolutionStatus.NO_DELIVERED_ORDERS:
    default:
      return darkMode
        ? 'border-[#B08A4A]/35 bg-[#231912] text-[#EBD9B4]'
        : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#6B5436]';
  }
}

export function formatRedactedRegionLabelVi(region: string): string {
  const upper = region.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!upper) return 'Thông tin nhạy cảm';
  if (upper.includes('QR')) return 'QR định danh';
  if (
    upper.includes('PORTRAIT') ||
    upper.includes('FACE') ||
    upper.includes('AVATAR') ||
    upper.includes('HEADSHOT')
  ) {
    return 'Ảnh chân dung';
  }
  if (
    upper.includes('FULL_CARD') ||
    upper.includes('SENSITIVE_ID_CARD') ||
    upper.includes('ID_CARD_BODY')
  ) {
    return 'Toàn bộ mặt thẻ CCCD/CMND';
  }
  if (
    upper.includes('CCCD') ||
    upper.includes('CMND') ||
    upper.includes('NATIONAL_ID') ||
    upper.includes('ID_NUMBER') ||
    upper.includes('CITIZEN_ID')
  ) {
    return 'Số CCCD';
  }
  if (upper.includes('PHONE') || upper.includes('SDT')) return 'SĐT';
  if (
    upper.includes('STK') ||
    upper.includes('BANK_ACCOUNT') ||
    upper.includes('ACCOUNT_PREFIX') ||
    upper.includes('ACCOUNT_NO') ||
    upper.includes('ACCOUNT_NUMBER')
  ) {
    return 'Phần đầu STK';
  }
  if (upper.includes('BALANCE') || upper.includes('SO_DU')) {
    return 'Số dư tài khoản';
  }
  if (upper.includes('CARD')) return 'Số thẻ ngân hàng';
  if (upper.includes('EMAIL')) return 'Email';
  if (upper.includes('ADDRESS') || upper.includes('DIA_CHI')) return 'Địa chỉ';
  if (upper.includes('MRZ') || upper.includes('PASSPORT')) {
    return 'Mã giấy tờ tùy thân';
  }
  return region.trim();
}

export const CHAT_PRIORITY_TIER_LABELS_VI: Record<ChatPriorityTier, string> = {
  [ChatPriorityTier.URGENT]: 'KHẨN',
  [ChatPriorityTier.HIGH]: 'CAO',
  [ChatPriorityTier.MEDIUM]: 'TB',
  [ChatPriorityTier.LOW]: 'THẤP',
};

export const CHAT_ERP_STATUS_LABELS_VI: Record<
  ChatErpVerificationStatus,
  string
> = {
  [ChatErpVerificationStatus.MATCHED_OK]: 'ERP trùng khớp',
  [ChatErpVerificationStatus.PAID_BUT_CANCELLED]: 'ERP: PAID vs CANCELLED',
  [ChatErpVerificationStatus.AMOUNT_MISMATCH]: 'ERP: Lệch số tiền',
  [ChatErpVerificationStatus.UNVERIFIED]: 'ERP: Chưa đối chiếu',
};

export const CHAT_COMPLAINT_CATEGORY_LABELS_VI: Record<
  ChatComplaintCategory,
  string
> = {
  [ChatComplaintCategory.PAID_BUT_CANCELLED]: 'Lỗi trừ tiền nhưng hủy đơn',
  [ChatComplaintCategory.PAYMENT_DISPUTE]: 'Tranh chấp thanh toán',
  [ChatComplaintCategory.DAMAGE_RMA]: 'Hàng lỗi / Đổi trả RMA',
  [ChatComplaintCategory.SHIPPING_DELAY]: 'Trễ giao hàng / Vận đơn',
  [ChatComplaintCategory.SIZE_EXCHANGE]: 'Đổi size / Phom dáng',
  [ChatComplaintCategory.GENERAL]: 'Hỗ trợ CSKH chung',
};

export const CHAT_COMPENSATION_ACTION_LABELS_VI: Record<
  ChatCompensationActionType,
  string
> = {
  [ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER]:
    'Khôi phục đơn (CONFIRMED) + Cấp Voucher',
  [ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER]:
    'Hoàn tiền thanh toán trễ + Cấp Voucher',
  [ChatCompensationActionType.VOUCHER_ONLY]: 'Chỉ cấp Voucher xin lỗi',
  [ChatCompensationActionType.MANUAL_REVIEW]: 'Xem xét thủ công',
};

export const ADMIN_CHATBOT_SORT_OPTIONS: ReadonlyArray<{
  value: AdminChatbotSessionsSortBy;
  label: string;
}> = [
  {
    value: AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO,
    label: 'Ưu tiên + SLA cũ nhất trước',
  },
  {
    value: AdminChatbotSessionsSortBy.NEWEST,
    label: 'Mới nhất',
  },
  {
    value: AdminChatbotSessionsSortBy.OLDEST,
    label: 'Cũ nhất',
  },
];

export const CHAT_ATTACHMENT_TYPE_LABELS_VI: Record<
  ChatAttachmentType,
  string
> = {
  [ChatAttachmentType.BANK_RECEIPT]: 'Chứng từ thanh toán',
  [ChatAttachmentType.DAMAGE_PROOF]: 'Ảnh sản phẩm thực tế',
  [ChatAttachmentType.AUTO]: 'Ảnh đính kèm (Tự nhận diện)',
};

export const RECEIPT_OCR_MODE_LABELS_VI: Record<ReceiptOcrMode, string> = {
  [ReceiptOcrMode.SKIPPED]: 'Bỏ qua OCR',
  [ReceiptOcrMode.RAPIDOCR_ONNX_CPU]: 'RapidOCR CPU',
  [ReceiptOcrMode.FALLBACK_OFFLINE]: 'Offline Fallback',
};

export const HANDOVER_RISK_LEVEL_LABELS_VI: Record<HandoverRiskLevel, string> =
  {
    LOW: 'Rủi ro Thấp',
    MEDIUM: 'Rủi ro Trung bình',
    HIGH: 'Rủi ro Cao',
  };

export function getPriorityTierBadgeClasses(
  tier: ChatPriorityTier,
  darkMode: boolean,
): string {
  switch (tier) {
    case ChatPriorityTier.URGENT:
      return darkMode
        ? 'border-rose-400/70 bg-rose-600/90 text-white'
        : 'border-rose-600 bg-rose-600 text-white';
    case ChatPriorityTier.HIGH:
      return darkMode
        ? 'border-amber-400/65 bg-amber-500/25 text-amber-200'
        : 'border-amber-600/50 bg-amber-100 text-amber-900';
    case ChatPriorityTier.MEDIUM:
      return darkMode
        ? 'border-[#EBCF8F]/45 bg-[#B08A4A]/25 text-[#EBCF8F]'
        : 'border-[#B08A4A]/50 bg-[#F4EBDA] text-[#7D5B22]';
    case ChatPriorityTier.LOW:
    default:
      return darkMode
        ? 'border-slate-400/35 bg-slate-800/70 text-slate-200'
        : 'border-slate-400/40 bg-slate-100 text-slate-700';
  }
}

export function getErpStatusBadgeClasses(
  status: ChatErpVerificationStatus,
  darkMode: boolean,
): string {
  switch (status) {
    case ChatErpVerificationStatus.PAID_BUT_CANCELLED:
      return darkMode
        ? 'border-rose-400/65 bg-rose-950/85 text-rose-200'
        : 'border-rose-600/50 bg-rose-100 text-rose-900';
    case ChatErpVerificationStatus.AMOUNT_MISMATCH:
      return darkMode
        ? 'border-amber-400/60 bg-amber-950/80 text-amber-200'
        : 'border-amber-600/45 bg-amber-100 text-amber-900';
    case ChatErpVerificationStatus.MATCHED_OK:
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/70 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case ChatErpVerificationStatus.UNVERIFIED:
    default:
      return darkMode
        ? 'border-[#B08A4A]/35 bg-[#231912] text-[#C2B3A3]'
        : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#7A6A5B]';
  }
}


export function getRiskLevelBadgeClasses(
  riskLevel: HandoverRiskLevel,
  darkMode: boolean,
): string {
  switch (riskLevel) {
    case 'HIGH':
      return darkMode
        ? 'border-rose-400/60 bg-rose-950/85 text-rose-200'
        : 'border-rose-600/45 bg-rose-100 text-rose-900';
    case 'MEDIUM':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/75 text-amber-200'
        : 'border-amber-600/40 bg-amber-100 text-amber-900';
    case 'LOW':
    default:
      return darkMode
        ? 'border-emerald-400/45 bg-emerald-950/65 text-emerald-200'
        : 'border-emerald-600/35 bg-emerald-50 text-emerald-800';
  }
}

export const RAG_PROMOTE_CATEGORIES = [
  { value: 'policy_rma', label: 'Chính sách Đổi/Trả (policy_rma)' },
  { value: 'fabric_care', label: 'Bảo quản Vải (fabric_care)' },
  { value: 'sizing', label: 'Bảng Size & Phom (sizing)' },
  { value: 'operations_sop', label: 'SOP Kho vận (operations_sop)' },
  { value: 'privacy_tryon', label: 'Quyền riêng tư Try-On (privacy_tryon)' },
  { value: 'FAQ_POLICY', label: 'FAQ / Chính sách chung (FAQ_POLICY)' },
] as const;

export function getStatusBadgeClasses(
  status: ChatSessionStatus,
  darkMode: boolean,
): string {
  switch (status) {
    case ChatSessionStatus.ESCALATED_TO_HUMAN:
      return darkMode
        ? 'border-rose-400/50 bg-rose-950/75 text-rose-200'
        : 'border-rose-500/40 bg-rose-50 text-rose-800';
    case ChatSessionStatus.WAITING_EVIDENCE:
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/75 text-amber-200'
        : 'border-amber-500/45 bg-amber-50 text-amber-900';
    case ChatSessionStatus.AGENT_HANDLING:
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/70 text-emerald-200'
        : 'border-emerald-600/35 bg-emerald-50 text-emerald-800';
    case ChatSessionStatus.AUTO_RESOLVED:
      return darkMode
        ? 'border-teal-400/45 bg-teal-950/70 text-teal-200'
        : 'border-teal-600/35 bg-teal-50 text-teal-800';
    case ChatSessionStatus.ACTIVE:
      return darkMode
        ? 'border-[#EBCF8F]/40 bg-[#B08A4A]/20 text-[#EBCF8F]'
        : 'border-[#B08A4A]/40 bg-[#F4EBDA] text-[#7D5B22]';
    case ChatSessionStatus.FLAGGED_ABUSE:
      return darkMode
        ? 'border-red-500/60 bg-red-950/85 text-red-200'
        : 'border-red-600/45 bg-red-50 text-red-800';
    case ChatSessionStatus.RESOLVED:
      return darkMode
        ? 'border-sky-400/35 bg-sky-950/60 text-sky-200'
        : 'border-sky-600/30 bg-sky-50 text-sky-800';
    case ChatSessionStatus.ARCHIVED:
    default:
      return darkMode
        ? 'border-[#B08A4A]/20 bg-[#231912] text-[#C2B3A3]'
        : 'border-[#B08A4A]/25 bg-[#FBF7EF] text-[#7A6A5B]';
  }
}


// ---------------------------------------------------------------------------
// Stage 4: Receipt Reconciliation, Queue Verdict Badges & PII-Safe Helpers
// ---------------------------------------------------------------------------

export type ReceiptAmountDeltaTone = 'match' | 'warn' | 'danger' | 'neutral';

export interface ReceiptAmountDeltaDisplay {
  text: string;
  tone: ReceiptAmountDeltaTone;
}

export type AdminReceiptOutcomeBadgeTone = 'emerald' | 'amber' | 'sky' | 'rose';

export interface AdminReceiptOutcomeBadge {
  outcome: ReceiptVerificationOutcome;
  label: string;
  title: string;
  tone: AdminReceiptOutcomeBadgeTone;
}

export type AdminReceiptOutcomeBadgeInput = Pick<
  ChatSessionDto,
  | 'receiptVerificationOutcome'
  | 'receiptVerificationSummary'
  | 'abuseRestrictionLevel'
  | 'erpReceiptCrossCheck'
> & {
  handoverSummary?: ChatSessionDto['handoverSummary'];
  abuseStrikeSnapshot?: ChatSessionDto['abuseStrikeSnapshot'];
};

export interface AdminReceiptReconciliationView {
  visible: boolean;
  outcomeBadge: AdminReceiptOutcomeBadge | null;
  extractedAmountVnd: number | null;
  expectedOrderTotalVnd: number | null;
  amountDeltaVnd: number | null;
  extractedAmountText: string;
  expectedOrderTotalText: string;
  matchedOrderCode: string | null;
  delta: ReceiptAmountDeltaDisplay;
  bankOrWalletName: string | null;
  maskedReceiverAccount: string | null;
  transactionRef: string | null;
  clarificationTurnsUsed: number;
  maxClarificationTurns: number;
  clarificationProgressText: string;
  summaryTextVi: string | null;
  customerExplanation: string | null;
  riskAlerts: string[];
}

export type AdminAttachmentVerdictBadgeTone =
  | 'emerald'
  | 'amber'
  | 'orange'
  | 'rose'
  | 'red'
  | 'indigo'
  | 'slate';

export interface AdminAttachmentVerdictBadge {
  label: string;
  title: string;
  tone: AdminAttachmentVerdictBadgeTone;
  isDamageProof: boolean;
}


export function formatReceiptAmountDeltaVi(
  deltaVnd: number | null | undefined,
  matchStatus?: ErpReceiptCrossCheckMatchStatus | null,
): ReceiptAmountDeltaDisplay {
  const isVerifiedMatchStatus =
    matchStatus === ErpReceiptCrossCheckMatchStatus.EXACT_MATCH ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.MATCHED ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP;

  if (deltaVnd === null || deltaVnd === undefined || !Number.isFinite(deltaVnd)) {
    if (isVerifiedMatchStatus) {
      return { text: 'Khớp 0₫ (Hợp lệ)', tone: 'match' };
    }
    return { text: 'Chưa xác định', tone: 'neutral' };
  }
  const rounded = Math.round(deltaVnd);
  if (rounded === 0) {
    return { text: 'Khớp 0₫ (Hợp lệ)', tone: 'match' };
  }
  if (rounded > 0) {
    return { text: `+${formatVnd(rounded)}`, tone: 'warn' };
  }
  return { text: `-${formatVnd(Math.abs(rounded))}`, tone: 'danger' };
}

export function getReceiptAmountDeltaBadgeClasses(
  tone: ReceiptAmountDeltaTone,
  darkMode: boolean,
): string {
  switch (tone) {
    case 'match':
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case 'warn':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/80 text-amber-200'
        : 'border-amber-600/45 bg-amber-100 text-amber-900';
    case 'danger':
      return darkMode
        ? 'border-rose-400/60 bg-rose-950/85 text-rose-200'
        : 'border-rose-600/45 bg-rose-100 text-rose-900';
    case 'neutral':
    default:
      return darkMode
        ? 'border-[#B08A4A]/35 bg-[#231912] text-[#C2B3A3]'
        : 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41]';
  }
}

export function getAdminReceiptOutcomeBadgeClasses(
  tone: AdminReceiptOutcomeBadgeTone,
  darkMode: boolean,
): string {
  switch (tone) {
    case 'emerald':
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case 'amber':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/80 text-amber-200'
        : 'border-amber-600/45 bg-amber-100 text-amber-900';
    case 'sky':
      return darkMode
        ? 'border-sky-400/50 bg-sky-950/75 text-sky-200'
        : 'border-sky-600/40 bg-sky-50 text-sky-800';
    case 'rose':
    default:
      return darkMode
        ? 'border-rose-400/60 bg-rose-950/85 text-rose-200'
        : 'border-rose-600/45 bg-rose-100 text-rose-900';
  }
}

function inferOutcomeFromMatchStatus(
  matchStatus: ErpReceiptCrossCheckMatchStatus | null | undefined,
  latestVerdict?: ReceiptForensicsVerdict | null,
): ReceiptVerificationOutcome | null {
  if (
    latestVerdict === ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT ||
    latestVerdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT
  ) {
    return ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED;
  }
  switch (matchStatus) {
    case ErpReceiptCrossCheckMatchStatus.EXACT_MATCH:
    case ErpReceiptCrossCheckMatchStatus.MATCHED:
      return ReceiptVerificationOutcome.VERIFIED_MATCH;
    case ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP:
      return ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED;
    case ErpReceiptCrossCheckMatchStatus.AMOUNT_DISCREPANCY:
    case ErpReceiptCrossCheckMatchStatus.AMOUNT_MISMATCH:
      return ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW;
    case ErpReceiptCrossCheckMatchStatus.DUPLICATE_TX_REF:
      return ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED;
    case ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER:
    case ErpReceiptCrossCheckMatchStatus.RECEIVER_MISMATCH:
    case ErpReceiptCrossCheckMatchStatus.STALE_RECEIPT:
    case ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND:
    case ErpReceiptCrossCheckMatchStatus.ORDER_NOT_FOUND_OR_MISSING:
    case ErpReceiptCrossCheckMatchStatus.UNVERIFIED_ORDER_OWNERSHIP:
    case ErpReceiptCrossCheckMatchStatus.ERP_UNAVAILABLE:
    case ErpReceiptCrossCheckMatchStatus.UNVERIFIED:
      return ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED;
    case ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE:
    default:
      return null;
  }
}

export function getAdminReceiptOutcomeBadge(
  session: AdminReceiptOutcomeBadgeInput,
): AdminReceiptOutcomeBadge | null {
  const summary =
    session.receiptVerificationSummary ??
    session.handoverSummary?.receiptVerificationSummary ??
    null;

  const abuseLevel =
    session.abuseRestrictionLevel ??
    summary?.abuseRestrictionLevel ??
    session.abuseStrikeSnapshot?.restrictionLevel ??
    AbuseRestrictionLevel.NONE;

  const explicitOutcome =
    session.receiptVerificationOutcome ?? summary?.outcome ?? null;

  if (
    explicitOutcome === ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED ||
    abuseLevel === AbuseRestrictionLevel.SESSION_LOCKED
  ) {
    return {
      outcome: ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
      label: '⛔ Chặn chứng từ lỗi/spam',
      title:
        summary?.summaryTextVi ||
        'Phiên bị chặn hoặc khóa do chứng từ lỗi, nghi giả mạo hoặc spam lặp lại',
      tone: 'rose',
    };
  }

  const effectiveOutcome =
    explicitOutcome ??
    inferOutcomeFromMatchStatus(
      summary?.matchStatus ?? session.erpReceiptCrossCheck?.matchStatus,
      summary?.latestVerdict,
    );

  if (!effectiveOutcome) return null;

  switch (effectiveOutcome) {
    case ReceiptVerificationOutcome.VERIFIED_MATCH:
      return {
        outcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
        label: '✓ Bill khớp đơn',
        title:
          summary?.summaryTextVi ||
          'Biên lai chuyển khoản khớp chính xác số tiền và đơn hàng trên ERP',
        tone: 'emerald',
      };
    case ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED:
      return {
        outcome: ReceiptVerificationOutcome.ALREADY_PAID_AUTO_RESOLVED,
        label: '✓ Đã thanh toán ERP',
        title:
          summary?.summaryTextVi ||
          'Đơn hàng đã ghi nhận thanh toán thành công trên ERP và tự giải quyết',
        tone: 'emerald',
      };
    case ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW:
      return {
        outcome: ReceiptVerificationOutcome.AMOUNT_DISCREPANCY_REVIEW,
        label: '⚠ Bill lệch tiền',
        title:
          summary?.summaryTextVi ||
          'Phát hiện chênh lệch số tiền giữa biên lai và giá trị đơn hàng trên ERP',
        tone: 'amber',
      };
    case ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED:
      return {
        outcome: ReceiptVerificationOutcome.MANUAL_VERIFY_NEEDED,
        label: '🔍 Cần đối soát tay',
        title:
          summary?.summaryTextVi ||
          'Chưa thể xác minh tự động hoàn toàn — cần chuyên viên kiểm tra đối soát thủ công',
        tone: 'sky',
      };
    case ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED:
      return {
        outcome: ReceiptVerificationOutcome.FRAUD_OR_ABUSE_BLOCKED,
        label: '⛔ Chặn chứng từ lỗi/spam',
        title:
          summary?.summaryTextVi ||
          'Phiên bị chặn do chứng từ lỗi, nghi giả mạo hoặc spam lặp lại',
        tone: 'rose',
      };
    default:
      return null;
  }
}

export function buildAdminReceiptReconciliationView(
  session: ChatSessionDto,
  attachments?: readonly ChatReceiptAttachment[],
): AdminReceiptReconciliationView {
  const summary =
    session.receiptVerificationSummary ??
    session.handoverSummary?.receiptVerificationSummary ??
    null;

  const bankReceiptAttachments = (attachments ?? []).filter((att) => {
    if (att.imageCategory) {
      return att.imageCategory === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF;
    }
    return att.attachmentType === ChatAttachmentType.BANK_RECEIPT;
  });
  const latestBankReceipt =
    bankReceiptAttachments.length > 0
      ? [...bankReceiptAttachments].sort((a, b) => {
          const ta = Date.parse(a.createdAt);
          const tb = Date.parse(b.createdAt);
          if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
            return ta - tb;
          }
          return 0;
        })[bankReceiptAttachments.length - 1] ?? null
      : null;

  const crossCheck =
    latestBankReceipt?.erpReceiptCrossCheck ??
    session.erpReceiptCrossCheck ??
    null;
  const extraction = latestBankReceipt?.receiptExtraction ?? null;

  const abuseLevel =
    session.abuseRestrictionLevel ??
    summary?.abuseRestrictionLevel ??
    session.abuseStrikeSnapshot?.restrictionLevel ??
    AbuseRestrictionLevel.NONE;

  const latestVerdict =
    summary?.latestVerdict ?? latestBankReceipt?.forensicsVerdict ?? null;
  const matchStatus = summary?.matchStatus ?? crossCheck?.matchStatus ?? null;
  const outcomeBadge = getAdminReceiptOutcomeBadge(session);

  const visible = Boolean(
    summary ||
      session.receiptVerificationOutcome ||
      (session.erpReceiptCrossCheck &&
        session.erpReceiptCrossCheck.matchStatus !==
          ErpReceiptCrossCheckMatchStatus.NOT_APPLICABLE) ||
      latestBankReceipt ||
      abuseLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN ||
      abuseLevel === AbuseRestrictionLevel.SESSION_LOCKED,
  );

  const verifiedOrder =
    session.verifiedOrderContext ??
    session.handoverSummary?.verifiedOrderContext ??
    latestBankReceipt?.verifiedOrderContext ??
    null;

  const latestBankExt = latestBankReceipt as AdminProjectedAttachment | null;
  const verifiedOrderExt =
    verifiedOrder as AdminProjectedVerifiedOrderContext | null;

  const extractedAmountVnd =
    summary?.extractedAmountVnd ??
    crossCheck?.extractedAmountVnd ??
    extraction?.extractedAmountVnd ??
    latestBankExt?.ocrAmountVnd ??
    latestBankReceipt?.ocrExtracted?.detectedAmountVnd ??
    verifiedOrder?.extractedAmountVnd ??
    null;

  const expectedOrderTotalVnd =
    summary?.expectedOrderTotalVnd ??
    crossCheck?.expectedOrderTotalVnd ??
    latestBankReceipt?.expectedAmountVnd ??
    (verifiedOrder?.matched ? verifiedOrder.grandTotalVnd : null) ??
    (summary
      ? null
      : (session.orderTotalVnd ??
          session.handoverSummary?.orderTotalVnd ??
          null));

  const explicitDelta =
    summary?.amountDeltaVnd ??
    crossCheck?.amountDeltaVnd ??
    latestBankExt?.reconciliationDiffVnd ??
    verifiedOrderExt?.reconciliationDiffVnd ??
    latestBankReceipt?.amountDiscrepancyVnd ??
    verifiedOrder?.amountDiffVnd ??
    (verifiedOrder?.matched && verifiedOrder.amountMatched === true ? 0 : null);

  const amountDeltaVnd =
    explicitDelta !== null
      ? explicitDelta
      : extractedAmountVnd !== null && expectedOrderTotalVnd !== null
        ? Math.round(extractedAmountVnd - expectedOrderTotalVnd)
        : matchStatus === ErpReceiptCrossCheckMatchStatus.EXACT_MATCH ||
            matchStatus === ErpReceiptCrossCheckMatchStatus.MATCHED ||
            matchStatus === ErpReceiptCrossCheckMatchStatus.ALREADY_PAID_IN_ERP
          ? 0
          : null;

  const matchedOrderCode =
    [
      summary?.matchedOrderCode,
      crossCheck?.matchedOrderCode,
      latestBankExt?.matchedOrderCode,
      verifiedOrder?.matched ? verifiedOrder.orderCode : null,
      extraction?.extractedOrderCode,
      latestBankReceipt?.orderCode,
      latestBankReceipt?.ocrExtracted?.detectedOrderCode,
      latestBankExt?.extractedOrderRefs?.[0],
      session.handoverSummary?.orderCode,
      session.attributedOrderCode,
    ]
      .map((code) => (code ?? '').replace(/^#+/, '').trim())
      .find((code) => code.length > 0) ?? null;

  const bankOrWalletName =
    [
      summary?.bankOrWalletName,
      extraction?.bankOrWalletName,
      latestBankReceipt?.ocrExtracted?.detectedBankName,
    ]
      .map((name) => (name ?? '').trim())
      .find((name) => name.length > 0) ?? null;

  const maskedReceiverAccount =
    formatMaskedAccountLast4(summary?.receiverAccountLast4) ??
    formatMaskedAccountLast4(extraction?.receiverAccountLast4) ??
    formatMaskedAccountLast4(
      latestBankReceipt?.ocrExtracted?.maskedAccountHints?.[0],
    ) ??
    null;

  const transactionRef =
    sanitizeSafeTransactionRef(summary?.transactionRef) ??
    sanitizeSafeTransactionRef(extraction?.transactionRef) ??
    sanitizeSafeTransactionRef(latestBankReceipt?.ocrExtracted?.detectedTxRef) ??
    null;

  const clarificationTurnsUsed = Math.max(
    0,
    Math.round(
      summary?.clarificationTurnsUsed ?? session.evidenceClarificationTurns ?? 0,
    ),
  );
  const maxClarificationTurns = Math.max(
    1,
    Math.round(
      summary?.maxClarificationTurns ?? DEFAULT_MAX_RECEIPT_CLARIFICATION_TURNS,
    ),
  );
  const clarificationProgressText = `${clarificationTurnsUsed}/${maxClarificationTurns} lượt`;

  const riskAlertsSet = new Set<string>();
  const addAlert = (label: string) => {
    riskAlertsSet.add(label);
  };

  if (matchStatus === ErpReceiptCrossCheckMatchStatus.DUPLICATE_TX_REF) {
    addAlert('Trùng mã giao dịch đơn khác');
  }
  if (
    matchStatus === ErpReceiptCrossCheckMatchStatus.WRONG_RECEIVER ||
    matchStatus === ErpReceiptCrossCheckMatchStatus.RECEIVER_MISMATCH ||
    crossCheck?.receiverVerified === false
  ) {
    addAlert('Sai tài khoản thụ hưởng');
  }
  if (matchStatus === ErpReceiptCrossCheckMatchStatus.STALE_RECEIPT) {
    addAlert('Biên lai cũ trước ngày tạo đơn');
  }
  if (
    latestVerdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT ||
    bankReceiptAttachments.some(
      (att) =>
        Boolean(att.duplicateOfAttachmentId) ||
        att.forensicsVerdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT,
    )
  ) {
    addAlert('Trùng ảnh pHash');
  }
  if (
    latestVerdict === ReceiptForensicsVerdict.EXIF_SUSPICIOUS ||
    bankReceiptAttachments.some(
      (att) =>
        att.exifSuspicious ||
        att.forensicsVerdict === ReceiptForensicsVerdict.EXIF_SUSPICIOUS,
    )
  ) {
    addAlert('Nghi vấn chỉnh sửa EXIF');
  }
  if (
    latestVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE ||
    extraction?.documentClass === ReceiptDocumentClass.NON_RECEIPT_IMAGE
  ) {
    addAlert('Ảnh không phải biên lai ngân hàng');
  }
  if (abuseLevel === AbuseRestrictionLevel.UPLOAD_COOLDOWN) {
    addAlert('Đang hạn chế spam/tải tệp');
  }
  if (abuseLevel === AbuseRestrictionLevel.SESSION_LOCKED) {
    addAlert('Phiên bị khóa do vi phạm lặp lại');
  }

  return {
    visible,
    outcomeBadge,
    extractedAmountVnd,
    expectedOrderTotalVnd,
    amountDeltaVnd,
    extractedAmountText:
      extractedAmountVnd !== null
        ? formatVnd(extractedAmountVnd)
        : 'Chưa đọc được',
    expectedOrderTotalText:
      expectedOrderTotalVnd !== null
        ? formatVnd(expectedOrderTotalVnd)
        : 'Chưa xác định',
    matchedOrderCode,
    delta: formatReceiptAmountDeltaVi(amountDeltaVnd, matchStatus),
    bankOrWalletName,
    maskedReceiverAccount,
    transactionRef,
    clarificationTurnsUsed,
    maxClarificationTurns,
    clarificationProgressText,
    summaryTextVi: summary?.summaryTextVi?.trim() || null,
    customerExplanation: summary?.customerExplanation?.trim() || null,
    riskAlerts: Array.from(riskAlertsSet),
  };
}

export function getAdminAttachmentVerdictBadge(
  attachment: ChatReceiptAttachment,
): AdminAttachmentVerdictBadge {
  const category = attachment.imageCategory ?? null;

  // 1. SENSITIVE_ID_CARD / SENSITIVE_ID_REDACTED (highest priority — never mislabel as damage/receipt)
  if (
    category === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    attachment.forensicsVerdict === ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED
  ) {
    return {
      label: '🔒 CCCD/Giấy tờ đã che mờ',
      title:
        'Phát hiện giấy tờ tùy thân (CCCD/CMND) — hệ thống đã tự động che mờ bảo mật',
      tone: 'amber',
      isDamageProof: false,
    };
  }

  // 2. INVALID_OR_UNREADABLE (or non-receipt image when not classified as garment/payment)
  if (
    category === ChatImageProofCategory.INVALID_OR_UNREADABLE ||
    (!category &&
      attachment.forensicsVerdict === ReceiptForensicsVerdict.NON_RECEIPT_IMAGE)
  ) {
    return {
      label: '⚠️ Chưa đúng chứng từ',
      title:
        attachment.forensicsVerdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR
          ? 'Ảnh quá mờ hoặc không đọc được thông tin — chưa đúng chứng từ mua hàng'
          : 'Ảnh tải lên không phải hóa đơn, biên lai hay ảnh sản phẩm hợp lệ',
      tone: 'orange',
      isDamageProof: false,
    };
  }

  // 3. GARMENT_PHOTO (or legacy DAMAGE_PROOF without conflicting category)
  if (
    category === ChatImageProofCategory.GARMENT_PHOTO ||
    (!category && attachment.attachmentType === ChatAttachmentType.DAMAGE_PROOF)
  ) {
    if (attachment.forensicsVerdict === ReceiptForensicsVerdict.EXIF_SUSPICIOUS) {
      return {
        label: 'Ảnh sản phẩm thực tế · Nghi EXIF',
        title:
          'Ảnh sản phẩm thực tế có dấu hiệu chỉnh sửa EXIF — cần soát lại',
        tone: 'rose',
        isDamageProof: true,
      };
    }
    if (
      attachment.forensicsVerdict === ReceiptForensicsVerdict.DUPLICATE_RECEIPT
    ) {
      return {
        label: 'Ảnh sản phẩm thực tế · Trùng ảnh',
        title: 'Ảnh sản phẩm thực tế trùng pHash với ảnh trước đó',
        tone: 'rose',
        isDamageProof: true,
      };
    }
    if (
      attachment.forensicsVerdict === ReceiptForensicsVerdict.IMAGE_QUALITY_POOR
    ) {
      return {
        label: 'Ảnh sản phẩm thực tế · Ảnh mờ',
        title: 'Ảnh sản phẩm thực tế mờ hoặc thiếu sáng — cần chụp lại',
        tone: 'orange',
        isDamageProof: true,
      };
    }
    return {
      label: 'Ảnh sản phẩm thực tế',
      title: 'Hình ảnh sản phẩm thực tế do khách hàng đính kèm',
      tone: 'indigo',
      isDamageProof: true,
    };
  }

  // 4. PAYMENT_OR_RECEIPT_PROOF & verdict-driven receipt classification
  switch (attachment.forensicsVerdict) {
    case ReceiptForensicsVerdict.NON_RECEIPT_IMAGE:
      return {
        label: '⚠️ Chưa đúng chứng từ',
        title:
          'Ảnh tải lên không phải chứng từ thanh toán ngân hàng hoặc ví điện tử',
        tone: 'orange',
        isDamageProof: false,
      };
    case ReceiptForensicsVerdict.AMBIGUOUS_RECEIPT: {
      const extAtt = attachment as AdminProjectedAttachment;
      if (
        category === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF &&
        extAtt.isIncompleteOrCropped === false
      ) {
        const isZeroDiff = extAtt.reconciliationDiffVnd === 0;
        return {
          label: isZeroDiff
            ? '✓ Chứng từ thanh toán · Khớp đơn'
            : '✓ Chứng từ thanh toán',
          title:
            'Chứng từ thanh toán hợp lệ đã trích xuất OCR đầy đủ trước khi che PII',
          tone: 'emerald',
          isDamageProof: false,
        };
      }
      return {
        label: 'Thiếu thông tin / cắt góc',
        title:
          'Ảnh chứng từ thiếu thông tin bắt buộc (số tiền, trạng thái GD hoặc mã đơn) hoặc bị cắt góc',
        tone: 'amber',
        isDamageProof: false,
      };
    }
    case ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH:
      return {
        label: '✓ Chứng từ thanh toán · Khớp đơn',
        title:
          'Chứng từ thanh toán đã được đối chiếu khớp chính xác với dữ liệu đơn hàng',
        tone: 'emerald',
        isDamageProof: false,
      };
    case ReceiptForensicsVerdict.AMOUNT_MISMATCH:
      return {
        label: '⚠ Lệch số tiền',
        title:
          'Số tiền trên chứng từ thanh toán không khớp giá trị đơn hàng trên hệ thống',
        tone: 'amber',
        isDamageProof: false,
      };
    case ReceiptForensicsVerdict.FORGED_OR_REUSED_RECEIPT:
      return {
        label: '⛔ Giả mạo / tái sử dụng',
        title:
          'Cảnh báo chứng từ có dấu hiệu giả mạo, sai tài khoản nhận hoặc tái sử dụng mã giao dịch',
        tone: 'red',
        isDamageProof: false,
      };
    case ReceiptForensicsVerdict.DUPLICATE_RECEIPT:
      return {
        label: '⛔ Trùng ảnh pHash',
        title:
          'Phát hiện ảnh chứng từ trùng lặp (pHash) với một chứng từ đã tải lên trước đó',
        tone: 'rose',
        isDamageProof: false,
      };
    case ReceiptForensicsVerdict.EXIF_SUSPICIOUS:
      return {
        label: '⚠ Nghi chỉnh sửa EXIF',
        title:
          'Metadata EXIF có dấu hiệu chỉnh sửa qua phần mềm xử lý ảnh',
        tone: 'rose',
        isDamageProof: false,
      };
    case ReceiptForensicsVerdict.IMAGE_QUALITY_POOR:
      return {
        label: 'Ảnh mờ / thiếu sáng',
        title: 'Chất lượng ảnh quá mờ, thiếu sáng hoặc trống — cần chụp lại',
        tone: 'orange',
        isDamageProof: false,
      };
    case ReceiptForensicsVerdict.CLEAN:
      return {
        label: '✓ Chứng từ thanh toán',
        title: 'Chứng từ thanh toán đã vượt qua kiểm định chất lượng và an toàn ảnh',
        tone: 'emerald',
        isDamageProof: false,
      };
    case ReceiptForensicsVerdict.UNVERIFIED_OFFLINE:
    default:
      if (category === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF) {
        return {
          label: '✓ Chứng từ thanh toán',
          title: 'Chứng từ thanh toán đang chờ đối soát chi tiết',
          tone: 'emerald',
          isDamageProof: false,
        };
      }
      return {
        label:
          RECEIPT_FORENSICS_VERDICT_LABELS_VI[
            ReceiptForensicsVerdict.UNVERIFIED_OFFLINE
          ],
        title: 'Chưa thể trích xuất tự động (Offline) — cần đối soát thủ công',
        tone: 'slate',
        isDamageProof: false,
      };
  }
}

export function getAdminAttachmentVerdictBadgeClasses(
  tone: AdminAttachmentVerdictBadgeTone,
  darkMode: boolean,
): string {
  switch (tone) {
    case 'emerald':
      return darkMode
        ? 'border-emerald-400/45 bg-emerald-950/70 text-emerald-200'
        : 'border-emerald-600/35 bg-emerald-50 text-emerald-800';
    case 'red':
      return darkMode
        ? 'border-red-500/60 bg-red-950/85 text-red-200'
        : 'border-red-600/45 bg-red-50 text-red-800';
    case 'rose':
      return darkMode
        ? 'border-rose-400/55 bg-rose-950/80 text-rose-200'
        : 'border-rose-600/40 bg-rose-50 text-rose-800';
    case 'amber':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/75 text-amber-200'
        : 'border-amber-600/40 bg-amber-50 text-amber-900';
    case 'orange':
      return darkMode
        ? 'border-orange-400/55 bg-orange-950/75 text-orange-200'
        : 'border-orange-600/40 bg-orange-50 text-orange-900';
    case 'indigo':
      return darkMode
        ? 'border-indigo-400/45 bg-indigo-950/65 text-indigo-200'
        : 'border-indigo-600/35 bg-indigo-50 text-indigo-800';
    case 'slate':
    default:
      return darkMode
        ? 'border-slate-400/40 bg-slate-900/70 text-slate-200'
        : 'border-slate-400/45 bg-slate-100 text-slate-700';
  }
}

export type AdminCustomerLegitimacyBadgeTone =
  | 'emerald'
  | 'amber'
  | 'rose'
  | 'slate';

export interface AdminCustomerLegitimacyBadge {
  verdict: CustomerLegitimacyVerdict;
  label: string;
  summaryText: string | null;
  title: string;
  tone: AdminCustomerLegitimacyBadgeTone;
  totalOrders: number;
  returnEligibleOrdersCount: number;
}

export function getAdminCustomerLegitimacyBadge(
  profile: CustomerOrderProfile | null | undefined,
  verdict?: CustomerLegitimacyVerdict | null,
): AdminCustomerLegitimacyBadge | null {
  const effectiveVerdict = verdict ?? profile?.legitimacyVerdict ?? null;
  if (!effectiveVerdict) {
    return null;
  }

  const totalOrders = Math.max(
    0,
    Math.round(profile?.totalOrders ?? profile?.recentOrders?.length ?? 0),
  );
  const returnEligibleOrdersCount = Math.max(
    0,
    Math.round(
      profile?.returnEligibleOrdersCount ??
        profile?.recentOrders?.filter((o) => o.returnEligible).length ??
        0,
    ),
  );
  const summaryText = profile
    ? `${totalOrders} đơn · ${returnEligibleOrdersCount} đơn đủ điều kiện đổi trả`
    : null;

  switch (effectiveVerdict) {
    case CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER:
    case CustomerLegitimacyVerdict.LEGITIMATE_HAS_ORDERS: {
      const displayOrders = Math.max(1, totalOrders);
      return {
        verdict: effectiveVerdict,
        label: `✓ Khách có ${displayOrders} đơn thật`,
        summaryText,
        title:
          effectiveVerdict === CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER
            ? `Đã xác thực chủ đơn trên hệ thống (${displayOrders} đơn hàng thật)`
            : `Tài khoản khách hàng có lịch sử ${displayOrders} đơn hàng thật trên hệ thống`,
        tone: 'emerald',
        totalOrders,
        returnEligibleOrdersCount,
      };
    }
    case CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM:
      return {
        verdict: effectiveVerdict,
        label: '⚠ Tài khoản 0 đơn hàng',
        summaryText,
        title:
          'Tài khoản đăng nhập hiện tại chưa ghi nhận đơn hàng nào nhưng phát sinh yêu cầu liên quan đến đơn hàng/khiếu nại',
        tone: 'amber',
        totalOrders,
        returnEligibleOrdersCount,
      };
    case CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER:
      return {
        verdict: effectiveVerdict,
        label: '⛔ Mã đơn không thuộc tài khoản',
        summaryText,
        title:
          'Mã đơn hàng khách cung cấp không tồn tại hoặc không thuộc quyền sở hữu của tài khoản hiện tại',
        tone: 'rose',
        totalOrders,
        returnEligibleOrdersCount,
      };
    case CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD:
      return {
        verdict: effectiveVerdict,
        label: '⛔ Nghi vấn spam / giả mạo',
        summaryText,
        title:
          'Phát hiện dấu hiệu spam khiếu nại lặp lại hoặc giả mạo chứng từ đơn hàng',
        tone: 'rose',
        totalOrders,
        returnEligibleOrdersCount,
      };
    case CustomerLegitimacyVerdict.UNVERIFIED_GUEST_ORDER_CLAIM:
      return {
        verdict: effectiveVerdict,
        label: 'Khách vãng lai chưa xác thực',
        summaryText,
        title:
          'Khách chưa đăng nhập và chưa xác thực mã đơn hàng qua OTP 6 số',
        tone: 'slate',
        totalOrders,
        returnEligibleOrdersCount,
      };
    case CustomerLegitimacyVerdict.GENERAL_INQUIRY:
    default:
      return {
        verdict: CustomerLegitimacyVerdict.GENERAL_INQUIRY,
        label: 'Tư vấn chung',
        summaryText,
        title: 'Hội thoại tư vấn sản phẩm, kích cỡ hoặc chính sách chung',
        tone: 'slate',
        totalOrders,
        returnEligibleOrdersCount,
      };
  }
}

export function getAdminCustomerLegitimacyBadgeClasses(
  tone: AdminCustomerLegitimacyBadgeTone,
  darkMode: boolean,
): string {
  switch (tone) {
    case 'emerald':
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case 'amber':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/80 text-amber-200'
        : 'border-amber-600/45 bg-amber-100 text-amber-900';
    case 'rose':
      return darkMode
        ? 'border-rose-400/60 bg-rose-950/85 text-rose-200'
        : 'border-rose-600/45 bg-rose-100 text-rose-900';
    case 'slate':
    default:
      return darkMode
        ? 'border-slate-400/40 bg-slate-900/75 text-slate-200'
        : 'border-slate-400/45 bg-slate-100 text-slate-700';
  }
}


export interface SessionAutoDispatchBadgeMeta {
  label: '⚡ Tự động phân công' | '⚡ Điều chuyển SLA';
  mode: 'AUTO_ASSIGNED' | 'SLA_REASSIGNED';
  title: string;
}

export function resolveSessionAutoDispatchBadge(
  session:
    | (Pick<ChatSessionDto, 'status'> & {
        dispatchMode?: string | null;
        slaReassignCount?: number | null;
      })
    | null
    | undefined,
  options?: { includeClosed?: boolean },
): SessionAutoDispatchBadgeMeta | null {
  if (!session) return null;
  if (!options?.includeClosed && isClosedChatSessionStatus(session.status)) {
    return null;
  }
  const mode = normalizeChatSessionDispatchMode(session.dispatchMode);
  if (
    mode === 'SLA_REASSIGNED' ||
    (mode === 'AUTO_ASSIGNED' &&
      typeof session.slaReassignCount === 'number' &&
      session.slaReassignCount > 0)
  ) {
    return {
      label: '⚡ Điều chuyển SLA',
      mode: 'SLA_REASSIGNED',
      title: 'Tự động điều chuyển do quá hạn SLA 3 phút chưa mở đọc',
    };
  }
  if (mode === 'AUTO_ASSIGNED') {
    return {
      label: '⚡ Tự động phân công',
      mode: 'AUTO_ASSIGNED',
      title:
        'Phiên được tự động phân công trực tiếp — chuyên viên có thể phản hồi ngay không cần bấm Tiếp nhận',
    };
  }
  return null;
}

export function getAutoDispatchBadgeClasses(
  mode: 'AUTO_ASSIGNED' | 'SLA_REASSIGNED',
  darkMode: boolean,
): string {
  if (mode === 'SLA_REASSIGNED') {
    return darkMode
      ? 'border-amber-400/60 bg-amber-950/80 text-amber-200'
      : 'border-amber-600/50 bg-amber-50 text-amber-900';
  }
  return darkMode
    ? 'border-[#EBCF8F]/60 bg-[#B08A4A]/25 text-[#EBCF8F]'
    : 'border-[#B08A4A]/65 bg-[#F4EBDA] text-[#5C431C]';
}


// ---------------------------------------------------------------------------
// CSKH Workspace Redesign: Friendly Vietnamese Labels & Pure UX Helpers
// ---------------------------------------------------------------------------

export const CHAT_STATUS_FRIENDLY_VI: Record<ChatSessionStatus, string> = {
  [ChatSessionStatus.ACTIVE]: 'AI đang tiếp khách',
  [ChatSessionStatus.WAITING_EVIDENCE]: 'Chờ khách gửi ảnh',
  [ChatSessionStatus.ESCALATED_TO_HUMAN]: 'Cần nhân viên hỗ trợ',
  [ChatSessionStatus.AGENT_HANDLING]: 'Đang hỗ trợ trực tiếp',
  [ChatSessionStatus.AUTO_RESOLVED]: 'AI đã xử lý xong',
  [ChatSessionStatus.RESOLVED]: 'Đã hoàn tất',
  [ChatSessionStatus.FLAGGED_ABUSE]: 'Đã khóa (Lạm dụng)',
  [ChatSessionStatus.ARCHIVED]: 'Đã lưu trữ',
};


export function formatUnreadCountBadge(
  count: number | null | undefined,
): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count)) {
    return null;
  }
  const normalized = Math.floor(count);
  if (normalized <= 0) {
    return null;
  }
  if (normalized >= 100) {
    return '99+';
  }
  return String(normalized);
}

export function formatResolvedRoleBadge(
  session: Pick<ChatSessionDto, 'status' | 'resolvedByRole'>,
): string {
  if (
    session.status === ChatSessionStatus.AUTO_RESOLVED ||
    session.resolvedByRole === ChatResolvedByRole.SYSTEM_AI
  ) {
    return 'AI đã xử lý xong';
  }
  if (session.resolvedByRole === ChatResolvedByRole.SUPER_ADMIN) {
    return '✓ Đã hoàn tất · Admin';
  }
  if (session.resolvedByRole === ChatResolvedByRole.ORDER_STAFF) {
    return '✓ Đã hoàn tất · CSKH';
  }
  return '✓ Đã hoàn tất';
}


export interface CompactSessionCardBadge {
  key: string;
  label: string;
  tone: 'emerald' | 'amber' | 'rose' | 'sky' | 'neutral';
  title?: string;
}

function getStatusCompactBadgeTone(
  status: ChatSessionStatus,
): CompactSessionCardBadge['tone'] {
  switch (status) {
    case ChatSessionStatus.ESCALATED_TO_HUMAN:
    case ChatSessionStatus.FLAGGED_ABUSE:
      return 'rose';
    case ChatSessionStatus.WAITING_EVIDENCE:
      return 'amber';
    case ChatSessionStatus.AGENT_HANDLING:
    case ChatSessionStatus.AUTO_RESOLVED:
      return 'emerald';
    case ChatSessionStatus.ACTIVE:
    case ChatSessionStatus.RESOLVED:
      return 'sky';
    case ChatSessionStatus.ARCHIVED:
    default:
      return 'neutral';
  }
}

export function selectCompactSessionCardBadges(
  session: ChatSessionDto,
  nowMs?: number,
): CompactSessionCardBadge[] {
  const badges: CompactSessionCardBadge[] = [];

  // Closed / resolved sessions NEVER display pending action badges
  // (e.g. "🔍 Cần đối soát tay", SLA countdown/breach, "Chờ ảnh").
  if (isClosedChatSessionStatus(session.status)) {
    const isResolvedLike =
      session.status === ChatSessionStatus.RESOLVED ||
      session.status === ChatSessionStatus.AUTO_RESOLVED;
    const statusLabel = isResolvedLike
      ? formatResolvedRoleBadge(session)
      : (CHAT_STATUS_FRIENDLY_VI[session.status] ??
        CHAT_STATUS_LABELS_VI[session.status]);

    badges.push({
      key: 'status',
      label: statusLabel,
      tone: isResolvedLike
        ? 'emerald'
        : getStatusCompactBadgeTone(session.status),
      title: CHAT_STATUS_LABELS_VI[session.status],
    });

    if (session.compensationResult) {
      badges.push({
        key: 'compensation',
        label: '✓ Đã đền bù',
        tone: 'emerald',
        title: session.compensationResult.voucherCode
          ? `Đã đền bù · Voucher ${session.compensationResult.voucherCode} (${formatVnd(session.compensationResult.voucherAmountVnd)})`
          : 'Đã hoàn tất xác nhận đền bù',
      });
    }

    return badges.slice(0, 3);
  }

  badges.push({
    key: 'status',
    label:
      CHAT_STATUS_FRIENDLY_VI[session.status] ??
      CHAT_STATUS_LABELS_VI[session.status],
    tone: getStatusCompactBadgeTone(session.status),
    title: CHAT_STATUS_LABELS_VI[session.status],
  });

  const slaInfo = computeSlaBadgeInfo(session, nowMs);
  if (slaInfo && (slaInfo.tone === 'breached' || slaInfo.tone === 'urgent')) {
    badges.push({
      key: 'sla',
      label: slaInfo.label,
      tone: slaInfo.tone === 'breached' ? 'rose' : 'amber',
      title: slaInfo.title,
    });
  }

  const receiptOutcome = getAdminReceiptOutcomeBadge(session);
  if (receiptOutcome) {
    badges.push({
      key: 'receipt',
      label: receiptOutcome.label,
      tone: receiptOutcome.tone,
      title: receiptOutcome.title,
    });
  }

  if (session.compensationResult) {
    badges.push({
      key: 'compensation',
      label: '✓ Đã đền bù',
      tone: 'emerald',
      title: session.compensationResult.voucherCode
        ? `Đã đền bù · Voucher ${session.compensationResult.voucherCode} (${formatVnd(session.compensationResult.voucherAmountVnd)})`
        : 'Đã hoàn tất xác nhận đền bù',
    });
  }

  return badges.slice(0, 3);
}

export function getCompactSessionCardBadgeClasses(
  tone: CompactSessionCardBadge['tone'],
  darkMode: boolean,
): string {
  switch (tone) {
    case 'emerald':
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case 'amber':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/80 text-amber-200'
        : 'border-amber-600/45 bg-amber-50 text-amber-900';
    case 'rose':
      return darkMode
        ? 'border-rose-400/60 bg-rose-950/85 text-rose-200'
        : 'border-rose-600/45 bg-rose-50 text-rose-800';
    case 'sky':
      return darkMode
        ? 'border-sky-400/50 bg-sky-950/75 text-sky-200'
        : 'border-sky-600/35 bg-sky-50 text-sky-800';
    case 'neutral':
    default:
      return darkMode
        ? 'border-[#B08A4A]/25 bg-[#231912] text-[#C2B3A3]'
        : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#7A6A5B]';
  }
}


// ---------------------------------------------------------------------------
// Stage 4: Atomic RAG Rule Cards (RULE_*) & Verified ERP Cross-Check Dossier
// ---------------------------------------------------------------------------

export const RAG_ATOMIC_RULE_CARD_LABELS_VI: Record<string, string> = {
  RULE_PROOF_VALIDATION: 'Kiểm định chứng từ & Bảo vệ PII',
  RULE_RETURN_EXCHANGE_POLICY: 'Chính sách đổi trả 7/14 ngày & Flash Sale',
  RULE_SIZE_EXCHANGE_POLICY: 'Chính sách đổi size tự động & tồn kho',
  RULE_ORDER_MISMATCH_TROUBLESHOOTING: 'Xử lý lệch tiền / chưa khớp mã đơn',
  RULE_HUMAN_HANDOVER_SOP: 'Quy trình bàn giao chuyên viên CSKH',
};

export interface AppliedRagRuleCardDescriptor {
  ruleId: string;
  labelVi: string;
  source: 'ORDER_PROOF' | 'RAG_CITATION' | 'POLICY_COPILOT';
}

const RULE_ID_PREFIX_RE = /^RULE_[A-Z0-9_]{2,90}$/;

function normalizeCandidateRuleId(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return RULE_ID_PREFIX_RE.test(upper) ? upper : null;
}

export function formatRagAtomicRuleLabelVi(
  ruleId: string,
  fallbackTitle?: string | null,
): string {
  const normalized = ruleId.trim().toUpperCase();
  if (RAG_ATOMIC_RULE_CARD_LABELS_VI[normalized]) {
    return RAG_ATOMIC_RULE_CARD_LABELS_VI[normalized];
  }
  if (typeof fallbackTitle === 'string' && fallbackTitle.trim().length > 0) {
    return fallbackTitle.trim();
  }
  return normalized.replace(/^RULE_/, '').replace(/_/g, ' ');
}

export function extractAppliedRagRuleCards(params: {
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  messages?: readonly ChatMessageDto[];
  suggestedPolicies?: ReadonlyArray<{ docId: string; title?: string | null }>;
}): AppliedRagRuleCardDescriptor[] {
  const byRuleId = new Map<string, AppliedRagRuleCardDescriptor>();

  for (const rawId of params.verifiedOrderContext?.appliedRuleIds ?? []) {
    const ruleId = normalizeCandidateRuleId(rawId);
    if (!ruleId || byRuleId.has(ruleId)) continue;
    byRuleId.set(ruleId, {
      ruleId,
      labelVi: formatRagAtomicRuleLabelVi(ruleId),
      source: 'ORDER_PROOF',
    });
  }

  for (const msg of params.messages ?? []) {
    for (const cit of msg.ragCitations ?? []) {
      const ruleId =
        normalizeCandidateRuleId(cit.docId) ??
        normalizeCandidateRuleId(cit.sourceId);
      if (!ruleId || byRuleId.has(ruleId)) continue;
      byRuleId.set(ruleId, {
        ruleId,
        labelVi: formatRagAtomicRuleLabelVi(ruleId, cit.title),
        source: 'RAG_CITATION',
      });
    }
  }

  for (const pol of params.suggestedPolicies ?? []) {
    const ruleId = normalizeCandidateRuleId(pol.docId);
    if (!ruleId || byRuleId.has(ruleId)) continue;
    byRuleId.set(ruleId, {
      ruleId,
      labelVi: formatRagAtomicRuleLabelVi(ruleId, pol.title),
      source: 'POLICY_COPILOT',
    });
  }

  return Array.from(byRuleId.values()).slice(0, 8);
}

export interface RemainingReturnDaysBadgeInfo {
  label: string;
  tone: 'emerald' | 'amber' | 'rose' | 'neutral';
  remainingDays: number | null;
}

export function formatRemainingReturnDaysBadge(
  returnPolicy: OrderReturnPolicyEvaluation | null | undefined,
): RemainingReturnDaysBadgeInfo | null {
  if (!returnPolicy) return null;

  if (returnPolicy.reasonCode === OrderReturnEligibilityReason.ORDER_CANCELLED) {
    return {
      label: 'Đơn đã hủy / hoàn tiền',
      tone: 'rose',
      remainingDays: null,
    };
  }

  const explicitRemaining =
    typeof returnPolicy.remainingReturnDays === 'number' &&
    Number.isFinite(returnPolicy.remainingReturnDays)
      ? Math.round(returnPolicy.remainingReturnDays)
      : returnPolicy.daysSinceDelivery !== null
        ? Math.round(returnPolicy.windowDays - returnPolicy.daysSinceDelivery)
        : null;

  if (explicitRemaining === null) {
    if (
      returnPolicy.reasonCode === OrderReturnEligibilityReason.NOT_DELIVERED_YET
    ) {
      return {
        label: `Chưa giao (hạn ${returnPolicy.windowDays} ngày)`,
        tone: 'neutral',
        remainingDays: null,
      };
    }
    return {
      label: `Hạn ${returnPolicy.windowDays} ngày`,
      tone: 'neutral',
      remainingDays: null,
    };
  }

  if (explicitRemaining > 0) {
    return {
      label: `Còn ${explicitRemaining} ngày đổi trả`,
      tone: explicitRemaining <= 2 ? 'amber' : 'emerald',
      remainingDays: explicitRemaining,
    };
  }

  if (explicitRemaining === 0) {
    return {
      label: 'Hạn cuối đổi trả hôm nay',
      tone: 'amber',
      remainingDays: 0,
    };
  }

  return {
    label: `Quá hạn ${Math.abs(explicitRemaining)} ngày`,
    tone: 'rose',
    remainingDays: explicitRemaining,
  };
}

export function getRemainingReturnDaysBadgeClasses(
  tone: RemainingReturnDaysBadgeInfo['tone'],
  darkMode: boolean,
): string {
  switch (tone) {
    case 'emerald':
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case 'amber':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/80 text-amber-200'
        : 'border-amber-600/45 bg-amber-50 text-amber-900';
    case 'rose':
      return darkMode
        ? 'border-rose-400/60 bg-rose-950/85 text-rose-200'
        : 'border-rose-600/45 bg-rose-50 text-rose-800';
    case 'neutral':
    default:
      return darkMode
        ? 'border-[#B08A4A]/30 bg-[#231912] text-[#C2B3A3]'
        : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#7A6A5B]';
  }
}

export interface OrderProofAmountCheckView {
  matched: boolean;
  extractedAmountVnd: number;
  grandTotalVnd: number;
  amountDiffVnd: number;
  extractedAmountText: string;
  grandTotalText: string;
  diffBadgeText: string;
  tone: 'emerald' | 'amber' | 'rose';
}

export function formatOrderProofAmountCheckVi(
  context: VerifiedOrderProofContext | null | undefined,
): OrderProofAmountCheckView | null {
  if (!context || !context.matched) return null;
  const extCtx = context as AdminProjectedVerifiedOrderContext;
  const grandTotal =
    typeof context.grandTotalVnd === 'number' &&
    Number.isFinite(context.grandTotalVnd)
      ? Math.round(context.grandTotalVnd)
      : null;
  const explicitDiff =
    typeof extCtx.reconciliationDiffVnd === 'number' &&
    Number.isFinite(extCtx.reconciliationDiffVnd)
      ? Math.round(extCtx.reconciliationDiffVnd)
      : typeof context.amountDiffVnd === 'number' &&
          Number.isFinite(context.amountDiffVnd)
        ? Math.round(context.amountDiffVnd)
        : null;
  const extracted =
    typeof context.extractedAmountVnd === 'number' &&
    Number.isFinite(context.extractedAmountVnd)
      ? Math.round(context.extractedAmountVnd)
      : grandTotal !== null && explicitDiff !== null
        ? grandTotal + explicitDiff
        : null;
  if (extracted === null || grandTotal === null) {
    return null;
  }

  const diff =
    explicitDiff !== null ? explicitDiff : Math.round(extracted - grandTotal);
  const matched =
    typeof context.amountMatched === 'boolean'
      ? context.amountMatched
      : Math.abs(diff) === 0;

  if (matched || diff === 0) {
    return {
      matched: true,
      extractedAmountVnd: extracted,
      grandTotalVnd: grandTotal,
      amountDiffVnd: 0,
      extractedAmountText: formatVnd(extracted),
      grandTotalText: formatVnd(grandTotal),
      diffBadgeText: '✓ Khớp đúng 0₫ (Hợp lệ)',
      tone: 'emerald',
    };
  }

  if (diff < 0) {
    return {
      matched: false,
      extractedAmountVnd: extracted,
      grandTotalVnd: grandTotal,
      amountDiffVnd: diff,
      extractedAmountText: formatVnd(extracted),
      grandTotalText: formatVnd(grandTotal),
      diffBadgeText: `⚠ Thiếu -${formatVnd(Math.abs(diff))}`,
      tone: 'rose',
    };
  }

  return {
    matched: false,
    extractedAmountVnd: extracted,
    grandTotalVnd: grandTotal,
    amountDiffVnd: diff,
    extractedAmountText: formatVnd(extracted),
    grandTotalText: formatVnd(grandTotal),
    diffBadgeText: `⚠ Dư +${formatVnd(diff)}`,
    tone: 'amber',
  };
}

// ---------------------------------------------------------------------------
// Adaptive Multi-Tier Model Router & Conversational Intent Telemetry (Admin :3001)
// ---------------------------------------------------------------------------

export const CHAT_MODEL_ROUTING_TIER_LABELS_VI: Record<
  ChatModelRoutingTier,
  string
> = {
  [ChatModelRoutingTier.TIER_0_SOCIAL]: 'Tầng 0 · Xã giao nhanh',
  [ChatModelRoutingTier.TIER_1_FAST]: 'Tầng 1 · Phản hồi nhanh',
  [ChatModelRoutingTier.TIER_2_REASONING]: 'Tầng 2 · Suy luận chuyên sâu',
};

export const CONVERSATIONAL_INTENT_LABELS_VI: Record<
  ConversationalIntentCategory,
  string
> = {
  [ConversationalIntentCategory.SMALL_TALK_GREETING]: 'Chào hỏi xã giao',
  [ConversationalIntentCategory.SMALL_TALK_THANKS_ACK]: 'Cảm ơn / xác nhận',
  [ConversationalIntentCategory.SMALL_TALK_FAREWELL]: 'Tạm biệt',
  [ConversationalIntentCategory.PRODUCT_OR_SIZE_INQUIRY]:
    'Tư vấn sản phẩm & size',
  [ConversationalIntentCategory.ORDER_OR_RMA_SUPPORT]:
    'Hỗ trợ đơn hàng / RMA',
  [ConversationalIntentCategory.POLICY_OR_STORE_FAQ]: 'Chính sách & FAQ',
  [ConversationalIntentCategory.GENERAL_STYLING_INQUIRY]: 'Tư vấn phối đồ',
};

export const CHAT_COMPLEXITY_REASON_LABELS_VI: Record<string, string> = {
  // Canonical complexityReasons emitted by AdaptiveModelRouter (apps/mcp-copilot)
  PURE_SOCIAL_SMALL_TALK: 'Xã giao thuần túy',
  MULTI_ITEM_OR_POLICY_COMPARISON: 'So sánh nhiều sản phẩm / chính sách',
  MULTI_CONSTRAINT_QUERY: 'Nhiều ràng buộc phức hợp',
  OUTLIER_BODY_METRICS_TALL_SLIM: 'Dáng cao gầy (ngoại lệ size)',
  OUTLIER_BODY_METRICS_SHORT_CURVY: 'Dáng thấp đậm (ngoại lệ size)',
  MULTI_SOURCE_RAG_SYNTHESIS: 'Tổng hợp đa nguồn RAG & công cụ',
  COMPLEX_RMA_OR_ADMIN_ANALYSIS: 'Phân tích RMA / Điều hành phức hợp',
  PREVIOUS_TURN_RATED_DOWN: 'Lượt trước chưa hài lòng (👎)',
  USER_REPORTED_MISUNDERSTANDING: 'Khách phản hồi hiểu nhầm ý',
  // Legacy / alias labels
  SMALL_TALK_SOCIAL: 'Xã giao nhanh',
  SMALL_TALK_GREETING: 'Chào hỏi xã giao',
  SMALL_TALK_THANKS_ACK: 'Cảm ơn / xác nhận',
  SMALL_TALK_FAREWELL: 'Tạm biệt',
  OUTLIER_BODY_METRICS: 'Chỉ số cơ thể ngoại lệ',
  TALL_SLIM_OUTLIER: 'Dáng cao gầy (ngoại lệ)',
  SHORT_CURVY_OUTLIER: 'Dáng thấp đậm (ngoại lệ)',
  MULTI_TURN_CONTEXT: 'Ngữ cảnh nhiều lượt',
  ORDER_OR_RMA_DISPUTE: 'Khiếu nại / Đối soát đơn',
  ORDER_OR_RMA_SUPPORT: 'Hỗ trợ đơn hàng / RMA',
  RECEIPT_FORENSICS: 'Kiểm định chứng từ / biên lai',
  TOOL_CALL_REQUIRED: 'Gọi công cụ tra cứu dữ liệu',
  RAG_POLICY_SYNTHESIS: 'Tổng hợp chính sách RAG',
  COMPARISON_OR_STYLING: 'So sánh / phối đồ chuyên sâu',
  HIGH_RISK_ESCALATION: 'Rủi ro cao / cần kiểm soát',
  FAST_SIMPLE_FAQ: 'Hỏi đáp nhanh',
  COMPLEX_REASONING: 'Suy luận đa bước',
};


export function getRoutingTierBadgeClasses(
  tier: ChatModelRoutingTier,
  darkMode: boolean,
): string {
  switch (tier) {
    case ChatModelRoutingTier.TIER_0_SOCIAL:
      return darkMode
        ? 'border-emerald-400/45 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/35 bg-emerald-50 text-emerald-800';
    case ChatModelRoutingTier.TIER_1_FAST:
      return darkMode
        ? 'border-sky-400/45 bg-sky-950/75 text-sky-200'
        : 'border-sky-600/35 bg-sky-50 text-sky-800';
    case ChatModelRoutingTier.TIER_2_REASONING:
    default:
      return darkMode
        ? 'border-[#EBCF8F]/55 bg-[#B08A4A]/25 text-[#EBCF8F]'
        : 'border-[#B08A4A]/55 bg-[#F4EBDA] text-[#7D5B22]';
  }
}

export function formatComplexityReasonLabelVi(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) return '';
  const upperKey = trimmed.toUpperCase().replace(/[\s-]+/g, '_');
  return CHAT_COMPLEXITY_REASON_LABELS_VI[upperKey] ?? trimmed;
}

export function formatConversationalIntentLabelVi(
  intent: string | null | undefined,
): string | null {
  if (typeof intent !== 'string') return null;
  const trimmed = intent.trim();
  if (!trimmed) return null;
  const upperKey = trimmed.toUpperCase() as ConversationalIntentCategory;
  return CONVERSATIONAL_INTENT_LABELS_VI[upperKey] ?? trimmed;
}

// ---------------------------------------------------------------------------
// Stage 4: Storage Encryption & Hash-Chain Integrity Audit (SUPER_ADMIN :3001)
// ---------------------------------------------------------------------------

export const CHAT_INTEGRITY_CHAIN_REASON_LABELS_VI: Record<
  ChatIntegrityChainReason,
  string
> = {
  [ChatIntegrityChainReason.VALID]: 'Toàn vẹn chuỗi SHA-256',
  [ChatIntegrityChainReason.HASH_MISMATCH]:
    'Sai lệch chữ ký HMAC-SHA256 (HASH_MISMATCH)',
  [ChatIntegrityChainReason.CHAIN_LINK_BROKEN]:
    'Đứt gãy liên kết chuỗi băm (CHAIN_LINK_BROKEN)',
  [ChatIntegrityChainReason.DECRYPTION_AUTH_FAILED]:
    'Lỗi xác thực giải mã AES-256-GCM (DECRYPTION_AUTH_FAILED)',
  [ChatIntegrityChainReason.CRYPTO_SHREDDED]:
    'Đã hủy khóa PII — Bản mã không thể giải mã ngược',
};

export type StorageEncryptionStatusTone = 'encrypted' | 'shredded' | 'legacy';

export interface StorageEncryptionBadgeInfo {
  label: string;
  tone: StorageEncryptionStatusTone;
}

export function resolveStorageEncryptionStatus(
  input:
    | {
        encryptionVersion?: number | null;
        storageEncrypted?: boolean | null;
        cryptoShredded?: boolean | null;
        cryptoShreddedAt?: string | null;
        dekStatus?: ChatSessionDekStatus | null;
        dekShreddedAt?: string | null;
      }
    | null
    | undefined,
): StorageEncryptionBadgeInfo {
  if (!input) {
    return {
      label: 'Phiên bản cũ (đang chờ mã hóa nền)',
      tone: 'legacy',
    };
  }
  const isShredded =
    input.cryptoShredded === true ||
    Boolean(input.cryptoShreddedAt) ||
    Boolean(input.dekShreddedAt) ||
    input.dekStatus === ChatSessionDekStatus.SHREDDED;
  if (isShredded) {
    return {
      label: 'Đã hủy khóa PII',
      tone: 'shredded',
    };
  }
  const version =
    typeof input.encryptionVersion === 'number' &&
    Number.isFinite(input.encryptionVersion)
      ? Math.max(0, Math.round(input.encryptionVersion))
      : null;
  if (
    (version !== null && version >= 1) ||
    (version === null && input.storageEncrypted === true)
  ) {
    return {
      label: '🔒 AES-256-GCM (Salt riêng theo phiên)',
      tone: 'encrypted',
    };
  }
  return {
    label: 'Phiên bản cũ (đang chờ mã hóa nền)',
    tone: 'legacy',
  };
}

export function getStorageEncryptionBadgeClasses(
  tone: StorageEncryptionStatusTone,
  darkMode: boolean,
): string {
  switch (tone) {
    case 'encrypted':
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case 'shredded':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/75 text-amber-200'
        : 'border-amber-600/45 bg-amber-50 text-amber-900';
    case 'legacy':
    default:
      return darkMode
        ? 'border-[#B08A4A]/40 bg-[#231912] text-[#EBD9B4]'
        : 'border-[#B08A4A]/40 bg-[#FBF7EF] text-[#6B5436]';
  }
}

export type IntegrityAuditStatusTone = 'valid' | 'shredded' | 'tampered';

export interface IntegrityAuditStatusBadgeInfo {
  label: string;
  detailNote: string | null;
  reasonCode: ChatIntegrityChainReason;
  tone: IntegrityAuditStatusTone;
}

export function formatIntegrityAuditStatusVi(
  audit: ChatSessionIntegrityAuditDto,
): IntegrityAuditStatusBadgeInfo {
  if (
    audit.cryptoShredded ||
    audit.reason === ChatIntegrityChainReason.CRYPTO_SHREDDED
  ) {
    return {
      label: 'Đã hủy khóa PII — Bản mã không thể giải mã ngược',
      detailNote: audit.cryptoShreddedAt
        ? `Thời điểm hủy khóa: ${formatDateTimeVi(audit.cryptoShreddedAt)}`
        : null,
      reasonCode: ChatIntegrityChainReason.CRYPTO_SHREDDED,
      tone: 'shredded',
    };
  }

  if (audit.valid) {
    return {
      label: `✓ Toàn vẹn chuỗi SHA-256 (${audit.verifiedMessages}/${audit.totalMessages} tin nhắn khớp chữ ký)`,
      detailNote:
        audit.legacyUnchainedMessages > 0
          ? `Gồm ${audit.legacyUnchainedMessages} tin nhắn phiên bản cũ chưa nối chuỗi (đang chờ mã hóa nền).`
          : null,
      reasonCode: ChatIntegrityChainReason.VALID,
      tone: 'valid',
    };
  }

  const reasonLabel =
    CHAT_INTEGRITY_CHAIN_REASON_LABELS_VI[audit.reason] ?? audit.reason;
  return {
    label: `⚠️ Phát hiện sai lệch chuỗi băm tại lượt #${audit.brokenAtSeqNo ?? '?'}`,
    detailNote: reasonLabel,
    reasonCode: audit.reason,
    tone: 'tampered',
  };
}

export function getIntegrityAuditBadgeClasses(
  tone: IntegrityAuditStatusTone,
  darkMode: boolean,
): string {
  switch (tone) {
    case 'valid':
      return darkMode
        ? 'border-emerald-400/50 bg-emerald-950/75 text-emerald-200'
        : 'border-emerald-600/40 bg-emerald-50 text-emerald-800';
    case 'shredded':
      return darkMode
        ? 'border-amber-400/55 bg-amber-950/75 text-amber-200'
        : 'border-amber-600/45 bg-amber-50 text-amber-900';
    case 'tampered':
    default:
      return darkMode
        ? 'border-red-500/65 bg-red-950/85 text-red-200'
        : 'border-red-600/50 bg-red-50 text-red-800';
  }
}


export const OMNICHANNEL_FILTER_CHIPS: ReadonlyArray<{
  key: 'ALL' | OmnichannelPlatform;
  labelVi: string;
  icon: string;
}> = [
  { key: 'ALL', labelVi: 'Tất cả kênh', icon: '✦' },
  {
    key: OmnichannelPlatform.WEB_STOREFRONT,
    labelVi: 'Website',
    icon: '🌐',
  },
  {
    key: OmnichannelPlatform.TIKTOK_SHOP,
    labelVi: 'TikTok Shop',
    icon: '🎵',
  },
  {
    key: OmnichannelPlatform.SHOPEE_SHOP,
    labelVi: 'Shopee',
    icon: '🛍️',
  },
  {
    key: OmnichannelPlatform.ZALO_OA,
    labelVi: 'Zalo OA',
    icon: '💬',
  },
  {
    key: OmnichannelPlatform.FACEBOOK_MESSENGER,
    labelVi: 'Messenger',
    icon: '⚡',
  },
] as const;

export interface OmnichannelPlatformBadgeStyle {
  platform: OmnichannelPlatform;
  labelVi: string;
  shortLabelVi: string;
  icon: string;
  badgeClasses: string;
  activeChipClasses: string;
  orderPrefix: string;
  forbidExternalUrls: boolean;
  forbidPhoneLeakInReply: boolean;
}

export function getOmnichannelPlatformBadgeStyle(
  platformInput: OmnichannelPlatform | string | null | undefined,
  darkMode = false,
): OmnichannelPlatformBadgeStyle {
  const platform = normalizeOmnichannelPlatform(
    platformInput,
    OmnichannelPlatform.WEB_STOREFRONT,
  );
  const policy = getOmnichannelPlatformPolicyMeta(platform);

  switch (platform) {
    case OmnichannelPlatform.TIKTOK_SHOP:
      return {
        platform,
        labelVi: 'TikTok Shop',
        shortLabelVi: 'TikTok Shop',
        icon: '🎵',
        badgeClasses: darkMode
          ? 'border-[#EBCF8F]/45 bg-[#120D0A] text-[#FBF7EF]'
          : 'border-[#1C1410]/35 bg-[#1C1410] text-[#FBF7EF]',
        activeChipClasses: darkMode
          ? 'border-[#EBCF8F] bg-[#120D0A] text-[#EBCF8F] shadow-2xs'
          : 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F] shadow-2xs',
        orderPrefix: policy.orderPrefix,
        forbidExternalUrls: policy.forbidExternalUrls,
        forbidPhoneLeakInReply: policy.forbidPhoneLeakInReply,
      };
    case OmnichannelPlatform.SHOPEE_SHOP:
      return {
        platform,
        labelVi: 'Shopee',
        shortLabelVi: 'Shopee',
        icon: '🛍️',
        badgeClasses: darkMode
          ? 'border-orange-400/45 bg-orange-950/75 text-orange-200'
          : 'border-orange-600/40 bg-orange-50 text-orange-900',
        activeChipClasses: darkMode
          ? 'border-orange-400 bg-orange-900/90 text-orange-100 shadow-2xs'
          : 'border-orange-700 bg-orange-700 text-white shadow-2xs',
        orderPrefix: policy.orderPrefix,
        forbidExternalUrls: policy.forbidExternalUrls,
        forbidPhoneLeakInReply: policy.forbidPhoneLeakInReply,
      };
    case OmnichannelPlatform.ZALO_OA:
      return {
        platform,
        labelVi: 'Zalo OA',
        shortLabelVi: 'Zalo OA',
        icon: '💬',
        badgeClasses: darkMode
          ? 'border-sky-400/45 bg-sky-950/75 text-sky-200'
          : 'border-sky-600/40 bg-sky-50 text-sky-900',
        activeChipClasses: darkMode
          ? 'border-sky-400 bg-sky-900/90 text-sky-100 shadow-2xs'
          : 'border-sky-700 bg-sky-700 text-white shadow-2xs',
        orderPrefix: policy.orderPrefix,
        forbidExternalUrls: policy.forbidExternalUrls,
        forbidPhoneLeakInReply: policy.forbidPhoneLeakInReply,
      };
    case OmnichannelPlatform.FACEBOOK_MESSENGER:
      return {
        platform,
        labelVi: 'Facebook Messenger',
        shortLabelVi: 'Messenger',
        icon: '⚡',
        badgeClasses: darkMode
          ? 'border-indigo-400/45 bg-indigo-950/75 text-indigo-200'
          : 'border-indigo-600/40 bg-indigo-50 text-indigo-900',
        activeChipClasses: darkMode
          ? 'border-indigo-400 bg-indigo-900/90 text-indigo-100 shadow-2xs'
          : 'border-indigo-700 bg-indigo-700 text-white shadow-2xs',
        orderPrefix: policy.orderPrefix,
        forbidExternalUrls: policy.forbidExternalUrls,
        forbidPhoneLeakInReply: policy.forbidPhoneLeakInReply,
      };
    case OmnichannelPlatform.WEB_STOREFRONT:
    default:
      return {
        platform: OmnichannelPlatform.WEB_STOREFRONT,
        labelVi: 'Website TryVibe',
        shortLabelVi: 'Website',
        icon: '🌐',
        badgeClasses: darkMode
          ? 'border-[#B08A4A]/45 bg-[#231912] text-[#EBCF8F]'
          : 'border-[#B08A4A]/40 bg-[#FBF7EF] text-[#5C4630]',
        activeChipClasses: darkMode
          ? 'border-[#EBCF8F] bg-[#EBCF8F] text-[#16100C] shadow-2xs'
          : 'border-[#1C1410] bg-[#1C1410] text-[#EBCF8F] shadow-2xs',
        orderPrefix: policy.orderPrefix,
        forbidExternalUrls: policy.forbidExternalUrls,
        forbidPhoneLeakInReply: policy.forbidPhoneLeakInReply,
      };
  }
}


export interface FrustrationBadgeDisplay {
  visible: boolean;
  level: FrustrationLevel;
  tone: 'critical' | 'warning' | 'calm';
  scoreRounded: number | null;
  labelVi: string;
  shortLabelVi: string;
}

export function getFrustrationBadgeDisplay(
  frustrationLevel: FrustrationLevel | string | null | undefined,
  frustrationScore?: number | null,
): FrustrationBadgeDisplay {
  const hasScore =
    typeof frustrationScore === 'number' && Number.isFinite(frustrationScore);
  const scoreRounded = hasScore
    ? Math.min(100, Math.max(0, Math.round(frustrationScore)))
    : null;

  let resolvedLevel = normalizeFrustrationLevelValue(frustrationLevel);
  if (!resolvedLevel) {
    if (scoreRounded !== null && scoreRounded >= 70) {
      resolvedLevel = FrustrationLevel.HIGH_ESCALATION_RISK;
    } else if (scoreRounded !== null && scoreRounded >= 40) {
      resolvedLevel = FrustrationLevel.RISING;
    } else {
      resolvedLevel = FrustrationLevel.CALM;
    }
  }

  if (resolvedLevel === FrustrationLevel.HIGH_ESCALATION_RISK) {
    return {
      visible: true,
      level: FrustrationLevel.HIGH_ESCALATION_RISK,
      tone: 'critical',
      scoreRounded,
      labelVi:
        scoreRounded !== null
          ? `🔥 Nguy cơ leo thang · ${scoreRounded}°`
          : '🔥 Nguy cơ leo thang',
      shortLabelVi:
        scoreRounded !== null ? `🔥 ${scoreRounded}°` : '🔥 Leo thang',
    };
  }

  if (resolvedLevel === FrustrationLevel.RISING) {
    return {
      visible: true,
      level: FrustrationLevel.RISING,
      tone: 'warning',
      scoreRounded,
      labelVi:
        scoreRounded !== null
          ? `🌡 Đang bức xúc · ${scoreRounded}°`
          : '🌡 Đang bức xúc',
      shortLabelVi:
        scoreRounded !== null ? `🌡 ${scoreRounded}°` : '🌡 Bức xúc',
    };
  }

  return {
    visible: false,
    level: FrustrationLevel.CALM,
    tone: 'calm',
    scoreRounded,
    labelVi: '',
    shortLabelVi: '',
  };
}


export const DAMAGE_PROOF_SKU_MATCH_LABELS_VI: Record<
  DamageProofSkuMatchVerdict,
  string
> = {
  [DamageProofSkuMatchVerdict.MATCHED_PURCHASED_SKU]:
    '✓ Khớp sắc độ SKU đã mua',
  [DamageProofSkuMatchVerdict.ILLUMINATION_SHIFT_TOLERATED]:
    '✓ Khớp SKU (đã bù lệch đèn vàng Shades-of-Gray)',
  [DamageProofSkuMatchVerdict.COLOR_OR_GARMENT_MISMATCH]:
    '⚠ Lệch sắc độ / khác mẫu SKU trong đơn',
  [DamageProofSkuMatchVerdict.REFERENCE_IMAGE_UNAVAILABLE]:
    'Chưa có ảnh gốc SKU tham chiếu',
};

export const DAMAGE_PROOF_ELA_FLAG_LABELS_VI: Record<
  DamageProofElaAdvisoryFlag,
  string
> = {
  [DamageProofElaAdvisoryFlag.CLEAN_CONSISTENT_COMPRESSION]:
    '✓ Nén ảnh đồng nhất (Không có dấu can thiệp)',
  [DamageProofElaAdvisoryFlag.SOCIAL_RECOMPRESSION_TOLERATED]:
    '✓ Đã dung sai nén lại qua sàn / MXH',
  [DamageProofElaAdvisoryFlag.LOCALIZED_SEAM_ANOMALY_HITL_REVIEW]:
    '⚠ Dị thường ELA cục bộ vùng rách — Cần CSKH kiểm tra',
};

const SECURITY_GUARDRAIL_LABELS_VI: Record<string, string> = {
  LAYER_6_GUARDRAILS: 'Chốt chặn bảo mật AI',
  LAYER_1_INPUT_GUARD: 'Lớp lọc đầu vào AI',
  LAYER_2_PROMPT_FIREWALL: 'Tường lửa câu lệnh AI',
  LAYER_3_TOOL_ACL: 'Kiểm soát quyền công cụ AI',
  LAYER_4_OUTPUT_FILTER: 'Bộ lọc phản hồi AI',
  LAYER_5_COST_SHIELD: 'Bảo vệ dữ liệu giá vốn',
  PROMPT_INJECTION_OVERRIDE: 'Ngăn chèn lệnh trái phép',
  SYSTEM_PROMPT_EXTRACTION: 'Ngăn dò cấu hình hệ thống',
  CROSS_TENANT_IDOR_PROBE: 'Ngăn dò dữ liệu khách khác',
  PII_EXFILTRATION_ATTEMPT: 'Ngăn trích xuất thông tin nhạy cảm',
};

export function formatSecurityGuardrailLabelVi(
  rawCode: string | null | undefined,
): string {
  const clean = String(rawCode ?? '').trim().toUpperCase();
  if (!clean) return 'Chốt chặn bảo mật AI';
  return SECURITY_GUARDRAIL_LABELS_VI[clean] ?? 'Chốt chặn bảo mật AI';
}

const TOOL_TRACE_NAME_LABELS_VI: Record<string, string> = {
  LAYER_6_GUARDRAILS: 'Chốt chặn bảo mật AI',
  LAYER_1_INPUT_GUARD: 'Lớp lọc đầu vào AI',
  LAYER_2_PROMPT_FIREWALL: 'Tường lửa câu lệnh AI',
  LAYER_3_TOOL_ACL: 'Kiểm soát quyền công cụ AI',
  LAYER_4_OUTPUT_FILTER: 'Bộ lọc phản hồi AI',
  LAYER_5_COST_SHIELD: 'Bảo vệ dữ liệu giá vốn',
  RAG_HIT: 'Khớp quy chế',
  'RAG HIT': 'Khớp quy chế',
  RAG_MISS: 'Chưa khớp quy chế',
  'RAG MISS': 'Chưa khớp quy chế',
  LOOKUP_ORDER_STATUS: 'Tra cứu đơn hàng',
  GET_ORDER_DETAIL: 'Chi tiết đơn hàng',
  SEARCH_RAG_KNOWLEDGE: 'Tra cứu quy chế tư vấn',
  SEARCH_KNOWLEDGE_BASE: 'Tra cứu câu hỏi thường gặp',
  CHECK_INVENTORY_STOCK: 'Kiểm tra tồn kho',
  SEARCH_CATALOG_PRODUCTS: 'Tìm kiếm sản phẩm',
  VERIFY_RECEIPT_PROOF: 'Đối chiếu biên lai thanh toán',
  CHECK_RETURN_ELIGIBILITY: 'Kiểm tra điều kiện đổi trả',
  CREATE_SIZE_EXCHANGE_RMA: 'Tạo phiếu đổi size',
};

export function formatToolTraceNameVi(toolName: string): string {
  const raw = String(toolName ?? '').trim();
  if (!raw) return 'Tác vụ AI';
  const upper = raw.toUpperCase();
  if (TOOL_TRACE_NAME_LABELS_VI[upper]) {
    return TOOL_TRACE_NAME_LABELS_VI[upper];
  }
  if (upper.startsWith('LAYER_')) {
    return formatSecurityGuardrailLabelVi(upper);
  }
  return raw;
}

export function formatToolTraceStatusVi(
  status: string | null | undefined,
  hitlStatus?: string | null,
): { label: string; tone: 'emerald' | 'amber' | 'rose' | 'neutral' } {
  const hitlUpper = String(hitlStatus ?? '').trim().toUpperCase();
  if (hitlUpper && hitlUpper !== 'NONE') {
    if (hitlUpper === 'PENDING_APPROVAL' || hitlUpper === 'PENDING') {
      return { label: 'Chờ duyệt', tone: 'amber' };
    }
    if (hitlUpper === 'APPROVED') {
      return { label: 'Đã duyệt', tone: 'emerald' };
    }
    if (hitlUpper === 'REJECTED') {
      return { label: 'Đã từ chối', tone: 'rose' };
    }
    if (hitlUpper === 'EXPIRED') {
      return { label: 'Hết hạn duyệt', tone: 'neutral' };
    }
  }
  const stUpper = String(status ?? '').trim().toUpperCase();
  if (stUpper === 'SUCCESS' || stUpper === 'COMPLETED' || stUpper === 'OK') {
    return { label: '✓ Hoàn tất', tone: 'emerald' };
  }
  if (stUpper === 'BLOCKED' || stUpper === 'DENIED') {
    return { label: 'Đã chặn bảo mật', tone: 'amber' };
  }
  if (stUpper === 'ERROR' || stUpper === 'FAILED') {
    return { label: 'Lỗi thực thi', tone: 'rose' };
  }
  if (stUpper === 'TIMEOUT') {
    return { label: 'Quá thời gian', tone: 'amber' };
  }
  if (stUpper === 'SKIPPED') {
    return { label: 'Bỏ qua', tone: 'neutral' };
  }
  return { label: 'Đang xử lý', tone: 'neutral' };
}

export function formatRagStatusBadgeVi(
  ragStatus: string | null | undefined,
): { label: string; tone: 'emerald' | 'amber' } | null {
  const upper = String(ragStatus ?? '').trim().toUpperCase();
  if (upper === 'HIT' || upper === 'RAG_HIT' || upper === 'RAG HIT') {
    return { label: 'Khớp quy chế', tone: 'emerald' };
  }
  if (upper === 'MISS' || upper === 'RAG_MISS' || upper === 'RAG MISS') {
    return { label: 'Chưa khớp quy chế', tone: 'amber' };
  }
  return null;
}

const CHAT_LOYALTY_TIER_VI: Record<string, string> = {
  SLEEPING: 'Ngủ đông',
  MEMBER: 'Thành viên',
  SILVER: 'Hạng Bạc',
  GOLD: 'Hạng Vàng',
  PLATINUM: 'Hạng Bạch Kim',
  DIAMOND: 'Hạng Kim Cương',
};

export function formatChatLoyaltyTierVi(
  tier: string | null | undefined,
): string {
  const key = String(tier ?? '').trim().toUpperCase();
  return CHAT_LOYALTY_TIER_VI[key] ?? 'Thành viên';
}

export function humanizeInlineErpTokensVi(text: string): string {
  if (!text) return '';
  return text
    .replace(/\bLAYER_6_GUARDRAILS\b/gi, 'Chốt chặn bảo mật AI')
    .replace(/\bRAG[_ ]HIT\b/gi, 'Khớp quy chế')
    .replace(/\bRAG[_ ]MISS\b/gi, 'Chưa khớp quy chế')
    .replace(/\bTT:\s*(?:SUCCEEDED|PAID|COMPLETED)\b/gi, 'Thanh toán: Thành công')
    .replace(/\bTT:\s*(?:PENDING|AWAITING_PAYMENT|UNPAID)\b/gi, 'Chờ thanh toán')
    .replace(/\bTT:\s*(?:FAILED|CANCELLED)\b/gi, 'Thanh toán: Thất bại')
    .replace(/\bTT:\s*REFUNDED\b/gi, 'Thanh toán: Đã hoàn tiền')
    .replace(/Đơn:\s*COMPLETED\b/gi, 'Đơn: Hoàn tất')
    .replace(/Đơn:\s*DELIVERED\b/gi, 'Đơn: Đã giao')
    .replace(/Đơn:\s*CONFIRMED\b/gi, 'Đơn: Đã xác nhận')
    .replace(/Đơn:\s*(?:SHIPPED|SHIPPING|IN_TRANSIT)\b/gi, 'Đơn: Đang giao')
    .replace(/Đơn:\s*PACKING\b/gi, 'Đơn: Đang đóng gói')
    .replace(/Đơn:\s*(?:PENDING|AWAITING_PAYMENT)\b/gi, 'Đơn: Chờ thanh toán')
    .replace(/Đơn:\s*CANCELLED\b/gi, 'Đơn: Đã hủy')
    .replace(/Hạng\s+MEMBER\b/gi, 'Hạng Thành viên')
    .replace(/Hạng\s+SILVER\b/gi, 'Hạng Bạc')
    .replace(/Hạng\s+GOLD\b/gi, 'Hạng Vàng')
    .replace(/Hạng\s+PLATINUM\b/gi, 'Hạng Bạch Kim')
    .replace(/Hạng\s+DIAMOND\b/gi, 'Hạng Kim Cương')
    .replace(/Hạng\s+SLEEPING\b/gi, 'Hạng Ngủ đông');
}
