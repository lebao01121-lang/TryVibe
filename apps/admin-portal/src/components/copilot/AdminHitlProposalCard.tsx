'use client';

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  AdminAiProposalStatus,
  AdminAiProposalType,
  type CopilotActionCard,
  type Role,
  type ZaloDocumentFormat,
} from '@atelier/contracts';
import { adminFetch } from '@/lib/api-client';
import { dispatchAdminNavigate } from '@/lib/admin-cross-tab-intent';
import {
  COMPACT_PAGE_SIZE_OPTIONS,
  usePagination,
} from '@/hooks/usePagination';
import { PaginationBar } from '../PaginationBar';
import { emitPortalToast } from '../PortalToastBanner';
import {
  checkProposalRoleAuthorization,
  extractApprovalExecutionOutcome,
  isAllowedAdminHitlDecisionEndpoint,
  normalizeAdminHitlProposalCard,
  validateProposalEditableField,
} from './copilot-ui-helpers';

export interface AdminHitlProposalDecisionPatch {
  cardId: string;
  proposalId: string;
  status: AdminAiProposalStatus;
  executedEntityId?: string | null;
  executedEntityCode?: string | null;
  executedEntityType?: string | null;
  poId?: string | null;
  poNumber?: string | null;
  auditLogId?: string | null;
  rejectionReason?: string | null;
  editedParams?: Record<string, unknown>;
}

export interface AdminHitlProposalCardProps {
  card: CopilotActionCard;
  cardIndex?: number;
  activeRole: Role;
  roles?: readonly Role[];
  twoFactorVerified: boolean;
  canSeeCost: boolean;
  onDecisionCommitted?: (patch: AdminHitlProposalDecisionPatch) => void;
  onDownloadZaloPoSheet?: (
    poId: string,
    poNumber?: string | null,
    format?: ZaloDocumentFormat,
  ) => void;
  onPromotionApproved?: (promotionId: string) => void;
  onRefreshOverview?: () => void;
}

export function AdminHitlProposalCard({
  card,
  cardIndex = 0,
  activeRole,
  roles,
  twoFactorVerified,
  canSeeCost,
  onDecisionCommitted,
  onDownloadZaloPoSheet,
  onPromotionApproved,
  onRefreshOverview,
}: AdminHitlProposalCardProps) {
  const baseView = useMemo(
    () => normalizeAdminHitlProposalCard(card, canSeeCost),
    [card, canSeeCost],
  );

  const [localOutcome, setLocalOutcome] = useState<{
    status: AdminAiProposalStatus;
    executedEntityId: string | null;
    executedEntityCode: string | null;
    executedEntityType: string | null;
    poIdForZalo: string | null;
    poNumberForZalo: string | null;
    auditLogId: string | null;
    rejectionReason: string | null;
  } | null>(null);

  const effectiveStatus = localOutcome?.status ?? baseView.status;
  const effectiveEntityCode =
    localOutcome?.executedEntityCode ?? baseView.executedEntityCode;
  const effectiveEntityId =
    localOutcome?.executedEntityId ?? baseView.executedEntityId;
  const effectivePoId = localOutcome?.poIdForZalo ?? baseView.poIdForZalo;
  const effectivePoNumber =
    localOutcome?.poNumberForZalo ?? baseView.poNumberForZalo;
  const effectiveAuditLogId = localOutcome?.auditLogId ?? baseView.auditLogId;
  const effectiveRejectionReason =
    localOutcome?.rejectionReason ?? baseView.rejectionReason;

  // Editable parameters map (initialized from card.payload.editableFields / editableParams)
  const [editedValues, setEditedValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const f of baseView.editableFields) {
      init[f.key] = String(f.value ?? '');
    }
    return init;
  });

  useEffect(() => {
    setEditedValues((prev) => {
      const next: Record<string, string> = {};
      for (const f of baseView.editableFields) {
        next[f.key] = prev[f.key] !== undefined ? prev[f.key]! : String(f.value ?? '');
      }
      return next;
    });
  }, [baseView.editableFields]);

  // Inline 2FA state
  const [mfaPromptForced, setMfaPromptForced] = useState(false);
  const [otpMethod, setOtpMethod] = useState<'TOTP' | 'EMAIL_OTP'>('TOTP');
  const [otpCode, setOtpCode] = useState('');
  const [sendingEmailOtp, setSendingEmailOtp] = useState(false);
  const [otpNotice, setOtpNotice] = useState<string | null>(null);
  const otpInputRef = useRef<HTMLInputElement | null>(null);

  // Optional rejection reason & request status
  const [showRejectReasonBox, setShowRejectReasonBox] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [busyAction, setBusyAction] = useState<'APPROVE' | 'REJECT' | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const roleAuth = useMemo(
    () =>
      checkProposalRoleAuthorization(
        roles && roles.length > 0 ? roles : activeRole,
        baseView.proposalType,
      ),
    [roles, activeRole, baseView.proposalType],
  );

  const needsInline2fa =
    roleAuth.allowed &&
    effectiveStatus === AdminAiProposalStatus.PENDING_ADMIN_APPROVAL &&
    ((baseView.requires2fa && !twoFactorVerified) || mfaPromptForced);

  const fieldValidations = useMemo(() => {
    const map: Record<
      string,
      ReturnType<typeof validateProposalEditableField>
    > = {};
    for (const field of baseView.editableFields) {
      const rawVal = editedValues[field.key] ?? String(field.value ?? '');
      map[field.key] = validateProposalEditableField(field, rawVal);
    }
    return map;
  }, [baseView.editableFields, editedValues]);

  const hasFieldValidationError = useMemo(
    () => Object.values(fieldValidations).some((v) => !v.valid),
    [fieldValidations],
  );

  const impactPagination = usePagination(baseView.impactMetrics, {
    defaultPageSize: 10,
    pageSizeOptions: COMPACT_PAGE_SIZE_OPTIONS,
    resetDeps: [baseView.proposalId],
  });

  const handleSendEmailOtp = async () => {
    setSendingEmailOtp(true);
    setErrorMessage(null);
    setOtpNotice(null);
    const res = await adminFetch<{ sent?: boolean; message?: string }>(
      '/api/v1/auth/2fa/email-otp/send',
      {
        method: 'POST',
        body: JSON.stringify({ purpose: 'MFA_LOGIN' }),
      },
    );
    setSendingEmailOtp(false);
    if (res.ok) {
      setOtpNotice(
        'Đã gửi mã OTP 6 chữ số qua Email (kiểm tra hộp thư hoặc Mailpit :8025).',
      );
      otpInputRef.current?.focus();
    } else {
      setErrorMessage(
        res.error?.message || 'Chưa thể gửi mã Email OTP. Vui lòng thử lại.',
      );
    }
  };

  const buildEditedParamsPayload = (): Record<string, unknown> => {
    const params: Record<string, unknown> = {};
    for (const field of baseView.editableFields) {
      const v = fieldValidations[field.key];
      if (v && v.valid) {
        params[field.key] = v.parsedValue;
      }
    }
    return params;
  };

  const handleApprove = async () => {
    if (!roleAuth.allowed || busyAction || hasFieldValidationError) return;

    const cleanedOtp = otpCode.trim();
    if (needsInline2fa && cleanedOtp.length < 6) {
      setErrorMessage(
        'Đề xuất yêu cầu xác thực 2FA — vui lòng nhập mã 6 chữ số trước khi phê duyệt.',
      );
      otpInputRef.current?.focus();
      return;
    }

    if (!isAllowedAdminHitlDecisionEndpoint(baseView.approveEndpoint, 'approve')) {
      setErrorMessage(
        'Đường dẫn phê duyệt đề xuất không thuộc danh sách cho phép.',
      );
      return;
    }

    setBusyAction('APPROVE');
    setErrorMessage(null);

    const editedParams = buildEditedParamsPayload();
    const res = await adminFetch<Record<string, unknown>>(
      baseView.approveEndpoint,
      {
        method: 'POST',
        body: JSON.stringify({
          editedParams,
          ...(cleanedOtp.length >= 6 ? { otpCode: cleanedOtp, otpMethod } : {}),
        }),
      },
    );

    setBusyAction(null);

    if (res.ok) {
      const outcome = extractApprovalExecutionOutcome(res.data, baseView);
      setLocalOutcome({
        status: AdminAiProposalStatus.APPROVED_EXECUTED,
        executedEntityId: outcome.executedEntityId,
        executedEntityCode: outcome.executedEntityCode,
        executedEntityType: outcome.executedEntityType,
        poIdForZalo: outcome.poIdForZalo,
        poNumberForZalo: outcome.poNumberForZalo,
        auditLogId: outcome.auditLogId,
        rejectionReason: null,
      });

      onDecisionCommitted?.({
        cardId: card.id,
        proposalId: baseView.proposalId,
        status: AdminAiProposalStatus.APPROVED_EXECUTED,
        executedEntityId: outcome.executedEntityId,
        executedEntityCode: outcome.executedEntityCode,
        executedEntityType: outcome.executedEntityType,
        poId: outcome.poIdForZalo,
        poNumber: outcome.poNumberForZalo,
        auditLogId: outcome.auditLogId,
        editedParams,
      });

      const codeSuffix = outcome.executedEntityCode
        ? ` (${outcome.executedEntityCode})`
        : '';
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ PHÊ DUYỆT & THỰC THI',
        message: `Đã thực thi ${baseView.proposalTypeLabelVi.toLowerCase()}${codeSuffix}.`,
      });

      if (
        baseView.proposalType === AdminAiProposalType.PROMOTION_CLEARANCE &&
        outcome.executedEntityId
      ) {
        onPromotionApproved?.(outcome.executedEntityId);
      }
      onRefreshOverview?.();
      return;
    }

    const errCode = (res.error?.code ?? '').toUpperCase();
    const errMsg = res.error?.message ?? '';
    if (
      errCode === 'MFA_REQUIRED' ||
      errCode === 'TWO_FACTOR_REQUIRED' ||
      errMsg.includes('MFA_REQUIRED')
    ) {
      setMfaPromptForced(true);
      setErrorMessage(
        'Phiên quản trị cần xác thực 2FA — vui lòng nhập mã 6 chữ số (TOTP hoặc Email OTP) ngay bên dưới để hoàn tất.',
      );
      window.setTimeout(() => otpInputRef.current?.focus(), 60);
      return;
    }

    setErrorMessage(
      errMsg || 'Không thể phê duyệt thực thi đề xuất. Vui lòng kiểm tra lại.',
    );
  };

  const handleReject = async () => {
    if (!roleAuth.allowed || busyAction) return;
    if (!isAllowedAdminHitlDecisionEndpoint(baseView.rejectEndpoint, 'reject')) {
      setErrorMessage(
        'Đường dẫn từ chối đề xuất không thuộc danh sách cho phép.',
      );
      return;
    }
    setBusyAction('REJECT');
    setErrorMessage(null);

    const reasonToSend =
      rejectReason.trim() || 'Quản trị viên từ chối đề xuất trên Trợ lý Điều hành';

    const res = await adminFetch<Record<string, unknown>>(
      baseView.rejectEndpoint,
      {
        method: 'POST',
        body: JSON.stringify({ reason: reasonToSend }),
      },
    );

    setBusyAction(null);

    if (res.ok) {
      setLocalOutcome({
        status: AdminAiProposalStatus.REJECTED_BY_ADMIN,
        executedEntityId: null,
        executedEntityCode: null,
        executedEntityType: null,
        poIdForZalo: null,
        poNumberForZalo: null,
        auditLogId:
          typeof res.data?.auditLogId === 'string'
            ? res.data.auditLogId
            : baseView.auditLogId,
        rejectionReason: reasonToSend,
      });

      onDecisionCommitted?.({
        cardId: card.id,
        proposalId: baseView.proposalId,
        status: AdminAiProposalStatus.REJECTED_BY_ADMIN,
        rejectionReason: reasonToSend,
      });

      emitPortalToast({
        kind: 'info',
        title: 'ĐÃ TỪ CHỐI ĐỀ XUẤT',
        message: 'Đã ghi nhận quyết định từ chối — không có dữ liệu giao dịch nào bị thay đổi.',
      });
      return;
    }

    setErrorMessage(
      res.error?.message || 'Không thể từ chối đề xuất. Vui lòng thử lại.',
    );
  };

  const isRestockPoCard =
    baseView.proposalType === AdminAiProposalType.RESTOCK_PO;
  const zaloTargetPoId = effectivePoId || effectiveEntityId || effectiveEntityCode;

  return (
    <article
      data-testid="admin-hitl-proposal-card"
      style={{ '--row-idx': cardIndex } as CSSProperties}
      className="w-full overflow-hidden rounded-2xl border border-[#E5E5E3] bg-white p-3.5 text-xs text-[#111111] shadow-2xs"
    >
      {/* Top Lifecycle Status Badge + Domain Label */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        {effectiveStatus === AdminAiProposalStatus.APPROVED_EXECUTED ? (
          <span
            data-testid="copilot-proposal-status-badge"
            className="inline-flex items-center rounded-full border border-[#15803D]/30 bg-emerald-50 px-2.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-[#15803D]"
          >
            ✓ Đã phê duyệt &amp; Thực thi
          </span>
        ) : effectiveStatus === AdminAiProposalStatus.REJECTED_BY_ADMIN ? (
          <span
            data-testid="copilot-proposal-status-badge"
            className="inline-flex items-center rounded-full border border-[#D4D4D0] bg-[#F6F6F5] px-2.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-[#666660]"
          >
            ✕ Đã từ chối
          </span>
        ) : effectiveStatus === AdminAiProposalStatus.EXPIRED ? (
          <span
            data-testid="copilot-proposal-status-badge"
            className="inline-flex items-center rounded-full border border-[#D4D4D0] bg-[#F6F6F5] px-2.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-[#666660]"
          >
            ⌛ Đã hết hạn đề xuất
          </span>
        ) : (
          <span
            data-testid="copilot-proposal-status-badge"
            className="inline-flex items-center rounded-full border border-[#B45309]/35 bg-amber-50 px-2.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-[#B45309]"
          >
            ⏳ Chờ Quản trị viên phê duyệt
          </span>
        )}

        <span className="rounded-full border border-[#E5E5E3] bg-[#F6F6F5] px-2 py-0.5 text-[9.5px] font-medium whitespace-nowrap text-[#666660]">
          {baseView.proposalCode ?? baseView.proposalTypeLabelVi}
        </span>
      </div>

      {/* Title & Summary */}
      <h3 className="mt-2 text-[13.5px] font-semibold text-[#111111]">
        {card.title}
      </h3>
      <p className="mt-1 text-[11.5px] leading-relaxed text-[#666660]">
        {card.summary}
      </p>

      {/* Impact Simulation Table (Trước -> Sau) */}
      {baseView.impactMetrics.length > 0 || baseView.impactSummaryVi ? (
        <div className="mt-2.5 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="text-[10.5px] font-semibold text-[#111111]">
              Mô phỏng tác động dự kiến (Trước → Sau)
            </span>
            {!canSeeCost && baseView.costDataRedacted ? (
              <span className="text-[9.5px] font-medium whitespace-nowrap text-[#666660]">
                🔒 Đã ẩn giá vốn [RBAC]
              </span>
            ) : null}
          </div>

          {baseView.impactSummaryVi ? (
            <p className="rounded-xl bg-[#F6F6F5] px-2.5 py-1.5 text-[11px] text-[#666660]">
              {baseView.impactSummaryVi}
            </p>
          ) : null}

          {baseView.impactMetrics.length > 0 ? (
            <div className="w-full overflow-x-auto rounded-xl border border-[#E5E5E3] bg-[#F6F6F5]">
              <table className="w-full border-collapse text-left text-[11px]">
                <thead>
                  <tr className="border-b border-[#E5E5E3] bg-[#F6F6F7] text-[10px] font-semibold text-[#666660]">
                    <th className="px-2.5 py-1.5">Chỉ tiêu</th>
                    <th className="px-2 py-1.5 whitespace-nowrap">Trước → Sau</th>
                    <th className="px-2.5 py-1.5 text-right whitespace-nowrap">
                      Biến động
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5E5E3] bg-white">
                  {impactPagination.paginatedItems.map((m, mIdx) => (
                    <tr key={`${m.labelVi}-${mIdx}`}>
                      <td
                        title={m.labelVi}
                        className="max-w-[130px] truncate px-2.5 py-1.5 font-medium text-[#111111]"
                      >
                        {m.labelVi}
                      </td>
                      <td className="px-2 py-1.5 font-mono whitespace-nowrap tabular-nums text-[#111111]">
                        <span className="text-[#666660]">{m.beforeText}</span>
                        <span className="mx-1 text-[#A1A1AA]">→</span>
                        <strong className="font-semibold text-[#111111]">
                          {m.afterText}
                        </strong>
                      </td>
                      <td className="px-2.5 py-1.5 text-right font-mono whitespace-nowrap tabular-nums">
                        {m.deltaText ? (
                          <span
                            className={`inline-block rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                              m.redactedByRbac
                                ? 'bg-[#F6F6F5] text-[#666660]'
                                : m.tone === 'positive'
                                  ? 'bg-emerald-50 text-[#15803D]'
                                  : m.tone === 'negative'
                                    ? 'bg-red-50 text-[#C81E1E]'
                                    : m.tone === 'warning'
                                      ? 'bg-amber-50 text-[#B45309]'
                                      : 'bg-[#F6F6F5] text-[#666660]'
                            }`}
                          >
                            {m.deltaText}
                          </span>
                        ) : (
                          <span className="text-[#A1A1AA]">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          {baseView.impactMetrics.length > impactPagination.pageSize ? (
            <PaginationBar
              compact
              page={impactPagination.page}
              pageSize={impactPagination.pageSize}
              totalItems={impactPagination.totalItems}
              pageSizeOptions={impactPagination.pageSizeOptions}
              onPageChange={impactPagination.setPage}
              onPageSizeChange={impactPagination.setPageSize}
              itemLabel="chỉ tiêu"
              className="pt-1"
            />
          ) : null}

          {baseView.impactWarningsVi.length > 0 ? (
            <ul className="space-y-1">
              {baseView.impactWarningsVi.map((warn, wIdx) => (
                <li
                  key={wIdx}
                  className="rounded-lg border border-[#B45309]/30 bg-amber-50 px-2.5 py-1 text-[10.5px] text-[#B45309]"
                >
                  ⚠️ {warn}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {/* Editable Parameters Box (Only while PENDING_ADMIN_APPROVAL) */}
      {effectiveStatus === AdminAiProposalStatus.PENDING_ADMIN_APPROVAL &&
      baseView.editableFields.length > 0 ? (
        <div
          data-testid="copilot-proposal-editable-fields"
          className="mt-2.5 space-y-2 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] p-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-semibold text-[#111111]">
              ✎ Thông số thực thi (có thể chỉnh trước khi duyệt)
            </span>
            {baseView.requires2fa ? (
              <span className="rounded-md bg-[#111214] px-2 py-0.5 font-mono text-[9px] font-medium whitespace-nowrap text-white">
                Bảo vệ 2FA
              </span>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {baseView.editableFields.map((field, fIdx) => {
              const currentVal =
                editedValues[field.key] ?? String(field.value ?? '');
              const validation = fieldValidations[field.key];
              const isNumeric = field.inputType !== 'TEXT';

              return (
                <div key={`${field.key}-${fIdx}`} className="min-w-0">
                  <label
                    htmlFor={`prop-${baseView.proposalId}-${field.key}`}
                    title={field.labelVi}
                    className="block truncate text-[10px] font-medium text-[#666660]"
                  >
                    {field.labelVi}
                    {field.unitVi ? ` (${field.unitVi})` : ''}
                  </label>
                  <input
                    id={`prop-${baseView.proposalId}-${field.key}`}
                    data-testid={`copilot-proposal-input-${field.key}`}
                    type={isNumeric ? 'number' : 'text'}
                    inputMode={
                      field.inputType === 'INTEGER'
                        ? 'numeric'
                        : isNumeric
                          ? 'decimal'
                          : 'text'
                    }
                    step={field.inputType === 'INTEGER' ? 1 : 'any'}
                    min={field.min ?? undefined}
                    max={field.max ?? undefined}
                    disabled={!roleAuth.allowed || Boolean(busyAction)}
                    value={currentVal}
                    onChange={(e) => {
                      const val = e.target.value;
                      setEditedValues((prev) => ({
                        ...prev,
                        [field.key]: val,
                      }));
                      setErrorMessage(null);
                    }}
                    className={`mt-1 w-full rounded-lg border bg-white px-2.5 py-1.5 font-mono text-[11.5px] tabular-nums text-[#111111] outline-none transition-colors disabled:opacity-55 ${
                      validation && !validation.valid
                        ? 'border-[#C81E1E] bg-red-50'
                        : 'border-[#D4D4D0] focus:border-[#111111]'
                    }`}
                  />
                  {validation && !validation.valid && validation.warningVi ? (
                    <p
                      data-testid="copilot-proposal-field-warning"
                      className="mt-1 text-[10px] font-medium leading-snug text-[#C81E1E]"
                    >
                      {validation.warningVi}
                    </p>
                  ) : field.min != null || field.max != null ? (
                    <p className="mt-0.5 font-mono text-[9.5px] whitespace-nowrap tabular-nums text-[#666660]">
                      Ngưỡng an toàn:{' '}
                      {field.min != null ? `≥ ${field.min}` : ''}
                      {field.min != null && field.max != null ? ' · ' : ''}
                      {field.max != null ? `≤ ${field.max}` : ''}
                      {field.unitVi ? ` ${field.unitVi}` : ''}
                    </p>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {/* Inline Step-Up 2FA Box (Auto-expands when requires2fa && !twoFactorVerified or MFA_REQUIRED) */}
      {needsInline2fa ? (
        <div
          data-testid="copilot-proposal-inline-2fa"
          className="mt-2.5 space-y-2 rounded-xl border border-[#B45309]/40 bg-amber-50 p-2.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <span className="text-[10.5px] font-semibold text-[#B45309]">
              🔐 Xác thực 2FA để thực thi ({otpMethod === 'TOTP' ? 'TOTP' : 'Email OTP'})
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => {
                  setOtpMethod('TOTP');
                  setErrorMessage(null);
                }}
                className={`cursor-pointer rounded-md px-2 py-0.5 text-[9.5px] font-medium transition-colors ${
                  otpMethod === 'TOTP'
                    ? 'bg-[#111111] text-white'
                    : 'border border-[#D4D4D0] bg-white text-[#666660]'
                }`}
              >
                TOTP
              </button>
              <button
                type="button"
                onClick={() => {
                  setOtpMethod('EMAIL_OTP');
                  setErrorMessage(null);
                }}
                className={`cursor-pointer rounded-md px-2 py-0.5 text-[9.5px] font-medium transition-colors ${
                  otpMethod === 'EMAIL_OTP'
                    ? 'bg-[#111111] text-white'
                    : 'border border-[#D4D4D0] bg-white text-[#666660]'
                }`}
              >
                Email OTP
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <input
              ref={otpInputRef}
              type="text"
              inputMode="numeric"
              data-testid="copilot-proposal-otp-input"
              value={otpCode}
              onChange={(e) => {
                setOtpCode(e.target.value.slice(0, 16));
                setErrorMessage(null);
              }}
              placeholder="Mã xác thực 6 chữ số"
              className="min-w-0 flex-1 rounded-lg border border-[#D4D4D0] bg-white px-2.5 py-1.5 font-mono text-[12px] tracking-[0.22em] tabular-nums text-[#111111] outline-none focus:border-[#111111]"
            />
            {otpMethod === 'EMAIL_OTP' ? (
              <button
                type="button"
                disabled={sendingEmailOtp || Boolean(busyAction)}
                onClick={() => void handleSendEmailOtp()}
                className="shrink-0 cursor-pointer rounded-lg border border-[#D4D4D0] bg-white px-2.5 py-1.5 text-[10px] font-semibold whitespace-nowrap text-[#111111] hover:border-[#111111] disabled:opacity-50"
              >
                {sendingEmailOtp ? 'Đang gửi...' : 'Gửi mã OTP'}
              </button>
            ) : null}
          </div>

          {otpNotice ? (
            <p className="text-[10px] text-[#15803D]">{otpNotice}</p>
          ) : null}
        </div>
      ) : null}

      {/* APPROVED_EXECUTED Summary Box + Zalo PO Sheet Export Buttons */}
      {effectiveStatus === AdminAiProposalStatus.APPROVED_EXECUTED ? (
        <div className="mt-2.5 space-y-2">
          <div
            data-testid="copilot-proposal-executed-banner"
            className="rounded-xl border border-[#15803D]/30 bg-emerald-50 px-3 py-2 text-[11px] text-[#15803D]"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="font-semibold">
                ✓ Đã thực thi vào hệ thống nghiệp vụ
              </span>
              {effectiveEntityCode ? (
                <button
                  type="button"
                  data-testid="copilot-proposal-executed-code"
                  title="Nhấn để mở chứng từ vừa thực thi"
                  onClick={() => {
                    if (
                      baseView.proposalType === AdminAiProposalType.RESTOCK_PO
                    ) {
                      dispatchAdminNavigate({
                        tab: 'procurement',
                        poNumber: effectiveEntityCode,
                        searchQuery: effectiveEntityCode,
                      });
                    } else if (
                      baseView.proposalType ===
                      AdminAiProposalType.STOCK_TRANSFER
                    ) {
                      dispatchAdminNavigate({
                        tab: 'inventory',
                        subTab: 'TRANSFERS_2STEP',
                        transferCode: effectiveEntityCode,
                        searchQuery: effectiveEntityCode,
                      });
                    } else if (
                      baseView.proposalType ===
                      AdminAiProposalType.PROMOTION_CLEARANCE
                    ) {
                      dispatchAdminNavigate({
                        tab: 'promotions',
                        searchQuery: effectiveEntityCode,
                      });
                    } else if (
                      baseView.proposalType ===
                      AdminAiProposalType.RMA_REFUND_RESOLUTION
                    ) {
                      dispatchAdminNavigate({
                        tab: 'orders',
                        focusRma: true,
                        searchQuery: effectiveEntityCode,
                      });
                    } else {
                      dispatchAdminNavigate({
                        tab: 'catalog',
                        searchQuery: effectiveEntityCode,
                      });
                    }
                  }}
                  className="cursor-pointer rounded-md bg-[#111214] px-2 py-0.5 font-mono text-[10px] font-semibold whitespace-nowrap tabular-nums text-white underline-offset-2 hover:bg-zinc-800 hover:underline"
                >
                  {effectiveEntityCode} ↗
                </button>
              ) : null}
            </div>
            {effectiveAuditLogId ? (
              <p className="mt-0.5 font-mono text-[9.5px] tabular-nums text-[#15803D]/85">
                Mã nhật ký kiểm toán: {effectiveAuditLogId}
              </p>
            ) : null}
          </div>

          {isRestockPoCard && zaloTargetPoId && onDownloadZaloPoSheet ? (
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-testid="copilot-download-zalo-po-btn"
                onClick={() =>
                  onDownloadZaloPoSheet(zaloTargetPoId, effectivePoNumber, 'pdf')
                }
                className="min-w-[160px] flex-1 cursor-pointer rounded-xl border border-[#15803D]/35 bg-emerald-50 px-3 py-2 text-[11px] font-semibold text-[#15803D] transition-colors hover:bg-emerald-100"
              >
                Tải PDF Phiếu Đặt Hàng gửi Zalo xưởng
              </button>
              <button
                type="button"
                data-testid="copilot-download-zalo-po-png-btn"
                onClick={() =>
                  onDownloadZaloPoSheet(zaloTargetPoId, effectivePoNumber, 'png')
                }
                className="min-w-[150px] flex-1 cursor-pointer rounded-xl border border-[#D4D4D0] bg-[#F6F6F5] px-3 py-2 text-[11px] font-semibold text-[#111111] transition-colors hover:border-[#111111]"
              >
                Tải Ảnh PNG gửi Zalo xưởng
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* REJECTED_BY_ADMIN Summary Box */}
      {effectiveStatus === AdminAiProposalStatus.REJECTED_BY_ADMIN ? (
        <div
          data-testid="copilot-proposal-rejected-banner"
          className="mt-2.5 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] px-3 py-2 text-[11px] text-[#666660]"
        >
          <p className="font-semibold text-[#111111]">✕ Đề xuất đã bị từ chối</p>
          {effectiveRejectionReason ? (
            <p className="mt-0.5 text-[10.5px] text-[#666660]">
              Lý do: {effectiveRejectionReason}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* PENDING_ADMIN_APPROVAL Action Bar */}
      {effectiveStatus === AdminAiProposalStatus.PENDING_ADMIN_APPROVAL ? (
        <div className="mt-3 space-y-2">
          {showRejectReasonBox && roleAuth.allowed ? (
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                placeholder="Lý do từ chối (tùy chọn)..."
                className="min-w-0 flex-1 rounded-xl border border-[#D4D4D0] bg-[#F6F6F5] px-3 py-1.5 text-[11px] text-[#111111] outline-none focus:border-[#111111] focus:bg-white"
              />
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="copilot-proposal-approve-btn"
              disabled={
                !roleAuth.allowed ||
                Boolean(busyAction) ||
                hasFieldValidationError
              }
              onClick={() => void handleApprove()}
              className="flex-1 cursor-pointer rounded-xl bg-[#111111] px-3.5 py-2 text-[11px] font-semibold whitespace-nowrap text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busyAction === 'APPROVE'
                ? 'Đang thực thi...'
                : '✓ Phê duyệt thực thi'}
            </button>

            <button
              type="button"
              data-testid="copilot-proposal-reject-btn"
              disabled={!roleAuth.allowed || Boolean(busyAction)}
              onClick={() => void handleReject()}
              className="cursor-pointer rounded-xl border border-[#C81E1E]/35 px-3 py-2 text-[11px] font-medium whitespace-nowrap text-[#C81E1E] transition-colors hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busyAction === 'REJECT' ? 'Đang từ chối...' : '✕ Từ chối'}
            </button>

            {roleAuth.allowed && !showRejectReasonBox ? (
              <button
                type="button"
                title="Ghi chú lý do từ chối"
                disabled={Boolean(busyAction)}
                onClick={() => setShowRejectReasonBox(true)}
                className="cursor-pointer rounded-xl border border-[#D4D4D0] bg-[#F6F6F5] px-2.5 py-2 text-[10px] font-medium whitespace-nowrap text-[#666660] hover:border-[#111111] hover:text-[#111111]"
              >
                + Lý do
              </button>
            ) : null}
          </div>

          {!roleAuth.allowed && roleAuth.reasonVi ? (
            <p
              data-testid="copilot-proposal-rbac-hint"
              className="text-[10.5px] font-medium text-[#C81E1E]"
            >
              {roleAuth.reasonVi}
            </p>
          ) : null}
        </div>
      ) : null}

      {errorMessage ? (
        <p
          role="alert"
          data-testid="copilot-proposal-error"
          className="mt-2 rounded-xl border border-[#C81E1E]/30 bg-red-50 px-2.5 py-1.5 text-[11px] text-[#C81E1E]"
        >
          {errorMessage}
        </p>
      ) : null}
    </article>
  );
}
