import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ALL_ROLES,
  AuditActorType,
  CustomerRfmSnapshotDtoSchema,
  CustomerWishlistItemDtoSchema,
  ErrorCode,
  GrantKolVipPerkResultSchema,
  LoyaltyTier,
  LoyaltyTxType,
  LoyaltyWalletDtoSchema,
  MarketingAuditAction,
  Permission,
  RfmSegment,
  Role,
  ROLE_DISPLAY_LABELS_VI,
  ROLE_PERMISSIONS,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { loadAuthCustomerConfig, type AuthCustomerConfig } from '../config/env';
import { seedAuthDatabase } from '../../test/fixtures/seed';
import type { DatabaseService } from '../infra/database.service';
import { USER_PROFILE_CACHE_PREFIXES, type AuthRedisService } from '../infra/redis.service';
import { AuditService } from '../services/audit.service';
import { CustomerService } from '../services/customer.service';
import { InternalCustomerController } from '../controllers/internal-auth.controller';
import { CrmGrowthController } from './crm-growth.controller';
import { LoyaltyService, signVipBarcode } from './loyalty.service';
import { RfmSegmentationService } from './rfm.service';
import { WishlistService } from './wishlist.service';

function wrapDb(client: AtelierDbClient): DatabaseService {
  return {
    isReady: () => true,
    query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
      client.query<T>(sql, params),
    exec: (sql: string) => client.exec(sql),
    transaction: <T>(fn: (tx: AtelierDbExecutor) => Promise<T>) => client.transaction(fn),
  } as unknown as DatabaseService;
}

describe('Stage 8 Auth-Customer: Loyalty Economy, RFM 6-Segment Matrix, Referral & Server Wishlist (Real PGlite)', () => {
  let pgClient: AtelierDbClient;
  let tempRoot: string;
  let loyaltyService: LoyaltyService;
  let rfmService: RfmSegmentationService;
  let wishlistService: WishlistService;
  let testConfig: AuthCustomerConfig;

  const userIds: Record<string, string> = {};

  async function createCustomerUser(params: {
    key: string;
    email: string;
    fullName: string;
    dob?: string | null;
  }): Promise<string> {
    const id = randomUUID();
    await pgClient.query(
      `INSERT INTO users (
         id, email, password_hash, full_name, status, mfa_enabled,
         permission_version, loyalty_tier, cod_trust_score, date_of_birth
       ) VALUES ($1, $2, 'hash', $3, 'ACTIVE', FALSE, 1, 'BRONZE', 100, $4::date)`,
      [id, params.email, params.fullName, params.dob ?? null],
    );
    const roleRes = await pgClient.query<{ id: string }>(
      'SELECT id FROM roles WHERE code = $1',
      [Role.CUSTOMER],
    );
    if (roleRes.rows[0]) {
      await pgClient.query(
        'INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [id, roleRes.rows[0].id],
      );
    }
    userIds[params.key] = id;
    return id;
  }

  beforeAll(async () => {
    tempRoot = path.resolve(
      __dirname,
      `../../../../.project-data/tmp/pglite-auth-s8-${randomUUID().slice(0, 8)}`,
    );
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://localhost/auth_db_s8',
      dbName: 'auth_db_s8',
      dataDirRoot: tempRoot,
      forcePglite: true,
    });

    const schemaSql = fs.readFileSync(path.resolve(__dirname, '../db/schema.sql'), 'utf8');
    // Run DDL TWICE to guarantee 100% idempotency on existing DBs
    await pgClient.exec(schemaSql);
    await pgClient.exec(schemaSql);
    await seedAuthDatabase(pgClient);
    // Re-run seed to verify idempotency
    await seedAuthDatabase(pgClient);

    const dbService = wrapDb(pgClient);
    const auditService = new AuditService(dbService);
    const baseConfig = loadAuthCustomerConfig();
    testConfig = {
      ...baseConfig,
      nodeEnv: 'test',
    };

    loyaltyService = new LoyaltyService(dbService, auditService, testConfig);
    rfmService = new RfmSegmentationService(testConfig, dbService);
    wishlistService = new WishlistService(dbService);

    await createCustomerUser({
      key: 'alice',
      email: 'alice.s8@atelier.vn',
      fullName: 'Nguyễn Minh Châu',
      dob: '1996-05-15',
    });
    await createCustomerUser({
      key: 'bob',
      email: 'bob.s8@atelier.vn',
      fullName: 'Trần Quang Huy',
    });
    await createCustomerUser({
      key: 'champions',
      email: 'champ.s8@atelier.vn',
      fullName: 'Khách VIP Champions',
    });
    await createCustomerUser({
      key: 'loyal',
      email: 'loyal.s8@atelier.vn',
      fullName: 'Khách Thân Thiết',
    });
    await createCustomerUser({
      key: 'potential',
      email: 'potential.s8@atelier.vn',
      fullName: 'Khách Tiềm Năng',
    });
    await createCustomerUser({
      key: 'atRisk',
      email: 'atrisk.s8@atelier.vn',
      fullName: 'Khách Cần Chăm Sóc',
    });
    await createCustomerUser({
      key: 'hibernating',
      email: 'hibernating.s8@atelier.vn',
      fullName: 'Khách Ngủ Đông',
    });
    await createCustomerUser({
      key: 'newVip',
      email: 'newvip.s8@atelier.vn',
      fullName: 'Khách VIP Mới',
    });
  }, 90_000);

  afterAll(async () => {
    rfmService.onApplicationShutdown();
    await pgClient.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('grants Permission.MARKETING_CAMPAIGN_MANAGE to SUPER_ADMIN and CATALOG_AI_OPERATOR only', async () => {
    const res = await pgClient.query<{ code: string }>(
      `SELECT r.code
       FROM roles r
       INNER JOIN role_permissions rp ON rp.role_id = r.id
       INNER JOIN permissions p ON p.id = rp.permission_id
       WHERE p.code = $1
       ORDER BY r.code ASC`,
      [Permission.MARKETING_CAMPAIGN_MANAGE],
    );
    expect(res.rows.map((r) => r.code)).toEqual([
      Role.CATALOG_AI_OPERATOR,
      Role.SUPER_ADMIN,
    ]);
  });

  it('auto-provisions wallet & referral code, earns points by YaMe 6-tier Dual-Axis VIP (5–15% lifetime + rolling 12m tiers), and enforces idempotency', async () => {
    const aliceId = userIds.alice!;
    const initial = await loyaltyService.getCustomerLoyalty(aliceId);
    expect(LoyaltyWalletDtoSchema.safeParse(initial).success).toBe(true);
    expect(initial.referralCode).toMatch(/^TV-[A-Z0-9]{6}$/);
    expect(initial.currentTier).toBe(LoyaltyTier.MEMBER);
    expect(initial.vipDiscountPct).toBe(5);
    expect(initial.vipBarcode).toMatch(/^YMVIP-[A-F0-9]{8}-[A-Z0-9]+-[A-F0-9]{12}$/);
    expect(initial.availablePoints).toBe(0);

    // Order 1: 2,000,000 VND at MEMBER (1%) -> earns 20 points, spend=2M -> SILVER (12m >= 1M) & 7% VIP!
    const earn1 = await loyaltyService.earnOrBurn({
      userId: aliceId,
      txType: LoyaltyTxType.EARN_ORDER,
      orderId: randomUUID(),
      orderCode: 'TX-S8-001',
      netPaidVnd: 2_000_000,
    });
    expect(earn1.idempotentReplay).toBe(false);
    expect(earn1.pointsDelta).toBe(20);
    expect(earn1.previousTier).toBe(LoyaltyTier.MEMBER);
    expect(earn1.currentTier).toBe(LoyaltyTier.SILVER);
    expect(earn1.tierUpgraded).toBe(true);
    expect(earn1.wallet.availablePoints).toBe(20);
    expect(earn1.wallet.lifetimeSpendVnd).toBe(2_000_000);
    expect(earn1.wallet.vipDiscountPct).toBe(7);

    // Verify users.loyalty_tier & tryon_quotas synced automatically!
    const userAfterSilver = await pgClient.query<{ loyalty_tier: string; daily_limit: number }>(
      `SELECT u.loyalty_tier, q.daily_limit
       FROM users u
       LEFT JOIN tryon_quotas q ON q.user_id = u.id
       WHERE u.id = $1`,
      [aliceId],
    );
    expect(userAfterSilver.rows[0]?.loyalty_tier).toBe(LoyaltyTier.SILVER);
    expect(Number(userAfterSilver.rows[0]?.daily_limit)).toBeGreaterThanOrEqual(8);

    // Replay same orderCode -> idempotent, zero double earn!
    const replay1 = await loyaltyService.earnOrBurn({
      userId: aliceId,
      txType: LoyaltyTxType.EARN_ORDER,
      orderCode: 'TX-S8-001',
      netPaidVnd: 2_000_000,
    });
    expect(replay1.idempotentReplay).toBe(true);
    expect(replay1.wallet.availablePoints).toBe(20);

    // Order 2: 5,000,000 VND at SILVER (2%) -> earns 100 points, spend=7M -> GOLD (>= 5M) & 12% VIP!
    const earn2 = await loyaltyService.earnOrBurn({
      userId: aliceId,
      txType: LoyaltyTxType.EARN_ORDER,
      orderId: randomUUID(),
      orderCode: 'TX-S8-002',
      netPaidVnd: 5_000_000,
    });
    expect(earn2.pointsDelta).toBe(100);
    expect(earn2.currentTier).toBe(LoyaltyTier.GOLD);
    expect(earn2.wallet.vipDiscountPct).toBe(12);
    expect(earn2.wallet.availablePoints).toBe(120);

    // Order 3: 5,000,000 VND at GOLD (3%) -> earns 150 points, spend=12M -> PLATINUM (>= 10M) & 15% VIP cap!
    const earn3a = await loyaltyService.earnOrBurn({
      userId: aliceId,
      txType: LoyaltyTxType.EARN_ORDER,
      orderId: randomUUID(),
      orderCode: 'TX-S8-002B',
      netPaidVnd: 5_000_000,
    });
    expect(earn3a.pointsDelta).toBe(150);
    expect(earn3a.currentTier).toBe(LoyaltyTier.PLATINUM);
    expect(earn3a.wallet.vipDiscountPct).toBe(15);

    // Order 4: 18,500,000 VND at PLATINUM (4%) -> earns 740 points, spend=30.5M -> DIAMOND (>= 20M) & 15% VIP!
    const earn3 = await loyaltyService.earnOrBurn({
      userId: aliceId,
      txType: LoyaltyTxType.EARN_ORDER,
      orderId: randomUUID(),
      orderCode: 'TX-S8-003',
      netPaidVnd: 18_500_000,
    });
    expect(earn3.pointsDelta).toBe(740);
    expect(earn3.currentTier).toBe(LoyaltyTier.DIAMOND);
    expect(earn3.wallet.availablePoints).toBe(1010);

    // Order 5: 2,000,000 VND at DIAMOND (5%) -> earns 100 points -> 1,110 total points!
    const earn4 = await loyaltyService.earnOrBurn({
      userId: aliceId,
      txType: LoyaltyTxType.EARN_ORDER,
      orderId: randomUUID(),
      orderCode: 'TX-S8-004',
      netPaidVnd: 2_000_000,
    });
    expect(earn4.pointsDelta).toBe(100);
    expect(earn4.wallet.availablePoints).toBe(1110);
  });

  it('enforces REDEEM_CHECKOUT (1pt = 1.000 VND) and hard-rejects > 20% cap or insufficient balance with 400', async () => {
    const aliceId = userIds.alice!;
    // Alice currently has 1,110 points. For a 2,000,000 VND order, 20% cap = 400,000 VND = 400 points.
    await expect(
      loyaltyService.earnOrBurn({
        userId: aliceId,
        txType: LoyaltyTxType.REDEEM_CHECKOUT,
        points: 401,
        orderEligibleVnd: 2_000_000,
        orderCode: 'TX-REDEEM-OVERCAP',
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
      details: expect.objectContaining({
        code: 'LOYALTY_REDEEM_CAP_EXCEEDED',
        maxAllowedPoints: 400,
        maxAllowedDiscountVnd: 400_000,
      }),
    });

    // Insufficient balance check (huge order allows 2000 pts, but Alice only has 1110)
    await expect(
      loyaltyService.earnOrBurn({
        userId: aliceId,
        txType: LoyaltyTxType.REDEEM_CHECKOUT,
        points: 1500,
        orderEligibleVnd: 10_000_000,
        orderCode: 'TX-REDEEM-INSUFF',
      }),
    ).rejects.toMatchObject({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
      details: expect.objectContaining({
        code: 'INSUFFICIENT_LOYALTY_POINTS',
      }),
    });

    // Exact 20% boundary succeeds: 400 points = 400,000 VND off 2,000,000 VND order!
    const redeemOrderId = randomUUID();
    const redeemed = await loyaltyService.earnOrBurn({
      userId: aliceId,
      txType: LoyaltyTxType.REDEEM_CHECKOUT,
      points: 400,
      orderEligibleVnd: 2_000_000,
      orderId: redeemOrderId,
      orderCode: 'TX-REDEEM-OK',
    });
    expect(redeemed.pointsDelta).toBe(-400);
    expect(redeemed.discountVnd).toBe(400_000);
    expect(redeemed.wallet.availablePoints).toBe(710);
    expect(redeemed.ledgerEntry.balanceAfter).toBe(710);

    // Return redeemed points when order cancelled pre-delivery
    const returned = await loyaltyService.earnOrBurn({
      userId: aliceId,
      txType: LoyaltyTxType.CLAWBACK_RMA,
      orderId: redeemOrderId,
      orderCode: 'TX-REDEEM-OK',
      returnRedeemedPoints: true,
    });
    expect(returned.pointsDelta).toBe(400);
    expect(returned.wallet.availablePoints).toBe(1110);
  });

  it('handles EARN_REVIEW, EARN_REFERRAL (blocks self-referral), CLAWBACK_RMA clamping balance >= 0, ADMIN_ADJUST audit, and Birthday voucher', async () => {
    const aliceId = userIds.alice!;
    const bobId = userIds.bob!;

    // 1. Photo Review bonus (using notify-review's exact payload shape with pointsDelta)
    const reviewBonus = await loyaltyService.earnOrBurn({
      userId: bobId,
      txType: LoyaltyTxType.EARN_REVIEW,
      pointsDelta: 50,
      referenceType: 'REVIEW',
      referenceId: 'rev-photo-001',
      idempotencyKey: 'earn:review:rev-photo-001',
      note: 'Thưởng đánh giá ảnh thực tế',
    });
    expect(reviewBonus.pointsDelta).toBe(50);
    expect(reviewBonus.wallet.availablePoints).toBe(50);

    // 2. Referral: Alice refers Bob -> self-referral blocked, valid referral awards Alice 100 pts once!
    const aliceOverview = await loyaltyService.getCustomerLoyalty(aliceId);
    await expect(
      loyaltyService.earnOrBurn({
        txType: LoyaltyTxType.EARN_REFERRAL,
        referralCode: aliceOverview.referralCode,
        referredUserId: aliceId,
        orderCode: 'TX-SELF-REF',
      }),
    ).rejects.toMatchObject({
      status: 400,
      details: expect.objectContaining({ code: 'SELF_REFERRAL_BLOCKED' }),
    });

    const refAward = await loyaltyService.earnOrBurn({
      txType: LoyaltyTxType.EARN_REFERRAL,
      referralCode: aliceOverview.referralCode,
      referredUserId: bobId,
      orderCode: 'TX-BOB-FIRST',
    });
    expect(refAward.pointsDelta).toBe(100);
    expect(refAward.wallet.availablePoints).toBe(1210);

    const refOverview = await loyaltyService.getCustomerReferral(aliceId);
    expect(refOverview.referredCount).toBe(1);
    expect(refOverview.totalReferralPointsEarned).toBe(100);
    expect(refOverview.sharePath).toBe(`/?ref=${aliceOverview.referralCode}`);

    // 3. CLAWBACK_RMA clamps balance_after >= 0 cleanly (never violates CHECK constraint!)
    const bobOrderId = randomUUID();
    await loyaltyService.earnOrBurn({
      userId: bobId,
      txType: LoyaltyTxType.EARN_ORDER,
      orderId: bobOrderId,
      orderCode: 'TX-BOB-CLAWBACK',
      netPaidVnd: 10_000_000, // BRONZE 1% -> +100 pts (Bob now has 150 pts)
    });
    // Bob spends 120 pts first -> remaining 30 pts
    await loyaltyService.earnOrBurn({
      userId: bobId,
      txType: LoyaltyTxType.REDEEM_CHECKOUT,
      points: 120,
      orderEligibleVnd: 1_000_000,
      orderCode: 'TX-BOB-SPEND',
    });
    // Full RMA on TX-BOB-CLAWBACK wants to clawback 100 pts, but Bob only has 30 -> clamped to 0 cleanly!
    const clawback = await loyaltyService.earnOrBurn({
      userId: bobId,
      txType: LoyaltyTxType.CLAWBACK_RMA,
      orderId: bobOrderId,
      orderCode: 'TX-BOB-CLAWBACK',
      rmaId: randomUUID(),
      refundAmountVnd: 10_000_000,
      orderNetTotalVnd: 10_000_000,
    });
    expect(clawback.pointsDelta).toBe(-30);
    expect(clawback.wallet.availablePoints).toBe(0);
    expect(clawback.ledgerEntry.balanceAfter).toBe(0);
    expect(clawback.ledgerEntry.metadata.clampedToZero).toBe(true);

    // 4. ADMIN_ADJUST requires reason & records audit_logs
    await expect(
      loyaltyService.adminAdjustPoints({
        userId: bobId,
        pointsDelta: 75,
        reason: 'ok', // too short (< 3 chars)
      }),
    ).rejects.toMatchObject({ status: 400 });

    const adj = await loyaltyService.adminAdjustPoints({
      userId: bobId,
      pointsDelta: 75,
      reason: 'Bù điểm chăm sóc khách hàng VIP sự cố giao hàng',
      actorEmail: 'lebao01121@gmail.com',
    });
    expect(adj.wallet.availablePoints).toBe(75);
    const auditRes = await pgClient.query<{ action: string }>(
      `SELECT action FROM audit_logs WHERE action = 'LOYALTY_POINTS_ADJUSTED' AND resource_id = $1`,
      [bobId],
    );
    expect(auditRes.rows).toHaveLength(1);

    // 5. Birthday voucher: Alice DOB is May 15 -> eligible in May, once per year only!
    const mayDate = new Date('2026-05-10T08:00:00Z');
    const juneDate = new Date('2026-06-10T08:00:00Z');
    const notBdayMonth = await loyaltyService.claimBirthdayVoucher(aliceId, juneDate);
    expect(notBdayMonth.claimed).toBe(false);
    expect(notBdayMonth.reason).toBe('NOT_BIRTHDAY_MONTH');

    const firstClaim = await loyaltyService.claimBirthdayVoucher(aliceId, mayDate);
    expect(firstClaim.eligible).toBe(true);
    expect(firstClaim.claimed).toBe(true);
    expect(firstClaim.voucherCode).toMatch(/^BDAY-2026-/);

    const secondClaimSameYear = await loyaltyService.claimBirthdayVoucher(aliceId, mayDate);
    expect(secondClaimSameYear.claimed).toBe(false);
    expect(secondClaimSameYear.reason).toBe('ALREADY_CLAIMED_THIS_YEAR');
  });

  it('computes and persists all 6 RFM segments accurately into customer_rfm_snapshots', async () => {
    const now = new Date('2026-06-01T00:00:00Z');
    const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60 * 1000).toISOString();

    const recomputed = await rfmService.recomputeRfmSegments({
      now,
      includeAllCustomers: false,
      metrics: [
        // CHAMPIONS: R=5 (5d), F=5 (10 orders), M=5 (45M)
        { userId: userIds.champions!, orderCount: 10, totalSpendVnd: 45_000_000, lastOrderAt: daysAgo(5) },
        // NEW_VIP: R=5 (7d), F=1 (1 order), M=4 (18M)
        { userId: userIds.newVip!, orderCount: 1, totalSpendVnd: 18_000_000, lastOrderAt: daysAgo(7) },
        // LOYAL: R=4 (20d), F=3 (4 orders), M=3 (8M)
        { userId: userIds.loyal!, orderCount: 4, totalSpendVnd: 8_000_000, lastOrderAt: daysAgo(20) },
        // POTENTIAL: R=4 (18d), F=2 (2 orders), M=2 (3M)
        { userId: userIds.potential!, orderCount: 2, totalSpendVnd: 3_000_000, lastOrderAt: daysAgo(18) },
        // AT_RISK: R=2 (90d), F=3 (3 orders), M=3 (10M)
        { userId: userIds.atRisk!, orderCount: 3, totalSpendVnd: 10_000_000, lastOrderAt: daysAgo(90) },
        // HIBERNATING: R=1 (180d), F=1 (1 order), M=1 (1M)
        { userId: userIds.hibernating!, orderCount: 1, totalSpendVnd: 1_000_000, lastOrderAt: daysAgo(180) },
      ],
    });

    expect(recomputed.processedCount).toBe(6);
    expect(recomputed.segmentCounts[RfmSegment.CHAMPIONS]).toBe(1);
    expect(recomputed.segmentCounts[RfmSegment.NEW_VIP]).toBe(1);
    expect(recomputed.segmentCounts[RfmSegment.LOYAL]).toBe(1);
    expect(recomputed.segmentCounts[RfmSegment.POTENTIAL]).toBe(1);
    expect(recomputed.segmentCounts[RfmSegment.AT_RISK]).toBe(1);
    expect(recomputed.segmentCounts[RfmSegment.HIBERNATING]).toBe(1);

    const overview = await rfmService.listRfmSegments();
    expect(overview.totalCustomers).toBe(6);
    expect(overview.totalMonetaryVnd).toBe(85_000_000);
    expect(overview.summary).toHaveLength(6);
    for (const item of overview.items) {
      expect(CustomerRfmSnapshotDtoSchema.safeParse(item).success).toBe(true);
    }

    const atRiskOnly = await rfmService.listRfmSegments({ segment: RfmSegment.AT_RISK });
    expect(atRiskOnly.items).toHaveLength(1);
    expect(atRiskOnly.items[0]?.userId).toBe(userIds.atRisk);
  });

  it('performs full Server Wishlist CRUD with UNIQUE(user_id, product_id) upsert semantics', async () => {
    const aliceId = userIds.alice!;
    const productA = randomUUID();
    const skuA1 = randomUUID();
    const skuA2 = randomUUID();

    const added = await wishlistService.addOrUpdateWishlistItem(aliceId, {
      productId: productA,
      preferredSkuId: skuA1,
      priceAtSaveVnd: 2_450_000,
      productName: 'Áo Khoác Gió Trượt Nước The Weekend',
      productSlug: 'ao-khoac-gio-truot-nuoc-the-weekend',
      imageUrl: 'https://cdn.tryvibe.local/ao-khoac-nam.jpg',
      priceDropAlertEnabled: true,
    });
    expect(CustomerWishlistItemDtoSchema.safeParse(added).success).toBe(true);
    expect(added.preferredSkuId).toBe(skuA1);
    expect(added.priceAtSaveVnd).toBe(2_450_000);

    // Upsert same productId updates preferredSkuId without duplicating row
    const updated = await wishlistService.addOrUpdateWishlistItem(aliceId, {
      productId: productA,
      preferredSkuId: skuA2,
      priceAtSaveVnd: 2_200_000,
    });
    expect(updated.preferredSkuId).toBe(skuA2);
    expect(updated.priceAtSaveVnd).toBe(2_200_000);

    const list = await wishlistService.listWishlist(aliceId);
    expect(list).toHaveLength(1);
    expect(list[0]?.productId).toBe(productA);

    const del = await wishlistService.removeWishlistItem(aliceId, productA);
    expect(del.deleted).toBe(true);

    const listAfterDelete = await wishlistService.listWishlist(aliceId);
    expect(listAfterDelete).toHaveLength(0);
  });

  it('audit regression: seeds 6 canonical Vietnamese role labels, backfills unmapped Stage 6/7 role_permissions, enforces append-only trigger on loyalty_point_ledger, and includes phone in RFM snapshots', async () => {
    // 1. All 6 roles in DB must match ROLE_DISPLAY_LABELS_VI
    const rolesRes = await pgClient.query<{ code: Role; name: string }>(
      'SELECT code, name FROM roles ORDER BY code ASC',
    );
    expect(rolesRes.rows).toHaveLength(ALL_ROLES.length);
    for (const row of rolesRes.rows) {
      expect(row.name).toBe(ROLE_DISPLAY_LABELS_VI[row.code]);
    }

    // 2. Simulate an upgraded DB where Stage 6/7 permissions exist in `permissions` with 0 mappings in `role_permissions`
    await pgClient.query(
      `DELETE FROM role_permissions
       WHERE permission_id IN (
         SELECT id FROM permissions WHERE code IN ($1, $2, $3)
       )`,
      [Permission.EINVOICE_MANAGE, Permission.ORDER_CREATE_POS, Permission.SUPPLIER_RFQ_QUOTE],
    );
    await seedAuthDatabase(pgClient);

    const rpRes = await pgClient.query<{ role_code: Role; perm_code: Permission }>(
      `SELECT r.code AS role_code, p.code AS perm_code
       FROM role_permissions rp
       INNER JOIN roles r ON r.id = rp.role_id
       INNER JOIN permissions p ON p.id = rp.permission_id`,
    );
    const byRole = new Map<Role, Set<Permission>>();
    for (const r of rpRes.rows) {
      const set = byRole.get(r.role_code) ?? new Set<Permission>();
      set.add(r.perm_code);
      byRole.set(r.role_code, set);
    }
    for (const role of ALL_ROLES) {
      const mapped = byRole.get(role) ?? new Set<Permission>();
      for (const expectedPerm of ROLE_PERMISSIONS[role]) {
        expect(mapped.has(expectedPerm)).toBe(true);
      }
    }

    // 3. PostgreSQL append-only trigger strictly blocks UPDATE and DELETE on loyalty_point_ledger
    const anyLedger = await pgClient.query<{ id: string }>(
      'SELECT id FROM loyalty_point_ledger LIMIT 1',
    );
    expect(anyLedger.rows).toHaveLength(1);
    const ledgerId = anyLedger.rows[0]!.id;
    await expect(
      pgClient.query('UPDATE loyalty_point_ledger SET points_delta = 999999 WHERE id = $1', [
        ledgerId,
      ]),
    ).rejects.toThrow(/append-only/i);
    await expect(
      pgClient.query('DELETE FROM loyalty_point_ledger WHERE id = $1', [ledgerId]),
    ).rejects.toThrow(/append-only/i);

    // 4. RFM list includes customer phone for notify-review ZNS winback/broadcast targeting
    await pgClient.query('UPDATE users SET phone = $2 WHERE id = $1', [
      userIds.atRisk,
      '0909777888',
    ]);
    const atRisk = await rfmService.listRfmSegments({ segment: RfmSegment.AT_RISK });
    expect(atRisk.items[0]?.phone).toBe('0909777888');
  });

  it('Stage 8 Marketing 2.0: enforces SUPER_ADMIN-only step-up permissions, records all 4 MarketingAuditAction events, and grants KOL DIAMOND VIP perk + priority AI Try-On quota', async () => {
    // 1) Verify RBAC matrix in auth_db:
    //    - marketing.campaign.manage -> CATALOG_AI_OPERATOR & SUPER_ADMIN only (NOT ORDER_STAFF / WAREHOUSE_MANAGER)
    //    - media.asset.force_delete & marketing.hitl.approve -> SUPER_ADMIN ONLY
    const stepUpRes = await pgClient.query<{ perm_code: string; role_code: string }>(
      `SELECT p.code AS perm_code, r.code AS role_code
       FROM role_permissions rp
       INNER JOIN roles r ON r.id = rp.role_id
       INNER JOIN permissions p ON p.id = rp.permission_id
       WHERE p.code = ANY($1::text[])
       ORDER BY p.code ASC, r.code ASC`,
      [
        [
          Permission.MARKETING_CAMPAIGN_MANAGE,
          Permission.MEDIA_ASSET_FORCE_DELETE,
          Permission.MARKETING_HITL_APPROVE,
        ],
      ],
    );
    const rolesForPerm = (perm: string) =>
      stepUpRes.rows.filter((r) => r.perm_code === perm).map((r) => r.role_code);
    expect(rolesForPerm(Permission.MARKETING_CAMPAIGN_MANAGE)).toEqual([
      Role.CATALOG_AI_OPERATOR,
      Role.SUPER_ADMIN,
    ]);
    expect(rolesForPerm(Permission.MEDIA_ASSET_FORCE_DELETE)).toEqual([Role.SUPER_ADMIN]);
    expect(rolesForPerm(Permission.MARKETING_HITL_APPROVE)).toEqual([Role.SUPER_ADMIN]);

    // 2) Verify audit_logs records & queries all 4 MarketingAuditAction events cleanly
    const auditService = new AuditService(wrapDb(pgClient));
    const requiredActions = [
      MarketingAuditAction.FORCE_DELETE_ACTIVE_ASSET,
      MarketingAuditAction.PROMOTION_HITL_APPROVED,
      MarketingAuditAction.CAMPAIGN_KILL_SWITCH,
      MarketingAuditAction.KOL_SETTLEMENT_PAID,
    ];
    for (const action of requiredActions) {
      const entry = await auditService.record({
        actorEmail: 'lebao01121@gmail.com',
        actorType: AuditActorType.USER,
        action,
        resourceType: 'marketing',
        resourceId: randomUUID(),
        afterJsonb: { action },
      });
      expect(entry.action).toBe(action);
      const found = await auditService.listPaginated({ action, limit: 10 });
      expect(found.items.some((i) => i.id === entry.id)).toBe(true);
    }

    // 3) Grant KOL DIAMOND VIP perk + priority AI Try-On daily quota (idempotent & non-downgrading)
    const kolUserId = await createCustomerUser({
      key: 'kolVip',
      email: 'kol.vip.s8@atelier.vn',
      fullName: 'KOL Khánh Vy',
    });
    const affiliateId = randomUUID();
    const perk = await loyaltyService.grantKolVipPerk({
      userId: kolUserId,
      affiliateId,
      affiliateCode: 'KOLKV',
      grantDiamondTier: true,
      bonusTryonDailyLimit: 30, // 20 Diamond base + 30 bonus = 50/day
      note: 'Nâng hạng DIAMOND đối tác chiến lược Q3',
      actorEmail: 'lebao01121@gmail.com',
    });
    expect(GrantKolVipPerkResultSchema.safeParse(perk).success).toBe(true);
    expect(perk.previousLoyaltyTier).toBe(LoyaltyTier.BRONZE);
    expect(perk.currentLoyaltyTier).toBe(LoyaltyTier.DIAMOND);
    expect(perk.tryOnDailyLimit).toBe(50);

    // Confirm users, loyalty_wallets, tryon_quotas & audit_logs all updated atomically
    const dbCheck = await pgClient.query<{
      user_tier: string;
      wallet_tier: string;
      daily_limit: number;
    }>(
      `SELECT u.loyalty_tier AS user_tier, w.current_tier AS wallet_tier, q.daily_limit
       FROM users u
       INNER JOIN loyalty_wallets w ON w.user_id = u.id
       INNER JOIN tryon_quotas q ON q.user_id = u.id
       WHERE u.id = $1`,
      [kolUserId],
    );
    expect(dbCheck.rows[0]?.user_tier).toBe(LoyaltyTier.DIAMOND);
    expect(dbCheck.rows[0]?.wallet_tier).toBe(LoyaltyTier.DIAMOND);
    expect(Number(dbCheck.rows[0]?.daily_limit)).toBe(50);

    // Calling again with smaller bonus never downgrades daily_limit
    const perk2 = await loyaltyService.grantKolVipPerk({
      userId: kolUserId,
      affiliateId,
      affiliateCode: 'KOLKV',
      bonusTryonDailyLimit: 5,
    });
    expect(perk2.currentLoyaltyTier).toBe(LoyaltyTier.DIAMOND);
    expect(perk2.tryOnDailyLimit).toBe(50);

    const perkAudits = await auditService.listPaginated({
      action: 'KOL_VIP_DIAMOND_PERK_GRANTED',
      limit: 10,
    });
    expect(perkAudits.items.filter((a) => a.resourceId === kolUserId).length).toBeGreaterThanOrEqual(2);

    // 4) [F-01] Security regression: x-internal-secret does NOT bypass SUPER_ADMIN + 2FA on points-adjust or kol-vip-perk,
    // and Phase 3C enforces write RBAC + audit log on POST admin/crm/rfm-segments/recompute
    const crmCtrl = new CrmGrowthController(
      testConfig,
      {} as never,
      loyaltyService,
      rfmService,
      wishlistService,
      auditService,
    );
    const internalCustCtrl = new InternalCustomerController(testConfig, loyaltyService);
    const makeInternalReq = (headers: Record<string, string>) =>
      ({
        headers: { 'x-internal-secret': testConfig.security.internalServiceSecret, ...headers },
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.1' },
      }) as never;

    // Read-only WAREHOUSE_MANAGER (or missing actor role) cannot invoke recomputeAdminRfmSegments to mutate VIP tiers
    await expect(
      crmCtrl.recomputeAdminRfmSegments(
        {},
        makeInternalReq({ 'x-actor-roles': 'WAREHOUSE_MANAGER', 'x-mfa-verified': 'true' }),
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    await expect(
      crmCtrl.recomputeAdminRfmSegments(
        {},
        makeInternalReq({ 'x-actor-roles': 'SUPER_ADMIN', 'x-mfa-verified': 'false' }),
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.MFA_REQUIRED });

    // V-03: Role header alone without dynamic permission header must be rejected for non-SUPER_ADMIN
    await expect(
      crmCtrl.recomputeAdminRfmSegments(
        { includeAllCustomers: false, metrics: [] },
        makeInternalReq({
          'x-actor-roles': 'CATALOG_AI_OPERATOR',
          'x-mfa-verified': 'true',
          'x-user-id': randomUUID(),
          'x-user-email': 'revoked-op@tryvibe.local',
        }),
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.FORBIDDEN });

    const rfmAdminRes = await crmCtrl.recomputeAdminRfmSegments(
      { includeAllCustomers: false, metrics: [] },
      makeInternalReq({
        'x-actor-roles': 'CATALOG_AI_OPERATOR',
        'x-actor-permissions': 'marketing.campaign.manage',
        'x-mfa-verified': 'true',
        'x-user-id': randomUUID(),
        'x-user-email': 'marketing-op@tryvibe.local',
      }),
    );
    expect(rfmAdminRes.data?.processedCount).toBe(0);
    const rfmAudits = await auditService.listPaginated({
      action: 'ADMIN_CRM_RFM_RECOMPUTED',
      limit: 5,
    });
    expect(
      rfmAudits.items.some((a) => a.actorEmail === 'marketing-op@tryvibe.local'),
    ).toBe(true);

    await expect(
      crmCtrl.adminAdjustCustomerPoints(
        kolUserId,
        { pointsDelta: 500, reason: 'Staff bypass attempt' },
        makeInternalReq({ 'x-actor-roles': 'ORDER_STAFF', 'x-mfa-verified': 'false' }),
      ),
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      crmCtrl.adminAdjustCustomerPoints(
        kolUserId,
        { pointsDelta: 500, reason: 'SuperAdmin missing 2FA' },
        makeInternalReq({ 'x-actor-roles': 'SUPER_ADMIN', 'x-mfa-verified': 'false' }),
      ),
    ).rejects.toMatchObject({ status: 403, code: ErrorCode.MFA_REQUIRED });

    await expect(
      internalCustCtrl.grantKolVipPerk(
        kolUserId,
        { affiliateCode: 'BYPASS' },
        makeInternalReq({ 'x-actor-roles': 'CATALOG_AI_OPERATOR', 'x-mfa-verified': 'false' }),
      ),
    ).rejects.toMatchObject({ status: 403 });

    const okAdj = await crmCtrl.adminAdjustCustomerPoints(
      kolUserId,
      { pointsDelta: 50, reason: 'Verified SUPER_ADMIN + 2FA bonus' },
      makeInternalReq({
        'x-actor-roles': 'SUPER_ADMIN',
        'x-mfa-verified': 'true',
        'x-user-id': randomUUID(),
        'x-user-email': 'admin@tryvibe.local',
      }),
    );
    expect(okAdj.data?.pointsDelta).toBe(50);

    // 5) POS VIP Lookup: exact phone & dynamic 5m YMVIP-* barcode + 15 req/min/staff rate limit
    await pgClient.query('UPDATE users SET phone = $2 WHERE id = $1', [userIds.alice, '0908123456']);
    const posByPhone = await loyaltyService.lookupVipForPos({
      phone: '+84 908 123 456',
      staffId: 'pos-staff-1',
      staffEmail: 'pos1@tryvibe.local',
      now: 1_700_000_000_000,
    });
    expect(posByPhone.userId).toBe(userIds.alice);
    expect(posByPhone.vipDiscountPct).toBe(15);
    expect(posByPhone.currentTier).toBe(LoyaltyTier.DIAMOND);
    expect(posByPhone.maskedPhone).toBe('090****456');

    const freshBarcode = signVipBarcode(
      userIds.alice!,
      testConfig.security.internalServiceSecret,
      1_700_000_000_000,
    );
    const posByBarcode = await loyaltyService.lookupVipForPos({
      vipBarcode: freshBarcode,
      staffId: 'pos-staff-1',
      now: 1_700_000_250_000, // +4m10s -> still valid
    });
    expect(posByBarcode.userId).toBe(userIds.alice);

    // Expired barcode (+15 minutes -> outside current + prev 5m bucket) rejected 404
    await expect(
      loyaltyService.lookupVipForPos({
        vipBarcode: freshBarcode,
        staffId: 'pos-staff-1',
        now: 1_700_000_950_000,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // 15 req/min/staff rate limit enforced
    for (let i = 0; i < 15; i += 1) {
      await loyaltyService.lookupVipForPos({
        phone: '0908123456',
        staffId: 'pos-rate-staff',
        now: 1_700_001_000_000 + i * 100,
      });
    }
    await expect(
      loyaltyService.lookupVipForPos({
        phone: '0908123456',
        staffId: 'pos-rate-staff',
        now: 1_700_001_010_000,
      }),
    ).rejects.toMatchObject({ status: 429, code: ErrorCode.RATE_LIMITED });
  });

  it('Phase D GAP-14: Loyalty tier upgrades (EARN_ORDER, grantKolVipPerk, RFM recompute) flush cached user profile Redis keys post-commit and immediately update checkout-profile & /v1/auth/me without bumping permission_version', async () => {
    const dbService = wrapDb(pgClient);
    const auditService = new AuditService(dbService);
    const customerService = new CustomerService(dbService, auditService);
    const flushedUsers: string[] = [];
    const redisStub = {
      flushUserProfileCache: vi.fn(async (uid: string) => {
        flushedUsers.push(uid);
      }),
    } as unknown as AuthRedisService;

    expect(USER_PROFILE_CACHE_PREFIXES).toContain('user:profile:');
    expect(USER_PROFILE_CACHE_PREFIXES).toContain('bff:checkout-profile:');
    expect(USER_PROFILE_CACHE_PREFIXES).toContain('auth:me:');

    const wiredLoyalty = new LoyaltyService(dbService, auditService, testConfig, redisStub);
    const wiredRfm = new RfmSegmentationService(testConfig, dbService, redisStub);

    const gap14UserId = await createCustomerUser({
      key: 'gap14Vip',
      email: 'gap14.vip@atelier.vn',
      fullName: 'Khách VIP GAP-14',
    });

    // 1) EARN_ORDER crossing PLATINUM threshold (15M VND) flushes Redis profile cache & updates checkout-profile immediately
    const earnRes = await wiredLoyalty.earnOrBurn({
      userId: gap14UserId,
      txType: LoyaltyTxType.EARN_ORDER,
      orderId: randomUUID(),
      orderCode: 'ORD-GAP14-01',
      netPaidVnd: 16_000_000,
    });
    expect(earnRes.currentTier).toBe(LoyaltyTier.PLATINUM);
    expect(flushedUsers).toContain(gap14UserId);
    const profileAfterEarn = await customerService.getCheckoutProfile(gap14UserId);
    expect(profileAfterEarn.loyaltyTier).toBe(LoyaltyTier.PLATINUM);

    // 2) grantKolVipPerk upgrading GOLD -> DIAMOND flushes Redis profile cache & preserves permission_version
    flushedUsers.length = 0;
    const perkRes = await wiredLoyalty.grantKolVipPerk({
      userId: gap14UserId,
      affiliateCode: 'KOLGAP14',
      grantDiamondTier: true,
    });
    expect(perkRes.currentLoyaltyTier).toBe(LoyaltyTier.DIAMOND);
    expect(flushedUsers).toContain(gap14UserId);
    const profileAfterPerk = await customerService.getCheckoutProfile(gap14UserId);
    expect(profileAfterPerk.loyaltyTier).toBe(LoyaltyTier.DIAMOND);

    const userRowAfterPerk = await pgClient.query<{ loyalty_tier: string; permission_version: number }>(
      'SELECT loyalty_tier, permission_version FROM users WHERE id = $1',
      [gap14UserId],
    );
    expect(userRowAfterPerk.rows[0]?.loyalty_tier).toBe(LoyaltyTier.DIAMOND);
    expect(Number(userRowAfterPerk.rows[0]?.permission_version)).toBe(1);

    // 3) RFM recompute upgrading a separate customer's rolling 12m tier flushes Redis profile cache post-commit
    const rfmUserId = await createCustomerUser({
      key: 'gap14Rfm',
      email: 'gap14.rfm@atelier.vn',
      fullName: 'Khách RFM GAP-14',
    });
    flushedUsers.length = 0;
    await wiredRfm.recomputeRfmSegments({
      includeAllCustomers: false,
      metrics: [
        {
          userId: rfmUserId,
          orderCount: 4,
          totalSpendVnd: 6_500_000,
          rolling12mSpendVnd: 6_500_000,
          recencyDays: 5,
        },
      ],
    });
    expect(flushedUsers).toContain(rfmUserId);
    const profileAfterRfm = await customerService.getCheckoutProfile(rfmUserId);
    expect(profileAfterRfm.loyaltyTier).toBe(LoyaltyTier.GOLD);
  });
});
