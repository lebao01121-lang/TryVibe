import * as crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import {
  AuditActorType,
  ErrorCode,
  LoyaltyTier,
  LoyaltyTxType,
  type GrantKolVipPerkResult,
  type LoyaltyTier as LoyaltyTierValue,
  type LoyaltyTxType as LoyaltyTxTypeValue,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import { deterministicReferralCode, getDailyTryOnLimitForTier } from '../db/auth-helpers';
import { DatabaseService } from '../infra/database.service';
import { AuditService } from '../services/audit.service';

export const LOYALTY_POINT_VALUE_VND = 1_000;
export const LOYALTY_MAX_REDEEM_ORDER_PCT = 0.2;
export const DEFAULT_REVIEW_BONUS_POINTS = 50;
export const DEFAULT_REFERRAL_BONUS_POINTS = 100;

export const LOYALTY_TIER_THRESHOLDS_VND: Record<LoyaltyTierValue, number> = {
  [LoyaltyTier.BRONZE]: 0,
  [LoyaltyTier.SILVER]: 5_000_000,
  [LoyaltyTier.GOLD]: 15_000_000,
  [LoyaltyTier.DIAMOND]: 40_000_000,
};

export const LOYALTY_TIER_EARN_RATE_PCT: Record<LoyaltyTierValue, number> = {
  [LoyaltyTier.BRONZE]: 1,
  [LoyaltyTier.SILVER]: 2,
  [LoyaltyTier.GOLD]: 3,
  [LoyaltyTier.DIAMOND]: 5,
};

export type { LoyaltyTxTypeValue };

interface WalletRow {
  user_id: string;
  available_points: number | string;
  pending_points: number | string;
  lifetime_earned_points: number | string;
  lifetime_spent_points: number | string;
  lifetime_spend_vnd: number | string;
  current_tier: LoyaltyTierValue;
  tier_updated_at: Date | string;
  birthday_voucher_year: number | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface LedgerRow {
  id: string;
  user_id: string;
  tx_type: LoyaltyTxTypeValue;
  points_delta: number | string;
  balance_after: number | string;
  order_id: string | null;
  order_code: string | null;
  reference_id: string | null;
  idempotency_key: string;
  note: string | null;
  metadata_jsonb: Record<string, unknown> | string | null;
  expires_at: Date | string | null;
  created_at: Date | string;
}

interface UserBasicRow {
  id: string;
  email: string;
  full_name: string;
  loyalty_tier: LoyaltyTierValue;
  date_of_birth: Date | string | null;
  referral_code: string | null;
  referred_by_user_id: string | null;
}

export interface LoyaltyWalletView {
  userId: string;
  availablePoints: number;
  availableValueVnd: number;
  pendingPoints: number;
  lifetimePointsEarned: number;
  lifetimePointsRedeemed: number;
  lifetimeEarnedPoints: number;
  lifetimeSpentPoints: number;
  lifetimeSpendVnd: number;
  currentTier: LoyaltyTierValue;
  tierUpdatedAt: string;
  birthdayVoucherYear: number | null;
  updatedAt: string;
}

export interface LoyaltyLedgerView {
  id: string;
  userId: string;
  txType: LoyaltyTxTypeValue;
  pointsDelta: number;
  balanceAfter: number;
  orderId: string | null;
  orderCode: string | null;
  referenceId: string | null;
  idempotencyKey: string;
  note: string | null;
  actorId?: string | null;
  metadata: Record<string, unknown>;
  expiresAt: string | null;
  createdAt: string;
}

export interface LoyaltyTierProgressView {
  currentTier: LoyaltyTierValue;
  nextTier: LoyaltyTierValue | null;
  earnRatePct: number;
  currentSpendVnd: number;
  currentTierThresholdVnd: number;
  nextTierThresholdVnd: number | null;
  remainingToNextTierVnd: number;
  progressPct: number;
}

export interface CustomerLoyaltyOverview {
  userId: string;
  email: string;
  fullName: string;
  referralCode: string;
  availablePoints: number;
  availableValueVnd: number;
  lifetimePointsEarned: number;
  lifetimePointsRedeemed: number;
  lifetimeSpendVnd: number;
  currentTier: LoyaltyTierValue;
  nextTier: LoyaltyTierValue | null;
  nextTierThresholdVnd: number | null;
  remainingToNextTierVnd: number;
  pointValueVnd: number;
  maxRedeemPct: number;
  maxRedeemOrderPct: number;
  birthdayVoucherYear: number | null;
  birthdayVoucherEligible: boolean;
  birthdayVoucherClaimedYear: number | null;
  updatedAt: string;
  wallet: LoyaltyWalletView;
  tierProgress: LoyaltyTierProgressView;
  ledger: LoyaltyLedgerView[];
}

export interface CustomerReferralOverview {
  userId: string;
  referralCode: string;
  sharePath: string;
  referredCount: number;
  totalReferralPointsEarned: number;
  rewardPerFirstOrderPoints: number;
  recentRewards: LoyaltyLedgerView[];
}

export interface EarnOrBurnLoyaltyInput {
  userId?: string | null;
  txType: LoyaltyTxTypeValue;
  orderId?: string | null;
  orderCode?: string | null;
  rmaId?: string | null;
  netPaidVnd?: number;
  orderEligibleVnd?: number;
  refundAmountVnd?: number;
  orderNetTotalVnd?: number;
  refundRatio?: number;
  points?: number;
  pointsDelta?: number;
  returnRedeemedPoints?: boolean;
  referralCode?: string | null;
  referredUserId?: string | null;
  referenceType?: string | null;
  referenceId?: string | null;
  idempotencyKey?: string | null;
  note?: string | null;
  reason?: string | null;
  actorId?: string | null;
  actorEmail?: string | null;
  correlationId?: string | null;
  ipAddress?: string | null;
}

export interface EarnOrBurnLoyaltyResult {
  idempotentReplay: boolean;
  txType: LoyaltyTxTypeValue;
  pointsDelta: number;
  discountVnd: number;
  tierUpgraded: boolean;
  previousTier: LoyaltyTierValue;
  currentTier: LoyaltyTierValue;
  wallet: LoyaltyWalletView;
  ledgerEntry: LoyaltyLedgerView;
}

export function resolveTierForLifetimeSpend(lifetimeSpendVnd: number): LoyaltyTierValue {
  const safeSpend = Math.max(0, Math.round(lifetimeSpendVnd));
  if (safeSpend >= LOYALTY_TIER_THRESHOLDS_VND[LoyaltyTier.DIAMOND]) {
    return LoyaltyTier.DIAMOND;
  }
  if (safeSpend >= LOYALTY_TIER_THRESHOLDS_VND[LoyaltyTier.GOLD]) {
    return LoyaltyTier.GOLD;
  }
  if (safeSpend >= LOYALTY_TIER_THRESHOLDS_VND[LoyaltyTier.SILVER]) {
    return LoyaltyTier.SILVER;
  }
  return LoyaltyTier.BRONZE;
}

export function calculateTierProgress(
  currentTier: LoyaltyTierValue,
  lifetimeSpendVnd: number,
): LoyaltyTierProgressView {
  const safeSpend = Math.max(0, Math.round(lifetimeSpendVnd));
  const tierOrder: LoyaltyTierValue[] = [
    LoyaltyTier.BRONZE,
    LoyaltyTier.SILVER,
    LoyaltyTier.GOLD,
    LoyaltyTier.DIAMOND,
  ];
  const idx = tierOrder.indexOf(currentTier);
  const nextTier = idx >= 0 && idx < tierOrder.length - 1 ? tierOrder[idx + 1]! : null;
  const currentThreshold = LOYALTY_TIER_THRESHOLDS_VND[currentTier];
  const nextThreshold = nextTier ? LOYALTY_TIER_THRESHOLDS_VND[nextTier] : null;
  const remaining = nextThreshold ? Math.max(0, nextThreshold - safeSpend) : 0;
  const progressPct =
    nextThreshold && nextThreshold > currentThreshold
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(((safeSpend - currentThreshold) / (nextThreshold - currentThreshold)) * 100),
          ),
        )
      : 100;

  return {
    currentTier,
    nextTier,
    earnRatePct: LOYALTY_TIER_EARN_RATE_PCT[currentTier],
    currentSpendVnd: safeSpend,
    currentTierThresholdVnd: currentThreshold,
    nextTierThresholdVnd: nextThreshold,
    remainingToNextTierVnd: remaining,
    progressPct,
  };
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseMetadata(raw: Record<string, unknown> | string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return raw;
}

function mapWallet(row: WalletRow): LoyaltyWalletView {
  const availablePoints = Math.max(0, Math.trunc(Number(row.available_points ?? 0)));
  const lifetimeEarnedPoints = Math.max(0, Math.trunc(Number(row.lifetime_earned_points ?? 0)));
  const lifetimeSpentPoints = Math.max(0, Math.trunc(Number(row.lifetime_spent_points ?? 0)));
  return {
    userId: row.user_id,
    availablePoints,
    availableValueVnd: availablePoints * LOYALTY_POINT_VALUE_VND,
    pendingPoints: Math.max(0, Math.trunc(Number(row.pending_points ?? 0))),
    lifetimePointsEarned: lifetimeEarnedPoints,
    lifetimePointsRedeemed: lifetimeSpentPoints,
    lifetimeEarnedPoints,
    lifetimeSpentPoints,
    lifetimeSpendVnd: Math.max(0, Math.round(Number(row.lifetime_spend_vnd ?? 0))),
    currentTier: row.current_tier,
    tierUpdatedAt: toIso(row.tier_updated_at),
    birthdayVoucherYear:
      row.birthday_voucher_year !== null && row.birthday_voucher_year !== undefined
        ? Number(row.birthday_voucher_year)
        : null,
    updatedAt: toIso(row.updated_at),
  };
}

function mapLedger(row: LedgerRow): LoyaltyLedgerView {
  const metadata = parseMetadata(row.metadata_jsonb);
  return {
    id: row.id,
    userId: row.user_id,
    txType: row.tx_type,
    pointsDelta: Math.trunc(Number(row.points_delta)),
    balanceAfter: Math.max(0, Math.trunc(Number(row.balance_after))),
    orderId: row.order_id,
    orderCode: row.order_code,
    referenceId: row.reference_id,
    idempotencyKey: row.idempotency_key,
    note: row.note,
    actorId: typeof metadata.adjustedBy === 'string' ? metadata.adjustedBy : null,
    metadata,
    expiresAt: row.expires_at ? toIso(row.expires_at) : null,
    createdAt: toIso(row.created_at),
  };
}

function generateRandomReferralCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let code = 'TV-';
  for (let i = 0; i < 6; i += 1) {
    code += alphabet[bytes[i]! % alphabet.length];
  }
  return code;
}

@Injectable()
export class LoyaltyService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {}

  async ensureWalletAndReferral(
    userId: string,
    executor?: AtelierDbExecutor,
  ): Promise<{ user: UserBasicRow; wallet: WalletRow; referralCode: string }> {
    const runner = executor ?? this.db;
    const userRes = await runner.query<UserBasicRow>(
      `SELECT id, email, full_name, loyalty_tier, date_of_birth, referral_code, referred_by_user_id
       FROM users
       WHERE id = $1`,
      [userId],
    );
    if (userRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy khách hàng để khởi tạo ví điểm thưởng.',
      );
    }

    const user = userRes.rows[0]!;
    let referralCode = user.referral_code;
    if (!referralCode) {
      let assigned: string | null = null;
      const candidates = [
        deterministicReferralCode(`${user.id}:${user.email}`),
        generateRandomReferralCode(),
        generateRandomReferralCode(),
        generateRandomReferralCode(),
      ];
      for (const candidate of candidates) {
        try {
          const upd = await runner.query<{ referral_code: string }>(
            `UPDATE users
             SET referral_code = COALESCE(referral_code, $2), updated_at = NOW()
             WHERE id = $1
             RETURNING referral_code`,
            [userId, candidate],
          );
          assigned = upd.rows[0]?.referral_code ?? candidate;
          break;
        } catch (err: unknown) {
          const pgCode = (err as { code?: string } | null)?.code;
          if (pgCode !== '23505') {
            throw err;
          }
        }
      }
      referralCode = assigned ?? generateRandomReferralCode();
      user.referral_code = referralCode;
    }

    const tier = user.loyalty_tier || LoyaltyTier.BRONZE;
    await runner.query(
      `INSERT INTO loyalty_wallets (
         user_id, available_points, pending_points, lifetime_earned_points,
         lifetime_spent_points, lifetime_spend_vnd, current_tier, tier_updated_at
       ) VALUES ($1, 0, 0, 0, 0, 0, $2, NOW())
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, tier],
    );

    const walletRes = await runner.query<WalletRow>(
      'SELECT * FROM loyalty_wallets WHERE user_id = $1',
      [userId],
    );

    return { user, wallet: walletRes.rows[0]!, referralCode };
  }

  private async lockWalletForUpdate(
    tx: AtelierDbExecutor,
    userId: string,
  ): Promise<{ user: UserBasicRow; wallet: WalletRow; referralCode: string }> {
    const ensured = await this.ensureWalletAndReferral(userId, tx);
    const lockedRes = await tx.query<WalletRow>(
      'SELECT * FROM loyalty_wallets WHERE user_id = $1 FOR UPDATE',
      [userId],
    );
    return {
      user: ensured.user,
      wallet: lockedRes.rows[0]!,
      referralCode: ensured.referralCode,
    };
  }

  private async syncUserTierAndTryOnQuota(
    tx: AtelierDbExecutor,
    userId: string,
    nextTier: LoyaltyTierValue,
  ): Promise<void> {
    await tx.query(
      `UPDATE users SET loyalty_tier = $2, updated_at = NOW() WHERE id = $1`,
      [userId, nextTier],
    );
    const tierLimit = getDailyTryOnLimitForTier(nextTier);
    await tx.query(
      `INSERT INTO tryon_quotas (user_id, daily_limit, used_today, reset_at)
       VALUES ($1, $2, 0, NOW() + INTERVAL '1 day')
       ON CONFLICT (user_id) DO UPDATE
       SET daily_limit = GREATEST(tryon_quotas.daily_limit, EXCLUDED.daily_limit)`,
      [userId, tierLimit],
    );
  }

  async earnOrBurn(input: EarnOrBurnLoyaltyInput): Promise<EarnOrBurnLoyaltyResult> {
    if (input.txType === LoyaltyTxType.EARN_REFERRAL) {
      return this.processEarnReferral(input);
    }

    const userId = input.userId?.trim();
    if (!userId) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu userId cho giao dịch ví điểm thưởng.',
      );
    }

    const idempotencyKey = this.resolveIdempotencyKey(input, userId);

    return this.db.transaction(async (tx) => {
      // Idempotency replay check inside tx
      const existingLedger = await tx.query<LedgerRow>(
        'SELECT * FROM loyalty_point_ledger WHERE idempotency_key = $1 LIMIT 1',
        [idempotencyKey],
      );
      if (existingLedger.rows.length > 0) {
        const entry = existingLedger.rows[0]!;
        const { wallet } = await this.ensureWalletAndReferral(entry.user_id, tx);
        const mappedWallet = mapWallet(wallet);
        const mappedEntry = mapLedger(entry);
        return {
          idempotentReplay: true,
          txType: entry.tx_type,
          pointsDelta: mappedEntry.pointsDelta,
          discountVnd:
            entry.tx_type === 'REDEEM_CHECKOUT'
              ? Math.abs(mappedEntry.pointsDelta) * LOYALTY_POINT_VALUE_VND
              : 0,
          tierUpgraded: false,
          previousTier: mappedWallet.currentTier,
          currentTier: mappedWallet.currentTier,
          wallet: mappedWallet,
          ledgerEntry: mappedEntry,
        };
      }

      const { user, wallet } = await this.lockWalletForUpdate(tx, userId);
      const currentAvailable = Math.max(0, Math.trunc(Number(wallet.available_points)));
      const currentLifetimeEarned = Math.max(0, Math.trunc(Number(wallet.lifetime_earned_points)));
      const currentLifetimeSpent = Math.max(0, Math.trunc(Number(wallet.lifetime_spent_points)));
      const currentLifetimeSpendVnd = Math.max(0, Math.round(Number(wallet.lifetime_spend_vnd)));
      const previousTier = wallet.current_tier;

      let pointsDelta = 0;
      let nextAvailable = currentAvailable;
      let nextLifetimeEarned = currentLifetimeEarned;
      let nextLifetimeSpent = currentLifetimeSpent;
      let nextLifetimeSpendVnd = currentLifetimeSpendVnd;
      let nextTier: LoyaltyTierValue = previousTier;
      let discountVnd = 0;
      let expiresAt: Date | null = null;
      let note = input.note?.trim() || input.reason?.trim() || null;
      const metadata: Record<string, unknown> = {
        ...(input.referenceType ? { referenceType: input.referenceType } : {}),
      };

      switch (input.txType) {
        case 'EARN_ORDER': {
          const netPaidVnd = Math.max(0, Math.round(Number(input.netPaidVnd ?? 0)));
          const ratePct = LOYALTY_TIER_EARN_RATE_PCT[previousTier] ?? 1;
          // BRONZE 1%, SILVER 2%, GOLD 3%, DIAMOND 5% of net paid VND / 1000
          const earnedPoints =
            input.points !== undefined
              ? Math.max(0, Math.trunc(Number(input.points)))
              : Math.floor((netPaidVnd * ratePct) / 100_000);
          pointsDelta = earnedPoints;
          nextAvailable = currentAvailable + earnedPoints;
          nextLifetimeEarned = currentLifetimeEarned + earnedPoints;
          nextLifetimeSpendVnd = currentLifetimeSpendVnd + netPaidVnd;
          nextTier = resolveTierForLifetimeSpend(nextLifetimeSpendVnd);
          expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
          note =
            note ??
            `Tích điểm hoàn tất đơn ${input.orderCode ?? input.orderId ?? ''} (${ratePct}% hạng ${previousTier})`.trim();
          metadata.netPaidVnd = netPaidVnd;
          metadata.earnRatePct = ratePct;
          metadata.previousTier = previousTier;
          metadata.nextTier = nextTier;
          break;
        }

        case 'EARN_REVIEW': {
          const bonus = Math.max(
            1,
            Math.trunc(Number(input.points ?? input.pointsDelta ?? DEFAULT_REVIEW_BONUS_POINTS)),
          );
          pointsDelta = bonus;
          nextAvailable = currentAvailable + bonus;
          nextLifetimeEarned = currentLifetimeEarned + bonus;
          expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
          note = note ?? 'Thưởng điểm đánh giá có ảnh thực tế đã xác minh';
          break;
        }

        case 'REDEEM_CHECKOUT': {
          const requestedPoints = Math.trunc(
            Number(input.points ?? (input.pointsDelta !== undefined ? Math.abs(input.pointsDelta) : 0)),
          );
          if (!Number.isInteger(requestedPoints) || requestedPoints <= 0) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              'Số điểm đổi phải là số nguyên dương lớn hơn 0.',
            );
          }

          const orderEligibleVnd = Math.max(0, Math.round(Number(input.orderEligibleVnd ?? 0)));
          const requestedDiscountVnd = requestedPoints * LOYALTY_POINT_VALUE_VND;
          const maxAllowedDiscountVnd = Math.floor(orderEligibleVnd * LOYALTY_MAX_REDEEM_ORDER_PCT);
          const maxAllowedPoints = Math.floor(maxAllowedDiscountVnd / LOYALTY_POINT_VALUE_VND);

          if (requestedDiscountVnd > maxAllowedDiscountVnd) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              `Điểm thưởng chỉ được áp dụng tối đa 20% giá trị đơn hàng (tối đa ${maxAllowedPoints} điểm = ${maxAllowedDiscountVnd.toLocaleString('vi-VN')}₫).`,
              {
                code: 'LOYALTY_REDEEM_CAP_EXCEEDED',
                requestedPoints,
                requestedDiscountVnd,
                maxAllowedPoints,
                maxAllowedDiscountVnd,
                orderEligibleVnd,
              },
            );
          }

          if (requestedPoints > currentAvailable) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              `Số dư điểm thưởng không đủ (hiện có ${currentAvailable} điểm, yêu cầu ${requestedPoints} điểm).`,
              {
                code: 'INSUFFICIENT_LOYALTY_POINTS',
                availablePoints: currentAvailable,
                requestedPoints,
              },
            );
          }

          pointsDelta = -requestedPoints;
          discountVnd = requestedDiscountVnd;
          nextAvailable = currentAvailable - requestedPoints;
          nextLifetimeSpent = currentLifetimeSpent + requestedPoints;
          note =
            note ??
            `Đổi ${requestedPoints} điểm (-${requestedDiscountVnd.toLocaleString('vi-VN')}₫) cho đơn ${input.orderCode ?? input.orderId ?? ''}`.trim();
          metadata.discountVnd = requestedDiscountVnd;
          metadata.orderEligibleVnd = orderEligibleVnd;
          break;
        }

        case 'CLAWBACK_RMA': {
          if (input.returnRedeemedPoints) {
            // Return previously redeemed checkout points when an order is cancelled pre-delivery
            let pointsToReturn = Math.max(
              0,
              Math.trunc(Number(input.points ?? input.pointsDelta ?? 0)),
            );
            if (pointsToReturn === 0 && (input.orderId || input.orderCode)) {
              const redeemedRes = await tx.query<{ points_delta: number | string }>(
                `SELECT points_delta
                 FROM loyalty_point_ledger
                 WHERE user_id = $1
                   AND tx_type = 'REDEEM_CHECKOUT'
                   AND (
                     ($2::uuid IS NOT NULL AND order_id = $2::uuid)
                     OR ($3::text IS NOT NULL AND order_code = $3::text)
                   )
                 ORDER BY created_at DESC
                 LIMIT 1`,
                [userId, input.orderId ?? null, input.orderCode ?? null],
              );
              if (redeemedRes.rows.length > 0) {
                pointsToReturn = Math.abs(Math.trunc(Number(redeemedRes.rows[0]!.points_delta)));
              }
            }
            pointsDelta = pointsToReturn;
            nextAvailable = currentAvailable + pointsToReturn;
            nextLifetimeSpent = Math.max(0, currentLifetimeSpent - pointsToReturn);
            note =
              note ??
              `Hoàn lại ${pointsToReturn} điểm đã đổi do hủy đơn ${input.orderCode ?? input.orderId ?? ''}`.trim();
            metadata.returnRedeemedPoints = true;
          } else {
            // Clawback previously earned order points proportionally/fully when RMA refunds
            let requestedClawback = Math.max(
              0,
              Math.trunc(Number(input.points ?? (input.pointsDelta !== undefined ? Math.abs(input.pointsDelta) : 0))),
            );
            if (requestedClawback === 0 && (input.orderId || input.orderCode)) {
              const earnedRes = await tx.query<{ points_delta: number | string }>(
                `SELECT points_delta
                 FROM loyalty_point_ledger
                 WHERE user_id = $1
                   AND tx_type = 'EARN_ORDER'
                   AND (
                     ($2::uuid IS NOT NULL AND order_id = $2::uuid)
                     OR ($3::text IS NOT NULL AND order_code = $3::text)
                   )
                 ORDER BY created_at DESC
                 LIMIT 1`,
                [userId, input.orderId ?? null, input.orderCode ?? null],
              );
              const originalEarned = earnedRes.rows[0]
                ? Math.max(0, Math.trunc(Number(earnedRes.rows[0].points_delta)))
                : 0;
              if (originalEarned > 0) {
                let ratio = 1;
                if (input.refundRatio !== undefined && Number.isFinite(input.refundRatio)) {
                  ratio = Math.min(1, Math.max(0, input.refundRatio));
                } else if (
                  input.refundAmountVnd !== undefined &&
                  input.orderNetTotalVnd !== undefined &&
                  input.orderNetTotalVnd > 0
                ) {
                  ratio = Math.min(1, Math.max(0, input.refundAmountVnd / input.orderNetTotalVnd));
                }
                requestedClawback = Math.round(originalEarned * ratio);
                metadata.originalEarnedPoints = originalEarned;
                metadata.clawbackRatio = Math.round(ratio * 10000) / 10000;
              }
            }

            // Clamp balance_after >= 0 cleanly without violating CHECK constraints!
            const actualDeducted = Math.min(currentAvailable, requestedClawback);
            pointsDelta = -actualDeducted;
            nextAvailable = Math.max(0, currentAvailable - actualDeducted);
            if (input.refundAmountVnd && input.refundAmountVnd > 0) {
              nextLifetimeSpendVnd = Math.max(
                0,
                currentLifetimeSpendVnd - Math.round(input.refundAmountVnd),
              );
              nextTier = resolveTierForLifetimeSpend(nextLifetimeSpendVnd);
            }
            note =
              note ??
              `Thu hồi ${actualDeducted} điểm do hoàn trả RMA ${input.rmaId ?? input.orderCode ?? ''}`.trim();
            metadata.requestedClawbackPoints = requestedClawback;
            metadata.actualClawbackPoints = actualDeducted;
            metadata.clampedToZero = actualDeducted < requestedClawback;
            if (input.rmaId) metadata.rmaId = input.rmaId;
            if (input.refundAmountVnd !== undefined) metadata.refundAmountVnd = input.refundAmountVnd;
          }
          break;
        }

        case 'EXPIRE': {
          const requestedExpire = Math.max(
            0,
            Math.trunc(Number(input.points ?? (input.pointsDelta !== undefined ? Math.abs(input.pointsDelta) : 0))),
          );
          const actualExpired = Math.min(currentAvailable, requestedExpire);
          pointsDelta = -actualExpired;
          nextAvailable = Math.max(0, currentAvailable - actualExpired);
          note = note ?? `Hết hạn ${actualExpired} điểm thưởng định kỳ`;
          break;
        }

        case 'ADMIN_ADJUST': {
          const reason = (input.reason ?? input.note ?? '').trim();
          if (reason.length < 3) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              'Vui lòng nhập lý do điều chỉnh điểm thưởng (tối thiểu 3 ký tự).',
            );
          }
          const delta = Math.trunc(Number(input.pointsDelta ?? input.points ?? 0));
          if (!Number.isInteger(delta) || delta === 0) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              'Số điểm điều chỉnh (pointsDelta) phải khác 0.',
            );
          }
          const candidateBalance = currentAvailable + delta;
          if (candidateBalance < 0) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              `Không thể trừ ${Math.abs(delta)} điểm vì số dư hiện tại chỉ còn ${currentAvailable} điểm.`,
              { availablePoints: currentAvailable, pointsDelta: delta },
            );
          }
          pointsDelta = delta;
          nextAvailable = candidateBalance;
          if (delta > 0) {
            nextLifetimeEarned = currentLifetimeEarned + delta;
          } else {
            nextLifetimeSpent = currentLifetimeSpent + Math.abs(delta);
          }
          note = reason;
          metadata.adjustedBy = input.actorEmail ?? input.actorId ?? 'admin';
          break;
        }

        default: {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Loại giao dịch điểm thưởng không hợp lệ: ${String(input.txType)}`,
          );
        }
      }

      const tierChanged = nextTier !== previousTier;
      const updatedWalletRes = await tx.query<WalletRow>(
        `UPDATE loyalty_wallets
         SET available_points = $2,
             lifetime_earned_points = $3,
             lifetime_spent_points = $4,
             lifetime_spend_vnd = $5,
             current_tier = $6,
             tier_updated_at = CASE WHEN $7::boolean THEN NOW() ELSE tier_updated_at END,
             updated_at = NOW()
         WHERE user_id = $1
         RETURNING *`,
        [
          userId,
          nextAvailable,
          nextLifetimeEarned,
          nextLifetimeSpent,
          nextLifetimeSpendVnd,
          nextTier,
          tierChanged,
        ],
      );

      if (tierChanged) {
        await this.syncUserTierAndTryOnQuota(tx, userId, nextTier);
      }

      const ledgerId = crypto.randomUUID();
      const insertedLedger = await tx.query<LedgerRow>(
        `INSERT INTO loyalty_point_ledger (
           id, user_id, tx_type, points_delta, balance_after,
           order_id, order_code, reference_id, idempotency_key,
           note, metadata_jsonb, expires_at, created_at
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11::jsonb, $12::timestamptz, NOW()
         )
         RETURNING *`,
        [
          ledgerId,
          userId,
          input.txType,
          pointsDelta,
          nextAvailable,
          input.orderId ?? null,
          input.orderCode ?? null,
          input.referenceId ?? input.rmaId ?? null,
          idempotencyKey,
          note,
          JSON.stringify(metadata),
          expiresAt ? expiresAt.toISOString() : null,
        ],
      );

      if (input.txType === 'ADMIN_ADJUST') {
        await this.audit.record(
          {
            actorId: input.actorId ?? null,
            actorEmail: input.actorEmail ?? null,
            actorType: AuditActorType.USER,
            action: 'LOYALTY_POINTS_ADJUSTED',
            resourceType: 'loyalty_wallet',
            resourceId: userId,
            beforeJsonb: {
              availablePoints: currentAvailable,
              currentTier: previousTier,
              customerEmail: user.email,
            },
            afterJsonb: {
              availablePoints: nextAvailable,
              pointsDelta,
              currentTier: nextTier,
              reason: note,
            },
            correlationId: input.correlationId ?? null,
            ipAddress: input.ipAddress ?? null,
          },
          tx,
        );
      }

      const tierRank: Record<LoyaltyTierValue, number> = {
        [LoyaltyTier.BRONZE]: 0,
        [LoyaltyTier.SILVER]: 1,
        [LoyaltyTier.GOLD]: 2,
        [LoyaltyTier.DIAMOND]: 3,
      };

      return {
        idempotentReplay: false,
        txType: input.txType,
        pointsDelta,
        discountVnd,
        tierUpgraded: tierRank[nextTier] > tierRank[previousTier],
        previousTier,
        currentTier: nextTier,
        wallet: mapWallet(updatedWalletRes.rows[0]!),
        ledgerEntry: mapLedger(insertedLedger.rows[0]!),
      };
    });
  }

  private async processEarnReferral(input: EarnOrBurnLoyaltyInput): Promise<EarnOrBurnLoyaltyResult> {
    const referredUserId = input.referredUserId?.trim();
    const referralCode = input.referralCode?.trim().toUpperCase() || null;
    const explicitReferrerId = input.userId?.trim() || null;

    if (!referredUserId) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu referredUserId cho giao dịch thưởng giới thiệu bạn bè.',
      );
    }

    const idempotencyKey =
      input.idempotencyKey?.trim() || `earn:referral:${referredUserId}`;

    return this.db.transaction(async (tx) => {
      const existingLedger = await tx.query<LedgerRow>(
        'SELECT * FROM loyalty_point_ledger WHERE idempotency_key = $1 LIMIT 1',
        [idempotencyKey],
      );
      if (existingLedger.rows.length > 0) {
        const entry = existingLedger.rows[0]!;
        const { wallet } = await this.ensureWalletAndReferral(entry.user_id, tx);
        const mappedWallet = mapWallet(wallet);
        return {
          idempotentReplay: true,
          txType: entry.tx_type,
          pointsDelta: Math.trunc(Number(entry.points_delta)),
          discountVnd: 0,
          tierUpgraded: false,
          previousTier: mappedWallet.currentTier,
          currentTier: mappedWallet.currentTier,
          wallet: mappedWallet,
          ledgerEntry: mapLedger(entry),
        };
      }

      let referrerId = explicitReferrerId;
      if (!referrerId && referralCode) {
        const refRes = await tx.query<{ id: string }>(
          'SELECT id FROM users WHERE UPPER(referral_code) = UPPER($1) LIMIT 1',
          [referralCode],
        );
        referrerId = refRes.rows[0]?.id ?? null;
      }
      if (!referrerId) {
        const referredRes = await tx.query<{ referred_by_user_id: string | null }>(
          'SELECT referred_by_user_id FROM users WHERE id = $1 LIMIT 1',
          [referredUserId],
        );
        referrerId = referredRes.rows[0]?.referred_by_user_id ?? null;
      }

      if (!referrerId) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy mã giới thiệu hoặc người giới thiệu hợp lệ.',
        );
      }

      if (referrerId.toLowerCase() === referredUserId.toLowerCase()) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Không thể tự giới thiệu chính tài khoản của mình.',
          { code: 'SELF_REFERRAL_BLOCKED', userId: referredUserId },
        );
      }

      // Bind referred_by_user_id cleanly if not yet linked
      await tx.query(
        `UPDATE users
         SET referred_by_user_id = COALESCE(referred_by_user_id, $2::uuid),
             updated_at = NOW()
         WHERE id = $1::uuid`,
        [referredUserId, referrerId],
      );

      const { wallet } = await this.lockWalletForUpdate(tx, referrerId);
      const bonus = Math.max(
        1,
        Math.trunc(Number(input.points ?? input.pointsDelta ?? DEFAULT_REFERRAL_BONUS_POINTS)),
      );
      const currentAvailable = Math.max(0, Math.trunc(Number(wallet.available_points)));
      const currentLifetimeEarned = Math.max(0, Math.trunc(Number(wallet.lifetime_earned_points)));
      const nextAvailable = currentAvailable + bonus;
      const nextLifetimeEarned = currentLifetimeEarned + bonus;

      const updatedWalletRes = await tx.query<WalletRow>(
        `UPDATE loyalty_wallets
         SET available_points = $2,
             lifetime_earned_points = $3,
             updated_at = NOW()
         WHERE user_id = $1
         RETURNING *`,
        [referrerId, nextAvailable, nextLifetimeEarned],
      );

      const note =
        input.note?.trim() ||
        `Thưởng giới thiệu bạn bè hoàn tất đơn đầu tiên ${input.orderCode ?? ''}`.trim();
      const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);

      const insertedLedger = await tx.query<LedgerRow>(
        `INSERT INTO loyalty_point_ledger (
           id, user_id, tx_type, points_delta, balance_after,
           order_id, order_code, reference_id, idempotency_key,
           note, metadata_jsonb, expires_at, created_at
         ) VALUES (
           $1, $2, 'EARN_REFERRAL', $3, $4,
           $5, $6, $7, $8,
           $9, $10::jsonb, $11::timestamptz, NOW()
         )
         RETURNING *`,
        [
          crypto.randomUUID(),
          referrerId,
          bonus,
          nextAvailable,
          input.orderId ?? null,
          input.orderCode ?? null,
          referredUserId,
          idempotencyKey,
          note,
          JSON.stringify({ referredUserId, referralCode }),
          expiresAt.toISOString(),
        ],
      );

      const mappedWallet = mapWallet(updatedWalletRes.rows[0]!);
      return {
        idempotentReplay: false,
        txType: 'EARN_REFERRAL',
        pointsDelta: bonus,
        discountVnd: 0,
        tierUpgraded: false,
        previousTier: mappedWallet.currentTier,
        currentTier: mappedWallet.currentTier,
        wallet: mappedWallet,
        ledgerEntry: mapLedger(insertedLedger.rows[0]!),
      };
    });
  }

  private resolveIdempotencyKey(input: EarnOrBurnLoyaltyInput, userId: string): string {
    if (input.idempotencyKey && input.idempotencyKey.trim().length > 0) {
      return input.idempotencyKey.trim().slice(0, 160);
    }
    switch (input.txType) {
      case 'EARN_ORDER':
        return `earn:order:${input.orderCode ?? input.orderId ?? crypto.randomUUID()}`;
      case 'EARN_REVIEW':
        return `earn:review:${userId}:${input.referenceId ?? crypto.randomUUID()}`;
      case 'REDEEM_CHECKOUT':
        return `redeem:order:${input.orderId ?? input.orderCode ?? crypto.randomUUID()}`;
      case 'CLAWBACK_RMA':
        return input.returnRedeemedPoints
          ? `clawback:cancel-return:${input.orderId ?? input.orderCode ?? crypto.randomUUID()}`
          : `clawback:rma:${input.rmaId ?? input.orderCode ?? input.orderId ?? crypto.randomUUID()}`;
      case 'ADMIN_ADJUST':
        return `admin:adjust:${userId}:${crypto.randomUUID()}`;
      case 'EXPIRE':
        return `expire:${userId}:${crypto.randomUUID()}`;
      default:
        return `loyalty:${userId}:${crypto.randomUUID()}`;
    }
  }

  checkBirthdayVoucherEligibleFromData(
    dateOfBirth: Date | string | null,
    birthdayVoucherYear: number | null,
    now: Date = new Date(),
  ): boolean {
    if (!dateOfBirth) {
      return false;
    }
    const dob = dateOfBirth instanceof Date ? dateOfBirth : new Date(dateOfBirth);
    if (Number.isNaN(dob.getTime())) {
      return false;
    }
    const currentYear = now.getUTCFullYear();
    const currentMonth = now.getUTCMonth();
    const dobMonth = dob.getUTCMonth();
    return dobMonth === currentMonth && birthdayVoucherYear !== currentYear;
  }

  async claimBirthdayVoucher(
    userId: string,
    now: Date = new Date(),
  ): Promise<{
    eligible: boolean;
    claimed: boolean;
    year: number;
    voucherCode: string | null;
    reason?: string;
  }> {
    const year = now.getUTCFullYear();
    return this.db.transaction(async (tx) => {
      const { user, wallet } = await this.lockWalletForUpdate(tx, userId);
      const claimedYear =
        wallet.birthday_voucher_year !== null && wallet.birthday_voucher_year !== undefined
          ? Number(wallet.birthday_voucher_year)
          : null;

      if (claimedYear === year) {
        return {
          eligible: false,
          claimed: false,
          year,
          voucherCode: null,
          reason: 'ALREADY_CLAIMED_THIS_YEAR',
        };
      }

      const eligible = this.checkBirthdayVoucherEligibleFromData(
        user.date_of_birth,
        claimedYear,
        now,
      );
      if (!eligible) {
        return {
          eligible: false,
          claimed: false,
          year,
          voucherCode: null,
          reason: user.date_of_birth ? 'NOT_BIRTHDAY_MONTH' : 'MISSING_DATE_OF_BIRTH',
        };
      }

      await tx.query(
        `UPDATE loyalty_wallets
         SET birthday_voucher_year = $2, updated_at = NOW()
         WHERE user_id = $1`,
        [userId, year],
      );

      const voucherCode = `BDAY-${year}-${userId.slice(0, 6).toUpperCase()}`;
      return {
        eligible: true,
        claimed: true,
        year,
        voucherCode,
      };
    });
  }

  async getCustomerLoyalty(
    userId: string,
    options: { limit?: number; now?: Date } = {},
  ): Promise<CustomerLoyaltyOverview> {
    const { user, wallet, referralCode } = await this.ensureWalletAndReferral(userId);
    const limit = Math.min(100, Math.max(1, Math.trunc(options.limit ?? 30)));
    const ledgerRes = await this.db.query<LedgerRow>(
      `SELECT * FROM loyalty_point_ledger
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [userId, limit],
    );

    const mappedWallet = mapWallet(wallet);
    const tierProgress = calculateTierProgress(
      mappedWallet.currentTier,
      mappedWallet.lifetimeSpendVnd,
    );
    const birthdayVoucherEligible = this.checkBirthdayVoucherEligibleFromData(
      user.date_of_birth,
      mappedWallet.birthdayVoucherYear,
      options.now ?? new Date(),
    );

    return {
      userId: user.id,
      email: user.email,
      fullName: user.full_name,
      referralCode,
      availablePoints: mappedWallet.availablePoints,
      availableValueVnd: mappedWallet.availableValueVnd,
      lifetimePointsEarned: mappedWallet.lifetimePointsEarned,
      lifetimePointsRedeemed: mappedWallet.lifetimePointsRedeemed,
      lifetimeSpendVnd: mappedWallet.lifetimeSpendVnd,
      currentTier: mappedWallet.currentTier,
      nextTier: tierProgress.nextTier,
      nextTierThresholdVnd: tierProgress.nextTierThresholdVnd,
      remainingToNextTierVnd: tierProgress.remainingToNextTierVnd,
      pointValueVnd: LOYALTY_POINT_VALUE_VND,
      maxRedeemPct: Math.round(LOYALTY_MAX_REDEEM_ORDER_PCT * 100),
      maxRedeemOrderPct: Math.round(LOYALTY_MAX_REDEEM_ORDER_PCT * 100),
      birthdayVoucherYear: mappedWallet.birthdayVoucherYear,
      birthdayVoucherEligible,
      birthdayVoucherClaimedYear: mappedWallet.birthdayVoucherYear,
      updatedAt: mappedWallet.updatedAt,
      wallet: mappedWallet,
      tierProgress,
      ledger: ledgerRes.rows.map(mapLedger),
    };
  }

  async getCustomerReferral(userId: string): Promise<CustomerReferralOverview> {
    const { referralCode } = await this.ensureWalletAndReferral(userId);

    const [referredCountRes, totalPointsRes, rewardsRes] = await Promise.all([
      this.db.query<{ cnt: string | number }>(
        'SELECT COUNT(*)::int AS cnt FROM users WHERE referred_by_user_id = $1',
        [userId],
      ),
      this.db.query<{ total: string | number }>(
        `SELECT COALESCE(SUM(GREATEST(points_delta, 0)), 0)::int AS total
         FROM loyalty_point_ledger
         WHERE user_id = $1 AND tx_type = 'EARN_REFERRAL'`,
        [userId],
      ),
      this.db.query<LedgerRow>(
        `SELECT * FROM loyalty_point_ledger
         WHERE user_id = $1 AND tx_type = 'EARN_REFERRAL'
         ORDER BY created_at DESC
         LIMIT 20`,
        [userId],
      ),
    ]);

    const recentRewards = rewardsRes.rows.map(mapLedger);
    const totalReferralPointsEarned = Math.max(0, Math.trunc(Number(totalPointsRes.rows[0]?.total ?? 0)));

    return {
      userId,
      referralCode,
      sharePath: `/?ref=${referralCode}`,
      referredCount: Number(referredCountRes.rows[0]?.cnt ?? 0),
      totalReferralPointsEarned,
      rewardPerFirstOrderPoints: DEFAULT_REFERRAL_BONUS_POINTS,
      recentRewards,
    };
  }

  async adminAdjustPoints(params: {
    userId: string;
    pointsDelta: number;
    reason: string;
    actorId?: string | null;
    actorEmail?: string | null;
    correlationId?: string | null;
    ipAddress?: string | null;
    idempotencyKey?: string | null;
  }): Promise<EarnOrBurnLoyaltyResult> {
    return this.earnOrBurn({
      userId: params.userId,
      txType: 'ADMIN_ADJUST',
      pointsDelta: params.pointsDelta,
      reason: params.reason,
      actorId: params.actorId,
      actorEmail: params.actorEmail,
      correlationId: params.correlationId,
      ipAddress: params.ipAddress,
      idempotencyKey: params.idempotencyKey,
    });
  }

  /**
   * Grants KOL VIP DIAMOND tier + priority AI Try-On daily quota for a KOL linked to a `user_id`.
   * Idempotent and strictly non-downgrading on both tier & Try-On quota.
   */
  async grantKolVipPerk(params: {
    userId: string;
    affiliateId?: string | null;
    affiliateCode?: string | null;
    grantDiamondTier?: boolean;
    bonusTryonDailyLimit?: number;
    dailyTryonLimit?: number;
    bonusCredits?: number;
    note?: string | null;
    actorId?: string | null;
    actorEmail?: string | null;
    correlationId?: string | null;
    ipAddress?: string | null;
  }): Promise<GrantKolVipPerkResult> {
    const cleanUserId = params.userId.trim();
    if (!cleanUserId) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu userId khách hàng để cấp đặc quyền KOL DIAMOND.',
      );
    }

    const grantDiamond = params.grantDiamondTier !== false;
    const affiliateId = params.affiliateId?.trim() || `kol:${cleanUserId}`;
    const affiliateCode = params.affiliateCode?.trim().toUpperCase() || null;

    return this.db.transaction(async (tx) => {
      const { user, wallet } = await this.lockWalletForUpdate(tx, cleanUserId);
      const previousLoyaltyTier = (user.loyalty_tier || wallet.current_tier || LoyaltyTier.BRONZE) as LoyaltyTierValue;
      const currentLoyaltyTier: LoyaltyTierValue = grantDiamond
        ? LoyaltyTier.DIAMOND
        : previousLoyaltyTier;
      const tierChanged = currentLoyaltyTier !== previousLoyaltyTier;

      if (tierChanged) {
        await tx.query(
          `UPDATE users SET loyalty_tier = $2, updated_at = NOW() WHERE id = $1`,
          [cleanUserId, currentLoyaltyTier],
        );
        await tx.query(
          `UPDATE loyalty_wallets
           SET current_tier = $2,
               tier_updated_at = NOW(),
               updated_at = NOW()
           WHERE user_id = $1`,
          [cleanUserId, currentLoyaltyTier],
        );
      }

      const diamondBaseLimit = getDailyTryOnLimitForTier(LoyaltyTier.DIAMOND); // 20
      let targetDailyLimit: number;
      if (params.bonusTryonDailyLimit !== undefined) {
        targetDailyLimit = Math.max(
          diamondBaseLimit,
          diamondBaseLimit + Math.max(0, Math.trunc(params.bonusTryonDailyLimit)),
        );
      } else if (params.dailyTryonLimit !== undefined) {
        targetDailyLimit = Math.max(diamondBaseLimit, Math.trunc(params.dailyTryonLimit));
      } else {
        targetDailyLimit = 50; // Default KOL VIP priority quota (20 Diamond + 30 KOL priority)
      }
      if (params.bonusCredits && params.bonusCredits > 0) {
        targetDailyLimit += Math.trunc(params.bonusCredits);
      }

      const quotaRes = await tx.query<{ daily_limit: number | string }>(
        `INSERT INTO tryon_quotas (user_id, daily_limit, used_today, reset_at)
         VALUES ($1, $2, 0, NOW() + INTERVAL '1 day')
         ON CONFLICT (user_id) DO UPDATE
         SET daily_limit = GREATEST(tryon_quotas.daily_limit, EXCLUDED.daily_limit)
         RETURNING daily_limit`,
        [cleanUserId, targetDailyLimit],
      );
      const tryOnDailyLimit = Math.max(
        targetDailyLimit,
        Math.trunc(Number(quotaRes.rows[0]?.daily_limit ?? targetDailyLimit)),
      );
      const grantedAt = new Date().toISOString();

      await this.audit.record(
        {
          actorId: params.actorId ?? null,
          actorEmail: params.actorEmail ?? null,
          actorType: params.actorId || params.actorEmail ? AuditActorType.USER : AuditActorType.SYSTEM,
          action: 'KOL_VIP_DIAMOND_PERK_GRANTED',
          resourceType: 'customer_kol_perk',
          resourceId: cleanUserId,
          beforeJsonb: {
            loyaltyTier: previousLoyaltyTier,
          },
          afterJsonb: {
            loyaltyTier: currentLoyaltyTier,
            tryOnDailyLimit,
            affiliateId,
            affiliateCode,
            note: params.note ?? null,
          },
          metadata: {
            affiliateId,
            affiliateCode,
            tierChanged,
            tryOnDailyLimit,
          },
          correlationId: params.correlationId ?? null,
          ipAddress: params.ipAddress ?? null,
        },
        tx,
      );

      return {
        userId: cleanUserId,
        affiliateId,
        previousLoyaltyTier,
        currentLoyaltyTier,
        tryOnDailyLimit,
        grantedAt,
      };
    });
  }
}
