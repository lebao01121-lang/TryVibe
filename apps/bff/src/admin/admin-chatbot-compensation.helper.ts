import { randomBytes } from 'node:crypto';
import { HttpException, HttpStatus } from '@nestjs/common';
import {
  asRecord,
  CHAT_SOCKET_EVENTS,
  ChatChannel,
  ChatCompensationActionType,
  ChatResolvedByRole,
  ChatSessionStatus,
  createApiErrorResponse,
  createApiResponse,
  ErrorCode,
  ExecuteCompensationResolutionRequestSchema,
  Permission,
  PromoStatus,
  PromoType,
  Role,
  type ChatBroadcastEventName,
  type ChatCompensationResult,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { getOrCreateCorrelationId, type HeaderBag } from '@atelier/observability';
import type { Request, Response } from 'express';
import {
  STOREFRONT_PROMOTIONS_CACHE_KEY,
  type CacheInvalidationService,
} from '../common/cache-invalidation.service';
import {
  formatVndCompact,
  resolveAndDispatchCskhSupportEmailNonFatal,
} from '../common/cskh-support-email.helper';
import type { HttpProxyService } from '../common/http-proxy.service';
import { stripUnmaskedPiiFields } from '../common/pii-projection';
import type { BffRedisService } from '../common/redis.service';
import { redactBffLayer5Fields } from '../common/sanitize';
import type { BffConfig } from '../config/env';
import { isOrderStaffStorefrontOnly } from '../realtime/realtime.gateway';
import type { AuditLoggerService } from '../security/audit-logger.service';
import {
  extractDataObject,
  extractSessionChannel,
  extractSessionOwnerUserId,
} from './admin-chatbot-dossier.helper';

const HIGH_VALUE_COMPENSATION_VOUCHER_THRESHOLD_VND = 100_000;
const HIGH_VALUE_REFUND_ORDER_THRESHOLD_VND = 2_000_000;
const COMPENSATION_VOUCHER_TTL_DAYS = 30;
const MIN_IDEMPOTENCY_KEY_LENGTH = 8;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const COMPENSATION_VOUCHER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function extractIdempotencyKeyHeader(req: Request): string | null {
  const headers = req.headers ?? {};
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'idempotency-key') {
      continue;
    }
    const candidate = Array.isArray(raw) ? raw[0] : raw;
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function generateCompensationVoucherCode(voucherAmountVnd: number): string {
  const amtK = Math.max(1, Math.round(voucherAmountVnd / 1000));
  const bytes = randomBytes(4);
  let suffix = '';
  for (let i = 0; i < 4; i += 1) {
    suffix += COMPENSATION_VOUCHER_ALPHABET[bytes[i] % COMPENSATION_VOUCHER_ALPHABET.length];
  }
  return `CSKH${amtK}K${suffix}`;
}

export interface AdminChatbotCompensationContext {
  config: BffConfig;
  proxy: HttpProxyService;
  redis: BffRedisService;
  audit: AuditLoggerService;
  cacheInvalidation?: CacheInvalidationService;
  inFlightCompensations: Set<string>;
  userHasPermission: (user: JwtAccessPayload, permission: Permission) => boolean;
  buildInternalAdminHeaders: (user: JwtAccessPayload, req: Request) => Record<string, string>;
  assertSuperAdminWithMfa: (user: JwtAccessPayload, correlationId: string, message: string) => void;
  emitChatFallbackIfNeeded: (
    sessionId: string,
    event: ChatBroadcastEventName,
    payload: Record<string, unknown>,
    upstreamData: Record<string, unknown> | null,
    notifyAdminQueue: boolean,
    broadcastToSessionRoom?: boolean,
  ) => Promise<void>;
}

export async function executeAdminChatbotCompensation(
  ctx: AdminChatbotCompensationContext,
  params: {
    id: string;
    body: unknown;
    req: Request;
    res: Response;
    user: JwtAccessPayload;
  },
): Promise<void> {
  const { id, body, req, res, user } = params;
    const correlationId = getOrCreateCorrelationId(req.headers as HeaderBag);
    const canExecuteCompensation =
      ctx.userHasPermission(user, Permission.ORDER_MANAGE) ||
      ctx.userHasPermission(user, Permission.ORDER_EDIT);
    if (!canExecuteCompensation) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'Chỉ SUPER_ADMIN hoặc ORDER_STAFF (có quyền order.manage / order.edit) mới được thực thi đền bù 1 chạm.',
          {
            roles: user.roles,
            requiredPermissions: [Permission.ORDER_MANAGE, Permission.ORDER_EDIT],
          },
          { correlationId, service: ctx.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const trimmedId = id.trim();
    if (!trimmedId) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Mã phiên Chatbot không hợp lệ.',
          undefined,
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    const idempotencyKey = extractIdempotencyKeyHeader(req);
    if (
      !idempotencyKey ||
      idempotencyKey.length < MIN_IDEMPOTENCY_KEY_LENGTH ||
      idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH
    ) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          `Thiếu header Idempotency-Key hợp lệ (tối thiểu ${MIN_IDEMPOTENCY_KEY_LENGTH} ký tự) để tránh cấp trùng voucher/đền bù.`,
          { header: 'Idempotency-Key', minLength: MIN_IDEMPOTENCY_KEY_LENGTH },
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    const parsed = ExecuteCompensationResolutionRequestSchema.safeParse(asRecord(body) ?? {});
    if (!parsed.success) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thông tin thực thi đền bù 1 chạm không hợp lệ.',
          { issues: parsed.error.issues },
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    const compLockKey = `lock:bff:chat-compensation:${trimmedId}`;
    if (ctx.inFlightCompensations.has(trimmedId)) {
      res.status(HttpStatus.CONFLICT).json(
        createApiErrorResponse(
          ErrorCode.CONFLICT,
          'Phiên CSKH này đang thực thi đền bù đồng thời, không thể gửi trùng.',
          { sessionId: trimmedId },
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    ctx.inFlightCompensations.add(trimmedId);
    let compRedisLocked: boolean | null = null;
    try {
      compRedisLocked =
        typeof ctx.redis?.setNxWithTtlSafe === 'function'
          ? await ctx.redis.setNxWithTtlSafe(compLockKey, correlationId, 60)
          : null;
      if (compRedisLocked === false) {
        res.status(HttpStatus.CONFLICT).json(
          createApiErrorResponse(
            ErrorCode.CONFLICT,
            'Phiên CSKH này đang thực thi đền bù đồng thời trên một tiến trình khác.',
            { sessionId: trimmedId },
            { correlationId, service: ctx.config.serviceName },
          ),
        );
        return;
      }

      const mcpBaseUrl = ctx.config.upstreams.mcpCopilotUrl || ctx.config.mcpCopilotUrl;
    const adminInternalHeaders = ctx.buildInternalAdminHeaders(user, req);

    // Step 1: Fetch session detail from mcp-copilot & verify channel + duplicate/idempotency guard
    const detailRes = await ctx.proxy.request({
      method: 'GET',
      url: `${mcpBaseUrl}/v1/chatbot/sessions/${encodeURIComponent(trimmedId)}`,
      req,
      correlationId,
      timeoutMs: 12_000,
      extraHeaders: adminInternalHeaders,
    });
    if (!detailRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      ctx.proxy.sendProxyResponse(res, detailRes, (payload) =>
        redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
      );
      return;
    }

    const detailData = extractDataObject(detailRes.body) ?? {};
    const sessionObj = asRecord(detailData.session) ?? detailData;
    const sessionChannel = extractSessionChannel(detailRes.body);
    if (
      isOrderStaffStorefrontOnly(user) &&
      sessionChannel &&
      sessionChannel !== ChatChannel.STOREFRONT
    ) {
      throw new HttpException(
        createApiErrorResponse(
          ErrorCode.FORBIDDEN,
          'ORDER_STAFF chỉ được phép thực thi đền bù cho phiên Chatbot kênh STOREFRONT.',
          { sessionId: trimmedId, sessionChannel },
          { correlationId, service: ctx.config.serviceName },
        ),
        HttpStatus.FORBIDDEN,
      );
    }

    const existingComp = asRecord(sessionObj.compensationResult);
    if (existingComp) {
      const existingKey =
        typeof existingComp.idempotencyKey === 'string'
          ? existingComp.idempotencyKey.trim()
          : '';
      if (existingKey && existingKey === idempotencyKey) {
        const messagesList = Array.isArray(detailData.messages) ? detailData.messages : [];
        const existingSystemMessage =
          [...messagesList]
            .reverse()
            .map((m) => asRecord(m))
            .find((m) => m?.senderType === 'SYSTEM') ?? null;

        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.OK).json(
          createApiResponse(
            redactBffLayer5Fields(
              stripUnmaskedPiiFields({
                session: sessionObj,
                compensationResult: existingComp,
                systemMessage: existingSystemMessage,
                idempotentReplay: true,
              }),
              user.roles,
            ),
            { correlationId, service: ctx.config.serviceName },
          ),
        );
        return;
      }

      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.CONFLICT).json({
        code: 'ALREADY_COMPENSATED',
        ...createApiErrorResponse(
          ErrorCode.CONFLICT,
          'Phiên hỗ trợ này đã được thực thi đền bù trước đó. Không thể thực thi đền bù trùng lặp.',
          {
            reason: 'ALREADY_COMPENSATED',
            sessionId: trimmedId,
            existingCompensation: redactBffLayer5Fields(existingComp, user.roles),
          },
          { correlationId, service: ctx.config.serviceName },
        ),
      });
      return;
    }

    // Step 2: Resolve orderCode, fetch authoritative order state from order-rma:4006 & enforce Fail-Closed 2FA HITL Guard
    const handoverSummaryObj = asRecord(sessionObj.handoverSummary);
    const rawCachedTotal = Number(
      sessionObj.orderTotalVnd ?? handoverSummaryObj?.orderTotalVnd ?? 0,
    );
    const cachedSessionTotalVnd =
      Number.isFinite(rawCachedTotal) && rawCachedTotal > 0 ? Math.round(rawCachedTotal) : 0;

    const { actionType, voucherAmountVnd, minOrderVnd, note } = parsed.data;
    const rawOrderCode =
      parsed.data.orderCode ??
      (typeof handoverSummaryObj?.orderCode === 'string'
        ? handoverSummaryObj.orderCode
        : undefined) ??
      (typeof sessionObj.attributedOrderCode === 'string'
        ? sessionObj.attributedOrderCode
        : undefined);
    const resolvedOrderCode =
      typeof rawOrderCode === 'string' && rawOrderCode.trim().length > 0
        ? rawOrderCode.trim().toUpperCase()
        : null;

    const requiresOrderAction =
      actionType === ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER ||
      actionType === ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER;

    if (requiresOrderAction && !resolvedOrderCode) {
      res.status(HttpStatus.BAD_REQUEST).json(
        createApiErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Thiếu mã đơn hàng (orderCode) để thực hiện xác nhận hoặc hoàn tiền đơn hàng.',
          { actionType },
          { correlationId, service: ctx.config.serviceName },
        ),
      );
      return;
    }

    // Fast-fail high-value voucher guard (> 100,000₫) BEFORE any upstream order lookup or mutation
    if (voucherAmountVnd > HIGH_VALUE_COMPENSATION_VOUCHER_THRESHOLD_VND) {
      ctx.assertSuperAdminWithMfa(
        user,
        correlationId,
        'Mức voucher đền bù vượt 100.000₫ bắt buộc SUPER_ADMIN đã xác thực 2FA (mfaVerified) phê duyệt.',
      );
    }

    const resolutionNote =
      note?.trim() ||
      `Đền bù CSKH 1 chạm (${actionType}) từ phiên hỗ trợ ${trimmedId}`;
    const downstreamHeaders: Record<string, string> = {
      'x-internal-secret': ctx.config.internalServiceSecret,
      'x-user-id': user.sub,
      'x-actor-id': user.sub,
      'x-user-email': user.email,
      'x-actor-roles': user.roles.join(','),
      'x-user-roles': user.roles.join(','),
      'idempotency-key': idempotencyKey,
    };

    // Fetch authoritative order state from order-rma:4006 for order-mutating actions
    let upstreamOrderObj: Record<string, unknown> | null = null;
    let authoritativeOrderTotalVnd = 0;
    if (requiresOrderAction && resolvedOrderCode) {
      const orderLookupRes = await ctx.proxy.request({
        method: 'GET',
        url: `${ctx.config.orderRmaServiceUrl}/v1/orders/${encodeURIComponent(resolvedOrderCode)}`,
        req,
        correlationId,
        timeoutMs: 12_000,
        extraHeaders: downstreamHeaders,
      });
      if (!orderLookupRes.ok) {
        res.setHeader('Cache-Control', 'no-store');
        if (orderLookupRes.status === HttpStatus.NOT_FOUND) {
          res.status(HttpStatus.NOT_FOUND).json(
            createApiErrorResponse(
              ErrorCode.NOT_FOUND,
              `Không tìm thấy đơn hàng #${resolvedOrderCode} trong hệ thống OMS.`,
              { orderCode: resolvedOrderCode },
              { correlationId, service: ctx.config.serviceName },
            ),
          );
          return;
        }
        ctx.proxy.sendProxyResponse(res, orderLookupRes, (payload) =>
          redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
        );
        return;
      }

      const orderLookupData = extractDataObject(orderLookupRes.body) ?? {};
      upstreamOrderObj = asRecord(orderLookupData.order) ?? orderLookupData;
      const rawAuthTotal = Number(
        upstreamOrderObj.grandTotalVnd ??
          upstreamOrderObj.totalAmountVnd ??
          upstreamOrderObj.grand_total_vnd ??
          0,
      );
      authoritativeOrderTotalVnd =
        Number.isFinite(rawAuthTotal) && rawAuthTotal > 0 ? Math.round(rawAuthTotal) : 0;
    }

    // Fail-Closed Financial Safety HITL Guard on authoritative order total (prevents modal orderCode override bypass!)
    const effectiveOrderTotalVnd = Math.max(cachedSessionTotalVnd, authoritativeOrderTotalVnd);
    if (
      actionType === ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER &&
      (authoritativeOrderTotalVnd <= 0 ||
        effectiveOrderTotalVnd > HIGH_VALUE_REFUND_ORDER_THRESHOLD_VND)
    ) {
      ctx.assertSuperAdminWithMfa(
        user,
        correlationId,
        authoritativeOrderTotalVnd <= 0
          ? 'Không thể xác minh tổng giá trị đơn hàng từ OMS — bắt buộc SUPER_ADMIN đã xác thực 2FA (mfaVerified) phê duyệt hoàn tiền thanh toán trễ.'
          : 'Hoàn tiền thanh toán trễ cho đơn hàng trên 2.000.000₫ bắt buộc SUPER_ADMIN đã xác thực 2FA (mfaVerified) phê duyệt.',
      );
    }

    // Step 3A: Execute Real order-rma:4006 State Machine Action FIRST (if fails -> abort WITHOUT issuing orphan voucher!)
    const upstreamOrderStatus =
      typeof upstreamOrderObj?.status === 'string'
        ? upstreamOrderObj.status.trim().toUpperCase()
        : '';
    const upstreamPaymentMethod =
      typeof upstreamOrderObj?.paymentMethod === 'string' && upstreamOrderObj.paymentMethod.trim()
        ? upstreamOrderObj.paymentMethod.trim().toUpperCase()
        : typeof upstreamOrderObj?.payment_method === 'string' &&
            upstreamOrderObj.payment_method.trim()
          ? upstreamOrderObj.payment_method.trim().toUpperCase()
          : 'SEPAY_QR';
    const upstreamLatePaymentRefunded = Boolean(
      upstreamOrderObj?.latePaymentRefunded ?? upstreamOrderObj?.late_payment_refunded,
    );

    let orderActionSummary: string | null = null;
    if (
      actionType === ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER &&
      resolvedOrderCode
    ) {
      if (
        upstreamOrderStatus === 'AWAITING_PAYMENT' ||
        upstreamOrderStatus === 'PENDING_RESERVATION'
      ) {
        const payEventRes = await ctx.proxy.request({
          method: 'POST',
          url: `${ctx.config.orderRmaServiceUrl}/internal/events/payment-succeeded`,
          req,
          body: {
            orderCode: resolvedOrderCode,
            eventId: `cskh-restore:${idempotencyKey}`,
            provider: upstreamPaymentMethod,
            ...(authoritativeOrderTotalVnd > 0 ? { amountVnd: authoritativeOrderTotalVnd } : {}),
            paidAt: new Date().toISOString(),
          },
          correlationId,
          timeoutMs: 20_000,
          extraHeaders: downstreamHeaders,
        });
        if (!payEventRes.ok) {
          res.setHeader('Cache-Control', 'no-store');
          ctx.proxy.sendProxyResponse(res, payEventRes, (payload) =>
            redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
          );
          return;
        }
        const payEventData = extractDataObject(payEventRes.body) ?? {};
        const resultingStatus =
          typeof payEventData.status === 'string' ? payEventData.status.trim().toUpperCase() : '';
        if (resultingStatus === 'LATE_PAYMENT_NEEDS_REFUND') {
          res.setHeader('Cache-Control', 'no-store');
          res.status(HttpStatus.CONFLICT).json({
            code: 'ORDER_EXPIRED_REQUIRES_LATE_REFUND',
            ...createApiErrorResponse(
              ErrorCode.CONFLICT,
              `Giữ chỗ tồn kho cho đơn hàng #${resolvedOrderCode} đã hết hạn (OMS chuyển sang LATE_PAYMENT_NEEDS_REFUND). Vui lòng chọn "Hoàn tiền thanh toán trễ + Voucher" (REFUND_LATE_PAYMENT_AND_VOUCHER).`,
              {
                reason: 'ORDER_EXPIRED_REQUIRES_LATE_REFUND',
                orderCode: resolvedOrderCode,
                orderStatus: resultingStatus,
                recommendedActionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
              },
              { correlationId, service: ctx.config.serviceName },
            ),
          });
          return;
        }
        if (resultingStatus !== 'CONFIRMED') {
          res.setHeader('Cache-Control', 'no-store');
          res.status(HttpStatus.CONFLICT).json({
            code: 'ORDER_CONFIRMATION_NOT_COMPLETED',
            ...createApiErrorResponse(
              ErrorCode.CONFLICT,
              `OMS không thể xác nhận đơn hàng #${resolvedOrderCode} sang CONFIRMED (trạng thái trả về: ${resultingStatus || 'UNKNOWN'}).`,
              {
                reason: 'ORDER_CONFIRMATION_NOT_COMPLETED',
                orderCode: resolvedOrderCode,
                orderStatus: resultingStatus || null,
              },
              { correlationId, service: ctx.config.serviceName },
            ),
          });
          return;
        }
        orderActionSummary = `Đã xác nhận đơn hàng #${resolvedOrderCode} sang trạng thái CONFIRMED`;
      } else if (upstreamOrderStatus === 'CONFIRMED') {
        orderActionSummary = `Đơn hàng #${resolvedOrderCode} đã ở trạng thái CONFIRMED`;
      } else if (
        upstreamOrderStatus === 'CANCELLED' ||
        upstreamOrderStatus === 'FAILED_OUT_OF_STOCK' ||
        upstreamOrderStatus === 'LATE_PAYMENT_NEEDS_REFUND'
      ) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.CONFLICT).json({
          code: 'ORDER_CANCELLED_REQUIRES_LATE_REFUND',
          ...createApiErrorResponse(
            ErrorCode.CONFLICT,
            `Đơn hàng #${resolvedOrderCode} đã ở trạng thái ${upstreamOrderStatus} (tồn kho giữ chỗ đã được giải phóng để chống bán âm kho). Vui lòng chọn "Hoàn tiền thanh toán trễ + Voucher" (REFUND_LATE_PAYMENT_AND_VOUCHER).`,
            {
              reason: 'ORDER_CANCELLED_REQUIRES_LATE_REFUND',
              orderCode: resolvedOrderCode,
              orderStatus: upstreamOrderStatus,
              recommendedActionType: ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER,
            },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      } else if (
        upstreamOrderStatus === 'PACKING' ||
        upstreamOrderStatus === 'SHIPPED' ||
        upstreamOrderStatus === 'DELIVERED' ||
        upstreamOrderStatus === 'COMPLETED'
      ) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.CONFLICT).json({
          code: 'ORDER_ALREADY_FULFILLING_USE_VOUCHER_ONLY',
          ...createApiErrorResponse(
            ErrorCode.CONFLICT,
            `Đơn hàng #${resolvedOrderCode} đã vào giai đoạn xử lý/giao vận (${upstreamOrderStatus}). Vui lòng chọn "Chỉ cấp Voucher xin lỗi" (VOUCHER_ONLY).`,
            {
              reason: 'ORDER_ALREADY_FULFILLING_USE_VOUCHER_ONLY',
              orderCode: resolvedOrderCode,
              orderStatus: upstreamOrderStatus,
              recommendedActionType: ChatCompensationActionType.VOUCHER_ONLY,
            },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      } else {
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.CONFLICT).json({
          code: 'ORDER_STATUS_NOT_ELIGIBLE_FOR_RESTORE',
          ...createApiErrorResponse(
            ErrorCode.CONFLICT,
            `Trạng thái đơn hàng #${resolvedOrderCode} (${upstreamOrderStatus || 'UNKNOWN'}) không hỗ trợ xác nhận khôi phục trực tiếp.`,
            {
              reason: 'ORDER_STATUS_NOT_ELIGIBLE_FOR_RESTORE',
              orderCode: resolvedOrderCode,
              orderStatus: upstreamOrderStatus || null,
            },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      }
    } else if (
      actionType === ChatCompensationActionType.REFUND_LATE_PAYMENT_AND_VOUCHER &&
      resolvedOrderCode
    ) {
      if (upstreamOrderStatus === 'CANCELLED' && upstreamLatePaymentRefunded) {
        orderActionSummary = `Đơn hàng #${resolvedOrderCode} đã hoàn tất hoàn tiền thanh toán trễ trước đó (LATE_PAYMENT_REFUNDED)`;
      } else if (
        upstreamOrderStatus === 'CANCELLED' ||
        upstreamOrderStatus === 'FAILED_OUT_OF_STOCK'
      ) {
        // Step 3a: Transition CANCELLED / FAILED_OUT_OF_STOCK -> LATE_PAYMENT_NEEDS_REFUND via internal payment-succeeded event
        const lateEventRes = await ctx.proxy.request({
          method: 'POST',
          url: `${ctx.config.orderRmaServiceUrl}/internal/events/payment-succeeded`,
          req,
          body: {
            orderCode: resolvedOrderCode,
            eventId: `cskh-late-pay:${idempotencyKey}`,
            provider: upstreamPaymentMethod,
            ...(authoritativeOrderTotalVnd > 0 ? { amountVnd: authoritativeOrderTotalVnd } : {}),
            paidAt: new Date().toISOString(),
          },
          correlationId,
          timeoutMs: 20_000,
          extraHeaders: downstreamHeaders,
        });
        if (!lateEventRes.ok) {
          res.setHeader('Cache-Control', 'no-store');
          ctx.proxy.sendProxyResponse(res, lateEventRes, (payload) =>
            redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
          );
          return;
        }
        const lateEventData = extractDataObject(lateEventRes.body) ?? {};
        const transitionedStatus =
          typeof lateEventData.status === 'string'
            ? lateEventData.status.trim().toUpperCase()
            : '';
        if (transitionedStatus !== 'LATE_PAYMENT_NEEDS_REFUND') {
          res.setHeader('Cache-Control', 'no-store');
          res.status(HttpStatus.CONFLICT).json({
            code: 'ORDER_LATE_PAYMENT_TRANSITION_FAILED',
            ...createApiErrorResponse(
              ErrorCode.CONFLICT,
              `Không thể chuyển đơn hàng #${resolvedOrderCode} sang LATE_PAYMENT_NEEDS_REFUND (trạng thái trả về: ${transitionedStatus || 'UNKNOWN'}).`,
              {
                reason: 'ORDER_LATE_PAYMENT_TRANSITION_FAILED',
                orderCode: resolvedOrderCode,
                orderStatus: transitionedStatus || null,
              },
              { correlationId, service: ctx.config.serviceName },
            ),
          });
          return;
        }

        // Step 3b: Immediately execute real refund in payment-promo:4007 via order-rma:4006
        const refundRes = await ctx.proxy.request({
          method: 'POST',
          url: `${ctx.config.orderRmaServiceUrl}/v1/admin/orders/${encodeURIComponent(resolvedOrderCode)}/refund-late-payment`,
          req,
          body: {
            note: resolutionNote,
            reason: resolutionNote,
            actorId: user.sub,
            actorEmail: user.email,
          },
          correlationId,
          timeoutMs: 20_000,
          extraHeaders: downstreamHeaders,
        });
        if (!refundRes.ok) {
          res.setHeader('Cache-Control', 'no-store');
          ctx.proxy.sendProxyResponse(res, refundRes, (payload) =>
            redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
          );
          return;
        }
        orderActionSummary = `Đã ghi nhận thanh toán trễ & hoàn tiền cho đơn hàng #${resolvedOrderCode}`;
      } else if (upstreamOrderStatus === 'LATE_PAYMENT_NEEDS_REFUND') {
        const refundRes = await ctx.proxy.request({
          method: 'POST',
          url: `${ctx.config.orderRmaServiceUrl}/v1/admin/orders/${encodeURIComponent(resolvedOrderCode)}/refund-late-payment`,
          req,
          body: {
            note: resolutionNote,
            reason: resolutionNote,
            actorId: user.sub,
            actorEmail: user.email,
          },
          correlationId,
          timeoutMs: 20_000,
          extraHeaders: downstreamHeaders,
        });
        if (!refundRes.ok) {
          res.setHeader('Cache-Control', 'no-store');
          ctx.proxy.sendProxyResponse(res, refundRes, (payload) =>
            redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
          );
          return;
        }
        orderActionSummary = `Đã khởi tạo hoàn tiền thanh toán trễ cho đơn hàng #${resolvedOrderCode}`;
      } else {
        res.setHeader('Cache-Control', 'no-store');
        res.status(HttpStatus.CONFLICT).json({
          code: 'ORDER_STATUS_NOT_ELIGIBLE_FOR_LATE_REFUND',
          ...createApiErrorResponse(
            ErrorCode.CONFLICT,
            `Đơn hàng #${resolvedOrderCode} đang ở trạng thái ${upstreamOrderStatus || 'UNKNOWN'}, không đủ điều kiện hoàn tiền thanh toán trễ.`,
            {
              reason: 'ORDER_STATUS_NOT_ELIGIBLE_FOR_LATE_REFUND',
              orderCode: resolvedOrderCode,
              orderStatus: upstreamOrderStatus || null,
            },
            { correlationId, service: ctx.config.serviceName },
          ),
        });
        return;
      }
    } else if (actionType === ChatCompensationActionType.VOUCHER_ONLY) {
      orderActionSummary = resolvedOrderCode
        ? `Cấp voucher xin lỗi CSKH cho đơn hàng #${resolvedOrderCode}`
        : 'Cấp voucher xin lỗi CSKH cho khách hàng';
    } else {
      orderActionSummary = resolvedOrderCode
        ? `Ghi nhận xử lý thủ công cho đơn hàng #${resolvedOrderCode}`
        : 'Ghi nhận xử lý thủ công bởi chuyên viên CSKH';
    }

    // Step 3B: Issue Single-Use Fixed-Amount Compensation Voucher (when voucherAmountVnd > 0)
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    let voucherCode: string | null = null;
    let voucherExpiresAt: string | null = null;

    if (voucherAmountVnd > 0) {
      const candidateVoucherCode = generateCompensationVoucherCode(voucherAmountVnd);
      const expiresAtIso = new Date(
        nowMs + COMPENSATION_VOUCHER_TTL_DAYS * 24 * 60 * 60 * 1000,
      ).toISOString();
      const customerUserId =
        extractSessionOwnerUserId(sessionObj) ??
        (typeof upstreamOrderObj?.userId === 'string' && upstreamOrderObj.userId.trim()
          ? upstreamOrderObj.userId.trim()
          : null);
      const sourceOrderId =
        typeof upstreamOrderObj?.id === 'string' && upstreamOrderObj.id.trim()
          ? upstreamOrderObj.id.trim()
          : null;

      const promoRes = await ctx.proxy.request({
        method: 'POST',
        url: `${ctx.config.paymentPromoServiceUrl}/v1/promotions`,
        req,
        body: {
          code: candidateVoucherCode,
          name: `Voucher đền bù CSKH ${resolvedOrderCode ? `#${resolvedOrderCode}` : trimmedId.slice(0, 8)}`,
          description: resolutionNote,
          type: PromoType.FIXED,
          discountType: 'FIXED_AMOUNT',
          discountValue: voucherAmountVnd,
          discountAmountVnd: voucherAmountVnd,
          minOrderVnd,
          usageLimit: 1,
          maxUses: 1,
          perUserLimit: 1,
          isPrivate: true,
          status: PromoStatus.ACTIVE,
          startsAt: nowIso,
          endsAt: expiresAtIso,
          createdByActorType: 'USER',
          ...(customerUserId
            ? {
                userId: customerUserId,
                assignedUserId: customerUserId,
                bindToOfferWallet: true,
                offerKind: 'CAMPAIGN',
              }
            : {}),
          ...(sourceOrderId ? { sourceOrderId } : {}),
        },
        correlationId,
        timeoutMs: 15_000,
        extraHeaders: downstreamHeaders,
      });

      if (!promoRes.ok) {
        res.setHeader('Cache-Control', 'no-store');
        ctx.proxy.sendProxyResponse(res, promoRes, (payload) =>
          redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
        );
        return;
      }

      await Promise.all([
        ctx.redis.delSafe(STOREFRONT_PROMOTIONS_CACHE_KEY),
        ctx.redis.delByPatternSafe('promotions:*'),
        ctx.redis.delByPatternSafe('promo:active*'),
        ctx.redis.delByPatternSafe('bff:storefront:promotions*'),
        ...(ctx.cacheInvalidation
          ? [ctx.cacheInvalidation.invalidatePromotionsAndRevalidate(correlationId)]
          : []),
      ]).catch(() => undefined);

      const promoData = extractDataObject(promoRes.body) ?? {};
      voucherCode =
        typeof promoData.code === 'string' && promoData.code.trim()
          ? promoData.code.trim().toUpperCase()
          : candidateVoucherCode;
      voucherExpiresAt =
        typeof promoData.endsAt === 'string' && promoData.endsAt.trim()
          ? promoData.endsAt.trim()
          : expiresAtIso;
    }

    const executedAt = new Date().toISOString();
    const primaryRole = user.roles[0] ?? Role.ORDER_STAFF;
    const compensationResult: ChatCompensationResult = {
      actionType,
      orderCode: resolvedOrderCode,
      orderActionSummary,
      voucherCode,
      voucherAmountVnd,
      minOrderVnd,
      voucherExpiresAt,
      executedBy: user.email || user.sub,
      executedAt,
      idempotencyKey,
    };

    // Step 4: Audit Log SHA-256 (AuditLoggerService -> auth_db.audit_logs)
    await ctx.audit.record({
      actorId: user.sub,
      actorEmail: user.email,
      action: 'CHATBOT_COMPENSATION_EXECUTED',
      resourceType: 'chat_session',
      resourceId: trimmedId,
      beforeJsonb: {
        status: sessionObj.status ?? null,
        compensationResult: null,
      },
      afterJsonb: {
        sessionId: trimmedId,
        orderCode: resolvedOrderCode,
        actionType,
        voucherCode,
        voucherAmountVnd,
        minOrderVnd,
        idempotencyKey,
        actorId: user.sub,
        orderActionSummary,
      },
      correlationId,
      ipAddress: ctx.proxy.extractClientIp(req),
      extraMetadata: {
        sessionId: trimmedId,
        orderCode: resolvedOrderCode,
        actionType,
        voucherCode,
        voucherAmountVnd,
        minOrderVnd,
        idempotencyKey,
        actorId: user.sub,
        actorRoles: user.roles,
      },
    });

    // Step 5: Record Compensation in mcp-copilot & Broadcast Socket.io (MESSAGE + SESSION_CLOSED + admin:chat-queue)
    const recordRes = await ctx.proxy.request({
      method: 'POST',
      url: `${mcpBaseUrl}/v1/chatbot/sessions/${encodeURIComponent(trimmedId)}/record-compensation`,
      req,
      body: {
        compensationResult,
        actorId: user.sub,
        actorEmail: user.email,
        actorRole: primaryRole,
        ...(note ? { note } : {}),
      },
      correlationId,
      timeoutMs: 15_000,
      extraHeaders: adminInternalHeaders,
    });

    if (!recordRes.ok) {
      res.setHeader('Cache-Control', 'no-store');
      ctx.proxy.sendProxyResponse(res, recordRes, (payload) =>
        redactBffLayer5Fields(stripUnmaskedPiiFields(payload), user.roles),
      );
      return;
    }

    const recordData = extractDataObject(recordRes.body) ?? {};
    const updatedSession = asRecord(recordData.session) ?? {
      ...sessionObj,
      status: ChatSessionStatus.RESOLVED,
      compensationResult,
    };
    const systemMessage =
      asRecord(recordData.systemMessage) ?? asRecord(recordData.message) ?? null;
    const effectiveChannel = sessionChannel ?? ChatChannel.STOREFRONT;
    const broadcastTs = new Date().toISOString();

    const broadcastTasks: Array<Promise<void>> = [];
    if (systemMessage) {
      broadcastTasks.push(
        ctx.emitChatFallbackIfNeeded(
          trimmedId,
          CHAT_SOCKET_EVENTS.MESSAGE,
          {
            channel: effectiveChannel,
            status: ChatSessionStatus.RESOLVED,
            aiMuted: true,
            compensationResult,
            message: systemMessage,
            timestamp: broadcastTs,
          },
          recordData,
          true,
        ),
      );
    }
    const compResolvedByRole = user.roles.includes(Role.SUPER_ADMIN)
      ? ChatResolvedByRole.SUPER_ADMIN
      : ChatResolvedByRole.ORDER_STAFF;
    const compTabCounts = asRecord(recordData.tabCounts);
    broadcastTasks.push(
      ctx.emitChatFallbackIfNeeded(
        trimmedId,
        CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
        {
          channel: effectiveChannel,
          status: ChatSessionStatus.RESOLVED,
          resolvedAt:
            typeof updatedSession.resolvedAt === 'string'
              ? updatedSession.resolvedAt
              : broadcastTs,
          closedAt:
            typeof updatedSession.closedAt === 'string'
              ? updatedSession.closedAt
              : broadcastTs,
          resolvedByUserId: user.sub,
          resolvedByRole: compResolvedByRole,
          unreadStaffCount: 0,
          awaitingStaffReply: false,
          hasPendingManualReconciliation: false,
          reason: orderActionSummary ?? 'Đã hoàn tất xử lý & đền bù CSKH 1 chạm',
          ...(compTabCounts ? { tabCounts: compTabCounts } : {}),
          timestamp: broadcastTs,
        },
        recordData,
        true,
        false,
      ),
      ctx.emitChatFallbackIfNeeded(
        trimmedId,
        CHAT_SOCKET_EVENTS.SESSION_CLOSED,
        {
          channel: effectiveChannel,
          status: ChatSessionStatus.RESOLVED,
          closedBy: user.sub,
          reason: orderActionSummary ?? 'Đã hoàn tất xử lý & đền bù CSKH 1 chạm',
          compensationResult,
          timestamp: broadcastTs,
        },
        recordData,
        true,
        true,
      ),
    );
    await Promise.all(broadcastTasks);

    const rawBodyObj = asRecord(body);
    const rawLoyaltyPoints =
      typeof rawBodyObj?.loyaltyPoints === 'number' &&
      Number.isFinite(rawBodyObj.loyaltyPoints) &&
      rawBodyObj.loyaltyPoints > 0
        ? Math.round(rawBodyObj.loyaltyPoints)
        : null;
    const hasCompensationGrant =
      Boolean(voucherCode) || voucherAmountVnd > 0 || rawLoyaltyPoints !== null;
    const compensationDiscountLabel =
      voucherAmountVnd > 0
        ? `Giảm ${formatVndCompact(voucherAmountVnd)}${
            minOrderVnd > 0 ? ` (đơn từ ${formatVndCompact(minOrderVnd)})` : ''
          }`
        : rawLoyaltyPoints !== null
          ? `+${rawLoyaltyPoints.toLocaleString('vi-VN')} điểm thưởng Loyalty`
          : null;

    await resolveAndDispatchCskhSupportEmailNonFatal(
      { config: ctx.config, proxy: ctx.proxy, redis: ctx.redis },
      {
        sessionId: trimmedId,
        correlationId,
        eventId: `cskh-comp:${trimmedId}:${idempotencyKey}`,
        eventType: hasCompensationGrant
          ? 'COMPENSATION_GRANTED'
          : 'SESSION_RESOLVED',
        customerUserId:
          extractSessionOwnerUserId(sessionObj) ??
          (typeof upstreamOrderObj?.userId === 'string'
            ? upstreamOrderObj.userId
            : null),
        orderCode: resolvedOrderCode,
        orderCustomerEmail:
          typeof upstreamOrderObj?.customerEmail === 'string'
            ? upstreamOrderObj.customerEmail
            : typeof upstreamOrderObj?.customer_email === 'string'
              ? upstreamOrderObj.customer_email
              : null,
        orderCustomerName:
          typeof upstreamOrderObj?.customerName === 'string'
            ? upstreamOrderObj.customerName
            : typeof upstreamOrderObj?.customer_name === 'string'
              ? upstreamOrderObj.customer_name
              : null,
        agentName: user.email,
        messagePreview: (orderActionSummary ?? resolutionNote).slice(0, 280),
        voucherCode,
        discountLabel: compensationDiscountLabel,
        loyaltyPoints: rawLoyaltyPoints,
        sessionPayload: detailRes.body,
      },
    );

    res.setHeader('Cache-Control', 'no-store');
    res.status(HttpStatus.OK).json(
      createApiResponse(
        redactBffLayer5Fields(
          stripUnmaskedPiiFields({
            session: updatedSession,
            compensationResult,
            systemMessage,
          }),
          user.roles,
        ),
        { correlationId, service: ctx.config.serviceName },
      ),
    );
    } finally {
      ctx.inFlightCompensations.delete(trimmedId);
      if (compRedisLocked === true && typeof ctx.redis?.delSafe === 'function') {
        await ctx.redis.delSafe(compLockKey);
      }
    }
}
