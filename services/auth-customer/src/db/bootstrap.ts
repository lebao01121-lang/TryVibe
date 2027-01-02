import {
  ALL_PERMISSIONS,
  ALL_ROLES,
  LoyaltyTier,
  ROLE_DISPLAY_DESCRIPTIONS_VI,
  ROLE_DISPLAY_LABELS_VI,
  Role,
  ROLE_PERMISSIONS,
  UserStatus,
} from '@atelier/contracts';
import type { AtelierDbClient } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { hashPassword } from '../crypto/password';
import {
  SUPER_ADMIN_EMAIL,
  deterministicReferralCode,
  deterministicUuid,
  getDailyTryOnLimitForTier,
} from './auth-helpers';

const logger = createLogger('@atelier/auth-customer:bootstrap');

const ROLE_METADATA: Record<Role, { name: string; description: string }> = {
  [Role.SUPER_ADMIN]: {
    name: ROLE_DISPLAY_LABELS_VI[Role.SUPER_ADMIN],
    description: ROLE_DISPLAY_DESCRIPTIONS_VI[Role.SUPER_ADMIN],
  },
  [Role.CATALOG_AI_OPERATOR]: {
    name: ROLE_DISPLAY_LABELS_VI[Role.CATALOG_AI_OPERATOR],
    description: ROLE_DISPLAY_DESCRIPTIONS_VI[Role.CATALOG_AI_OPERATOR],
  },
  [Role.WAREHOUSE_MANAGER]: {
    name: ROLE_DISPLAY_LABELS_VI[Role.WAREHOUSE_MANAGER],
    description: ROLE_DISPLAY_DESCRIPTIONS_VI[Role.WAREHOUSE_MANAGER],
  },
  [Role.ORDER_STAFF]: {
    name: ROLE_DISPLAY_LABELS_VI[Role.ORDER_STAFF],
    description: ROLE_DISPLAY_DESCRIPTIONS_VI[Role.ORDER_STAFF],
  },
  [Role.SUPPLIER]: {
    name: ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER],
    description: ROLE_DISPLAY_DESCRIPTIONS_VI[Role.SUPPLIER],
  },
  [Role.CUSTOMER]: {
    name: ROLE_DISPLAY_LABELS_VI[Role.CUSTOMER],
    description: ROLE_DISPLAY_DESCRIPTIONS_VI[Role.CUSTOMER],
  },
};

export interface RbacSyncResult {
  roleIdByCode: Map<Role, string>;
  rolesCount: number;
  permissionsCount: number;
}

export interface AuthBootstrapOptions {
  email?: string;
  password?: string;
  fullName?: string;
  nodeEnv?: string;
}

export interface AuthBootstrapSummary {
  rolesCount: number;
  permissionsCount: number;
  superAdminEmail: string;
  superAdminExists: boolean;
  createdSuperAdmin: boolean;
  passwordMissingWarning: boolean;
}

/**
 * Idempotently synchronizes canonical RBAC roles, permissions, and role_permissions mappings
 * (including universal backfill for newly added stage permissions & canonical SUPER_ADMIN permissions).
 */
export async function syncRbacRolesAndPermissions(db: AtelierDbClient): Promise<RbacSyncResult> {
  const roleIdByCode = new Map<Role, string>();
  const permIdByCode = new Map<string, string>();
  const newlyAddedPermCodes = new Set<string>();

  for (const roleCode of ALL_ROLES) {
    const meta = ROLE_METADATA[roleCode];
    const desiredId = deterministicUuid(`role:${roleCode}`);
    await db.query(
      `INSERT INTO roles (id, code, name, description)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (code) DO UPDATE
       SET name = EXCLUDED.name,
           description = EXCLUDED.description`,
      [desiredId, roleCode, meta.name, meta.description],
    );
    const existing = await db.query<{ id: string }>('SELECT id FROM roles WHERE code = $1', [
      roleCode,
    ]);
    roleIdByCode.set(roleCode, existing.rows[0].id);
  }

  for (const permCode of ALL_PERMISSIONS) {
    const domain = permCode.split('.')[0] || 'general';
    const desiredId = deterministicUuid(`perm:${permCode}`);
    const insertedPerm = await db.query<{ id: string }>(
      `INSERT INTO permissions (id, code, domain, description)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (code) DO NOTHING
       RETURNING id`,
      [desiredId, permCode, domain, `Quyền ${permCode}`],
    );
    if (insertedPerm.rows.length > 0) {
      newlyAddedPermCodes.add(permCode);
    }
    const existing = await db.query<{ id: string }>(
      'SELECT id FROM permissions WHERE code = $1',
      [permCode],
    );
    permIdByCode.set(permCode, existing.rows[0].id);
  }

  // Ensure default role_permissions if a role currently has no permissions mapped,
  // and idempotently backfill newly introduced permissions onto existing databases.
  for (const roleCode of ALL_ROLES) {
    const roleId = roleIdByCode.get(roleCode);
    if (!roleId) {
      continue;
    }
    const countRes = await db.query<{ cnt: string | number }>(
      'SELECT COUNT(*)::int AS cnt FROM role_permissions WHERE role_id = $1',
      [roleId],
    );
    const existingCount = Number(countRes.rows[0]?.cnt ?? 0);
    const defaultPerms = ROLE_PERMISSIONS[roleCode] ?? [];
    if (existingCount === 0) {
      for (const permCode of defaultPerms) {
        const permId = permIdByCode.get(permCode);
        if (!permId) {
          continue;
        }
        await db.query(
          `INSERT INTO role_permissions (role_id, permission_id)
           VALUES ($1, $2)
           ON CONFLICT (role_id, permission_id) DO NOTHING`,
          [roleId, permId],
        );
      }
    } else if (newlyAddedPermCodes.size > 0) {
      for (const permCode of defaultPerms) {
        if (!newlyAddedPermCodes.has(permCode)) {
          continue;
        }
        const permId = permIdByCode.get(permCode);
        if (!permId) {
          continue;
        }
        await db.query(
          `INSERT INTO role_permissions (role_id, permission_id)
           VALUES ($1, $2)
           ON CONFLICT (role_id, permission_id) DO NOTHING`,
          [roleId, permId],
        );
      }
    }
  }

  // Universal idempotent backfill across all canonical permissions:
  // 1) Any permission currently mapped to 0 roles in `role_permissions` is automatically granted
  //    to its canonical roles from `ROLE_PERMISSIONS` without overriding manual revocations.
  // 2) `SUPER_ADMIN` always retains every canonical permission in `ROLE_PERMISSIONS.SUPER_ADMIN`.
  const superAdminRoleId = roleIdByCode.get(Role.SUPER_ADMIN);
  const superAdminCanonical = new Set<string>(ROLE_PERMISSIONS[Role.SUPER_ADMIN] ?? []);
  for (const permCode of ALL_PERMISSIONS) {
    const permId = permIdByCode.get(permCode);
    if (!permId) {
      continue;
    }
    const mappedRes = await db.query<{ cnt: string | number }>(
      'SELECT COUNT(*)::int AS cnt FROM role_permissions WHERE permission_id = $1',
      [permId],
    );
    const mappedCount = Number(mappedRes.rows[0]?.cnt ?? 0);
    if (mappedCount === 0) {
      for (const roleCode of ALL_ROLES) {
        const roleId = roleIdByCode.get(roleCode);
        if (!roleId) continue;
        const defaultPerms = ROLE_PERMISSIONS[roleCode] ?? [];
        if (!defaultPerms.includes(permCode)) continue;
        await db.query(
          `INSERT INTO role_permissions (role_id, permission_id)
           VALUES ($1, $2)
           ON CONFLICT (role_id, permission_id) DO NOTHING`,
          [roleId, permId],
        );
      }
    } else if (superAdminRoleId && superAdminCanonical.has(permCode)) {
      await db.query(
        `INSERT INTO role_permissions (role_id, permission_id)
         VALUES ($1, $2)
         ON CONFLICT (role_id, permission_id) DO NOTHING`,
        [superAdminRoleId, permId],
      );
    }
  }

  return {
    roleIdByCode,
    rolesCount: ALL_ROLES.length,
    permissionsCount: ALL_PERMISSIONS.length,
  };
}

async function ensureZeroBalanceUserAuxiliaryRecords(
  db: AtelierDbClient,
  userId: string,
  email: string,
): Promise<void> {
  const dailyLimit = getDailyTryOnLimitForTier(LoyaltyTier.BRONZE);
  await db.query(
    `INSERT INTO tryon_quotas (user_id, daily_limit, used_today, reset_at)
     VALUES ($1, $2, 0, NOW() + INTERVAL '1 day')
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, dailyLimit],
  );

  const referralCode = deterministicReferralCode(email);
  await db.query(
    `UPDATE users
     SET referral_code = COALESCE(referral_code, $2)
     WHERE id = $1 AND referral_code IS NULL`,
    [userId, referralCode],
  );

  await db.query(
    `INSERT INTO loyalty_wallets (
       user_id, available_points, pending_points, lifetime_earned_points,
       lifetime_spent_points, lifetime_spend_vnd, current_tier, tier_updated_at
     ) VALUES ($1, 0, 0, 0, 0, 0, $2, NOW())
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, LoyaltyTier.BRONZE],
  );
}

/**
 * Production-safe minimal system bootstrap for `auth_db`:
 * 1) Idempotently ensures canonical RBAC `roles`, `permissions`, and `role_permissions`.
 * 2) Idempotently ensures at most ONE owner `SUPER_ADMIN` user (`ADMIN_BOOTSTRAP_EMAIL || SUPER_ADMIN_EMAIL`)
 *    with `phone: null`, `supplier_id: null`, `BRONZE` tier, `0` points, and `0` lifetime spend.
 * 3) NEVER creates demo partner accounts, virtual `@atelier.local` accounts, or hardcoded passwords.
 */
export async function bootstrapAuthSystem(
  db: AtelierDbClient,
  options: AuthBootstrapOptions = {},
): Promise<AuthBootstrapSummary> {
  const { roleIdByCode, rolesCount, permissionsCount } = await syncRbacRolesAndPermissions(db);

  const ownerEmail =
    (options.email ?? process.env.ADMIN_BOOTSTRAP_EMAIL ?? SUPER_ADMIN_EMAIL)
      .trim()
      .toLowerCase() || SUPER_ADMIN_EMAIL;
  const ownerFullName =
    (options.fullName ?? process.env.ADMIN_BOOTSTRAP_FULL_NAME ?? '').trim() ||
    'Lê Bảo (Quản Trị Tối Cao)';
  const superAdminRoleId = roleIdByCode.get(Role.SUPER_ADMIN);

  // 1. Check if ANY non-deleted SUPER_ADMIN already exists
  const existingSuperAdminRes = await db.query<{ id: string; email: string }>(
    `SELECT u.id, u.email
     FROM users u
     INNER JOIN user_roles ur ON ur.user_id = u.id
     INNER JOIN roles r ON r.id = ur.role_id
     WHERE r.code = $1
       AND u.deleted_at IS NULL
     ORDER BY u.created_at ASC
     LIMIT 1`,
    [Role.SUPER_ADMIN],
  );

  if (existingSuperAdminRes.rows.length > 0) {
    const existingAdmin = existingSuperAdminRes.rows[0]!;
    await ensureZeroBalanceUserAuxiliaryRecords(db, existingAdmin.id, existingAdmin.email);
    return {
      rolesCount,
      permissionsCount,
      superAdminEmail: existingAdmin.email,
      superAdminExists: true,
      createdSuperAdmin: false,
      passwordMissingWarning: false,
    };
  }

  // 2. No SUPER_ADMIN exists yet — NEVER auto-promote a pre-existing unprivileged account
  //    matching `ownerEmail` (prevents pre-claim registration takeover on restart).
  //    Require explicit first-run claim (`POST /v1/auth/first-run-claim`) or explicit
  //    `ADMIN_BOOTSTRAP_PASSWORD` creating a brand-new owner account.
  const existingByEmailRes = await db.query<{ id: string; email: string }>(
    'SELECT id, email FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
    [ownerEmail],
  );
  if (existingByEmailRes.rows.length > 0) {
    logger.warn(
      { superAdminEmail: ownerEmail },
      'Refusing to auto-promote pre-existing unprivileged account matching owner bootstrap email to SUPER_ADMIN. Use first-run-claim with an unclaimed email or remove the conflicting customer account.',
    );
    return {
      rolesCount,
      permissionsCount,
      superAdminEmail: ownerEmail,
      superAdminExists: false,
      createdSuperAdmin: false,
      passwordMissingWarning: false,
    };
  }

  // 3. No SUPER_ADMIN exists yet — require explicit ADMIN_BOOTSTRAP_PASSWORD (never use hardcoded demo passwords)
  const bootstrapPassword = (
    options.password ??
    process.env.ADMIN_BOOTSTRAP_PASSWORD ??
    ''
  ).trim();
  const nodeEnv = (options.nodeEnv ?? process.env.NODE_ENV ?? 'development')
    .trim()
    .toLowerCase();

  if (!bootstrapPassword) {
    const msg =
      `No SUPER_ADMIN account exists and ADMIN_BOOTSTRAP_PASSWORD is not configured. ` +
      `Set ADMIN_BOOTSTRAP_PASSWORD in .env or run "pnpm db:clean-slate" to initialize the owner SUPER_ADMIN (${ownerEmail}).`;
    if (nodeEnv === 'production') {
      throw new Error(msg);
    }
    logger.warn({ superAdminEmail: ownerEmail, nodeEnv }, msg);
    return {
      rolesCount,
      permissionsCount,
      superAdminEmail: ownerEmail,
      superAdminExists: false,
      createdSuperAdmin: false,
      passwordMissingWarning: true,
    };
  }

  const desiredUserId = deterministicUuid(`user:${ownerEmail}`);
  const passwordHash = hashPassword(bootstrapPassword);

  const insertedRes = await db.query<{ id: string }>(
    `INSERT INTO users (
       id, email, phone, password_hash, full_name, status,
       mfa_enabled, permission_version, loyalty_tier, cod_trust_score, supplier_id
     ) VALUES ($1, $2, NULL, $3, $4, $5, FALSE, 1, $6, 100, NULL)
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [
      desiredUserId,
      ownerEmail,
      passwordHash,
      ownerFullName,
      UserStatus.ACTIVE,
      LoyaltyTier.BRONZE,
    ],
  );

  // Guard against a concurrent pre-registration race: grant SUPER_ADMIN ONLY to the newly inserted row
  if (insertedRes.rows.length === 0) {
    logger.warn(
      { superAdminEmail: ownerEmail },
      'Owner bootstrap insert skipped due to existing email conflict; refusing to grant SUPER_ADMIN to pre-existing account.',
    );
    return {
      rolesCount,
      permissionsCount,
      superAdminEmail: ownerEmail,
      superAdminExists: false,
      createdSuperAdmin: false,
      passwordMissingWarning: false,
    };
  }

  const actualUserId = insertedRes.rows[0]!.id;

  if (superAdminRoleId) {
    await db.query(
      `INSERT INTO user_roles (user_id, role_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id, role_id) DO NOTHING`,
      [actualUserId, superAdminRoleId],
    );
  }

  await ensureZeroBalanceUserAuxiliaryRecords(db, actualUserId, ownerEmail);

  return {
    rolesCount,
    permissionsCount,
    superAdminEmail: ownerEmail,
    superAdminExists: true,
    createdSuperAdmin: true,
    passwordMissingWarning: false,
  };
}

export interface PrunedSupplierUserRecord {
  id: string;
  email: string;
  permissionVersion: number;
}

/**
 * Idempotently removes redundant `SUPPLIER` links from `user_roles` ONLY on `ACTIVE` accounts
 * that ALSO hold at least one valid active login role (`SUPER_ADMIN`, `CATALOG_AI_OPERATOR`,
 * `WAREHOUSE_MANAGER`, `ORDER_STAFF`, `CUSTOMER`), bumping `permission_version`.
 * Pure `[Role.SUPPLIER]`-only accounts are intentionally preserved so they remain blocked from login.
 */
export async function pruneRedundantSupplierLinksFromMixedAccounts(
  db: Pick<AtelierDbClient, 'query'>,
  redis?: { setUserPermissionVersion(userId: string, version: number): Promise<void> },
): Promise<PrunedSupplierUserRecord[]> {
  const res = await db.query<{
    id: string;
    email: string;
    permission_version: number | string;
  }>(
    `WITH deleted_links AS (
       DELETE FROM user_roles ur
       USING roles r_sup, users u
       WHERE ur.role_id = r_sup.id
         AND r_sup.code = 'SUPPLIER'
         AND ur.user_id = u.id
         AND u.status = 'ACTIVE'
         AND EXISTS (
           SELECT 1
           FROM user_roles ur_valid
           INNER JOIN roles r_valid ON r_valid.id = ur_valid.role_id
           WHERE ur_valid.user_id = u.id
             AND r_valid.code IN (
               'SUPER_ADMIN',
               'CATALOG_AI_OPERATOR',
               'WAREHOUSE_MANAGER',
               'ORDER_STAFF',
               'CUSTOMER'
             )
         )
       RETURNING ur.user_id
     )
     UPDATE users u
     SET permission_version = u.permission_version + 1,
         updated_at = NOW()
     FROM (SELECT DISTINCT user_id FROM deleted_links) d
     WHERE u.id = d.user_id
     RETURNING u.id, u.email, u.permission_version`,
  );

  const cleaned: PrunedSupplierUserRecord[] = res.rows.map((row) => ({
    id: row.id,
    email: row.email,
    permissionVersion: Number(row.permission_version),
  }));

  if (redis) {
    for (const user of cleaned) {
      await redis.setUserPermissionVersion(user.id, user.permissionVersion);
    }
  }

  return cleaned;
}
