import {
  ChatImageProofCategory,
  CustomerLegitimacyVerdict,
  foldVietnamese as foldVietnameseForGate,
  formatVnd as formatVndSafe,
  OrderReturnEligibilityReason,
  SmartHandoverTrigger,
  type CustomerOrderProfile,
  type CustomerOrderSnapshotItem,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import { translateOrderStatusVi } from './shared/bff-order-stock-hydrator.js';

export { translateOrderStatusVi };

export const SENSITIVE_OR_INVALID_IMAGE_REPLY_VI =
  'Hình ảnh minh họa trên đây không phải là ảnh hóa đơn, chứng từ mua hàng (nếu có thông tin cá nhân nhạy cảm hệ thống đã tự động làm mờ để bảo mật). Quý khách vui lòng gửi lại ảnh hóa đơn/biên lai (BL-...) hoặc ảnh chụp lịch sử chuyển khoản có hiển thị nội dung chuyển khoản để TryVibe kiểm tra đơn hàng hỗ trợ mình nhé.';

export const UNMATCHED_ORDER_PROOF_REPLY_VI =
  'TryVibe đã nhận ảnh chứng từ thanh toán của Quý khách nhưng hiện chưa tìm thấy đơn hàng khớp với mã/nội dung chuyển khoản trên ảnh trong hệ thống. Quý khách vui lòng kiểm tra lại hoặc nhắn trực tiếp mã đơn hàng (VD: ORD-...) để TryVibe tra cứu và kiểm tra điều kiện đổi trả giúp mình nhé.';

/**
 * Formats a natural, customer-safe Vietnamese response from `VerifiedOrderProofContext`
 * strictly following TryVibe Fashion Store 7/14-day return policy rules with zero technical leakage.
 */
export function formatVerifiedOrderProofReplyVi(
  ctx: VerifiedOrderProofContext,
  options: {
    hasGarmentPhoto?: boolean;
    includeNextStep?: boolean;
    mode?: 'UPLOAD' | 'FOLLOW_UP';
  } = {},
): string {
  const mode = options.mode ?? 'UPLOAD';
  if (!ctx.matched || !ctx.orderCode) {
    return mode === 'UPLOAD'
      ? UNMATCHED_ORDER_PROOF_REPLY_VI
      : 'Hiện TryVibe chưa tìm thấy đơn hàng khớp với chứng từ trước đó trong hệ thống. Quý khách vui lòng kiểm tra lại hoặc nhắn trực tiếp mã đơn hàng (VD: ORD-...) hoặc số biên lai (BL-...) để TryVibe AI tra cứu và kiểm tra điều kiện đổi trả giúp mình nhé.';
  }

  const orderTag = `#${ctx.orderCode.trim().replace(/^#/, '').toUpperCase()}`;
  const statusLabel = translateOrderStatusVi(ctx.orderStatus);
  const totalPart =
    ctx.grandTotalVnd !== null && Number.isFinite(ctx.grandTotalVnd)
      ? ` · Tổng giá trị: **${formatVndSafe(ctx.grandTotalVnd)}**`
      : '';

  const introLine =
    mode === 'UPLOAD'
      ? `TryVibe đã nhận chứng từ và xác nhận đơn hàng **${orderTag}** (Trạng thái: **${statusLabel}**${totalPart}).`
      : `Thông tin đơn hàng đã xác minh **${orderTag}** (Trạng thái: **${statusLabel}**${totalPart}).`;

  const rp = ctx.returnPolicy;
  const rpExt = rp as typeof rp & {
    remainingReturnDays?: number | null;
    hasFlashSaleOrRestrictedItem?: boolean;
  };
  const ctxExt = ctx as typeof ctx & {
    extractedAmountVnd?: number | null;
    amountMatched?: boolean | null;
    amountDiffVnd?: number | null;
  };
  const computedRemainingDays =
    rpExt.remainingReturnDays !== undefined && rpExt.remainingReturnDays !== null
      ? rpExt.remainingReturnDays
      : rp.daysSinceDelivery !== null
        ? rp.windowDays - rp.daysSinceDelivery
        : null;

  const lines: string[] = [introLine];

  if (
    ctxExt.amountMatched === false ||
    (typeof ctxExt.amountDiffVnd === 'number' && ctxExt.amountDiffVnd !== 0)
  ) {
    const extractedLabel =
      typeof ctxExt.extractedAmountVnd === 'number'
        ? `số tiền ghi nhận trên chứng từ **${formatVndSafe(ctxExt.extractedAmountVnd)}**`
        : 'số tiền trên chứng từ';
    const diffLabel =
      typeof ctxExt.amountDiffVnd === 'number'
        ? ` (chênh lệch **${ctxExt.amountDiffVnd > 0 ? '+' : '-'}${formatVndSafe(Math.abs(ctxExt.amountDiffVnd))}**)`
        : '';
    lines.push(
      `• Lưu ý đối soát thanh toán: Ghi nhận ${extractedLabel} chưa khớp hoàn toàn với tổng giá trị đơn hàng${diffLabel}. Quý khách có thể phản hồi lý do chênh lệch hoặc kết nối chuyên viên CSKH để đối soát chi tiết.`,
    );
  }

  if (rp.eligible) {
    const remainingPart =
      computedRemainingDays !== null && computedRemainingDays >= 0
        ? `, còn **${computedRemainingDays} ngày** hiệu lực`
        : '';
    const windowClause =
      rp.daysSinceDelivery !== null
        ? `đã nhận **${rp.daysSinceDelivery} ngày** (trong thời hạn đổi trả **${rp.windowDays} ngày** kể từ ngày nhận hàng${remainingPart})`
        : `trong thời hạn đổi trả **${rp.windowDays} ngày** kể từ ngày nhận hàng`;
    const tierClause =
      rp.windowDays >= 14
        ? ' áp dụng cho hạng thành viên VIP'
        : ' theo quy định tiêu chuẩn';
    lines.push(
      `• Tình trạng đổi trả: Đơn hàng **còn đủ điều kiện đổi trả** tại TryVibe Fashion Store — ${windowClause}${tierClause}, hiện còn **${rp.totalRemainingReturnableQty} sản phẩm** còn hiệu lực đổi trả.`,
    );

    if (rpExt.hasFlashSaleOrRestrictedItem) {
      lines.push(
        '• Quy định sản phẩm Flash Sale / giới hạn: Các sản phẩm thuộc chương trình Flash Sale hoặc phụ kiện giới hạn trong đơn không áp dụng trả hàng hoàn tiền theo nhu cầu cá nhân, chỉ hỗ trợ đổi mới 1 đổi 1 khi có lỗi từ nhà sản xuất kèm ảnh chụp thực tế vị trí lỗi.',
      );
    }

    const eligibleItems = ctx.items
      .filter((item) => item.isReturnable && item.remainingReturnableQty > 0)
      .slice(0, 3);
    if (eligibleItems.length > 0) {
      const itemListText = eligibleItems
        .map((item) => {
          const variant = [item.color, item.size].filter(Boolean).join(' / ');
          return `${item.productName}${variant ? ` (${variant})` : ''} × ${item.remainingReturnableQty}`;
        })
        .join('; ');
      lines.push(`• Sản phẩm đủ điều kiện: ${itemListText}.`);
    }

    if (options.includeNextStep !== false) {
      if (options.hasGarmentPhoto) {
        lines.push(
          '• Bước tiếp theo: TryVibe cũng đã tiếp nhận ảnh sản phẩm thực tế trong phiên này. Khi sẵn sàng, Quý khách vui lòng nhắn **xác nhận gửi hồ sơ duyệt đổi trả** hoặc bấm nút **Nhờ chuyên viên CSKH hỗ trợ** để chuyên viên duyệt ngay ạ.',
        );
      } else {
        lines.push(
          '• Bước tiếp theo: Nếu sản phẩm có lỗi thực tế, Quý khách hãy gửi thêm ảnh chụp rõ vị trí lỗi sản phẩm ngay tại khung chat. Khi đã sẵn sàng, Quý khách có thể nhắn **xác nhận gửi hồ sơ duyệt đổi trả** hoặc bấm nút **Nhờ chuyên viên CSKH hỗ trợ** để chuyên viên tiếp nhận hỗ trợ ngay ạ.',
        );
      }
    }
  } else {
    let reasonDetail: string;
    switch (rp.reasonCode) {
      case OrderReturnEligibilityReason.WINDOW_EXPIRED:
        reasonDetail = `Rất tiếc đơn hàng **đã quá hạn đổi trả** theo quy định của TryVibe Fashion Store (${rp.daysSinceDelivery !== null ? `đã nhận **${rp.daysSinceDelivery} ngày**, ` : ''}vượt quá thời hạn **${rp.windowDays} ngày** kể từ ngày nhận hàng).`;
        break;
      case OrderReturnEligibilityReason.NOT_DELIVERED_YET:
        reasonDetail =
          'Đơn hàng hiện **chưa giao thành công** nên chưa đủ điều kiện gửi yêu cầu đổi trả (quy định đổi trả của TryVibe Fashion Store áp dụng sau khi Quý khách đã nhận hàng).';
        break;
      case OrderReturnEligibilityReason.ORDER_CANCELLED:
        reasonDetail =
          'Đơn hàng hiện ở trạng thái **đã hủy** nên không áp dụng quy trình đổi trả sản phẩm.';
        break;
      case OrderReturnEligibilityReason.NO_RETURNABLE_ITEMS:
        reasonDetail =
          'Các sản phẩm trong đơn hàng này hiện **không thuộc diện áp dụng đổi trả** theo quy định của TryVibe Fashion Store.';
        break;
      case OrderReturnEligibilityReason.FULLY_CLAIMED_BY_RMA:
        reasonDetail =
          'Toàn bộ số lượng sản phẩm đủ điều kiện trong đơn này **đã được tạo yêu cầu đổi trả trước đó** nên không còn số lượng hiệu lực để đăng ký thêm.';
        break;
      default:
        reasonDetail =
          rp.summaryVi?.trim() ||
          'Đơn hàng hiện chưa đủ điều kiện đổi trả theo quy định của TryVibe Fashion Store.';
        break;
    }
    lines.push(`• Tình trạng đổi trả: ${reasonDetail}`);
    if (options.includeNextStep !== false) {
      lines.push(
        'Nếu Quý khách cần giải đáp thêm về chính sách của TryVibe Fashion Store hoặc muốn trao đổi trực tiếp, Quý khách có thể hỏi tiếp TryVibe AI hoặc bấm nút **Nhờ chuyên viên CSKH hỗ trợ** ạ.',
      );
    }
  }

  return lines.join('\n');
}

function formatSnapshotReturnStatusVi(order: CustomerOrderSnapshotItem): string {
  if (order.returnEligible) {
    if (order.daysSinceDelivery !== null) {
      return `Còn hạn đổi trả (đã nhận ${order.daysSinceDelivery}/${order.windowDays} ngày)`;
    }
    return `Còn hạn đổi trả (${order.windowDays} ngày)`;
  }
  switch (order.returnReasonCode) {
    case OrderReturnEligibilityReason.WINDOW_EXPIRED:
      return order.daysSinceDelivery !== null
        ? `Quá hạn đổi trả (${order.daysSinceDelivery}/${order.windowDays} ngày)`
        : `Quá hạn đổi trả (${order.windowDays} ngày)`;
    case OrderReturnEligibilityReason.NOT_DELIVERED_YET:
      return 'Chưa giao hàng (chưa mở đổi trả)';
    case OrderReturnEligibilityReason.ORDER_CANCELLED:
      return 'Đơn đã hủy';
    case OrderReturnEligibilityReason.FULLY_CLAIMED_BY_RMA:
      return 'Đã đăng ký đổi trả trước đó';
    case OrderReturnEligibilityReason.NO_RETURNABLE_ITEMS:
      return 'Không thuộc diện đổi trả';
    default:
      return 'Chưa đủ điều kiện đổi trả';
  }
}

/**
 * Formats a polite, brand-safe Vietnamese reply for an authenticated account with 0 recorded orders
 * making an order/return/refund claim. Zero technical jargon.
 */
export function formatZeroOrderAccountReplyVi(
  options: {
    orderCode?: string | null;
    isAttachmentUpload?: boolean;
  } = {},
): string {
  const cleanCode = options.orderCode?.trim().replace(/^#/, '').toUpperCase() || null;
  const codeClause = cleanCode ? ` (bao gồm mã **#${cleanCode}**)` : '';
  const intro = options.isAttachmentUpload
    ? `TryVibe đã tiếp nhận hình ảnh Quý khách gửi, tuy nhiên tài khoản hiện tại của Quý khách **chưa ghi nhận đơn hàng nào**${codeClause} trên hệ thống TryVibe Fashion Store.`
    : `TryVibe AI đã kiểm tra lịch sử mua hàng và nhận thấy tài khoản hiện tại của Quý khách **chưa ghi nhận đơn hàng nào**${codeClause} trên hệ thống TryVibe Fashion Store.`;

  return [
    intro,
    '• Nếu Quý khách đặt mua bằng **tài khoản hoặc email khác**, vui lòng đăng xuất và đăng nhập lại đúng tài khoản đã đặt hàng.',
    '• Nếu Quý khách **đặt hàng không đăng nhập**, vui lòng nhập trực tiếp mã đơn hàng (VD: **ORD-...**) để thực hiện xác thực **OTP 6 số** qua email/SĐT đặt hàng.',
    '• Nếu Quý khách đang tìm hiểu thiết kế mới, tư vấn chọn size hoặc gợi ý phối đồ tại TryVibe Fashion Store, Quý khách cứ nhắn trực tiếp cho TryVibe AI nhé!',
  ].join('\n');
}

/**
 * Formats a concise, customer-friendly Vietnamese list of 1–3 recent real orders for
 * an authenticated customer (`totalOrders >= 1`) when no specific order was pinpointed
 * or when image inspection is blurred / temporarily busy. Zero technical jargon.
 */
export function formatLegitimatePickOrderReplyVi(
  profile: CustomerOrderProfile,
  options: {
    ocrFallback?: boolean;
    imageUnreadable?: boolean;
    hasGarmentPhoto?: boolean;
  } = {},
): string {
  const recentOrders = profile.recentOrders.slice(0, 3);
  const countLabel = Math.max(profile.totalOrders, recentOrders.length);
  const intro = options.ocrFallback
    ? `Hệ thống đọc ảnh của TryVibe Fashion Store hiện đang tạm bận nên chưa trích xuất được chi tiết trên ảnh, tuy nhiên TryVibe AI đã tìm thấy **${countLabel} đơn hàng** gần đây trong tài khoản của Quý khách:`
    : options.imageUnreadable
      ? `Ảnh Quý khách gửi hiện hơi mờ hoặc chưa hiển thị rõ mã đơn, nhưng TryVibe AI đã tìm thấy **${countLabel} đơn hàng** gần đây trong tài khoản của Quý khách:`
      : options.hasGarmentPhoto
        ? `Cảm ơn Quý khách đã gửi ảnh sản phẩm thực tế. TryVibe AI đã tìm thấy **${countLabel} đơn hàng** trong tài khoản của Quý khách tại TryVibe Fashion Store:`
        : `TryVibe AI đã tra cứu tài khoản của Quý khách tại TryVibe Fashion Store và tìm thấy **${countLabel} đơn hàng** gần đây:`;

  const lines: string[] = [intro];
  if (recentOrders.length > 0) {
    for (const order of recentOrders) {
      const orderTag = `#${order.orderCode.trim().replace(/^#/, '').toUpperCase()}`;
      const statusVi = translateOrderStatusVi(order.orderStatus);
      const totalPart =
        order.grandTotalVnd !== null &&
        order.grandTotalVnd !== undefined &&
        Number.isFinite(order.grandTotalVnd)
          ? ` · ${formatVndSafe(order.grandTotalVnd)}`
          : '';
      const itemPart = order.primaryItemName?.trim()
        ? ` · ${order.primaryItemName.trim()}`
        : '';
      const returnStatusVi = formatSnapshotReturnStatusVi(order);
      lines.push(
        `• **${orderTag}** — ${statusVi}${totalPart}${itemPart} · **${returnStatusVi}**`,
      );
    }
  } else {
    lines.push(
      `• Tài khoản hiện có **${countLabel} đơn hàng** đã ghi nhận trên hệ thống TryVibe Fashion Store.`,
    );
  }

  const sampleCode = recentOrders[0]?.orderCode
    ? `#${recentOrders[0].orderCode.trim().replace(/^#/, '').toUpperCase()}`
    : 'ORD-...';
  lines.push(
    `Quý khách vui lòng **bấm chọn nhanh đơn hàng** bên trên hoặc **nhắn trực tiếp mã đơn** (VD: **${sampleCode}**) để TryVibe AI kiểm tra chi tiết tình trạng và hỗ trợ đổi trả ngay nhé!`,
  );

  return lines.join('\n');
}

/**
 * Zero-IDOR Vietnamese reply when an order code is not found in the current account.
 * NEVER reveals whether the order exists under another account.
 */
export function formatUnownedOrFabricatedOrderReplyVi(
  orderCode?: string | null,
): string {
  const cleanCode = orderCode?.trim().replace(/^#/, '').toUpperCase() || null;
  const codePart = cleanCode ? ` **#${cleanCode}**` : ' này';
  return [
    `TryVibe AI chưa tìm thấy mã đơn hàng${codePart} trong tài khoản hiện tại của Quý khách tại TryVibe Fashion Store.`,
    '• Quý khách vui lòng kiểm tra lại từng ký tự mã đơn hàng (VD: **ORD-...**) xem đã chính xác chưa.',
    '• Nếu Quý khách đặt hàng bằng **tài khoản hoặc email khác**, vui lòng đăng nhập đúng tài khoản đã đặt hàng (hoặc nhập mã đơn để xác thực **OTP 6 số** nếu đặt không đăng nhập) để TryVibe AI kiểm tra ngay ạ.',
  ].join('\n');
}

/**
 * Brand-safe Vietnamese reply inviting an unauthenticated guest to sign in or verify
 * their `ORD-...` order via 6-digit OTP before accessing order/return support.
 */
export function formatUnverifiedGuestOrderClaimReplyVi(
  orderCode?: string | null,
): string {
  const cleanCode = orderCode?.trim().replace(/^#/, '').toUpperCase() || null;
  const codeHint = cleanCode ? ` cho mã đơn **#${cleanCode}**` : '';
  return [
    `Để bảo vệ thông tin đơn hàng của Quý khách tại TryVibe Fashion Store, TryVibe AI cần xác minh quyền truy cập trước khi tra cứu chi tiết hoặc hỗ trợ đổi trả${codeHint}:`,
    '• Nếu Quý khách đã có tài khoản, vui lòng **đăng nhập tài khoản đã mua hàng** để TryVibe AI hiển thị danh sách đơn của mình.',
    '• Nếu Quý khách đặt hàng không đăng nhập, vui lòng nhập mã đơn hàng (**ORD-...**) cùng email/SĐT đặt hàng để **xác thực OTP 6 số** ngay trong khung chat này nhé!',
  ].join('\n');
}

export interface SmartHandoverGateInput {
  /** True when triggered by an image/file attachment upload event — MUST NEVER auto-escalate. */
  isAttachmentUploadEvent?: boolean;
  /** Optional image proof category from vision/media forensics pipeline. */
  imageCategory?: ChatImageProofCategory | null;
  /** True when the customer explicitly clicked `[Nhờ chuyên viên CSKH hỗ trợ]` or called `/handover`. */
  explicitButtonRequest?: boolean;
  /** Raw or redacted customer message text. */
  messageText?: string | null;
  /** Verified order proof context attached to the session (from BFF verify-order-proof / receipt upload). */
  verifiedOrderContext?: VerifiedOrderProofContext | null;
  /** DB-First customer order profile injected by internal BFF. */
  customerOrderProfile?: CustomerOrderProfile | null;
  /** DB-First legitimacy verdict injected by internal BFF. */
  legitimacyVerdict?: CustomerLegitimacyVerdict | null;
  /** True when the session already contains at least one GARMENT_PHOTO attachment. */
  hasGarmentPhoto?: boolean;
  /** True when session is blocked by abuse guard (FLAGGED_ABUSE / UPLOAD_COOLDOWN / SESSION_LOCKED). */
  isAbuseBlocked?: boolean;
  /** True when internal BFF explicitly suppressed admin queue escalation (e.g., 0-order fake claim / abuse strike). */
  suppressAdminEscalation?: boolean;
  /** True when the session only contains non-receipt / spam / sensitive ID-card images (no valid financial receipt). */
  hasOnlyInvalidOrSensitiveImages?: boolean;
  /** True when ERP silently confirmed PAID_BUT_CANCELLED payment/order discrepancy. */
  isPaidButCancelledErpConfirmed?: boolean;
  /** True when a verified high-value order (>= 5M VND) has an active substantive complaint/dispute. */
  isHighValueErpDispute?: boolean;
  /** True when a verified amount discrepancy has received a customer explanation requiring human review. */
  hasVerifiedAmountDiscrepancyExplanation?: boolean;
  /** True when the session has a genuine financial receipt undergoing multi-turn clarification. */
  hasClarifiableFinancialReceipt?: boolean;
  /** Number of receipt clarification turns already used. */
  receiptClarificationTurnsUsed?: number;
  /** Max receipt clarification turns before manual review escalation (default 3). */
  maxReceiptClarificationTurns?: number;
  /** Number of consecutive unresolved AI turns (RAG MISS / low confidence). */
  consecutiveUnresolvedTurns?: number;
  /** Max consecutive unresolved turns before escalating (default 3). */
  maxConsecutiveUnresolvedTurns?: number;
  /** True when the customer message represents a substantive complaint or dispute. */
  isSubstantiveComplaint?: boolean;
}

export interface SmartHandoverGateDecision {
  shouldEscalate: boolean;
  trigger: SmartHandoverTrigger;
  reasonCode: string;
  canCustomerResumeAi: boolean;
}

const DELIVERY_STAFF_MENTION_RE =
  /\b(?:nhan\s+vien\s+(?:giao\s+hang|van\s+chuyen|ship|buu\s+cuc)|anh\s+shipper|shipper)\b/i;

const EXPLICIT_HANDOVER_PATTERNS: readonly RegExp[] = [
  /(?:^|\s)\/handover(?:\s|$)/i,
  /\b(?:cho\s+(?:toi|minh|em|chi|anh)\s+gap|toi\s+muon\s+gap|minh\s+muon\s+gap|em\s+muon\s+gap|muon\s+gap|can\s+gap|xin\s+gap|gap\s+truc\s+tiep|gap)\s+(?:nhan\s+vien|chuyen\s+vien|tu\s+van\s+vien|cskh|nguoi\s+that|quan\s+ly|cham\s+soc\s+khach\s+hang)\b/i,
  /\b(?:ket\s+noi|chuyen\s+(?:toi|minh|em|phien|ho\s+tro|cho\s+toi|cho\s+minh)?\s*(?:toi|den|sang|voi|gap|cho)?)\s+(?:nhan\s+vien|chuyen\s+vien|tu\s+van\s+vien|cskh|nguoi\s+that|cham\s+soc\s+khach\s+hang)\b/i,
  /\b(?:nho|can)\s+(?:chuyen\s+vien|nhan\s+vien|tu\s+van\s+vien)\s+(?:cskh\s+)?(?:ho\s+tro|tu\s+van|xu\s+ly|kiem\s+tra)(?:\s+truc\s+tiep)?\b/i,
  /\b(?:noi\s+chuyen|trao\s+doi|chat|tu\s+van\s+truc\s+tiep)\s+(?:voi\s+)?(?:nguoi\s+that|nhan\s+vien\s+that|chuyen\s+vien\s+cskh|nhan\s+vien\s+cskh|tu\s+van\s+vien)\b/i,
  /\b(?:gap\s+cskh|ket\s+noi\s+cskh|nho\s+cskh\s+ho\s+tro|chuyen\s+sang\s+cskh|chuyen\s+cskh)\b/i,
  /\b(?:speak\s+to\s+(?:a\s+)?(?:human|agent|representative)|talk\s+to\s+(?:a\s+)?(?:human|agent|person)|connect\s+(?:me\s+)?(?:to|with)\s+(?:an?\s+)?(?:human|agent)|human\s+agent|real\s+human)\b/i,
];

const VERIFIED_RETURN_CONFIRM_PATTERNS: readonly RegExp[] = [
  /\b(?:xac\s+nhan|dong\s+y|ok\s+hay|vui\s+long|giup\s+(?:toi|minh|em))\s+(?:gui|chuyen)\s+(?:ho\s+so|yeu\s+cau|chuyen\s+vien|nhan\s+vien|duyet\s+doi\s+tra|doi\s+tra)\b/i,
  /\b(?:xac\s+nhan\s+gui\s+(?:chuyen\s+vien|nhan\s+vien|ho\s+so)|xac\s+nhan\s+(?:chuyen\s+)?duyet\s+doi\s+tra)\b/i,
  /\b(?:chuyen|gui)\s+(?:ho\s+so\s+(?:doi\s+tra\s+)?(?:cho|toi|den)\s+)?(?:nhan\s+vien|chuyen\s+vien)(?:\s+cskh)?\s+(?:duyet|xu\s+ly|ho\s+tro)\s*(?:doi\s+tra|hoan\s+tien|doi\s+size|don)?\b/i,
  /\b(?:nho|gui)\s+(?:chuyen\s+vien\s+|nhan\s+vien\s+)?(?:duyet\s+doi\s+tra|ho\s+so\s+doi\s+tra|ho\s+so\s+cho\s+(?:nhan\s+vien|chuyen\s+vien))\b/i,
  /\b(?:duyet\s+doi\s+tra\s+giup\s+(?:toi|minh|em)|gui\s+ho\s+so\s+cho\s+(?:nhan\s+vien|chuyen\s+vien)|chuyen\s+duyet\s+doi\s+tra)\b/i,
];

const CUSTOMER_RESUME_AI_PATTERNS: readonly RegExp[] = [
  /\b(?:quay\s+lai\s+(?:hoi|chat|tro\s+chuyen\s+cung)\s+(?:tryvibe\s+)?ai|hoi\s+tiep\s+(?:tryvibe\s+)?ai|khong\s+can\s+gap\s+(?:nhan\s+vien|chuyen\s+vien|cskh)|huy\s+(?:yeu\s+cau\s+)?gap\s+(?:nhan\s+vien|chuyen\s+vien|cskh)|resume\s+ai)\b/i,
];

const WAITING_FOR_AGENT_PING_PATTERNS: readonly RegExp[] = [
  /\b(?:nhan\s+vien\s+dau\s+roi|chuyen\s+vien\s+dau\s+roi|alo\s+co\s+ai\s+(?:khong|ko)|co\s+nhan\s+vien\s+nao\s+khong|bao\s+gio\s+nhan\s+vien\s+vao|khi\s+nao\s+chuyen\s+vien\s+phan\s+hoi)\b/i,
];

const ORDER_CLAIM_OR_DISPUTE_GATE_RE =
  /\b(?:don\s+hang|don\s+cua|da\s+mua|da\s+dat(?:\s+hang)?|boi\s+thuong|doi\s+tra|tra\s+hang|hoan\s+tien|doi\s+size|bien\s+lai|hoa\s+don|chuyen\s+khoan|thanh\s+toan|tru\s+tien|mat\s+tien|khieu\s+nai|hang\s+loi|bi\s+rach|sai\s+hang|gui\s+nham|rma|ord-|bl-|tx-)\b/i;

const GENERAL_SHOPPING_CONSULTATION_GATE_RE =
  /\b(?:tu\s+van|chon\s+size|phoi\s+do|san\s+pham|mua\s+hang|dat\s+hang|kieu\s+dang|chat\s+lieu|size|mau\s+sac|goi\s+y|bo\s+suu\s+tap|lookbook|con\s+hang|thu\s+do|chung)\b/i;

function isOrderClaimOrDisputeForGate(messageText: string | null | undefined): boolean {
  if (!messageText || !messageText.trim()) return false;
  return ORDER_CLAIM_OR_DISPUTE_GATE_RE.test(foldVietnameseForGate(messageText));
}

function isGeneralShoppingConsultationText(
  messageText: string | null | undefined,
): boolean {
  if (!messageText || !messageText.trim()) return false;
  return GENERAL_SHOPPING_CONSULTATION_GATE_RE.test(foldVietnameseForGate(messageText));
}

/**
 * Returns true when the customer explicitly asks in text to speak with / connect to a human CSKH agent.
 * Avoids false positives on ordinary product/order/delivery-staff mentions.
 */
export function isExplicitCustomerHandoverIntent(messageText: string | null | undefined): boolean {
  if (!messageText || !messageText.trim()) {
    return false;
  }
  const folded = foldVietnameseForGate(messageText);
  if (!folded) {
    return false;
  }
  if (CUSTOMER_RESUME_AI_PATTERNS.some((re) => re.test(folded))) {
    return false;
  }
  // Guard against casual mentions of delivery couriers ("nhân viên giao hàng")
  const sanitized = folded.replace(DELIVERY_STAFF_MENTION_RE, ' ');
  return EXPLICIT_HANDOVER_PATTERNS.some((re) => re.test(sanitized));
}

/**
 * Returns true when the customer explicitly confirms forwarding their verified return/exchange dossier
 * to a human CSKH specialist for approval.
 */
export function isVerifiedReturnConfirmationIntent(
  messageText: string | null | undefined,
): boolean {
  if (!messageText || !messageText.trim()) {
    return false;
  }
  const folded = foldVietnameseForGate(messageText);
  if (!folded) {
    return false;
  }
  return VERIFIED_RETURN_CONFIRM_PATTERNS.some((re) => re.test(folded));
}

/**
 * Returns true when the customer indicates in text they want to return to TryVibe AI while waiting.
 */
export function isCustomerResumeAiIntent(messageText: string | null | undefined): boolean {
  if (!messageText || !messageText.trim()) {
    return false;
  }
  const folded = foldVietnameseForGate(messageText);
  return CUSTOMER_RESUME_AI_PATTERNS.some((re) => re.test(folded));
}

/**
 * Returns true when the customer is nudging/checking if a human agent has joined yet.
 */
export function isWaitingForAgentPingIntent(messageText: string | null | undefined): boolean {
  if (!messageText || !messageText.trim()) {
    return false;
  }
  const folded = foldVietnameseForGate(messageText);
  return (
    WAITING_FOR_AGENT_PING_PATTERNS.some((re) => re.test(folded)) ||
    isExplicitCustomerHandoverIntent(folded)
  );
}

/**
 * Pure Smart Handover Intent Gate.
 *
 * Strictly returns `shouldEscalate: true` ONLY for 1 of the 3 genuine triggers:
 * (a) `CUSTOMER_EXPLICIT_REQUEST` — explicit button click or clear Vietnamese/English request to speak with CSKH/human
 * (b) `VERIFIED_RETURN_CONFIRMED` — order verified (`matched === true`) & eligible (`returnPolicy.eligible === true`) + customer confirms submission
 * (c) `REPEATED_EXCEPTION_DISPUTE` — verified ERP discrepancy / verified amount mismatch after explanation / >= 3 unresolved turns (excluding spam/ID-card sessions)
 *
 * NEVER escalates merely because an image/attachment was uploaded (`isAttachmentUploadEvent === true`).
 */
export function shouldEscalateToHumanAgent(
  input: SmartHandoverGateInput,
): SmartHandoverGateDecision {
  // Hard invariant 1: Uploading ANY image (CCCD, invalid, receipt, or garment photo) NEVER auto-escalates.
  if (input.isAttachmentUploadEvent === true) {
    return {
      shouldEscalate: false,
      trigger: SmartHandoverTrigger.NONE,
      reasonCode: 'ATTACHMENT_UPLOAD_NEVER_AUTO_ESCALATES',
      canCustomerResumeAi: false,
    };
  }

  // Hard invariant 2: Abuse-restricted / locked sessions are never escalated to CSKH queue.
  if (input.isAbuseBlocked === true) {
    return {
      shouldEscalate: false,
      trigger: SmartHandoverTrigger.NONE,
      reasonCode: 'ABUSE_BLOCKED',
      canCustomerResumeAi: false,
    };
  }

  // Hard invariant 3: DB-First Customer Order Legitimacy Guard — blocks fake-order/abuse
  // auto-escalation & queue spam while preserving GENERAL_INQUIRY / legitimate shopping consultation.
  const effectiveLegitimacyVerdict =
    input.legitimacyVerdict ?? input.customerOrderProfile?.legitimacyVerdict ?? null;

  if (effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.SUSPECTED_ABUSE_OR_FRAUD) {
    return {
      shouldEscalate: false,
      trigger: SmartHandoverTrigger.NONE,
      reasonCode: 'LEGITIMACY_ABUSE_OR_FRAUD_BLOCKED',
      canCustomerResumeAi: false,
    };
  }

  if (
    effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM ||
    effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.UNOWNED_OR_FABRICATED_ORDER
  ) {
    const isGeneralConsultationButtonClick =
      input.suppressAdminEscalation !== true &&
      input.explicitButtonRequest === true &&
      input.isSubstantiveComplaint !== true &&
      isGeneralShoppingConsultationText(input.messageText) &&
      !isOrderClaimOrDisputeForGate(input.messageText);

    if (!isGeneralConsultationButtonClick) {
      return {
        shouldEscalate: false,
        trigger: SmartHandoverTrigger.NONE,
        reasonCode:
          effectiveLegitimacyVerdict === CustomerLegitimacyVerdict.ZERO_ORDER_ACCOUNT_CLAIM
            ? 'LEGITIMACY_ZERO_ORDER_CLAIM_BLOCKED'
            : 'LEGITIMACY_UNOWNED_ORDER_BLOCKED',
        canCustomerResumeAi: false,
      };
    }
  }

  if (input.suppressAdminEscalation === true) {
    return {
      shouldEscalate: false,
      trigger: SmartHandoverTrigger.NONE,
      reasonCode: 'ADMIN_ESCALATION_SUPPRESSED',
      canCustomerResumeAi: false,
    };
  }

  // (a-1) Explicit UI button click `[Nhờ chuyên viên CSKH hỗ trợ]` / `/handover` endpoint
  if (input.explicitButtonRequest === true) {
    return {
      shouldEscalate: true,
      trigger: SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
      reasonCode: 'CUSTOMER_CLICKED_HANDOVER_BUTTON',
      canCustomerResumeAi: true,
    };
  }

  const hasVerifiedEligibleOrder =
    input.verifiedOrderContext?.matched === true &&
    input.verifiedOrderContext.returnPolicy.eligible === true;

  // (b) Verified Return Confirmed (checked before generic text handover so return confirmation gets exact trigger)
  if (hasVerifiedEligibleOrder && isVerifiedReturnConfirmationIntent(input.messageText)) {
    return {
      shouldEscalate: true,
      trigger: SmartHandoverTrigger.VERIFIED_RETURN_CONFIRMED,
      reasonCode: input.hasGarmentPhoto
        ? 'VERIFIED_RETURN_CONFIRMED_WITH_PHOTO'
        : 'VERIFIED_RETURN_CONFIRMED',
      canCustomerResumeAi: true,
    };
  }

  // (a-2) Explicit text request by customer to speak with a human CSKH specialist
  if (isExplicitCustomerHandoverIntent(input.messageText)) {
    return {
      shouldEscalate: true,
      trigger: SmartHandoverTrigger.CUSTOMER_EXPLICIT_REQUEST,
      reasonCode: 'CUSTOMER_EXPLICIT_AGENT_REQUEST',
      canCustomerResumeAi: true,
    };
  }

  const isSpamOrInvalidOnlySession =
    input.hasOnlyInvalidOrSensitiveImages === true ||
    input.imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    input.imageCategory === ChatImageProofCategory.INVALID_OR_UNREADABLE;

  // (c) Repeated / Verified Exception Dispute requiring human decision
  if (input.isPaidButCancelledErpConfirmed === true && !isSpamOrInvalidOnlySession) {
    return {
      shouldEscalate: true,
      trigger: SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE,
      reasonCode: 'ERP_PAID_BUT_CANCELLED_CONFIRMED',
      canCustomerResumeAi: true,
    };
  }

  if (
    input.hasVerifiedAmountDiscrepancyExplanation === true &&
    !isSpamOrInvalidOnlySession
  ) {
    return {
      shouldEscalate: true,
      trigger: SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE,
      reasonCode: 'VERIFIED_AMOUNT_DISCREPANCY_EXPLAINED',
      canCustomerResumeAi: true,
    };
  }

  const maxReceiptTurns = Math.max(1, Math.floor(input.maxReceiptClarificationTurns ?? 3));
  if (
    input.hasClarifiableFinancialReceipt === true &&
    (input.receiptClarificationTurnsUsed ?? 0) >= maxReceiptTurns &&
    !isSpamOrInvalidOnlySession
  ) {
    return {
      shouldEscalate: true,
      trigger: SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE,
      reasonCode: 'RECEIPT_CLARIFICATION_TURNS_EXCEEDED',
      canCustomerResumeAi: true,
    };
  }

  if (
    input.isHighValueErpDispute === true &&
    input.isSubstantiveComplaint === true &&
    !isSpamOrInvalidOnlySession
  ) {
    return {
      shouldEscalate: true,
      trigger: SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE,
      reasonCode: 'HIGH_VALUE_ORDER_DISPUTE',
      canCustomerResumeAi: true,
    };
  }

  const maxUnresolvedTurns = Math.max(1, Math.floor(input.maxConsecutiveUnresolvedTurns ?? 3));
  if (
    (input.consecutiveUnresolvedTurns ?? 0) >= maxUnresolvedTurns &&
    !isSpamOrInvalidOnlySession
  ) {
    return {
      shouldEscalate: true,
      trigger: SmartHandoverTrigger.REPEATED_EXCEPTION_DISPUTE,
      reasonCode: 'CONSECUTIVE_UNRESOLVED_TURNS_EXCEEDED',
      canCustomerResumeAi: true,
    };
  }

  return {
    shouldEscalate: false,
    trigger: SmartHandoverTrigger.NONE,
    reasonCode: 'STAY_WITH_TRYVIBE_AI',
    canCustomerResumeAi: false,
  };
}
