import * as crypto from 'node:crypto';
import {
  LoyaltyTier,
  type LoyaltyTier as LoyaltyTierType,
} from '@atelier/contracts';

export const SUPER_ADMIN_EMAIL = 'admin@tryvibe.local';

export function getDailyTryOnLimitForTier(tier: LoyaltyTierType | string): number {
  switch (tier) {
    case LoyaltyTier.DIAMOND:
      return 20;
    case LoyaltyTier.PLATINUM:
      return 16;
    case LoyaltyTier.GOLD:
      return 12;
    case LoyaltyTier.SILVER:
      return 8;
    case LoyaltyTier.SLEEPING:
      return 3;
    case LoyaltyTier.MEMBER:
    default:
      return 5;
  }
}

/**
 * Produces a deterministic RFC 4122 UUIDv4-formatted string for idempotent RBAC/bootstrap records.
 */
export function deterministicUuid(key: string): string {
  const bytes = crypto.createHash('sha256').update(`atelier:auth:${key}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function deterministicReferralCode(key: string): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const digest = crypto.createHash('sha256').update(`atelier:referral:${key}`).digest();
  let code = 'TV-';
  for (let i = 0; i < 6; i += 1) {
    code += alphabet[digest[i]! % alphabet.length];
  }
  return code;
}
