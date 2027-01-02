import * as crypto from 'node:crypto';
import { HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import {
  AuditActorType,
  computeYaMeVipDiscountPct,
  ErrorCode,
  LoyaltyTier,
  LoyaltyTxType,
  normalizeLoyaltyTier,
  PosVipLookupResultDtoSchema,
  resolveYaMeRolling12mTier,
  VoucherOfferKind,
  YAME_LOYALTY_TIERS,
  type GrantKolVipPerkResult,
  type LoyaltyTier as LoyaltyTierValue,
  type LoyaltyTxType as LoyaltyTxTypeValue,
  type PosVipLookupResultDto,
  type VoucherCodePoolDto,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import { AUTH_CONFIG_TOKEN, DEFAULT_INTERNAL_SERVICE_SECRET, type AuthCustomerConfig } from '../config/env';
import { constantTimeEqualString } from '../crypto/jwks.service';
import { deterministicReferralCode, getDailyTryOnLimitForTier } from '../db/auth-helpers';
import { DatabaseService } from '../infra/database.service';
import { AuthRedisService } from '../infra/redis.service';
import { AuditService } from '../services/audit.service';

export const LOYALTY_POINT_VALUE_VND = 1_000;
export const LOYALTY_MAX_REDEEM_ORDER_PCT = 0.2;
export const DEFAULT_REVIEW_BONUS_POINTS = 50;
export const DEFAULT_REFERRAL_BONUS_POINTS = 100;
export const VIP_BARCODE_BUCKET_MS = 300_000;
const POS_VIP_LOOKUP_LIMIT_PER_MIN = 15;

export const LOYALTY_TIER_THRESHOLDS_VND: Record<LoyaltyTierValue, number> = {
  SLEEPING: 0,
  MEMBER: 0,
  SILVER: 1_000_000,
  GOLD: 5_000_000,
  PLATINUM: 10_000_000,
  DIAMOND: 20_000_000,
};

export const LOYALTY_TIER_EARN_RATE_PCT: Record<LoyaltyTierValue, number> = {
  SLEEPING: 1,
  MEMBER: 1,
  SILVER: 2,
  GOLD: 3,
  PLATINUM: 4,
  DIAMOND: 5,
};

export const signVipBarcode = (userId: string, secret: string, now = Date.now()): string => {
  const bucket = Math.floor(now / VIP_BARCODE_BUCKET_MS).toString(36).toUpperCase();
  const prefix = userId.replace(/-/g, '').slice(0, 8).toUpperCase();
  const mac = crypto.createHmac('sha256', secret).update(`${userId}.${bucket}`).digest('hex').slice(0, 12).toUpperCase();
  return `YMVIP-${prefix}-${bucket}-${mac}`;
};

export const verifyVipBarcodeForUser = (barcode: string, userId: string, secret: string, now = Date.now()): boolean => {
  const clean = barcode.trim().toUpperCase();
  return (
    constantTimeEqualString(clean, signVipBarcode(userId, secret, now)) ||
    constantTimeEqualString(clean, signVipBarcode(userId, secret, now - VIP_BARCODE_BUCKET_MS))
  );
};

export const maskPosPhone = (rawPhone: string | null | undefined): string => {
  const digits = (rawPhone ?? '').replace(/[^0-9]/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
};

export const computeVipDiscountProgress = (lifetimeSpendVnd: number) => {
  const safe = Math.max(0, Math.round(lifetimeSpendVnd));
  const vipDiscountPct = computeYaMeVipDiscountPct(safe);
  const nextVipDiscountPct = vipDiscountPct < 15 ? vipDiscountPct + 1 : null;
  const remainingToNextVipPctVnd = nextVipDiscountPct ? Math.max(0, (vipDiscountPct - 4) * 1_000_000 - safe) : 0;
  return { vipDiscountPct, nextVipDiscountPct, remainingToNextVipPctVnd };
};

export type { LoyaltyTxTypeValue };

interface WalletRow {
  user_id: string;
  available_points: number | string;
  pending_points: number | string;
  lifetime_earned_points: number | string;
  lifetime_spent_points: number | string;
  lifetime_spend_vnd: number | string;
  rolling_12m_spend_vnd?: number | string | null;
  vip_discount_pct?: number | string | null;
  current_tier: string;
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
  rolling12mSpendVnd: number;
  vipDiscountPct: number;
  nextVipDiscountPct: number | null;
  remainingToNextVipPctVnd: number;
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
  rolling12mSpendVnd: number;
  vipDiscountPct: number;
  nextVipDiscountPct: number | null;
  remainingToNextVipPctVnd: number;
  vipBarcode: string;
  vipBarcodeExpiresAt: string;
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

export function resolveTierForLifetimeSpend(rolling12mOrLifetimeSpendVnd: number): LoyaltyTierValue {
  const safeSpend = Math.max(0, Math.round(rolling12mOrLifetimeSpendVnd));
  return safeSpend > 0 ? resolveYaMeRolling12mTier(safeSpend) : LoyaltyTier.MEMBER;
}

export function calculateTierProgress(
  currentTierRaw: LoyaltyTierValue | string,
  rolling12mSpendVnd: number,
): LoyaltyTierProgressView {
  const currentTier = normalizeLoyaltyTier(currentTierRaw);
  const safeSpend = Math.max(0, Math.round(rolling12mSpendVnd));
  const tierOrder: readonly LoyaltyTierValue[] = YAME_LOYALTY_TIERS;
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
  const lifetimeSpendVnd = Math.max(0, Math.round(Number(row.lifetime_spend_vnd ?? 0)));
  const rolling12mSpendVnd = Math.max(
    0,
    Math.round(Number(row.rolling_12m_spend_vnd ?? lifetimeSpendVnd)),
  );
  const vipProg = computeVipDiscountProgress(lifetimeSpendVnd);
  return {
    userId: row.user_id,
    availablePoints,
    availableValueVnd: availablePoints * LOYALTY_POINT_VALUE_VND,
    pendingPoints: Math.max(0, Math.trunc(Number(row.pending_points ?? 0))),
    lifetimePointsEarned: lifetimeEarnedPoints,
    lifetimePointsRedeemed: lifetimeSpentPoints,
    lifetimeEarnedPoints,
    lifetimeSpentPoints,
    lifetimeSpendVnd,
    rolling12mSpendVnd,
    vipDiscountPct: vipProg.vipDiscountPct,
    nextVipDiscountPct: vipProg.nextVipDiscountPct,
    remainingToNextVipPctVnd: vipProg.remainingToNextVipPctVnd,
    currentTier: normalizeLoyaltyTier(row.current_tier),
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
  private readonly posLookupBuckets = new Map<string, number[]>();

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    @Optional() @Inject(AUTH_CONFIG_TOKEN) private readonly config?: AuthCustomerConfig,
    @Optional() private readonly redis?: AuthRedisService,
  ) {}

  private getBarcodeSecret(): string {
    return this.config?.security.internalServiceSecret ?? DEFAULT_INTERNAL_SERVICE_SECRET;
  }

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

    const tier = normalizeLoyaltyTier(user.loyalty_tier || LoyaltyTier.MEMBER);
    await runner.query(
      `INSERT INTO loyalty_wallets (
         user_id, available_points, pending_points, lifetime_earned_points,
         lifetime_spent_points, lifetime_spend_vnd, rolling_12m_spend_vnd, vip_discount_pct,
         current_tier, tier_updated_at
       ) VALUES ($1, 0, 0, 0, 0, 0, 0, 5, $2, NOW())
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

    const result = await this.db.transaction(async (tx) => {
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
      const currentRolling12mSpendVnd = Math.max(
        0,
        Math.round(Number(wallet.rolling_12m_spend_vnd ?? currentLifetimeSpendVnd)),
      );
      const previousTier = normalizeLoyaltyTier(wallet.current_tier);

      let pointsDelta = 0;
      let nextAvailable = currentAvailable;
      let nextLifetimeEarned = currentLifetimeEarned;
      let nextLifetimeSpent = currentLifetimeSpent;
      let nextLifetimeSpendVnd = currentLifetimeSpendVnd;
      let nextRolling12mSpendVnd = currentRolling12mSpendVnd;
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
          nextRolling12mSpendVnd = currentRolling12mSpendVnd + netPaidVnd;
          nextTier = resolveTierForLifetimeSpend(nextRolling12mSpendVnd);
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
              nextRolling12mSpendVnd = Math.max(
                0,
                currentRolling12mSpendVnd - Math.round(input.refundAmountVnd),
              );
              nextTier = resolveTierForLifetimeSpend(nextRolling12mSpendVnd);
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
      const nextVipDiscountPct = computeYaMeVipDiscountPct(nextLifetimeSpendVnd);
      const updatedWalletRes = await tx.query<WalletRow>(
        `UPDATE loyalty_wallets
         SET available_points = $2,
             lifetime_earned_points = $3,
             lifetime_spent_points = $4,
             lifetime_spend_vnd = $5,
             rolling_12m_spend_vnd = $6,
             vip_discount_pct = $7,
             current_tier = $8,
             tier_updated_at = CASE WHEN $9::boolean THEN NOW() ELSE tier_updated_at END,
             updated_at = NOW()
         WHERE user_id = $1
         RETURNING *`,
        [
          userId,
          nextAvailable,
          nextLifetimeEarned,
          nextLifetimeSpent,
          nextLifetimeSpendVnd,
          nextRolling12mSpendVnd,
          nextVipDiscountPct,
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
        SLEEPING: 0,
        MEMBER: 1,
        SILVER: 2,
        GOLD: 3,
        PLATINUM: 4,
        DIAMOND: 5,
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

    if (
      !result.idempotentReplay &&
      (result.previousTier !== result.currentTier || input.txType === 'ADMIN_ADJUST')
    ) {
      await this.redis?.flushUserProfileCache(userId);
    }

    return result;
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

      let voucherCode = `BDAY-${year}-${userId.slice(0, 6).toUpperCase()}`;
      const promoUrl = this.config?.upstreams?.paymentPromoServiceUrl?.trim();
      if (promoUrl && this.config?.nodeEnv !== 'test') {
        const minted = await this.mintOfferWalletVoucherNonFatal(promoUrl, userId, year, voucherCode);
        if (minted) voucherCode = minted;
      }
      return {
        eligible: true,
        claimed: true,
        year,
        voucherCode,
      };
    });
  }

  private async mintOfferWalletVoucherNonFatal(
    promoUrl: string,
    userId: string,
    cycleYear: number,
    preferredCode: string,
  ): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    try {
      const resp = await fetch(`${promoUrl}/v1/promotions/internal/offer-wallet/mint`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-internal-secret': this.getBarcodeSecret(),
        },
        body: JSON.stringify({
          userId,
          offerKind: VoucherOfferKind.BIRTHDAY,
          cycleYear,
          preferredCode,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) return null;
      const body = (await resp.json().catch(() => null)) as {
        data?: { voucher?: { code?: string }; code?: string };
      } | null;
      return body?.data?.voucher?.code ?? body?.data?.code ?? null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async fetchUserOfferWalletNonFatal(userId: string): Promise<VoucherCodePoolDto[]> {
    const promoUrl = this.config?.upstreams?.paymentPromoServiceUrl?.trim();
    if (!promoUrl || this.config?.nodeEnv === 'test') return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_500);
    try {
      const resp = await fetch(
        `${promoUrl}/v1/promotions/internal/offer-wallet/${encodeURIComponent(userId)}`,
        {
          method: 'GET',
          headers: { Accept: 'application/json', 'x-internal-secret': this.getBarcodeSecret() },
          signal: controller.signal,
        },
      );
      if (!resp.ok) return [];
      const body = (await resp.json().catch(() => null)) as { data?: VoucherCodePoolDto[] } | null;
      return Array.isArray(body?.data) ? body.data.filter((v) => v.status === 'AVAILABLE') : [];
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async lookupVipForPos(params: {
    phone?: string | null;
    vipBarcode?: string | null;
    staffId: string;
    staffEmail?: string | null;
    correlationId?: string | null;
    ipAddress?: string | null;
    now?: number;
  }): Promise<PosVipLookupResultDto> {
    const nowMs = params.now ?? Date.now();
    const staffKey = params.staffId.trim() || 'anonymous-staff';
    const windowStart = nowMs - 60_000;
    const recent = (this.posLookupBuckets.get(staffKey) ?? []).filter((ts) => ts > windowStart);
    if (recent.length >= POS_VIP_LOOKUP_LIMIT_PER_MIN) {
      throw new ApiDomainException(
        HttpStatus.TOO_MANY_REQUESTS,
        ErrorCode.RATE_LIMITED,
        'Vượt quá giới hạn tra cứu VIP tại quầy POS (tối đa 15 lượt/phút/nhân viên).',
      );
    }
    recent.push(nowMs);
    this.posLookupBuckets.set(staffKey, recent);

    const rawBarcode = params.vipBarcode?.trim().toUpperCase() || '';
    const rawPhoneDigits = (params.phone ?? '').replace(/[^0-9]/g, '');
    if (!rawBarcode && rawPhoneDigits.length < 8) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Vui lòng nhập đúng số điện thoại hoặc quét mã vạch VIP YMVIP-* hợp lệ.',
      );
    }

    let matchedUser: { id: string; full_name: string; phone: string | null; loyalty_tier: string } | null = null;
    if (rawBarcode) {
      const m = /^YMVIP-([A-F0-9]{8})-([A-Z0-9]{4,12})-([A-F0-9]{12})$/.exec(rawBarcode);
      if (!m) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Định dạng mã vạch VIP không hợp lệ.',
        );
      }
      const candidates = await this.db.query<{
        id: string;
        full_name: string;
        phone: string | null;
        loyalty_tier: string;
      }>(
        `SELECT id, full_name, phone, loyalty_tier
         FROM users
         WHERE UPPER(LEFT(REPLACE(id::text, '-', ''), 8)) = $1
           AND COALESCE(is_active, TRUE) = TRUE AND deleted_at IS NULL`,
        [m[1]],
      );
      matchedUser =
        candidates.rows.find((u) =>
          verifyVipBarcodeForUser(rawBarcode, u.id, this.getBarcodeSecret(), nowMs),
        ) ?? null;
      if (!matchedUser) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Mã vạch VIP đã hết hạn (quá 5–10 phút) hoặc không tồn tại.',
        );
      }
    } else {
      const alt84 = rawPhoneDigits.startsWith('84')
        ? `0${rawPhoneDigits.slice(2)}`
        : rawPhoneDigits.startsWith('0')
          ? `84${rawPhoneDigits.slice(1)}`
          : rawPhoneDigits;
      const found = await this.db.query<{
        id: string;
        full_name: string;
        phone: string | null;
        loyalty_tier: string;
      }>(
        `SELECT id, full_name, phone, loyalty_tier
         FROM users
         WHERE phone IS NOT NULL
           AND REGEXP_REPLACE(phone, '[^0-9]', '', 'g') IN ($1, $2)
           AND COALESCE(is_active, TRUE) = TRUE AND deleted_at IS NULL
         LIMIT 1`,
        [rawPhoneDigits, alt84],
      );
      matchedUser = found.rows[0] ?? null;
      if (!matchedUser) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy thành viên VIP khớp với số điện thoại này.',
        );
      }
    }

    const { wallet } = await this.ensureWalletAndReferral(matchedUser.id);
    const mapped = mapWallet(wallet);
    const availableVouchers = await this.fetchUserOfferWalletNonFatal(matchedUser.id);
    const maskedPhone = maskPosPhone(matchedUser.phone ?? params.phone);

    await this.audit.record({
      actorId: params.staffId,
      actorEmail: params.staffEmail ?? null,
      actorType: AuditActorType.USER,
      action: 'POS_VIP_CUSTOMER_LOOKUP',
      resourceType: 'loyalty_wallet',
      resourceId: matchedUser.id,
      afterJsonb: {
        lookupMode: rawBarcode ? 'BARCODE' : 'PHONE',
        maskedPhone,
        vipDiscountPct: mapped.vipDiscountPct,
        currentTier: mapped.currentTier,
      },
      correlationId: params.correlationId ?? null,
      ipAddress: params.ipAddress ?? null,
    });

    return PosVipLookupResultDtoSchema.parse({
      userId: matchedUser.id,
      fullName: matchedUser.full_name,
      maskedPhone,
      currentTier: mapped.currentTier,
      vipDiscountPct: mapped.vipDiscountPct,
      lifetimeSpendVnd: mapped.lifetimeSpendVnd,
      rolling12mSpendVnd: mapped.rolling12mSpendVnd,
      availableVouchers,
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

    const nowDate = options.now ?? new Date();
    const mappedWallet = mapWallet(wallet);
    const tierProgress = calculateTierProgress(
      mappedWallet.currentTier,
      mappedWallet.rolling12mSpendVnd,
    );
    const birthdayVoucherEligible = this.checkBirthdayVoucherEligibleFromData(
      user.date_of_birth,
      mappedWallet.birthdayVoucherYear,
      nowDate,
    );
    const nowMs = nowDate.getTime();
    const vipBarcode = signVipBarcode(user.id, this.getBarcodeSecret(), nowMs);
    const nextBucketEndMs = (Math.floor(nowMs / VIP_BARCODE_BUCKET_MS) + 1) * VIP_BARCODE_BUCKET_MS;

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
      rolling12mSpendVnd: mappedWallet.rolling12mSpendVnd,
      vipDiscountPct: mappedWallet.vipDiscountPct,
      nextVipDiscountPct: mappedWallet.nextVipDiscountPct,
      remainingToNextVipPctVnd: mappedWallet.remainingToNextVipPctVnd,
      vipBarcode,
      vipBarcodeExpiresAt: new Date(nextBucketEndMs).toISOString(),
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

    const result = await this.db.transaction(async (tx) => {
      const { user, wallet } = await this.lockWalletForUpdate(tx, cleanUserId);
      const previousLoyaltyTier = normalizeLoyaltyTier(
        user.loyalty_tier || wallet.current_tier || LoyaltyTier.MEMBER,
      );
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

    await this.redis?.flushUserProfileCache(cleanUserId);
    return result;
  }
}
