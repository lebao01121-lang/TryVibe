import {
  LoyaltyTier,
  Role,
  UserStatus,
  type LoyaltyTier as LoyaltyTierType,
} from '@atelier/contracts';
import type { AtelierDbClient } from '@atelier/db-client';
import { hashPassword } from '../../src/crypto/password';
import {
  SUPER_ADMIN_EMAIL,
  deterministicReferralCode,
  deterministicUuid,
  getDailyTryOnLimitForTier,
} from '../../src/db/auth-helpers';
import { syncRbacRolesAndPermissions } from '../../src/db/bootstrap';

export {
  SUPER_ADMIN_EMAIL,
  deterministicReferralCode,
  deterministicUuid,
  getDailyTryOnLimitForTier,
};

/**
 * TEST-ONLY FIXTURE MODULE.
 * Production runtime MUST use `bootstrapAuthSystem()` from `../../src/db/bootstrap`.
 */
export const SEED_PASSWORD_PLAIN = 'Atelier@2026!';
export const LEGACY_SUPER_ADMIN_EMAIL = 'admin@atelier.local';
export const LEGACY_PARTNER_EMAIL = 'supplier-a@atelier.local';
export const PARTNER_EMAIL = 'lebao2004.1@gmail.com';
export const LEGACY_VIRTUAL_DEMO_EMAILS = [
  'operator@atelier.local',
  'warehouse@atelier.local',
  'staff@atelier.local',
  'supplier-b@atelier.local',
  'supplier-c@atelier.local',
  'customer@atelier.local',
  'customer-b@atelier.local',
] as const;
export const SUPPLIER_A_ID = '11111111-1111-4111-8111-111111111101';
export const SUPPLIER_B_ID = '22222222-2222-4222-8222-222222222202';
export const SUPPLIER_C_ID = '33333333-3333-4333-8333-333333333303';

interface SeedUserSpec {
  email: string;
  fullName: string;
  phone: string | null;
  role: Role;
  loyaltyTier: LoyaltyTierType;
  supplierId: string | null;
}

const SEED_USERS: readonly SeedUserSpec[] = [
  {
    email: SUPER_ADMIN_EMAIL,
    fullName: 'Lê Bảo (Quản Trị Tối Cao)',
    phone: '0901000001',
    role: Role.SUPER_ADMIN,
    loyaltyTier: LoyaltyTier.DIAMOND,
    supplierId: null,
  },
  {
    email: PARTNER_EMAIL,
    fullName: 'TryVibe Men Cotton Partner (Đối Tác B2B)',
    phone: '0901000005',
    role: Role.SUPPLIER,
    loyaltyTier: LoyaltyTier.SILVER,
    supplierId: SUPPLIER_A_ID,
  },
] as const;

export function getDefaultSpendForTier(tier: LoyaltyTierType): {
  lifetimeSpendVnd: number;
  initialPoints: number;
} {
  switch (tier) {
    case LoyaltyTier.DIAMOND:
      return { lifetimeSpendVnd: 25_000_000, initialPoints: 1200 };
    case LoyaltyTier.PLATINUM:
      return { lifetimeSpendVnd: 12_000_000, initialPoints: 800 };
    case LoyaltyTier.GOLD:
      return { lifetimeSpendVnd: 6_500_000, initialPoints: 500 };
    case LoyaltyTier.SILVER:
      return { lifetimeSpendVnd: 2_200_000, initialPoints: 200 };
    case LoyaltyTier.SLEEPING:
    case LoyaltyTier.MEMBER:
    default:
      return { lifetimeSpendVnd: 0, initialPoints: 0 };
  }
}

export interface SeedSummary {
  rolesCount: number;
  permissionsCount: number;
  seededUsersCount: number;
  createdUsersCount: number;
}

function assertTestOnlyAuthSeed(): void {
  const isTestEnv =
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.VITEST) ||
    process.env.ATELIER_ALLOW_TEST_SEED === 'true';
  if (!isTestEnv) {
    throw new Error(
      '[seedAuthDatabase] Refusing to seed demo auth fixtures outside test environment (NODE_ENV=test / VITEST). Use bootstrapAuthSystem() in runtime.',
    );
  }
}

export async function seedAuthDatabase(db: AtelierDbClient): Promise<SeedSummary> {
  assertTestOnlyAuthSeed();

  const { roleIdByCode, rolesCount, permissionsCount } = await syncRbacRolesAndPermissions(db);

  // Idempotent migration: upgrade legacy SUPER_ADMIN email (`admin@atelier.local`)
  // in-place to `lebao01121@gmail.com` while preserving its UUID, roles, 2FA & unique phone.
  const legacyAdminRes = await db.query<{ id: string }>(
    'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
    [LEGACY_SUPER_ADMIN_EMAIL],
  );
  if (legacyAdminRes.rows.length > 0) {
    const targetAdminRes = await db.query<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [SUPER_ADMIN_EMAIL],
    );
    if (targetAdminRes.rows.length === 0) {
      const migratedUserId = legacyAdminRes.rows[0].id;
      await db.query(
        `UPDATE users
         SET email = $1, updated_at = NOW()
         WHERE id = $2`,
        [SUPER_ADMIN_EMAIL, migratedUserId],
      );
      await db.query(
        `UPDATE auth_sessions
         SET revoked = TRUE
         WHERE user_id = $1 AND revoked = FALSE`,
        [migratedUserId],
      );
    }
  }

  // Idempotent migration: upgrade legacy Partner email (`supplier-a@atelier.local`)
  // in-place to `PARTNER_EMAIL` while preserving its UUID, supplier_id & roles.
  const legacyPartnerRes = await db.query<{ id: string }>(
    'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
    [LEGACY_PARTNER_EMAIL],
  );
  if (legacyPartnerRes.rows.length > 0) {
    const targetPartnerRes = await db.query<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [PARTNER_EMAIL],
    );
    if (targetPartnerRes.rows.length === 0) {
      const migratedPartnerId = legacyPartnerRes.rows[0].id;
      await db.query(
        `UPDATE users
         SET email = $1, supplier_id = COALESCE(supplier_id, $2), updated_at = NOW()
         WHERE id = $3`,
        [PARTNER_EMAIL, SUPPLIER_A_ID, migratedPartnerId],
      );
      await db.query(
        `UPDATE auth_sessions
         SET revoked = TRUE
         WHERE user_id = $1 AND revoked = FALSE`,
        [migratedPartnerId],
      );
    }
  }

  // Idempotent cleanup: remove legacy virtual demo `@atelier.local` accounts when safe
  // (respecting append-only `loyalty_point_ledger` immutability trigger).
  for (const virtualEmail of LEGACY_VIRTUAL_DEMO_EMAILS) {
    const found = await db.query<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [virtualEmail],
    );
    if (found.rows.length === 0) {
      continue;
    }
    const virtualUserId = found.rows[0].id;
    const ledgerRes = await db.query<{ cnt: string | number }>(
      'SELECT COUNT(*)::int AS cnt FROM loyalty_point_ledger WHERE user_id = $1',
      [virtualUserId],
    );
    if (Number(ledgerRes.rows[0]?.cnt ?? 0) === 0) {
      await db.query('DELETE FROM users WHERE id = $1', [virtualUserId]);
    } else {
      await db.query(
        `UPDATE users
         SET status = $1, is_active = FALSE, deleted_at = COALESCE(deleted_at, NOW()), updated_at = NOW()
         WHERE id = $2`,
        [UserStatus.LOCKED, virtualUserId],
      );
    }
  }

  let createdUsersCount = 0;

  for (const spec of SEED_USERS) {
    const existingUser = await db.query<{ id: string }>(
      'SELECT id FROM users WHERE LOWER(email) = LOWER($1)',
      [spec.email],
    );

    let userId: string;
    let justCreated = false;

    if (existingUser.rows.length > 0) {
      userId = existingUser.rows[0].id;
    } else {
      userId = deterministicUuid(`user:${spec.email}`);
      const passwordHash = hashPassword(SEED_PASSWORD_PLAIN);
      await db.query(
        `INSERT INTO users (
          id, email, phone, password_hash, full_name, status,
          mfa_enabled, permission_version, loyalty_tier, cod_trust_score, supplier_id
        ) VALUES ($1, $2, $3, $4, $5, $6, FALSE, 1, $7, 100, $8)
        ON CONFLICT (email) DO NOTHING`,
        [
          userId,
          spec.email,
          spec.phone,
          passwordHash,
          spec.fullName,
          UserStatus.ACTIVE,
          spec.loyaltyTier,
          spec.supplierId,
        ],
      );
      const reloaded = await db.query<{ id: string }>(
        'SELECT id FROM users WHERE LOWER(email) = LOWER($1)',
        [spec.email],
      );
      userId = reloaded.rows[0].id;
      createdUsersCount += 1;
      justCreated = true;
    }

    const roleId = roleIdByCode.get(spec.role);
    if (roleId) {
      const roleCountRes = await db.query<{ cnt: string | number }>(
        'SELECT COUNT(*)::int AS cnt FROM user_roles WHERE user_id = $1',
        [userId],
      );
      if (justCreated || Number(roleCountRes.rows[0]?.cnt ?? 0) === 0) {
        await db.query(
          `INSERT INTO user_roles (user_id, role_id)
           VALUES ($1, $2)
           ON CONFLICT (user_id, role_id) DO NOTHING`,
          [userId, roleId],
        );
      }
    }

    const dailyLimit = getDailyTryOnLimitForTier(spec.loyaltyTier);
    await db.query(
      `INSERT INTO tryon_quotas (user_id, daily_limit, used_today, reset_at)
       VALUES ($1, $2, 0, NOW() + INTERVAL '1 day')
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, dailyLimit],
    );

    const referralCode = deterministicReferralCode(spec.email);
    await db.query(
      `UPDATE users
       SET referral_code = COALESCE(referral_code, $2)
       WHERE id = $1 AND referral_code IS NULL`,
      [userId, referralCode],
    );

    const seedWallet = getDefaultSpendForTier(spec.loyaltyTier);
    await db.query(
      `INSERT INTO loyalty_wallets (
         user_id, available_points, pending_points, lifetime_earned_points,
         lifetime_spent_points, lifetime_spend_vnd, current_tier, tier_updated_at
       ) VALUES ($1, $2, 0, $2, 0, $3, $4, NOW())
       ON CONFLICT (user_id) DO NOTHING`,
      [userId, seedWallet.initialPoints, seedWallet.lifetimeSpendVnd, spec.loyaltyTier],
    );
  }

  return {
    rolesCount,
    permissionsCount,
    seededUsersCount: SEED_USERS.length,
    createdUsersCount,
  };
}
