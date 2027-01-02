import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgencyConnectionHealthMode,
  ExternalMarketplacePlatform,
} from '@atelier/contracts';
import {
  createIsolatedPgClient,
  type AtelierDbClient,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import { loadAuthCustomerConfig } from '../config/env';
import type { DatabaseService } from '../infra/database.service';
import { MailService } from '../infra/mail.service';
import {
  AgencySettingsVaultService,
  scrubOmnichannelDisplaySecrets,
} from '../services/agency-settings-vault.service';
import { AuditService } from '../services/audit.service';
import type { OAuthService } from '../services/oauth.service';

describe('AgencySettingsVaultService — 4-Platform Omnichannel AES-256-GCM Deep-Merge & Secret Masking', () => {
  let pgClient: AtelierDbClient;
  let vault: AgencySettingsVaultService;
  let tmpDir: string;

  beforeAll(async () => {
    const baseTmp =
      process.env.TEMP || path.resolve(process.cwd(), '.project-data/tmp');
    tmpDir = path.join(baseTmp, `omni-vault-spec-${process.pid}-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    const schemaPath = path.resolve(__dirname, '../db/schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    pgClient = await createIsolatedPgClient({
      databaseUrl: 'postgresql://svc_auth:test@127.0.0.1:59999/auth_omni_vault_test',
      dbName: 'auth_omni_vault_test',
      forcePglite: true,
      dataDirRoot: path.join(tmpDir, 'pglite'),
    });
    await pgClient.exec(schemaSql);

    const dbStub = {
      isReady: () => true,
      query: pgClient.query.bind(pgClient),
      transaction: async <T>(fn: (tx: AtelierDbExecutor) => Promise<T>): Promise<T> =>
        pgClient.transaction(fn),
    } as unknown as DatabaseService;

    const config = loadAuthCustomerConfig({
      NODE_ENV: 'test',
      APP_ENV: 'test',
    });
    const audit = new AuditService(dbStub);
    const mail = new MailService(config);
    const oauthStub = {
      applyRuntimeOAuthConfig: () => undefined,
    } as unknown as OAuthService;
    vault = new AgencySettingsVaultService(
      config,
      dbStub,
      audit,
      mail,
      oauthStub,
    );
  });

  afterAll(async () => {
    await pgClient?.close();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('encrypts 4-platform credentials in AES-256-GCM, deep-merges partial/masked updates without losing secrets, and leaks 0% plaintext in display or audit_logs', async () => {
    const rawMetaToken = 'EAAB_LIVE_META_PAGE_TOKEN_9876';
    const rawMetaSecret = 'META_APP_SECRET_5432';
    const rawZaloAccess = 'ZALO_ACCESS_TOKEN_1122';
    const rawZaloRefresh = 'ZALO_REFRESH_TOKEN_3344';
    const rawShopeeKey = 'SHOPEE_PARTNER_KEY_7788';
    const rawShopeeAccess = 'SHOPEE_ACCESS_TOKEN_6655';
    const rawTiktokSecret = 'TIKTOK_APP_SECRET_4411';
    const rawTiktokAccess = 'TIKTOK_ACCESS_TOKEN_2299';

    const firstSave = await vault.updateGroup({
      group: 'omnichannel',
      input: {
        skipLiveVerify: false,
        clearSecretFields: [],
        payload: {
          publicWebhookBaseUrl: 'https://tunnel-3001.asse.devtunnels.ms',
          facebookMessenger: {
            enabled: true,
            appId: '1099887766',
            appSecret: rawMetaSecret,
            pageId: '5544332211',
            pageAccessToken: rawMetaToken,
            verifyToken: 'VERIFY_FB_2026',
            connectedAccountName: 'TryVibe Flagship Fanpage',
            tokenExpiresAt: '2027-02-28T00:00:00.000Z',
          },
          zaloOa: {
            enabled: true,
            oaId: '401234567890',
            appId: '99887766',
            appSecret: 'ZALO_APP_SECRET_0011',
            oaSecret: 'ZALO_OA_SECRET_0022',
            accessToken: rawZaloAccess,
            refreshToken: rawZaloRefresh,
            connectedAccountName: 'TryVibe Zalo OA',
          },
          shopeeShop: {
            enabled: true,
            partnerId: '2009911',
            partnerKey: rawShopeeKey,
            shopId: '88001122',
            accessToken: rawShopeeAccess,
            refreshToken: 'SHOPEE_REFRESH_9900',
            connectedAccountName: 'TryVibe Shopee Mall',
          },
          tiktokShop: {
            enabled: true,
            appKey: '6abcde12345',
            appSecret: rawTiktokSecret,
            shopCipher: 'TTP_CIPHER_8877',
            accessToken: rawTiktokAccess,
            refreshToken: 'TIKTOK_REFRESH_5566',
            connectedAccountName: 'TryVibe TikTok Boutique',
          },
        },
      },
      actorEmail: 'owner@tryvibe.vn',
      correlationId: 'corr-omni-vault-1',
    });

    expect(firstSave.persistedInVault).toBe(true);
    expect(firstSave.healthMode).toBe(AgencyConnectionHealthMode.NEEDS_VERIFICATION);

    const fbSummary =
      firstSave.display.platformVaultSummaries?.[
        ExternalMarketplacePlatform.FACEBOOK_MESSENGER
      ];
    expect(fbSummary).toBeDefined();
    expect(fbSummary?.connected).toBe(true);
    expect(fbSummary?.appId).toBe('1099887766');
    expect(fbSummary?.accountId).toBe('5544332211');
    expect(fbSummary?.connectedAccountName).toBe('TryVibe Flagship Fanpage');
    expect(fbSummary?.tokenExpiresAt).toBe('2027-02-28T00:00:00.000Z');
    expect(fbSummary?.configuredSecrets.hasAccessToken).toBe(true);
    expect(fbSummary?.maskedHints.pageAccessToken).toBe('••••9876');

    const serializedDisplay = JSON.stringify(firstSave);
    for (const secret of [
      rawMetaToken,
      rawMetaSecret,
      rawZaloAccess,
      rawZaloRefresh,
      rawShopeeKey,
      rawShopeeAccess,
      rawTiktokSecret,
      rawTiktokAccess,
    ]) {
      expect(serializedDisplay).not.toContain(secret);
    }

    // Verify raw PostgreSQL row & agency_runtime_configs view encrypt secrets
    const viewRes = await pgClient.query<{ encrypted_payload: string; public_summary_jsonb: unknown }>(
      `SELECT encrypted_payload, public_summary_jsonb FROM agency_runtime_configs WHERE setting_group = 'omnichannel'`,
    );
    expect(viewRes.rows).toHaveLength(1);
    expect(viewRes.rows[0]!.encrypted_payload).not.toContain(rawMetaToken);
    expect(JSON.stringify(viewRes.rows[0]!.public_summary_jsonb)).not.toContain(rawMetaToken);

    // Partial update submitting blank '' and masked '••••9876' MUST preserve all existing encrypted secrets
    const secondSave = await vault.updateGroup({
      group: 'omnichannel',
      input: {
        skipLiveVerify: false,
        clearSecretFields: [],
        payload: {
          facebookMessenger: {
            connectedAccountName: 'TryVibe Flagship Updated',
            pageAccessToken: '••••9876',
            appSecret: '',
          },
          shopeeShop: {
            partnerKey: '',
            accessToken: '••••6655',
          },
        },
      },
      actorEmail: 'owner@tryvibe.vn',
      correlationId: 'corr-omni-vault-2',
    });

    expect(secondSave.display.facebookMessengerSummary?.connectedAccountName).toBe(
      'TryVibe Flagship Updated',
    );
    expect(secondSave.display.facebookMessengerSummary?.maskedHints.pageAccessToken).toBe(
      '••••9876',
    );

    const decrypted = await vault.getDecryptedGroupRuntime('omnichannel');
    expect(decrypted.facebookMessenger?.pageAccessToken).toBe(rawMetaToken);
    expect(decrypted.facebookMessenger?.appSecret).toBe(rawMetaSecret);
    expect(decrypted.facebookMessenger?.pageId).toBe('5544332211');
    expect(decrypted.zaloOa?.accessToken).toBe(rawZaloAccess);
    expect(decrypted.zaloOa?.refreshToken).toBe(rawZaloRefresh);
    expect(decrypted.shopeeShop?.partnerKey).toBe(rawShopeeKey);
    expect(decrypted.shopeeShop?.accessToken).toBe(rawShopeeAccess);
    expect(decrypted.tiktokShop?.appSecret).toBe(rawTiktokSecret);
    expect(decrypted.tiktokShop?.accessToken).toBe(rawTiktokAccess);

    // Explicit clearSecretFields clears only the targeted platform secret
    await vault.updateGroup({
      group: 'omnichannel',
      input: {
        skipLiveVerify: false,
        clearSecretFields: ['tiktokShop.accessToken'],
        payload: {},
      },
      actorEmail: 'owner@tryvibe.vn',
    });
    const afterClear = await vault.getDecryptedGroupRuntime('omnichannel');
    expect(afterClear.tiktokShop?.accessToken).toBe('');
    expect(afterClear.tiktokShop?.appSecret).toBe(rawTiktokSecret);
    expect(scrubOmnichannelDisplaySecrets(afterClear).display.tiktokShopSummary?.configuredSecrets.accessToken).toBe(false);

    // Verify audit_logs contain 0% plaintext secrets
    const audits = await pgClient.query<{ before_jsonb: unknown; after_jsonb: unknown }>(
      `SELECT before_jsonb, after_jsonb FROM audit_logs WHERE resource_id = 'omnichannel'`,
    );
    expect(audits.rows.length).toBeGreaterThanOrEqual(3);
    const auditDump = JSON.stringify(audits.rows);
    expect(auditDump).not.toContain(rawMetaToken);
    expect(auditDump).not.toContain(rawShopeeKey);
  });
});
