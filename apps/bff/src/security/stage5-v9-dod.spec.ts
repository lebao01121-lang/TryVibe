import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { HttpException, type ExecutionContext } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_LOGIN_ROLES,
  Portal,
  ROLE_DISPLAY_LABELS_VI,
  Role,
  STAGE5_RESTRICTED_FIELD_KEYS,
  canAccessPortal,
  isLoginAllowedForRoles,
  type JwtAccessPayload,
} from '@atelier/contracts';
import { redactRestrictedFields } from '@atelier/ai-harness';
import type { BffRedisService } from '../common/redis.service';
import { redactBffLayer5Fields, stripStorefrontSensitiveFields } from '../common/sanitize';
import { DEFAULT_CORS_ORIGINS, type BffConfig } from '../config/env';
import type { AuthenticatedRequest } from './auth-types';
import { JwtAuthGuard } from './guards';
import { JwtVerifierService } from './jwt-verifier.service';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const REQUIRED_19_COST_FIELDS_BOTH_CASES = [
  ['weighted_avg_cost_vnd', 'weightedAvgCostVnd'],
  ['total_inventory_value_vnd', 'totalInventoryValueVnd'],
  ['last_grn_unit_cost_vnd', 'lastGrnUnitCostVnd'],
  ['landed_unit_cost_vnd', 'landedUnitCostVnd'],
  ['freight_cost_vnd', 'freightCostVnd'],
  ['import_duty_vnd', 'importDutyVnd'],
  ['packaging_cost_vnd', 'packagingCostVnd'],
  ['other_landed_cost_vnd', 'otherLandedCostVnd'],
  ['unit_cost_vnd', 'unitCostVnd'],
  ['total_value_vnd', 'totalValueVnd'],
  ['wac_after_vnd', 'wacAfterVnd'],
  ['unit_cost_snapshot_vnd', 'unitCostSnapshotVnd'],
  ['cogs_total_vnd', 'cogsTotalVnd'],
  ['gross_profit_vnd', 'grossProfitVnd'],
  ['gross_margin_pct', 'grossMarginPct'],
  ['contribution_margin_vnd', 'contributionMarginVnd'],
  ['contribution_margin_pct', 'contributionMarginPct'],
  ['gateway_fee_vnd', 'gatewayFeeVnd'],
  ['net_settled_vnd', 'netSettledVnd'],
] as const;

describe('Stage 5 (v9.0) DoD #1 & #6 — 2-Portal Architecture (:3000 & :3001), SUPPLIER Lock & Layer-5 Redaction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('DoD #1: confirms apps/partner-portal, apps/bff/src/partner, CustomersReviewsTab.tsx are completely removed and :3002 is absent from CORS defaults', () => {
    expect(fs.existsSync(path.join(REPO_ROOT, 'apps', 'partner-portal'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'apps', 'bff', 'src', 'partner'))).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          REPO_ROOT,
          'apps',
          'admin-portal',
          'src',
          'components',
          'tabs',
          'CustomersReviewsTab.tsx',
        ),
      ),
    ).toBe(false);

    for (const origin of DEFAULT_CORS_ORIGINS) {
      expect(origin).not.toContain('3002');
      expect(origin).not.toContain('partner.localhost');
    }

    expect(ACTIVE_LOGIN_ROLES).toEqual([
      Role.SUPER_ADMIN,
      Role.CATALOG_AI_OPERATOR,
      Role.WAREHOUSE_MANAGER,
      Role.ORDER_STAFF,
      Role.CUSTOMER,
    ]);
    expect(isLoginAllowedForRoles(Role.SUPPLIER)).toBe(false);
    expect(canAccessPortal(Role.SUPPLIER, Portal.STOREFRONT)).toBe(false);
    expect(canAccessPortal(Role.SUPPLIER, Portal.ADMIN_PORTAL)).toBe(false);
    expect(canAccessPortal(Role.SUPPLIER, Portal.PARTNER_PORTAL)).toBe(false);
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER]).toBe('Đối tác Cung ứng');
  });

  it('DoD #1: JwtAuthGuard hard-rejects any RS256 JWT carrying Role.SUPPLIER with HTTP 403', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicJwk = {
      ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
      kid: 'kid-v9',
      use: 'sig',
      alg: 'RS256',
    };

    const now = Math.floor(Date.now() / 1000);
    const supplierPayload: JwtAccessPayload = {
      sub: '99999999-9999-4999-8999-999999999999',
      email: 'lebao2004.1@gmail.com',
      roles: [Role.SUPPLIER],
      permissions: [],
      supplierId: '11111111-1111-4111-8111-111111111101',
      loyaltyTier: 'BRONZE',
      mfaVerified: true,
      permissionVersion: 1,
      jti: 'jti-supplier-blocked',
      iat: now - 5,
      exp: now + 900,
    };

    const header = Buffer.from(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'kid-v9' }),
    ).toString('base64url');
    const body = Buffer.from(JSON.stringify(supplierPayload)).toString('base64url');
    const sig = crypto
      .sign('RSA-SHA256', Buffer.from(`${header}.${body}`, 'utf8'), privateKey)
      .toString('base64url');
    const jwt = `${header}.${body}.${sig}`;

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const mockRedis = { getSafe: vi.fn(async () => null) } as unknown as BffRedisService;
    const mockConfig = {
      serviceName: '@atelier/bff',
      upstreams: { authCustomerUrl: 'http://127.0.0.1:4001' },
    } as unknown as BffConfig;

    const verifier = new JwtVerifierService(mockConfig, mockRedis);
    const guard = new JwtAuthGuard(verifier);
    const ctx = {
      switchToHttp: () => ({
        getRequest: () =>
          ({ headers: { authorization: `Bearer ${jwt}` } }) as Partial<AuthenticatedRequest>,
      }),
    } as unknown as ExecutionContext;

    let caught: HttpException | null = null;
    try {
      await guard.canActivate(ctx);
    } catch (err) {
      caught = err as HttpException;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect(caught?.getStatus()).toBe(403);
  });

  it('DoD #6: strips 100% of all 19 Stage 5 cost/WAC/COGS/margin/fee keys (snake_case & camelCase) recursively for ORDER_STAFF, CATALOG_AI_OPERATOR, CUSTOMER and Storefront APIs', () => {
    const sampleNested: Record<string, unknown> = {
      skuCode: 'TV-V9-S',
      availableQty: 12,
      nested: {
        items: [{} as Record<string, unknown>],
      },
    };

    for (const [snake, camel] of REQUIRED_19_COST_FIELDS_BOTH_CASES) {
      expect(STAGE5_RESTRICTED_FIELD_KEYS).toContain(snake);
      expect(STAGE5_RESTRICTED_FIELD_KEYS).toContain(camel);
      sampleNested[snake] = 123_456;
      sampleNested[camel] = 654_321;
      ((sampleNested.nested as { items: Array<Record<string, unknown>> }).items[0] as Record<
        string,
        unknown
      >)[snake] = 111;
      ((sampleNested.nested as { items: Array<Record<string, unknown>> }).items[0] as Record<
        string,
        unknown
      >)[camel] = 222;
    }

    const restrictedRoles = [Role.ORDER_STAFF, Role.CATALOG_AI_OPERATOR, Role.CUSTOMER] as const;
    for (const role of restrictedRoles) {
      const bffOut = JSON.stringify(redactBffLayer5Fields(sampleNested, [role]));
      const harnessOut = JSON.stringify(redactRestrictedFields(sampleNested, [role]));
      for (const [snake, camel] of REQUIRED_19_COST_FIELDS_BOTH_CASES) {
        expect(bffOut).not.toContain(`"${snake}"`);
        expect(bffOut).not.toContain(`"${camel}"`);
        expect(harnessOut).not.toContain(`"${snake}"`);
        expect(harnessOut).not.toContain(`"${camel}"`);
      }
      expect(bffOut).toContain('"skuCode":"TV-V9-S"');
      expect(bffOut).toContain('"availableQty":12');
    }

    const storefrontOut = JSON.stringify(stripStorefrontSensitiveFields(sampleNested));
    for (const [snake, camel] of REQUIRED_19_COST_FIELDS_BOTH_CASES) {
      expect(storefrontOut).not.toContain(`"${snake}"`);
      expect(storefrontOut).not.toContain(`"${camel}"`);
    }

    // SUPER_ADMIN & WAREHOUSE_MANAGER retain full visibility
    for (const allowedRole of [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER] as const) {
      const visible = redactBffLayer5Fields(sampleNested, [allowedRole]);
      expect(visible.weighted_avg_cost_vnd).toBe(123_456);
      expect(visible.contributionMarginPct).toBe(654_321);
    }
  });
});
