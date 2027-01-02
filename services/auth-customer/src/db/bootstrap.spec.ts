import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS, ALL_ROLES, LoyaltyTier, Role } from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { verifyPassword } from '../crypto/password';
import { SUPER_ADMIN_EMAIL } from './auth-helpers';
import { bootstrapAuthSystem } from './bootstrap';
import { seedAuthDatabase } from '../../test/fixtures/seed';

describe('bootstrapAuthSystem (100% Real Production Bootstrap)', () => {
  let db: AtelierDbClient;
  let tempRoot: string;

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-auth-bootstrap-${crypto.randomBytes(4).toString('hex')}`,
    );
    fs.mkdirSync(tempRoot, { recursive: true });
    db = await createIsolatedPgClient({
      databaseUrl: 'postgresql://127.0.0.1:5432/auth_bootstrap_spec',
      dbName: 'auth_bootstrap_spec',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, './schema.sql'), 'utf8');
    await db.exec(schemaSql);
  }, 60_000);

  afterAll(async () => {
    await db.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('refuses missing ADMIN_BOOTSTRAP_PASSWORD in production and skips creating hardcoded admin in dev', async () => {
    await expect(
      bootstrapAuthSystem(db, {
        password: '',
        nodeEnv: 'production',
      }),
    ).rejects.toThrow(/ADMIN_BOOTSTRAP_PASSWORD/);

    const devSummary = await bootstrapAuthSystem(db, {
      password: '',
      nodeEnv: 'development',
    });
    expect(devSummary.rolesCount).toBe(ALL_ROLES.length);
    expect(devSummary.permissionsCount).toBe(ALL_PERMISSIONS.length);
    expect(devSummary.superAdminExists).toBe(false);
    expect(devSummary.createdSuperAdmin).toBe(false);
    expect(devSummary.passwordMissingWarning).toBe(true);

    const usersRes = await db.query<{ cnt: string | number }>(
      'SELECT COUNT(*)::int AS cnt FROM users',
    );
    expect(Number(usersRes.rows[0]?.cnt ?? 0)).toBe(0);
  });

  it('[SEC-AUTH-05] refuses to auto-promote a pre-registered unprivileged CUSTOMER matching ADMIN_BOOTSTRAP_EMAIL to SUPER_ADMIN on restart', async () => {
    expect(SUPER_ADMIN_EMAIL).not.toContain('lebao01121');

    const attackerId = crypto.randomUUID();
    const targetEmail = 'pre-registered-owner@tryvibe.test';
    await db.query(
      `INSERT INTO users (
         id, email, phone, password_hash, full_name, status,
         mfa_enabled, permission_version, loyalty_tier, cod_trust_score
       ) VALUES ($1, $2, NULL, 'hash', 'Pre-registered Customer', 'ACTIVE', FALSE, 1, 'BRONZE', 100)`,
      [attackerId, targetEmail],
    );
    const customerRole = await db.query<{ id: string }>(
      'SELECT id FROM roles WHERE code = $1',
      [Role.CUSTOMER],
    );
    await db.query(
      'INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [attackerId, customerRole.rows[0]!.id],
    );

    // Neither empty password nor configured ADMIN_BOOTSTRAP_PASSWORD may auto-promote pre-existing user
    const devSummary = await bootstrapAuthSystem(db, {
      email: targetEmail,
      password: '',
      nodeEnv: 'development',
    });
    expect(devSummary.superAdminExists).toBe(false);
    expect(devSummary.createdSuperAdmin).toBe(false);

    const withPassSummary = await bootstrapAuthSystem(db, {
      email: targetEmail,
      password: 'BootstrapOwnerPass!2026#Strong',
      nodeEnv: 'development',
    });
    expect(withPassSummary.superAdminExists).toBe(false);
    expect(withPassSummary.createdSuperAdmin).toBe(false);

    const rolesAfter = await db.query<{ code: string }>(
      `SELECT r.code
       FROM user_roles ur
       INNER JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id = $1`,
      [attackerId],
    );
    expect(rolesAfter.rows.map((r) => r.code)).toEqual([Role.CUSTOMER]);

    // Clean up pre-registered test row before subsequent clean-slate bootstrap assertion
    await db.query('DELETE FROM users WHERE id = $1', [attackerId]);
  });

  it('idempotently creates ONLY 1 owner SUPER_ADMIN with zero balance, BRONZE tier, NULL phone/supplierId and zero demo partners', async () => {
    const strongPassword = 'RealOwnerBootstrapPass!2026#Strong';
    const first = await bootstrapAuthSystem(db, {
      email: SUPER_ADMIN_EMAIL,
      password: strongPassword,
      nodeEnv: 'production',
    });
    expect(first.rolesCount).toBe(ALL_ROLES.length);
    expect(first.permissionsCount).toBe(ALL_PERMISSIONS.length);
    expect(first.superAdminExists).toBe(true);
    expect(first.createdSuperAdmin).toBe(true);
    expect(first.passwordMissingWarning).toBe(false);

    // Second invocation must be 100% idempotent even without password
    const second = await bootstrapAuthSystem(db, {
      email: SUPER_ADMIN_EMAIL,
      password: '',
      nodeEnv: 'production',
    });
    expect(second.superAdminExists).toBe(true);
    expect(second.createdSuperAdmin).toBe(false);

    const users = await db.query<{
      id: string;
      email: string;
      phone: string | null;
      password_hash: string;
      loyalty_tier: string;
      supplier_id: string | null;
    }>('SELECT id, email, phone, password_hash, loyalty_tier, supplier_id FROM users');
    expect(users.rows).toHaveLength(1);
    const owner = users.rows[0]!;
    expect(owner.email).toBe(SUPER_ADMIN_EMAIL);
    expect(owner.phone).toBeNull();
    expect(owner.supplier_id).toBeNull();
    expect(owner.loyalty_tier).toBe(LoyaltyTier.BRONZE);
    expect(verifyPassword(strongPassword, owner.password_hash)).toBe(true);

    const rolesRes = await db.query<{ code: string }>(
      `SELECT r.code
       FROM user_roles ur
       INNER JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id = $1`,
      [owner.id],
    );
    expect(rolesRes.rows.map((r) => r.code)).toEqual([Role.SUPER_ADMIN]);

    const walletRes = await db.query<{
      available_points: number;
      lifetime_earned_points: number;
      lifetime_spend_vnd: string | number;
      current_tier: string;
    }>(
      `SELECT available_points, lifetime_earned_points, lifetime_spend_vnd, current_tier
       FROM loyalty_wallets
       WHERE user_id = $1`,
      [owner.id],
    );
    expect(walletRes.rows).toHaveLength(1);
    expect(Number(walletRes.rows[0]?.available_points)).toBe(0);
    expect(Number(walletRes.rows[0]?.lifetime_earned_points)).toBe(0);
    expect(Number(walletRes.rows[0]?.lifetime_spend_vnd)).toBe(0);
    expect(walletRes.rows[0]?.current_tier).toBe(LoyaltyTier.BRONZE);
  });

  it('blocks seedAuthDatabase outside test environments', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVitest = process.env.VITEST;
    const prevAllow = process.env.ATELIER_ALLOW_TEST_SEED;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.VITEST;
      delete process.env.ATELIER_ALLOW_TEST_SEED;
      await expect(seedAuthDatabase(db)).rejects.toThrow(/Refusing to seed demo auth fixtures/i);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = prevVitest;
      if (prevAllow === undefined) delete process.env.ATELIER_ALLOW_TEST_SEED;
      else process.env.ATELIER_ALLOW_TEST_SEED = prevAllow;
    }
  });
});
