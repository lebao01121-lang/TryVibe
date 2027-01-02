'use client';

import {
  AdminChatbotInboxTab,
  AdminChatbotSessionsSortBy,
  ChatChannel,
  ChatFeedbackRating,
  ChatImageProofCategory,
  ChatPriorityTier,
  ChatRagStatus,
  ChatRiskLevel,
  ChatSessionDekStatus,
  ChatSessionStatus,
  Permission,
  ReceiptForensicsVerdict,
  Role,
  FrustrationLevel,
  OmnichannelPlatform,
  canReadCostPrice,
  normalizeOmnichannelPlatform,
  type ChatMessageDto,
  type ChatReceiptAttachment,
  type ChatSessionDetailDto,
  type ChatSessionDto,
  type VerifiedOrderProofContext,
} from '@atelier/contracts';
import {
  formatDateTimeVi as formatDateTimeViBase,
  maskOrderStaffPhoneMiddle,
  maskOrderStaffStreetAddress,
} from '@/lib/admin-format';
import { hasAdminPermission } from '@/lib/api-client';

export type ChatSessionSummary = ChatSessionDto;
export type ChatMessageItem = ChatMessageDto;
export type ChatSessionDetail = ChatSessionDetailDto;
export type HandoverRiskLevel = ChatRiskLevel;

export interface ChatbotPermissions {
  isSuperAdmin: boolean;
  isOrderStaff: boolean;
  isWarehouseManager: boolean;
  isCatalogAiOperator: boolean;
  isReadOnly: boolean;
  canRead: boolean;
  canHandover: boolean;
  canExecuteCompensation: boolean;
  canAnnotate: boolean;
  canModerate: boolean;
  canUnmaskPii: boolean;
  canUnmaskPiiNow: boolean;
  canSeeLayer5Cost: boolean;
  canNavigateRagKb: boolean;
  lockedToStorefrontOnly: boolean;
  allowedChannels: readonly ChatChannel[];
}

export function computeChatbotPermissions(
  roles: readonly Role[],
  mfaVerified: boolean,
): ChatbotPermissions {
  const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);
  const isOrderStaff = roles.includes(Role.ORDER_STAFF);
  const isWarehouseManager = roles.includes(Role.WAREHOUSE_MANAGER);
  const isCatalogAiOperator = roles.includes(Role.CATALOG_AI_OPERATOR);

  const canRead = hasAdminPermission(roles, Permission.CHATBOT_SESSION_READ);
  const canHandover = hasAdminPermission(roles, Permission.CHATBOT_SESSION_HANDOVER);
  const canExecuteCompensation =
    isSuperAdmin ||
    isOrderStaff ||
    hasAdminPermission(roles, Permission.ORDER_MANAGE) ||
    hasAdminPermission(roles, Permission.ORDER_EDIT);
  const canAnnotate = hasAdminPermission(roles, Permission.CHATBOT_SESSION_ANNOTATE);
  const canModerate =
    isSuperAdmin && hasAdminPermission(roles, Permission.CHATBOT_SESSION_MODERATE);
  const canUnmaskPii = isSuperAdmin;
  const canUnmaskPiiNow = isSuperAdmin && mfaVerified;
  const canSeeLayer5Cost = canReadCostPrice(roles);
  const canNavigateRagKb =
    isSuperAdmin ||
    (isCatalogAiOperator &&
      hasAdminPermission(roles, Permission.CATALOG_PRODUCT_WRITE) &&
      hasAdminPermission(roles, Permission.CATALOG_AI_APPROVE));

  const lockedToStorefrontOnly =
    isOrderStaff && !isSuperAdmin && !isCatalogAiOperator && !isWarehouseManager;

  // Tin nhắn CSKH desk is strictly for customer conversations (STOREFRONT / Omnichannel);
  // internal ADMIN_MCP sessions live exclusively inside McpCopilotDrawer.
  const allowedChannels: readonly ChatChannel[] = [ChatChannel.STOREFRONT];

  const isReadOnly =
    canRead && !canHandover && !canAnnotate && !canModerate;

  return {
    isSuperAdmin,
    isOrderStaff,
    isWarehouseManager,
    isCatalogAiOperator,
    isReadOnly,
    canRead,
    canHandover,
    canExecuteCompensation,
    canAnnotate,
    canModerate,
    canUnmaskPii,
    canUnmaskPiiNow,
    canSeeLayer5Cost,
    canNavigateRagKb,
    lockedToStorefrontOnly,
    allowedChannels,
  };
}

export const ADMIN_PII_UNMASK_TTL_MS = 300_000;

export function computeUnmaskPiiRemainingMs(
  unmaskedAtIso: string | null | undefined,
  expiresAtIso?: string | null,
  nowMs: number = Date.now(),
  ttlMs: number = ADMIN_PII_UNMASK_TTL_MS,
): number {
  const explicitExpiry =
    typeof expiresAtIso === 'string' && expiresAtIso.trim().length > 0
      ? Date.parse(expiresAtIso)
      : NaN;
  const startedAt =
    typeof unmaskedAtIso === 'string' && unmaskedAtIso.trim().length > 0
      ? Date.parse(unmaskedAtIso)
      : NaN;
  const deadlineMs = Number.isFinite(explicitExpiry)
    ? explicitExpiry
    : Number.isFinite(startedAt)
      ? startedAt + Math.max(1_000, ttlMs)
      : NaN;
  if (!Number.isFinite(deadlineMs) || deadlineMs <= nowMs) {
    return 0;
  }
  return Math.max(0, deadlineMs - nowMs);
}

export function isUnmaskPiiStateActive(
  state:
    | {
        unmaskedAt?: string | null;
        expiresAt?: string | null;
      }
    | null
    | undefined,
  nowMs: number = Date.now(),
): boolean {
  return Boolean(
    state &&
      computeUnmaskPiiRemainingMs(state.unmaskedAt, state.expiresAt, nowMs) > 0,
  );
}


export const AGENT_WIP_CAP_PRESETS: readonly number[] = [3, 5, 8, 10];

export type AgentWipLoadTone = 'ok' | 'warning' | 'full';

export function getAgentWipLoadTone(
  activeWipCount: number,
  wipCap: number,
): AgentWipLoadTone {
  const safeCap = Math.max(1, wipCap);
  const ratio = Math.max(0, activeWipCount) / safeCap;
  if (ratio >= 1) return 'full';
  if (ratio >= 0.8) return 'warning';
  return 'ok';
}


export function isSessionSlaWarningVisible(
  session: Pick<
    ChatSessionDto,
    'id' | 'status' | 'firstAgentReplyAt' | 'slaWarningActive' | 'slaWarningSentAt'
  >,
  liveSlaWarningSessionIds?: ReadonlySet<string>,
): boolean {
  const closedStatuses: readonly ChatSessionStatus[] = [
    ChatSessionStatus.RESOLVED,
    ChatSessionStatus.AUTO_RESOLVED,
    ChatSessionStatus.ARCHIVED,
    ChatSessionStatus.FLAGGED_ABUSE,
  ];
  if (closedStatuses.includes(session.status)) {
    return false;
  }
  if (session.firstAgentReplyAt && session.firstAgentReplyAt.trim().length > 0) {
    return false;
  }
  if (liveSlaWarningSessionIds?.has(session.id)) {
    return true;
  }
  if (session.slaWarningActive !== undefined) {
    return Boolean(session.slaWarningActive);
  }
  return Boolean(session.slaWarningSentAt);
}


export interface SessionSlaBadgeInfo {
  isBreached: boolean;
  label: string;
  title: string;
  tone: 'breached' | 'urgent' | 'ok';
}

export function computeSlaBadgeInfo(
  session: Pick<ChatSessionDto, 'status' | 'slaDueAt' | 'slaBreached'>,
  nowMs: number = Date.now(),
): SessionSlaBadgeInfo | null {
  const closedStatuses: readonly ChatSessionStatus[] = [
    ChatSessionStatus.RESOLVED,
    ChatSessionStatus.AUTO_RESOLVED,
    ChatSessionStatus.ARCHIVED,
    ChatSessionStatus.FLAGGED_ABUSE,
  ];
  if (closedStatuses.includes(session.status)) {
    return null;
  }

  const dueTs = session.slaDueAt ? new Date(session.slaDueAt).getTime() : NaN;
  const hasDueTs = Number.isFinite(dueTs);

  if (session.slaBreached || (hasDueTs && dueTs <= nowMs)) {
    const overdueMin = hasDueTs
      ? Math.max(0, Math.floor((nowMs - dueTs) / 60_000))
      : 0;
    return {
      isBreached: true,
      label: overdueMin > 0 ? `QUÁ HẠN SLA +${overdueMin}p` : 'QUÁ HẠN SLA',
      title: session.slaDueAt
        ? `Hạn SLA: ${formatDateTimeVi(session.slaDueAt)}`
        : 'Phiên đã vượt ngưỡng SLA cam kết',
      tone: 'breached',
    };
  }

  if (!hasDueTs) {
    return null;
  }

  const remainingSec = Math.max(0, Math.floor((dueTs - nowMs) / 1000));
  const remainingMin = Math.ceil(remainingSec / 60);
  const label =
    remainingMin < 60
      ? `SLA còn ${remainingMin}p`
      : `SLA còn ${Math.floor(remainingMin / 60)}g${remainingMin % 60 > 0 ? `${remainingMin % 60}p` : ''}`;

  return {
    isBreached: false,
    label,
    title: `Hạn SLA: ${formatDateTimeVi(session.slaDueAt)}`,
    tone: remainingMin <= 3 ? 'urgent' : 'ok',
  };
}


export function formatDateTimeVi(iso: string | null | undefined): string {
  return formatDateTimeViBase(iso, { variant: 'noYear' });
}

export function formatRelativeTimeVi(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return '—';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Vừa xong';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} phút trước`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} giờ trước`;
  return formatDateTimeVi(iso);
}


/**
 * Strictly mask any receiver account input to `*XXXX` (last 4 digits only).
 * Returns `null` when fewer than 4 digits are present so full bank account numbers (>= 8 digits) can NEVER leak to UI.
 */
export function formatMaskedAccountLast4(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 4) return null;
  return `*${digits.slice(-4)}`;
}

const PURE_DIGIT_PII_TOKEN_RE = /(?:^|[^A-Za-z0-9])\d{10,}(?=$|[^A-Za-z0-9])/;
const DIGIT_PUNCT_ONLY_RE = /^[\d\s.-]+$/;

export function sanitizeSafeTransactionRef(
  raw: string | null | undefined,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 64);
  if (!trimmed) return null;
  // Reject standalone >=10-digit numeric strings (phone / CCCD / bank account)
  if (PURE_DIGIT_PII_TOKEN_RE.test(trimmed)) {
    return null;
  }
  if (DIGIT_PUNCT_ONLY_RE.test(trimmed)) {
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length >= 10) {
      return null;
    }
  }
  return trimmed;
}

export type DualTierProofViewLevel =
  | 'FULL_UNREDACTED'
  | 'PARTIAL_STAFF_REDACTED'
  | 'LEGACY_REDACTED_ONLY';

export interface DualTierProofAttachmentFields {
  redactedUrl?: string | null;
  originalPrivateObjectKey?: string | null;
  originalPrivateBucket?: string | null;
  originalImageUrl?: string | null;
  hasOriginalProof?: boolean;
  hasOriginalForSuperAdmin?: boolean;
  viewLevel?: DualTierProofViewLevel;
  isRedactedForViewer?: boolean;
  redactedFields?: string[];
  isIncompleteOrCropped?: boolean;
  ocrAmountVnd?: number | null;
  extractedOrderRefs?: string[];
  matchedOrderCode?: string | null;
  reconciliationDiffVnd?: number | null;
  badgeLabelVi?: string | null;
}

export interface DualTierOrderDossierFields {
  customerName?: string | null;
  customerPhone?: string | null;
  customerEmail?: string | null;
  shippingAddress?: string | null;
  bankAccount?: string | null;
  providerTxId?: string | null;
  reconciliationDiffVnd?: number | null;
  viewLevel?: DualTierProofViewLevel;
}

export type AdminProjectedAttachment = ChatReceiptAttachment &
  DualTierProofAttachmentFields;

export type AdminProjectedVerifiedOrderContext = VerifiedOrderProofContext &
  DualTierOrderDossierFields;

export interface AdminProofRbacBadgeDescriptor {
  label: string;
  isUnredacted: boolean;
  isLegacyNote: boolean;
  tone: 'emerald' | 'amber' | 'neutral';
}

export function resolveAdminProofRbacBadge(
  attachment: AdminProjectedAttachment,
  isSuperAdmin: boolean,
): AdminProofRbacBadgeDescriptor {
  const isSensitiveId =
    attachment.imageCategory === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    attachment.forensicsVerdict ===
      ReceiptForensicsVerdict.SENSITIVE_ID_REDACTED;
  if (isSensitiveId) {
    return {
      label: '🔒 CCCD/Giấy tờ đã che mờ (0% lưu ảnh gốc)',
      isUnredacted: false,
      isLegacyNote: false,
      tone: 'amber',
    };
  }

  if (isSuperAdmin) {
    if (attachment.viewLevel === 'LEGACY_REDACTED_ONLY') {
      return {
        label: 'Ảnh từ phiên bản cũ',
        isUnredacted: false,
        isLegacyNote: true,
        tone: 'neutral',
      };
    }
    const hasUnredacted = Boolean(
      attachment.viewLevel === 'FULL_UNREDACTED' ||
        attachment.hasOriginalProof ||
        attachment.hasOriginalForSuperAdmin ||
        (typeof attachment.originalPrivateObjectKey === 'string' &&
          attachment.originalPrivateObjectKey.trim().length > 0) ||
        (typeof attachment.originalImageUrl === 'string' &&
          attachment.originalImageUrl.trim().length > 0) ||
        (typeof attachment.imageUrl === 'string' &&
          attachment.imageUrl.trim().endsWith('/original-image')),
    );
    if (hasUnredacted) {
      return {
        label: '👁️ Hiển thị đầy đủ (Quyền Admin) · CSKH đã che SĐT, Địa chỉ',
        isUnredacted: true,
        isLegacyNote: false,
        tone: 'emerald',
      };
    }
    if (
      attachment.piiRedacted === true ||
      attachment.redactedBoxCount > 0 ||
      attachment.isRedactedForViewer === true
    ) {
      return {
        label: 'Ảnh từ phiên bản cũ',
        isUnredacted: false,
        isLegacyNote: true,
        tone: 'neutral',
      };
    }
    return {
      label: '👁️ Hiển thị đầy đủ (Quyền Admin) · CSKH đã che SĐT, Địa chỉ',
      isUnredacted: true,
      isLegacyNote: false,
      tone: 'emerald',
    };
  }

  return {
    label: '🔒 Đã che một phần PII (Chế độ CSKH)',
    isUnredacted: false,
    isLegacyNote: false,
    tone: 'amber',
  };
}

export function projectOrderDossierContactForRole(
  context: AdminProjectedVerifiedOrderContext | null | undefined,
  isSuperAdmin: boolean,
): {
  customerName: string | null;
  phoneDisplay: string | null;
  addressDisplay: string | null;
  accountDisplay: string | null;
} | null {
  if (!context) return null;
  const customerName = context.customerName?.trim() || null;
  const rawPhone = context.customerPhone?.trim() || null;
  const rawAddress = context.shippingAddress?.trim() || null;
  const rawAccount = context.bankAccount?.trim() || null;
  if (!customerName && !rawPhone && !rawAddress && !rawAccount) {
    return null;
  }

  if (isSuperAdmin) {
    return {
      customerName,
      phoneDisplay: rawPhone,
      addressDisplay: rawAddress,
      accountDisplay: rawAccount,
    };
  }

  return {
    customerName,
    phoneDisplay: maskOrderStaffPhoneMiddle(rawPhone),
    addressDisplay: maskOrderStaffStreetAddress(rawAddress),
    accountDisplay: rawAccount ? formatMaskedAccountLast4(rawAccount) : null,
  };
}


export type ChatSessionDispatchModeValue =
  | 'AUTO_ASSIGNED'
  | 'MANUAL_CLAIM'
  | 'SLA_REASSIGNED';

export function normalizeChatSessionDispatchMode(
  raw: unknown,
): ChatSessionDispatchModeValue | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (
    upper === 'AUTO_ASSIGNED' ||
    upper === 'MANUAL_CLAIM' ||
    upper === 'SLA_REASSIGNED'
  ) {
    return upper;
  }
  return null;
}


export type ChatbotInboxTabKey =
  | 'needs_attention'
  | 'mine'
  | 'waiting_evidence'
  | 'completed'
  | 'all';

export function inboxTabKeyToApiTab(
  key: ChatbotInboxTabKey,
): AdminChatbotInboxTab {
  switch (key) {
    case 'needs_attention':
      return AdminChatbotInboxTab.NEEDS_ACTION;
    case 'mine':
      return AdminChatbotInboxTab.MINE;
    case 'waiting_evidence':
      return AdminChatbotInboxTab.WAITING_IMAGE;
    case 'completed':
      return AdminChatbotInboxTab.COMPLETED;
    case 'all':
    default:
      return AdminChatbotInboxTab.ALL;
  }
}

export function isClosedChatSessionStatus(
  status: ChatSessionStatus,
): boolean {
  return (
    status === ChatSessionStatus.RESOLVED ||
    status === ChatSessionStatus.AUTO_RESOLVED ||
    status === ChatSessionStatus.FLAGGED_ABUSE ||
    status === ChatSessionStatus.ARCHIVED
  );
}


export interface ChatbotInboxFiltersShape {
  inboxTab?: ChatbotInboxTabKey;
  channel: 'ALL' | ChatChannel;
  sourcePlatform?: 'ALL' | OmnichannelPlatform;
  status: 'ALL' | ChatSessionStatus;
  ragStatus: 'ALL' | ChatRagStatus;
  csat: 'ALL' | ChatFeedbackRating;
  intent: string;
  model: string;
  minLatencyMs: string;
  hasSecurityFlags: boolean;
  search: string;
  unassignedOnly: boolean;
  myAssignedOnly: boolean;
  priorityTier: 'ALL' | ChatPriorityTier;
  riskLevel: 'ALL' | ChatRiskLevel;
  issueCategory: string;
  slaBreached: boolean;
  sortBy: AdminChatbotSessionsSortBy;
}

const ADVANCED_FILTER_STATUSES: ReadonlySet<ChatSessionStatus> = new Set([
  ChatSessionStatus.ACTIVE,
  ChatSessionStatus.AGENT_HANDLING,
  ChatSessionStatus.AUTO_RESOLVED,
  ChatSessionStatus.RESOLVED,
  ChatSessionStatus.FLAGGED_ABUSE,
  ChatSessionStatus.ARCHIVED,
]);

export function countActiveAdvancedFilters(
  filters: ChatbotInboxFiltersShape,
  lockedToStorefrontOnly: boolean,
): number {
  let count = 0;

  if (!lockedToStorefrontOnly && filters.channel !== 'ALL') {
    count += 1;
  }
  if (
    filters.status !== 'ALL' &&
    ADVANCED_FILTER_STATUSES.has(filters.status)
  ) {
    count += 1;
  }
  if (filters.ragStatus !== 'ALL') {
    count += 1;
  }
  if (filters.csat !== 'ALL') {
    count += 1;
  }
  if (filters.priorityTier !== 'ALL') {
    count += 1;
  }
  if (filters.riskLevel !== 'ALL') {
    count += 1;
  }
  if (filters.issueCategory.trim().length > 0) {
    count += 1;
  }
  if (filters.slaBreached) {
    count += 1;
  }
  if (filters.hasSecurityFlags) {
    count += 1;
  }
  if (filters.intent.trim().length > 0) {
    count += 1;
  }
  if (filters.model.trim().length > 0) {
    count += 1;
  }
  if (filters.minLatencyMs.trim().length > 0) {
    count += 1;
  }
  if (filters.unassignedOnly) {
    count += 1;
  }

  return count;
}

export function resolveInboxTabFromFilters(
  filters: ChatbotInboxFiltersShape,
): ChatbotInboxTabKey {
  if (filters.inboxTab) {
    return filters.inboxTab;
  }
  if (filters.myAssignedOnly) {
    return 'mine';
  }
  if (filters.status === ChatSessionStatus.ESCALATED_TO_HUMAN) {
    return 'needs_attention';
  }
  if (filters.status === ChatSessionStatus.WAITING_EVIDENCE) {
    return 'waiting_evidence';
  }
  if (
    filters.status === ChatSessionStatus.RESOLVED ||
    filters.status === ChatSessionStatus.AUTO_RESOLVED
  ) {
    return 'completed';
  }
  return 'all';
}

export function buildFilterPatchForInboxTab(
  tab: ChatbotInboxTabKey,
): Partial<ChatbotInboxFiltersShape> {
  switch (tab) {
    case 'needs_attention':
      return {
        inboxTab: 'needs_attention',
        status: 'ALL',
        myAssignedOnly: false,
        unassignedOnly: false,
        sortBy: AdminChatbotSessionsSortBy.PRIORITY_SLA_FIFO,
      };
    case 'mine':
      return {
        inboxTab: 'mine',
        status: 'ALL',
        myAssignedOnly: true,
        unassignedOnly: false,
      };
    case 'waiting_evidence':
      return {
        inboxTab: 'waiting_evidence',
        status: ChatSessionStatus.WAITING_EVIDENCE,
        myAssignedOnly: false,
        unassignedOnly: false,
      };
    case 'completed':
      return {
        inboxTab: 'completed',
        status: 'ALL',
        myAssignedOnly: false,
        unassignedOnly: false,
      };
    case 'all':
    default:
      return {
        inboxTab: 'all',
        status: 'ALL',
        myAssignedOnly: false,
        unassignedOnly: false,
      };
  }
}


export type PrimaryHeaderActionKind = 'takeover' | 'close' | 'none';

export interface PrimaryHeaderActionDescriptor {
  kind: PrimaryHeaderActionKind;
  label: string;
  description: string;
}

export function resolvePrimaryHeaderAction(
  session: Pick<ChatSessionDto, 'status' | 'assignedAgentId'> & {
    dekStatus?: ChatSessionDekStatus;
  },
  permissions: Pick<ChatbotPermissions, 'canHandover'>,
): PrimaryHeaderActionDescriptor {
  if (
    !permissions.canHandover ||
    session.dekStatus === ChatSessionDekStatus.SHREDDED
  ) {
    return { kind: 'none', label: '', description: '' };
  }

  switch (session.status) {
    case ChatSessionStatus.AGENT_HANDLING:
      return {
        kind: 'close',
        label: 'Hoàn tất phiên',
        description: 'Đóng phiên sau khi đã hỗ trợ xong khách hàng',
      };
    case ChatSessionStatus.ESCALATED_TO_HUMAN:
    case ChatSessionStatus.ACTIVE:
    case ChatSessionStatus.WAITING_EVIDENCE:
      return {
        kind: 'takeover',
        label: 'Tiếp nhận hỗ trợ',
        description: 'Nhận phiên để trực tiếp trò chuyện và xử lý cho khách',
      };
    case ChatSessionStatus.RESOLVED:
    case ChatSessionStatus.AUTO_RESOLVED:
      return {
        kind: 'takeover',
        label: 'Mở lại hỗ trợ',
        description: 'Mở lại phiên để tiếp tục trò chuyện và hỗ trợ khách hàng',
      };
    case ChatSessionStatus.FLAGGED_ABUSE:
    case ChatSessionStatus.ARCHIVED:
    default:
      return { kind: 'none', label: '', description: '' };
  }
}


export function normalizeFrustrationLevelValue(
  raw: unknown,
): FrustrationLevel | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  if (upper === FrustrationLevel.HIGH_ESCALATION_RISK) {
    return FrustrationLevel.HIGH_ESCALATION_RISK;
  }
  if (upper === FrustrationLevel.RISING) {
    return FrustrationLevel.RISING;
  }
  if (upper === FrustrationLevel.CALM) {
    return FrustrationLevel.CALM;
  }
  return null;
}


export interface ReplyWindowSlaDisplay {
  visible: boolean;
  expired: boolean;
  urgent: boolean;
  remainingMs: number | null;
  labelVi: string;
}

export function computeReplyWindowSlaDisplay(
  replyWindowExpiresAt: string | null | undefined,
  nowMs: number = Date.now(),
  sourcePlatform?: OmnichannelPlatform | string | null,
): ReplyWindowSlaDisplay {
  if (
    sourcePlatform !== undefined &&
    sourcePlatform !== null &&
    normalizeOmnichannelPlatform(
      sourcePlatform,
      OmnichannelPlatform.WEB_STOREFRONT,
    ) === OmnichannelPlatform.WEB_STOREFRONT
  ) {
    return {
      visible: false,
      expired: false,
      urgent: false,
      remainingMs: null,
      labelVi: '',
    };
  }

  if (
    typeof replyWindowExpiresAt !== 'string' ||
    replyWindowExpiresAt.trim().length === 0
  ) {
    return {
      visible: false,
      expired: false,
      urgent: false,
      remainingMs: null,
      labelVi: '',
    };
  }

  const expiresTs = Date.parse(replyWindowExpiresAt);
  if (!Number.isFinite(expiresTs)) {
    return {
      visible: false,
      expired: false,
      urgent: false,
      remainingMs: null,
      labelVi: '',
    };
  }

  const diffMs = expiresTs - nowMs;
  if (diffMs <= 0) {
    return {
      visible: true,
      expired: true,
      urgent: true,
      remainingMs: 0,
      labelVi: '⚠ Quá hạn cửa sổ 24h',
    };
  }

  const totalMinutes = Math.max(1, Math.floor(diffMs / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const labelVi =
    hours > 0 ? `⏱ SLA ${hours}g ${minutes}p` : `⏱ SLA ${minutes}p`;

  return {
    visible: true,
    expired: false,
    urgent: diffMs < 4 * 3_600_000,
    remainingMs: diffMs,
    labelVi,
  };
}


export function matchesOmnichannelPlatformFilter(
  sessionOrPlatform:
    | Pick<ChatSessionDto, 'sourcePlatform'>
    | OmnichannelPlatform
    | string
    | null
    | undefined,
  filterPlatform: 'ALL' | OmnichannelPlatform | undefined,
): boolean {
  if (!filterPlatform || filterPlatform === 'ALL') {
    return true;
  }
  const rawPlatform =
    typeof sessionOrPlatform === 'string'
      ? sessionOrPlatform
      : sessionOrPlatform?.sourcePlatform;
  const resolved = normalizeOmnichannelPlatform(
    rawPlatform,
    OmnichannelPlatform.WEB_STOREFRONT,
  );
  return resolved === filterPlatform;
}

export function applySessionFilterPatchWithPageReset<
  TFilters extends { channel: 'ALL' | ChatChannel },
>(
  prevFilters: TFilters,
  patch: Partial<TFilters>,
  options?: { lockedToStorefrontOnly?: boolean },
): { nextFilters: TFilters; nextPage: 1 } {
  const nextChannel = options?.lockedToStorefrontOnly
    ? ChatChannel.STOREFRONT
    : (patch.channel ?? prevFilters.channel);
  return {
    nextFilters: {
      ...prevFilters,
      ...patch,
      channel: nextChannel,
    },
    nextPage: 1,
  };
}
