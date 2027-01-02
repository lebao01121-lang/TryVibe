import * as crypto from 'node:crypto';
import {
  HttpStatus,
  Inject,
  Injectable,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  AGENCY_GROUP_SECRET_FIELDS,
  AGENCY_NAPAS_BANKS,
  AgencyConnectionHealthMode,
  AgencySettingGroupSchema,
  AuditActorType,
  BRAND_IDENTITY,
  EmailOAuthDisplayConfigSchema,
  EmailOAuthRuntimeConfigSchema,
  ErrorCode,
  ExternalMarketplacePlatform,
  LegalEinvoiceDisplayConfigSchema,
  LegalEinvoiceRuntimeConfigSchema,
  OMNICHANNEL_CONNECTOR_SECRET_FIELDS_BY_PLATFORM,
  OmnichannelDisplayConfigSchema,
  OmnichannelPlatformVaultDisplaySummarySchema,
  OmnichannelRuntimeConfigSchema,
  PaymentBankingDisplayConfigSchema,
  PaymentBankingRuntimeConfigSchema,
  ShippingWarehouseDisplayConfigSchema,
  ShippingWarehouseRuntimeConfigSchema,
  UpdateEmailOAuthConfigSchema,
  UpdateLegalEinvoiceConfigSchema,
  UpdateOmnichannelConfigSchema,
  UpdatePaymentBankingConfigSchema,
  UpdateShippingWarehouseConfigSchema,
  findNapasBankByCodeOrBin,
  isStepUpRequiredForSettingGroup,
  maskSecretLast4,
  type AgencyConnectionHealthMode as AgencyConnectionHealthModeValue,
  type AgencyGroupMaskedState,
  type AgencySettingGroup,
  type AgencySettingsOverviewResponse,
  type DecryptedAgencyRuntimeSnapshot,
  type EmailOAuthDisplayConfig,
  type EmailOAuthRuntimeConfig,
  type ExternalMarketplacePlatform as ExternalMarketplacePlatformValue,
  type LegalEinvoiceDisplayConfig,
  type LegalEinvoiceRuntimeConfig,
  type OmnichannelDisplayConfig,
  type OmnichannelPlatformVaultDisplaySummary,
  type OmnichannelRuntimeConfig,
  type PaymentBankingDisplayConfig,
  type PaymentBankingRuntimeConfig,
  type PublicAgencyProfileResponse,
  type ShippingWarehouseDisplayConfig,
  type ShippingWarehouseRuntimeConfig,
  type TestAgencyIntegrationResponse,
  type UpdateAgencySettingsGroupRequest,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { ApiDomainException, parseWithZod } from '../common/api-exception';
import {
  AUTH_CONFIG_TOKEN,
  DEFAULT_SMTP_FROM,
  type AuthCustomerConfig,
} from '../config/env';
import { DatabaseService } from '../infra/database.service';
import {
  MailService,
  assertPublicLiveSmtpTarget,
} from '../infra/mail.service';
import { AuditService } from './audit.service';
import { AuthService } from './auth.service';
import { OAuthService } from './oauth.service';

const VAULT_HKDF_INFO = Buffer.from('tryvibe:agency-vault:v1', 'utf8');
const VAULT_KEY_VERSION = 1;
const DEV_PLACEHOLDER_SEPAY_WEBHOOK_KEY = 'Atelier_SePay_ApiKey_2026!';
const DEV_OMNICHANNEL_PLACEHOLDERS = new Set<string>([
  'dev-meta-app-secret-change-me-in-prod-2026',
  'dev-meta-verify-token-2026',
  'dev-zalo-oa-secret-change-me-in-prod-2026',
  'dev-zalo-app-id-2026',
  'dev-shopee-partner-key-change-me-in-prod-2026',
  'dev-tiktok-app-secret-change-me-in-prod-2026',
  'dev-tiktok-app-key-2026',
]);

const OMNICHANNEL_PLATFORM_SPECS = [
  {
    propKey: 'facebookMessenger',
    summaryKey: 'facebookMessengerSummary',
    platform: ExternalMarketplacePlatform.FACEBOOK_MESSENGER,
    appIdKeys: ['appId'],
    accountIdKeys: ['pageId'],
    accessKeys: ['pageAccessToken', 'accessToken'],
  },
  {
    propKey: 'zaloOa',
    summaryKey: 'zaloOaSummary',
    platform: ExternalMarketplacePlatform.ZALO_OA,
    appIdKeys: ['appId'],
    accountIdKeys: ['oaId'],
    accessKeys: ['accessToken'],
  },
  {
    propKey: 'shopeeShop',
    summaryKey: 'shopeeShopSummary',
    platform: ExternalMarketplacePlatform.SHOPEE_SHOP,
    appIdKeys: ['partnerId', 'appId'],
    accountIdKeys: ['shopId'],
    accessKeys: ['accessToken'],
  },
  {
    propKey: 'tiktokShop',
    summaryKey: 'tiktokShopSummary',
    platform: ExternalMarketplacePlatform.TIKTOK_SHOP,
    appIdKeys: ['appKey', 'appId'],
    accountIdKeys: ['shopId', 'shopCipher'],
    accessKeys: ['accessToken'],
  },
] as const;

function asPlainObj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cleanEnvSecret(raw: string | undefined): string {
  const trimmed = raw?.trim() || '';
  return trimmed && !DEV_OMNICHANNEL_PLACEHOLDERS.has(trimmed) ? trimmed : '';
}

function pickFirstTrimmed(rec: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return '';
}

export function scrubOmnichannelDisplaySecrets(runtime: OmnichannelRuntimeConfig): {
  display: OmnichannelDisplayConfig;
  configuredConnectorSecrets: Record<string, boolean>;
  maskedConnectorHints: Record<string, string | null>;
} {
  const runtimeRec = runtime as unknown as Record<string, unknown>;
  const platformVaultSummaries = {} as Record<
    ExternalMarketplacePlatformValue,
    OmnichannelPlatformVaultDisplaySummary
  >;
  const configuredConnectorSecrets: Record<string, boolean> = {};
  const maskedConnectorHints: Record<string, string | null> = {};

  for (const spec of OMNICHANNEL_PLATFORM_SPECS) {
    const sub = asPlainObj(runtimeRec[spec.propKey]) ?? {};
    const secretFields = OMNICHANNEL_CONNECTOR_SECRET_FIELDS_BY_PLATFORM[spec.platform];
    const subConfigured: Record<string, boolean> = {};
    const subMasked: Record<string, string | null> = {};

    for (const secretField of secretFields) {
      const rawVal = typeof sub[secretField] === 'string' ? sub[secretField].trim() : '';
      const hasVal = rawVal.length > 0;
      const hint = maskSecretLast4(rawVal);
      subConfigured[secretField] = hasVal;
      subMasked[secretField] = hint;
      configuredConnectorSecrets[`${spec.propKey}.${secretField}`] = hasVal;
      maskedConnectorHints[`${spec.propKey}.${secretField}`] = hint;
    }

    if (typeof sub.shopCipher === 'string' && sub.shopCipher.trim().length > 0) {
      subMasked.shopCipher = maskSecretLast4(sub.shopCipher);
      maskedConnectorHints[`${spec.propKey}.shopCipher`] = subMasked.shopCipher;
    }

    const hasAccessToken = spec.accessKeys.some(
      (k) => typeof sub[k] === 'string' && sub[k].trim().length > 0,
    );
    const hasRefreshToken =
      typeof sub.refreshToken === 'string' && sub.refreshToken.trim().length > 0;
    subConfigured.hasAccessToken = hasAccessToken;
    subConfigured.hasRefreshToken = hasRefreshToken;
    configuredConnectorSecrets[`${spec.propKey}.hasAccessToken`] = hasAccessToken;
    configuredConnectorSecrets[`${spec.propKey}.hasRefreshToken`] = hasRefreshToken;

    const appId = pickFirstTrimmed(sub, spec.appIdKeys) || null;
    const accountId = pickFirstTrimmed(sub, spec.accountIdKeys) || null;
    const hasAppSecret = Boolean(subConfigured.appSecret || subConfigured.partnerKey);
    const connected = Boolean(
      hasAccessToken || (hasRefreshToken && appId && hasAppSecret),
    );
    const enabled = typeof sub.enabled === 'boolean' ? sub.enabled : connected;

    platformVaultSummaries[spec.platform] = OmnichannelPlatformVaultDisplaySummarySchema.parse({
      enabled,
      connected,
      appId,
      accountId,
      connectedAccountName:
        typeof sub.connectedAccountName === 'string' && sub.connectedAccountName.trim()
          ? sub.connectedAccountName.trim()
          : null,
      oauthConnectedAt:
        typeof sub.oauthConnectedAt === 'string' && sub.oauthConnectedAt.trim()
          ? sub.oauthConnectedAt.trim()
          : null,
      tokenExpiresAt:
        typeof sub.tokenExpiresAt === 'string' && sub.tokenExpiresAt.trim()
          ? sub.tokenExpiresAt.trim()
          : null,
      configuredSecrets: subConfigured,
      maskedHints: subMasked,
    });
  }

  const display = OmnichannelDisplayConfigSchema.parse({
    publicWebhookBaseUrl: runtime.publicWebhookBaseUrl,
    zaloZnsEnabled: runtime.zaloZnsEnabled,
    zaloZnsAppId: runtime.zaloZnsAppId,
    zaloZnsTemplateOrderConfirmed: runtime.zaloZnsTemplateOrderConfirmed,
    zaloZnsTemplateOrderShipped: runtime.zaloZnsTemplateOrderShipped,
    zaloZnsTemplateRmaUpdate: runtime.zaloZnsTemplateRmaUpdate,
    platformVaultSummaries,
    facebookMessengerSummary:
      platformVaultSummaries[ExternalMarketplacePlatform.FACEBOOK_MESSENGER],
    zaloOaSummary: platformVaultSummaries[ExternalMarketplacePlatform.ZALO_OA],
    shopeeShopSummary: platformVaultSummaries[ExternalMarketplacePlatform.SHOPEE_SHOP],
    tiktokShopSummary: platformVaultSummaries[ExternalMarketplacePlatform.TIKTOK_SHOP],
    configuredConnectorSecrets,
    maskedConnectorHints,
  });

  return { display, configuredConnectorSecrets, maskedConnectorHints };
}

export interface AgencySystemSettingRow {
  setting_group: string;
  encrypted_payload: string;
  payload_iv: string;
  payload_auth_tag: string;
  key_salt: string;
  key_version: number;
  public_summary_jsonb: Record<string, unknown> | string | null;
  last_verified_at: Date | string | null;
  last_verify_ok: boolean | null;
  updated_by_user_id: string | null;
  updated_by_email: string | null;
  version_seq: string | number;
  updated_at: Date | string;
}

type GroupRuntimeMap = {
  legal_einvoice: LegalEinvoiceRuntimeConfig;
  payment_banking: PaymentBankingRuntimeConfig;
  shipping_warehouse: ShippingWarehouseRuntimeConfig;
  omnichannel: OmnichannelRuntimeConfig;
  email_oauth: EmailOAuthRuntimeConfig;
};

type GroupDisplayMap = {
  legal_einvoice: LegalEinvoiceDisplayConfig;
  payment_banking: PaymentBankingDisplayConfig;
  shipping_warehouse: ShippingWarehouseDisplayConfig;
  omnichannel: OmnichannelDisplayConfig;
  email_oauth: EmailOAuthDisplayConfig;
};

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function parseBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false;
  }
  return fallback;
}

function isLocalSmtpHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    normalized === 'mailpit'
  );
}

function splitSmtpFromHeader(rawFrom: string): { fromName: string; fromEmail: string } {
  const trimmed = rawFrom.trim();
  const angleMatch = trimmed.match(/^(.*?)<([^<>@\s]+@[^<>@\s]+)>\s*$/);
  if (angleMatch) {
    const candidateName = angleMatch[1]!.replace(/^["']+|["']+$/g, '').trim();
    return {
      fromName: candidateName || BRAND_IDENTITY.fullName,
      fromEmail: angleMatch[2]!.trim(),
    };
  }
  if (trimmed.includes('@') && !trimmed.includes(' ')) {
    return {
      fromName: BRAND_IDENTITY.fullName,
      fromEmail: trimmed,
    };
  }
  return {
    fromName: BRAND_IDENTITY.fullName,
    fromEmail: 'lebao01121@gmail.com',
  };
}

@Injectable()
export class AgencySettingsVaultService implements OnModuleInit {
  private readonly logger = createLogger('@atelier/auth-customer:agency-vault');

  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig,
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly mailService: MailService,
    private readonly oauthService: OAuthService,
    @Optional() private readonly authService?: AuthService,
  ) {
    this.authService?.registerAgencyVault(this);
  }

  async onModuleInit(): Promise<void> {
    if (!this.db.isReady()) {
      return;
    }
    try {
      const emailOAuth = await this.getDecryptedGroupRuntime('email_oauth');
      this.applyEmailAndOAuthRuntime(emailOAuth);
    } catch (error) {
      this.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Skipped initial agency vault email_oauth hot-apply during startup',
      );
    }
  }

  private getMasterSecret(): string {
    const envVaultKey = process.env.AGENCY_VAULT_ENCRYPTION_KEY?.trim();
    return envVaultKey || this.config.security.mfaEncryptionKey;
  }

  private deriveGroupAesKey(salt: Buffer): Buffer {
    const master = Buffer.from(this.getMasterSecret(), 'utf8');
    return Buffer.from(crypto.hkdfSync('sha256', master, salt, VAULT_HKDF_INFO, 32));
  }

  private buildAad(group: AgencySettingGroup, versionSeq: number): Buffer {
    return Buffer.from(`${group}:v${versionSeq}`, 'utf8');
  }

  encryptPayload(
    group: AgencySettingGroup,
    versionSeq: number,
    payload: Record<string, unknown>,
  ): {
    encryptedPayload: string;
    payloadIv: string;
    payloadAuthTag: string;
    keySalt: string;
    keyVersion: number;
  } {
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = this.deriveGroupAesKey(salt);
    const aad = this.buildAad(group, versionSeq);

    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);

    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      encryptedPayload: ciphertext.toString('base64'),
      payloadIv: iv.toString('base64'),
      payloadAuthTag: authTag.toString('base64'),
      keySalt: salt.toString('base64'),
      keyVersion: VAULT_KEY_VERSION,
    };
  }

  decryptRowPayload(row: AgencySystemSettingRow): Record<string, unknown> {
    const group = AgencySettingGroupSchema.parse(row.setting_group);
    const versionSeq = Number(row.version_seq);
    const salt = Buffer.from(row.key_salt, 'base64');
    const iv = Buffer.from(row.payload_iv, 'base64');
    const authTag = Buffer.from(row.payload_auth_tag, 'base64');
    const ciphertext = Buffer.from(row.encrypted_payload, 'base64');

    const key = this.deriveGroupAesKey(salt);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(this.buildAad(group, versionSeq));
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed: unknown = JSON.parse(decrypted.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid decrypted JSON payload for setting_group=${group}`);
    }
    return parsed as Record<string, unknown>;
  }

  private buildEnvFallbackRuntime<G extends AgencySettingGroup>(
    group: G,
    env: NodeJS.ProcessEnv = process.env,
  ): GroupRuntimeMap[G] {
    switch (group) {
      case 'legal_einvoice': {
        const rawProvider = (env.EINVOICE_PROVIDER?.trim() || 'SANDBOX_LOCAL').toUpperCase();
        const einvoiceProvider =
          rawProvider === 'MISA_MEINVOICE' ||
          rawProvider === 'VNPT_INVOICE' ||
          rawProvider === 'VIETTEL_SINVOICE'
            ? rawProvider
            : 'SANDBOX_LOCAL';
        const rawVat = Number.parseInt(env.EINVOICE_DEFAULT_VAT_RATE_PCT?.trim() || '8', 10);
        const defaultVatRatePct = Number.isInteger(rawVat) && rawVat >= 0 && rawVat <= 100 ? rawVat : 8;

        return LegalEinvoiceRuntimeConfigSchema.parse({
          agencyDisplayName: env.AGENCY_DISPLAY_NAME?.trim() || BRAND_IDENTITY.fullName,
          sellerLegalName:
            env.EINVOICE_SELLER_LEGAL_NAME?.trim() ||
            'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
          sellerTaxCode: env.EINVOICE_SELLER_TAX_CODE?.trim() || '0109998888',
          sellerAddress:
            env.EINVOICE_SELLER_ADDRESS?.trim() ||
            'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội, Việt Nam',
          hotlinePhone:
            env.AGENCY_HOTLINE_PHONE?.trim() ||
            env.SHIPPING_ORIGIN_PHONE?.trim() ||
            '02438882026',
          billingEmail:
            env.AGENCY_BILLING_EMAIL?.trim() ||
            splitSmtpFromHeader(this.config.smtp.from || DEFAULT_SMTP_FROM).fromEmail,
          defaultVatRatePct,
          defaultSymbol: env.EINVOICE_DEFAULT_SYMBOL?.trim() || '1C26TTR',
          einvoiceProvider,
          misaApiUrl: (env.MISA_EINVOICE_API_URL?.trim() || 'https://testapi.meinvoice.vn').replace(
            /\/+$/,
            '',
          ),
          misaAppId: env.MISA_EINVOICE_APP_ID?.trim() || '',
          misaUsername: env.MISA_EINVOICE_USERNAME?.trim() || '',
          misaPassword: env.MISA_EINVOICE_PASSWORD?.trim() || '',
          vnptApiUrl: (env.VNPT_EINVOICE_API_URL?.trim() || '').replace(/\/+$/, ''),
          vnptAccount: env.VNPT_EINVOICE_ACCOUNT?.trim() || '',
          vnptAcPass: env.VNPT_EINVOICE_ACPASS?.trim() || '',
          vnptUsername: env.VNPT_EINVOICE_USERNAME?.trim() || '',
          vnptPassword: env.VNPT_EINVOICE_PASSWORD?.trim() || '',
          viettelApiUrl: (
            env.VIETTEL_EINVOICE_API_URL?.trim() ||
            'https://api-vinvoice.viettel.vn/services/einvoiceapplication/api'
          ).replace(/\/+$/, ''),
          viettelUsername: env.VIETTEL_EINVOICE_USERNAME?.trim() || '',
          viettelPassword: env.VIETTEL_EINVOICE_PASSWORD?.trim() || '',
        }) as GroupRuntimeMap[G];
      }

      case 'payment_banking': {
        const rawVietqrProvider = env.VIETQR_PROVIDER?.trim().toLowerCase();
        const vietqrProvider =
          rawVietqrProvider === 'payos' || rawVietqrProvider === 'auto'
            ? rawVietqrProvider
            : 'sepay';
        const matchedBank =
          findNapasBankByCodeOrBin(env.SEPAY_BANK_CODE) ??
          findNapasBankByCodeOrBin(env.SEPAY_BANK_BIN ?? env.VIETQR_BANK_BIN) ??
          AGENCY_NAPAS_BANKS[0]!;

        const rawSepayWebhookKey = env.SEPAY_WEBHOOK_API_KEY?.trim() || '';
        const sepayWebhookApiKey =
          rawSepayWebhookKey && rawSepayWebhookKey !== DEV_PLACEHOLDER_SEPAY_WEBHOOK_KEY
            ? rawSepayWebhookKey
            : '';
        const sepayApiToken = env.SEPAY_API_TOKEN?.trim() || '';
        const payosClientId = env.PAYOS_CLIENT_ID?.trim() || '';
        const payosApiKey = env.PAYOS_API_KEY?.trim() || '';
        const payosChecksumKey = env.PAYOS_CHECKSUM_KEY?.trim() || '';
        const vnpayTmnCode = env.VNPAY_TMN_CODE?.trim() || '';
        const vnpayHashSecret = env.VNPAY_HASH_SECRET?.trim() || '';
        const momoPartnerCode = env.MOMO_PARTNER_CODE?.trim() || '';
        const momoAccessKey = env.MOMO_ACCESS_KEY?.trim() || '';
        const momoSecretKey = env.MOMO_SECRET_KEY?.trim() || '';

        const hasLiveVietQr = Boolean(
          sepayApiToken ||
            sepayWebhookApiKey ||
            (payosClientId && payosApiKey && payosChecksumKey),
        );

        return PaymentBankingRuntimeConfigSchema.parse({
          livePaymentEnabled: hasLiveVietQr,
          vietqrProvider,
          bankCode: matchedBank.code,
          bankBin: matchedBank.bin,
          bankAccountNo:
            env.SEPAY_ACCOUNT_NO?.trim() || env.VIETQR_ACCOUNT_NO?.trim() || '0000000000',
          bankAccountName:
            env.SEPAY_ACCOUNT_NAME?.trim() ||
            env.VIETQR_ACCOUNT_NAME?.trim() ||
            BRAND_IDENTITY.fullNameUpper,
          sepayOrderPrefix:
            (env.SEPAY_ORDER_PREFIX?.trim() || 'TRYVIBE')
              .replace(/[^A-Za-z0-9]/g, '')
              .toUpperCase() || 'TRYVIBE',
          sepayAutoPollEnabled: parseBoolEnv(env.SEPAY_AUTO_POLL_ENABLED, true),
          sepayWebhookApiKey,
          sepayApiToken,
          payosClientId,
          payosApiKey,
          payosChecksumKey,
          vnpayEnabled: Boolean(vnpayTmnCode && vnpayHashSecret),
          vnpayTmnCode,
          vnpayHashSecret,
          vnpaySandbox: !parseBoolEnv(env.VNPAY_LIVE_API, false),
          momoEnabled: Boolean(momoPartnerCode && momoAccessKey && momoSecretKey),
          momoPartnerCode,
          momoAccessKey,
          momoSecretKey,
          momoSandbox: !(env.MOMO_API_URL?.includes('payment.momo.vn') && !env.MOMO_API_URL?.includes('test-payment')),
        }) as GroupRuntimeMap[G];
      }

      case 'shipping_warehouse': {
        const ghnToken = env.GHN_TOKEN?.trim() || '';
        const ghnShopId = env.GHN_SHOP_ID?.trim() || '';
        const ghnApiUrl = env.GHN_API_URL?.trim() || 'https://dev-online-gateway.ghn.vn/shiip/public-api';
        const ghtkToken = env.GHTK_TOKEN?.trim() || '';
        const ahamoveToken = env.AHAMOVE_TOKEN?.trim() || '';
        const viettelpostToken = env.VIETTELPOST_TOKEN?.trim() || '';

        return ShippingWarehouseRuntimeConfigSchema.parse({
          originWarehouseName: env.SHIPPING_ORIGIN_NAME?.trim() || BRAND_IDENTITY.fullName,
          originPhone: env.SHIPPING_ORIGIN_PHONE?.trim() || '02438882026',
          originAddress:
            env.SHIPPING_ORIGIN_ADDRESS?.trim() ||
            '18 Phố Phan Đình Phùng, Phường Quán Thánh, Quận Ba Đình, Hà Nội',
          originProvinceCode: env.SHIPPING_ORIGIN_PROVINCE_CODE?.trim() || '01',
          originProvinceName: env.SHIPPING_ORIGIN_PROVINCE_NAME?.trim() || 'Thành phố Hà Nội',
          originDistrictCode: env.SHIPPING_ORIGIN_DISTRICT_CODE?.trim() || '001',
          originDistrictName: env.SHIPPING_ORIGIN_DISTRICT_NAME?.trim() || 'Quận Ba Đình',
          originWardCode: env.SHIPPING_ORIGIN_WARD_CODE?.trim() || '00013',
          originWardName: env.SHIPPING_ORIGIN_WARD_NAME?.trim() || 'Phường Quán Thánh',
          ghnEnabled: Boolean(ghnToken && ghnShopId),
          ghnToken,
          ghnShopId,
          ghnFromDistrictId:
            Number.parseInt(env.GHN_FROM_DISTRICT_ID?.trim() || '1482', 10) || 1482,
          ghnFromWardCode: env.GHN_FROM_WARD_CODE?.trim() || '1A0107',
          ghnSandbox: ghnApiUrl.includes('dev-online-gateway'),
          ghtkEnabled: Boolean(ghtkToken),
          ghtkToken,
          ahamoveEnabled: Boolean(ahamoveToken),
          ahamoveToken,
          viettelpostEnabled: Boolean(viettelpostToken),
          viettelpostToken,
          viettelpostGroupAddressId:
            Number.parseInt(env.VIETTELPOST_GROUP_ADDRESS_ID?.trim() || '10001', 10) || 10001,
        }) as GroupRuntimeMap[G];
      }

      case 'omnichannel': {
        const zaloZnsAppId = env.ZALO_OA_APP_ID?.trim() || '';
        const zaloZnsSecretKey = env.ZALO_OA_SECRET_KEY?.trim() || '';
        const zaloZnsRefreshToken = env.ZALO_OA_REFRESH_TOKEN?.trim() || '';
        const zaloZnsAccessToken = env.ZALO_ZNS_ACCESS_TOKEN?.trim() || '';

        const fbPageId = cleanEnvSecret(env.OMNICHANNEL_META_PAGE_ID);
        const fbPageToken = cleanEnvSecret(env.OMNICHANNEL_META_PAGE_ACCESS_TOKEN);
        const fbAppSecret = cleanEnvSecret(env.OMNICHANNEL_META_APP_SECRET);
        const fbVerifyToken = cleanEnvSecret(env.OMNICHANNEL_META_VERIFY_TOKEN);
        const fbGraphVer = env.OMNICHANNEL_META_GRAPH_API_VERSION?.trim() || 'v21.0';

        const zaloOaId = cleanEnvSecret(env.OMNICHANNEL_ZALO_OA_ID);
        const zaloAppId = cleanEnvSecret(env.OMNICHANNEL_ZALO_APP_ID);
        const zaloAppSecret = cleanEnvSecret(env.OMNICHANNEL_ZALO_APP_SECRET);
        const zaloOaSecret = cleanEnvSecret(env.OMNICHANNEL_ZALO_OA_SECRET);
        const zaloAccess = cleanEnvSecret(env.OMNICHANNEL_ZALO_ACCESS_TOKEN);
        const zaloRefresh = cleanEnvSecret(env.OMNICHANNEL_ZALO_REFRESH_TOKEN);

        const shpPartnerId = cleanEnvSecret(env.OMNICHANNEL_SHOPEE_PARTNER_ID);
        const shpPartnerKey = cleanEnvSecret(env.OMNICHANNEL_SHOPEE_PARTNER_KEY);
        const shpShopId = cleanEnvSecret(env.OMNICHANNEL_SHOPEE_SHOP_ID);
        const shpAccess = cleanEnvSecret(env.OMNICHANNEL_SHOPEE_ACCESS_TOKEN);
        const shpRefresh = cleanEnvSecret(env.OMNICHANNEL_SHOPEE_REFRESH_TOKEN);
        const shpApiBase = env.OMNICHANNEL_SHOPEE_API_BASE_URL?.trim() || '';

        const ttsAppKey = cleanEnvSecret(env.OMNICHANNEL_TIKTOK_APP_KEY);
        const ttsAppSecret = cleanEnvSecret(env.OMNICHANNEL_TIKTOK_APP_SECRET);
        const ttsCipher = cleanEnvSecret(env.OMNICHANNEL_TIKTOK_SHOP_CIPHER);
        const ttsAccess = cleanEnvSecret(env.OMNICHANNEL_TIKTOK_ACCESS_TOKEN);
        const ttsApiBase = env.OMNICHANNEL_TIKTOK_API_BASE_URL?.trim() || '';

        return OmnichannelRuntimeConfigSchema.parse({
          publicWebhookBaseUrl: (
            env.OMNICHANNEL_PUBLIC_WEBHOOK_BASE_URL?.trim() ||
            env.BFF_PUBLIC_URL?.trim() ||
            env.NEXT_PUBLIC_BFF_URL?.trim() ||
            'http://localhost:4000'
          ).replace(/\/+$/, ''),
          zaloZnsEnabled: Boolean(
            zaloZnsAccessToken || (zaloZnsAppId && zaloZnsSecretKey && zaloZnsRefreshToken),
          ),
          zaloZnsAppId,
          zaloZnsSecretKey,
          zaloZnsRefreshToken,
          zaloZnsAccessToken,
          zaloZnsTemplateOrderConfirmed:
            env.ZALO_ZNS_TEMPLATE_ORDER_CONFIRMED?.trim() || 'tmpl_order_confirmed_vi',
          zaloZnsTemplateOrderShipped:
            env.ZALO_ZNS_TEMPLATE_ORDER_SHIPPED?.trim() || 'tmpl_order_shipped_vi',
          zaloZnsTemplateRmaUpdate:
            env.ZALO_ZNS_TEMPLATE_RMA_UPDATE?.trim() || 'tmpl_rma_update_vi',
          ...(fbPageId || fbPageToken || fbAppSecret || fbVerifyToken
            ? {
                facebookMessenger: {
                  pageId: fbPageId,
                  pageAccessToken: fbPageToken,
                  appSecret: fbAppSecret,
                  verifyToken: fbVerifyToken,
                  graphApiVersion: fbGraphVer,
                },
              }
            : {}),
          ...(zaloOaId || zaloAppId || zaloAppSecret || zaloOaSecret || zaloAccess || zaloRefresh
            ? {
                zaloOa: {
                  oaId: zaloOaId,
                  appId: zaloAppId,
                  appSecret: zaloAppSecret,
                  oaSecret: zaloOaSecret,
                  accessToken: zaloAccess,
                  refreshToken: zaloRefresh,
                },
              }
            : {}),
          ...(shpPartnerId || shpPartnerKey || shpShopId || shpAccess || shpRefresh
            ? {
                shopeeShop: {
                  partnerId: shpPartnerId,
                  partnerKey: shpPartnerKey,
                  shopId: shpShopId,
                  accessToken: shpAccess,
                  refreshToken: shpRefresh,
                  ...(shpApiBase ? { apiBaseUrl: shpApiBase } : {}),
                },
              }
            : {}),
          ...(ttsAppKey || ttsAppSecret || ttsCipher || ttsAccess
            ? {
                tiktokShop: {
                  appKey: ttsAppKey,
                  appSecret: ttsAppSecret,
                  shopCipher: ttsCipher,
                  accessToken: ttsAccess,
                  ...(ttsApiBase ? { apiBaseUrl: ttsApiBase } : {}),
                },
              }
            : {}),
        }) as GroupRuntimeMap[G];
      }

      case 'email_oauth': {
        const { host, port, secure, user, pass, from } = this.config.smtp;
        const { fromName, fromEmail } = splitSmtpFromHeader(from || DEFAULT_SMTP_FROM);
        const isLiveSmtp = Boolean(user && pass && !isLocalSmtpHost(host));
        const lowerHost = host.toLowerCase();
        const smtpPreset = lowerHost.includes('gmail.com')
          ? 'GMAIL'
          : lowerHost.includes('office365.com') || lowerHost.includes('outlook.com')
            ? 'MICROSOFT_365'
            : isLiveSmtp
              ? 'CUSTOM'
              : 'GMAIL';

        const publicStorefrontUrl = env.PUBLIC_STOREFRONT_URL?.trim() || '';
        return EmailOAuthRuntimeConfigSchema.parse({
          emailMode: isLiveSmtp ? 'LIVE_SMTP' : 'LOCAL_MAILBOX',
          smtpPreset,
          smtpHost: host,
          smtpPort: port,
          smtpSecure: secure,
          smtpUser: user ?? '',
          smtpPass: pass ?? '',
          smtpFromName: fromName,
          smtpFromEmail: fromEmail,
          ...(publicStorefrontUrl ? { publicStorefrontUrl } : {}),
          googleOAuthEnabled: this.config.oauth.google.enabled,
          googleClientId: this.config.oauth.google.clientId,
          googleClientSecret: this.config.oauth.google.clientSecret,
          githubOAuthEnabled: this.config.oauth.github.enabled,
          githubClientId: this.config.oauth.github.clientId,
          githubClientSecret: this.config.oauth.github.clientSecret,
          oauthAdminExceptionEmails: [...this.config.oauth.adminExceptionEmails],
        }) as GroupRuntimeMap[G];
      }
    }
  }

  private parseRuntimeByGroup<G extends AgencySettingGroup>(
    group: G,
    raw: Record<string, unknown>,
  ): GroupRuntimeMap[G] {
    switch (group) {
      case 'legal_einvoice':
        return LegalEinvoiceRuntimeConfigSchema.parse(raw) as GroupRuntimeMap[G];
      case 'payment_banking':
        return PaymentBankingRuntimeConfigSchema.parse(raw) as GroupRuntimeMap[G];
      case 'shipping_warehouse':
        return ShippingWarehouseRuntimeConfigSchema.parse(raw) as GroupRuntimeMap[G];
      case 'omnichannel':
        return OmnichannelRuntimeConfigSchema.parse(raw) as GroupRuntimeMap[G];
      case 'email_oauth':
        return EmailOAuthRuntimeConfigSchema.parse(raw) as GroupRuntimeMap[G];
    }
  }

  private parseDisplayByGroup<G extends AgencySettingGroup>(
    group: G,
    runtime: GroupRuntimeMap[G],
  ): GroupDisplayMap[G] {
    switch (group) {
      case 'legal_einvoice':
        return LegalEinvoiceDisplayConfigSchema.parse(runtime) as GroupDisplayMap[G];
      case 'payment_banking':
        return PaymentBankingDisplayConfigSchema.parse(runtime) as GroupDisplayMap[G];
      case 'shipping_warehouse':
        return ShippingWarehouseDisplayConfigSchema.parse(runtime) as GroupDisplayMap[G];
      case 'omnichannel':
        return scrubOmnichannelDisplaySecrets(
          runtime as OmnichannelRuntimeConfig,
        ).display as GroupDisplayMap[G];
      case 'email_oauth':
        return EmailOAuthDisplayConfigSchema.parse(runtime) as GroupDisplayMap[G];
    }
  }

  private parseUpdateInputByGroup(
    group: AgencySettingGroup,
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    switch (group) {
      case 'legal_einvoice':
        return parseWithZod(UpdateLegalEinvoiceConfigSchema, payload);
      case 'payment_banking':
        return parseWithZod(UpdatePaymentBankingConfigSchema, payload);
      case 'shipping_warehouse':
        return parseWithZod(UpdateShippingWarehouseConfigSchema, payload);
      case 'omnichannel':
        return parseWithZod(UpdateOmnichannelConfigSchema, payload);
      case 'email_oauth':
        return parseWithZod(UpdateEmailOAuthConfigSchema, payload);
    }
  }

  private computeGroupHealthMode<G extends AgencySettingGroup>(
    group: G,
    runtime: GroupRuntimeMap[G],
    lastVerifyOk: boolean | null,
  ): AgencyConnectionHealthModeValue {
    let isLiveRequested = false;
    let hasRequiredLiveCreds = false;

    switch (group) {
      case 'legal_einvoice': {
        const cfg = runtime as LegalEinvoiceRuntimeConfig;
        isLiveRequested = cfg.einvoiceProvider !== 'SANDBOX_LOCAL';
        if (cfg.einvoiceProvider === 'MISA_MEINVOICE') {
          hasRequiredLiveCreds = Boolean(cfg.misaAppId && cfg.misaUsername && cfg.misaPassword);
        } else if (cfg.einvoiceProvider === 'VNPT_INVOICE') {
          hasRequiredLiveCreds = Boolean(
            cfg.vnptApiUrl && cfg.vnptAccount && cfg.vnptAcPass && cfg.vnptUsername && cfg.vnptPassword,
          );
        } else if (cfg.einvoiceProvider === 'VIETTEL_SINVOICE') {
          hasRequiredLiveCreds = Boolean(cfg.viettelUsername && cfg.viettelPassword);
        }
        break;
      }
      case 'payment_banking': {
        const cfg = runtime as PaymentBankingRuntimeConfig;
        isLiveRequested = Boolean(cfg.livePaymentEnabled || cfg.vnpayEnabled || cfg.momoEnabled);
        const vietqrReady =
          !cfg.livePaymentEnabled ||
          Boolean(
            cfg.bankAccountNo &&
              cfg.bankAccountNo !== '0000000000' &&
              (cfg.sepayApiToken ||
                cfg.sepayWebhookApiKey ||
                (cfg.payosClientId && cfg.payosApiKey && cfg.payosChecksumKey)),
          );
        const vnpayReady = !cfg.vnpayEnabled || Boolean(cfg.vnpayTmnCode && cfg.vnpayHashSecret);
        const momoReady =
          !cfg.momoEnabled ||
          Boolean(cfg.momoPartnerCode && cfg.momoAccessKey && cfg.momoSecretKey);
        hasRequiredLiveCreds = vietqrReady && vnpayReady && momoReady;
        break;
      }
      case 'shipping_warehouse': {
        const cfg = runtime as ShippingWarehouseRuntimeConfig;
        isLiveRequested = Boolean(
          cfg.ghnEnabled || cfg.ghtkEnabled || cfg.ahamoveEnabled || cfg.viettelpostEnabled,
        );
        const ghnReady = !cfg.ghnEnabled || Boolean(cfg.ghnToken && cfg.ghnShopId);
        const ghtkReady = !cfg.ghtkEnabled || Boolean(cfg.ghtkToken);
        const ahamoveReady = !cfg.ahamoveEnabled || Boolean(cfg.ahamoveToken);
        const vtpReady = !cfg.viettelpostEnabled || Boolean(cfg.viettelpostToken);
        hasRequiredLiveCreds = ghnReady && ghtkReady && ahamoveReady && vtpReady;
        break;
      }
      case 'omnichannel': {
        const cfg = runtime as OmnichannelRuntimeConfig;
        const { display } = scrubOmnichannelDisplaySecrets(cfg);
        const summaries = Object.values(display.platformVaultSummaries ?? {});
        const anyConnectorConfigured = summaries.some(
          (s) => s.connected || s.enabled || Boolean(s.appId),
        );
        const anyConnectorReady = summaries.some((s) => s.connected);
        const znsReady =
          !cfg.zaloZnsEnabled ||
          Boolean(
            cfg.zaloZnsAccessToken ||
              (cfg.zaloZnsAppId && cfg.zaloZnsSecretKey && cfg.zaloZnsRefreshToken),
          );
        isLiveRequested = Boolean(cfg.zaloZnsEnabled || anyConnectorConfigured);
        hasRequiredLiveCreds = Boolean(
          znsReady && (!anyConnectorConfigured || anyConnectorReady),
        );
        break;
      }
      case 'email_oauth': {
        const cfg = runtime as EmailOAuthRuntimeConfig;
        isLiveRequested = Boolean(
          cfg.emailMode === 'LIVE_SMTP' || cfg.googleOAuthEnabled || cfg.githubOAuthEnabled,
        );
        const smtpReady =
          cfg.emailMode !== 'LIVE_SMTP' ||
          Boolean(cfg.smtpHost && cfg.smtpUser && cfg.smtpPass);
        const googleReady =
          !cfg.googleOAuthEnabled || Boolean(cfg.googleClientId && cfg.googleClientSecret);
        const githubReady =
          !cfg.githubOAuthEnabled || Boolean(cfg.githubClientId && cfg.githubClientSecret);
        hasRequiredLiveCreds = smtpReady && googleReady && githubReady;
        break;
      }
    }

    if (!isLiveRequested) {
      return AgencyConnectionHealthMode.LOCAL_FALLBACK;
    }
    if (hasRequiredLiveCreds && lastVerifyOk === true) {
      return AgencyConnectionHealthMode.LIVE_CONNECTED;
    }
    return AgencyConnectionHealthMode.NEEDS_VERIFICATION;
  }

  private buildMaskedState<G extends AgencySettingGroup>(
    group: G,
    runtime: GroupRuntimeMap[G],
    row: AgencySystemSettingRow | null,
  ): AgencyGroupMaskedState<GroupDisplayMap[G]> {
    const secretFields = AGENCY_GROUP_SECRET_FIELDS[group];
    const runtimeRecord = runtime as unknown as Record<string, unknown>;
    const configuredSecrets: Record<string, boolean> = {};
    const maskedHints: Record<string, string | null> = {};

    for (const field of secretFields) {
      const rawVal = typeof runtimeRecord[field] === 'string' ? runtimeRecord[field].trim() : '';
      configuredSecrets[field] = rawVal.length > 0;
      maskedHints[field] = maskSecretLast4(rawVal);
    }

    const lastVerifyOk = row ? row.last_verify_ok : null;
    const display = this.parseDisplayByGroup(group, runtime);
    if (group === 'omnichannel') {
      const omniDisplay = display as OmnichannelDisplayConfig;
      Object.assign(configuredSecrets, omniDisplay.configuredConnectorSecrets ?? {});
      Object.assign(maskedHints, omniDisplay.maskedConnectorHints ?? {});
    }
    const healthMode = this.computeGroupHealthMode(group, runtime, lastVerifyOk);

    return {
      group,
      healthMode,
      stepUpRequired: isStepUpRequiredForSettingGroup(group),
      persistedInVault: row !== null,
      configuredSecrets,
      maskedHints,
      lastVerifiedAt: toIsoOrNull(row?.last_verified_at),
      lastVerifyOk,
      updatedByEmail: row?.updated_by_email ?? null,
      versionSeq: row ? Number(row.version_seq) : 0,
      updatedAt: toIsoOrNull(row?.updated_at),
      display,
    };
  }

  private buildPublicSummaryForRow<G extends AgencySettingGroup>(
    group: G,
    masked: AgencyGroupMaskedState<GroupDisplayMap[G]>,
  ): Record<string, unknown> {
    if (group === 'legal_einvoice') {
      const display = masked.display as LegalEinvoiceDisplayConfig;
      return {
        agencyDisplayName: display.agencyDisplayName,
        sellerLegalName: display.sellerLegalName,
        sellerTaxCode: display.sellerTaxCode,
        sellerAddress: display.sellerAddress,
        hotlinePhone: display.hotlinePhone,
        billingEmail: display.billingEmail,
        healthMode: masked.healthMode,
      };
    }
    if (group === 'email_oauth') {
      const display = masked.display as EmailOAuthDisplayConfig;
      return {
        healthMode: masked.healthMode,
        configuredSecrets: masked.configuredSecrets,
        publicStorefrontUrl: display.publicStorefrontUrl ?? null,
      };
    }
    return {
      healthMode: masked.healthMode,
      configuredSecrets: masked.configuredSecrets,
    };
  }

  private async loadAllRows(
    executor?: AtelierDbExecutor,
  ): Promise<Map<AgencySettingGroup, AgencySystemSettingRow>> {
    const runner = executor ?? this.db;
    const res = await runner.query<AgencySystemSettingRow>(
      'SELECT * FROM agency_system_settings',
    );
    const map = new Map<AgencySettingGroup, AgencySystemSettingRow>();
    for (const row of res.rows) {
      const parsedGroup = AgencySettingGroupSchema.safeParse(row.setting_group);
      if (parsedGroup.success) {
        map.set(parsedGroup.data, row);
      }
    }
    return map;
  }

  private async loadSingleRow(
    group: AgencySettingGroup,
    executor?: AtelierDbExecutor,
    forUpdate = false,
  ): Promise<AgencySystemSettingRow | null> {
    const runner = executor ?? this.db;
    const sql = forUpdate
      ? 'SELECT * FROM agency_system_settings WHERE setting_group = $1 FOR UPDATE'
      : 'SELECT * FROM agency_system_settings WHERE setting_group = $1 LIMIT 1';
    const res = await runner.query<AgencySystemSettingRow>(sql, [group]);
    return res.rows[0] ?? null;
  }

  async getDecryptedGroupRuntime<G extends AgencySettingGroup>(
    group: G,
    executor?: AtelierDbExecutor,
  ): Promise<GroupRuntimeMap[G]> {
    const row = await this.loadSingleRow(group, executor);
    if (!row) {
      return this.buildEnvFallbackRuntime(group);
    }
    const fallback = this.buildEnvFallbackRuntime(group);
    const decrypted = this.decryptRowPayload(row);
    return this.parseRuntimeByGroup(group, { ...fallback, ...decrypted });
  }

  async getMaskedGroup<G extends AgencySettingGroup>(
    group: G,
    executor?: AtelierDbExecutor,
  ): Promise<AgencyGroupMaskedState<GroupDisplayMap[G]>> {
    const row = await this.loadSingleRow(group, executor);
    const fallback = this.buildEnvFallbackRuntime(group);
    const runtime = row
      ? this.parseRuntimeByGroup(group, { ...fallback, ...this.decryptRowPayload(row) })
      : fallback;
    return this.buildMaskedState(group, runtime, row);
  }

  async getMaskedOverview(): Promise<AgencySettingsOverviewResponse> {
    const rowsByGroup = await this.loadAllRows();

    const buildFor = <G extends AgencySettingGroup>(
      group: G,
    ): AgencyGroupMaskedState<GroupDisplayMap[G]> => {
      const row = rowsByGroup.get(group) ?? null;
      const fallback = this.buildEnvFallbackRuntime(group);
      const runtime = row
        ? this.parseRuntimeByGroup(group, { ...fallback, ...this.decryptRowPayload(row) })
        : fallback;
      return this.buildMaskedState(group, runtime, row);
    };

    return {
      groups: {
        legal_einvoice: buildFor('legal_einvoice'),
        payment_banking: buildFor('payment_banking'),
        shipping_warehouse: buildFor('shipping_warehouse'),
        omnichannel: buildFor('omnichannel'),
        email_oauth: buildFor('email_oauth'),
      },
      napasBanks: [...AGENCY_NAPAS_BANKS],
      generatedAt: new Date().toISOString(),
    };
  }

  async getDecryptedRuntimeSnapshot(): Promise<DecryptedAgencyRuntimeSnapshot> {
    const rowsByGroup = await this.loadAllRows();
    const versions: Partial<Record<AgencySettingGroup, number>> = {};

    const resolveGroup = <G extends AgencySettingGroup>(group: G): GroupRuntimeMap[G] => {
      const row = rowsByGroup.get(group) ?? null;
      versions[group] = row ? Number(row.version_seq) : 0;
      const fallback = this.buildEnvFallbackRuntime(group);
      if (!row) {
        return fallback;
      }
      return this.parseRuntimeByGroup(group, {
        ...fallback,
        ...this.decryptRowPayload(row),
      });
    };

    return {
      legal_einvoice: resolveGroup('legal_einvoice'),
      payment_banking: resolveGroup('payment_banking'),
      shipping_warehouse: resolveGroup('shipping_warehouse'),
      omnichannel: resolveGroup('omnichannel'),
      email_oauth: resolveGroup('email_oauth'),
      versions: versions as Record<AgencySettingGroup, number>,
      generatedAt: new Date().toISOString(),
    };
  }

  async getPublicAgencyProfile(
    executor?: AtelierDbExecutor,
  ): Promise<PublicAgencyProfileResponse> {
    const row = await this.loadSingleRow('legal_einvoice', executor);
    const fallback = this.buildEnvFallbackRuntime('legal_einvoice');
    const runtime = row
      ? this.parseRuntimeByGroup('legal_einvoice', {
          ...fallback,
          ...this.decryptRowPayload(row),
        })
      : fallback;

    return {
      agencyDisplayName: runtime.agencyDisplayName,
      sellerLegalName: runtime.sellerLegalName,
      sellerTaxCode: runtime.sellerTaxCode,
      sellerAddress: runtime.sellerAddress,
      hotlinePhone: runtime.hotlinePhone,
      billingEmail: runtime.billingEmail,
      updatedAt: toIsoOrNull(row?.updated_at),
    };
  }

  private mergeGroupPayload<G extends AgencySettingGroup>(
    group: G,
    existing: GroupRuntimeMap[G],
    validatedPatch: Record<string, unknown>,
    clearSecretFields: readonly string[],
  ): {
    nextRuntime: GroupRuntimeMap[G];
    changedSecretFields: string[];
  } {
    const secretSet = new Set<string>(AGENCY_GROUP_SECRET_FIELDS[group]);
    const clearSet = new Set<string>(clearSecretFields.map((item) => item.trim()));
    const existingRecord = existing as unknown as Record<string, unknown>;
    const mergedRecord: Record<string, unknown> = { ...existingRecord };
    const changedSecretFields: string[] = [];

    let effectivePatch: Record<string, unknown> = validatedPatch;
    if (group === 'omnichannel') {
      const nestedUpdate = asPlainObj(validatedPatch.connectorsUpdate);
      const { connectorsUpdate: _dropNested, ...topRest } = validatedPatch;
      effectivePatch = nestedUpdate ? { ...nestedUpdate, ...topRest } : topRest;
      delete effectivePatch.persistToEnv;
      delete effectivePatch.persistToVault;
    }

    const omniSubPropKeys = new Set<string>(
      OMNICHANNEL_PLATFORM_SPECS.map((s) => s.propKey),
    );

    for (const [key, val] of Object.entries(effectivePatch)) {
      if (val === undefined || (group === 'omnichannel' && omniSubPropKeys.has(key))) {
        continue;
      }
      if (secretSet.has(key)) {
        if (clearSet.has(key)) {
          continue;
        }
        const strVal = typeof val === 'string' ? val.trim() : '';
        // Blank string or echoed masked placeholder (`••••last4`) preserves existing encrypted secret
        if (!strVal || strVal.startsWith('••••')) {
          continue;
        }
        if (strVal !== existingRecord[key]) {
          mergedRecord[key] = strVal;
          changedSecretFields.push(key);
        }
      } else {
        mergedRecord[key] = val;
      }
    }

    for (const secretField of secretSet) {
      if (clearSet.has(secretField)) {
        if (existingRecord[secretField] !== '') {
          changedSecretFields.push(secretField);
        }
        mergedRecord[secretField] = '';
      }
    }

    if (group === 'omnichannel') {
      // Strip derived display-only summaries so encrypted runtime stores clean canonical config
      delete mergedRecord.platformVaultSummaries;
      delete mergedRecord.facebookMessengerSummary;
      delete mergedRecord.zaloOaSummary;
      delete mergedRecord.shopeeShopSummary;
      delete mergedRecord.tiktokShopSummary;
      delete mergedRecord.configuredConnectorSecrets;
      delete mergedRecord.maskedConnectorHints;
      delete mergedRecord.connectorsStatus;

      for (const spec of OMNICHANNEL_PLATFORM_SPECS) {
        const existingSub = asPlainObj(existingRecord[spec.propKey]) ?? {};
        const patchSub = asPlainObj(effectivePatch[spec.propKey]);
        const platformSecrets = new Set<string>(
          OMNICHANNEL_CONNECTOR_SECRET_FIELDS_BY_PLATFORM[spec.platform],
        );
        const mergedSub: Record<string, unknown> = { ...existingSub };
        let touched = Object.keys(existingSub).length > 0;

        if (patchSub) {
          touched = true;
          for (const [subKey, subVal] of Object.entries(patchSub)) {
            if (subVal === undefined) {
              continue;
            }
            const qualifiedKey = `${spec.propKey}.${subKey}`;
            if (platformSecrets.has(subKey)) {
              if (clearSet.has(qualifiedKey) || clearSet.has(`${spec.platform}.${subKey}`)) {
                continue;
              }
              const trimmed = typeof subVal === 'string' ? subVal.trim() : '';
              if (!trimmed || trimmed.startsWith('••••')) {
                continue;
              }
              if (trimmed !== existingSub[subKey]) {
                mergedSub[subKey] = trimmed;
                changedSecretFields.push(qualifiedKey);
              }
            } else if (typeof subVal === 'string') {
              const trimmed = subVal.trim();
              if (trimmed.startsWith('••••')) {
                continue;
              }
              mergedSub[subKey] = trimmed;
            } else {
              mergedSub[subKey] = subVal;
            }
          }
        }

        for (const secretField of platformSecrets) {
          const qualifiedKey = `${spec.propKey}.${secretField}`;
          if (clearSet.has(qualifiedKey) || clearSet.has(`${spec.platform}.${secretField}`)) {
            touched = true;
            if (typeof existingSub[secretField] === 'string' && existingSub[secretField] !== '') {
              changedSecretFields.push(qualifiedKey);
            }
            mergedSub[secretField] = '';
          }
        }

        if (touched) {
          mergedRecord[spec.propKey] = mergedSub;
        }
      }
    }

    // Group-specific ergonomic normalizations for non-technical agency owners
    if (group === 'payment_banking') {
      const bankLookup =
        (typeof validatedPatch.bankCode === 'string' && validatedPatch.bankCode.trim()
          ? findNapasBankByCodeOrBin(validatedPatch.bankCode)
          : null) ??
        (typeof validatedPatch.bankBin === 'string' && validatedPatch.bankBin.trim()
          ? findNapasBankByCodeOrBin(validatedPatch.bankBin)
          : null);
      if (bankLookup) {
        mergedRecord.bankCode = bankLookup.code;
        mergedRecord.bankBin = bankLookup.bin;
      }
    }

    if (group === 'email_oauth') {
      const mode = mergedRecord.emailMode;
      const preset = mergedRecord.smtpPreset;
      const currentHost = String(mergedRecord.smtpHost ?? '').trim();
      const presetChanged = validatedPatch.smtpPreset !== undefined;
      if (mode === 'LIVE_SMTP') {
        if (preset === 'GMAIL' && (presetChanged || !currentHost || isLocalSmtpHost(currentHost))) {
          mergedRecord.smtpHost = 'smtp.gmail.com';
          if (validatedPatch.smtpPort === undefined) {
            mergedRecord.smtpPort = 465;
          }
          if (validatedPatch.smtpSecure === undefined) {
            mergedRecord.smtpSecure = Number(mergedRecord.smtpPort) === 465;
          }
        } else if (
          preset === 'MICROSOFT_365' &&
          (presetChanged || !currentHost || isLocalSmtpHost(currentHost))
        ) {
          mergedRecord.smtpHost = 'smtp.office365.com';
          if (validatedPatch.smtpPort === undefined) {
            mergedRecord.smtpPort = 587;
          }
          if (validatedPatch.smtpSecure === undefined) {
            mergedRecord.smtpSecure = false;
          }
        }
      }
    }

    return {
      nextRuntime: this.parseRuntimeByGroup(group, mergedRecord),
      changedSecretFields,
    };
  }

  private applyEmailAndOAuthRuntime(runtime: EmailOAuthRuntimeConfig): void {
    this.mailService.applyRuntimeSmtpConfig({
      emailMode: runtime.emailMode,
      smtpHost: runtime.smtpHost,
      smtpPort: runtime.smtpPort,
      smtpSecure: runtime.smtpSecure,
      smtpUser: runtime.smtpUser,
      smtpPass: runtime.smtpPass,
      smtpFromName: runtime.smtpFromName,
      smtpFromEmail: runtime.smtpFromEmail,
      publicStorefrontUrl: runtime.publicStorefrontUrl ?? '',
    });

    this.oauthService.applyRuntimeOAuthConfig({
      googleOAuthEnabled: runtime.googleOAuthEnabled,
      googleClientId: runtime.googleClientId,
      googleClientSecret: runtime.googleClientSecret,
      githubOAuthEnabled: runtime.githubOAuthEnabled,
      githubClientId: runtime.githubClientId,
      githubClientSecret: runtime.githubClientSecret,
      oauthAdminExceptionEmails: runtime.oauthAdminExceptionEmails,
    });
  }

  async updateGroup<G extends AgencySettingGroup>(
    params: {
      group: G;
      input: UpdateAgencySettingsGroupRequest;
      actorId?: string | null;
      actorEmail?: string | null;
      correlationId?: string | null;
      ipAddress?: string | null;
      markVerifiedOk?: boolean;
    },
    externalTx?: AtelierDbExecutor,
  ): Promise<AgencyGroupMaskedState<GroupDisplayMap[G]>> {
    const { group, input } = params;
    const validatedPatch = this.parseUpdateInputByGroup(group, input.payload);

    const runInTx = async (
      tx: AtelierDbExecutor,
    ): Promise<{
      masked: AgencyGroupMaskedState<GroupDisplayMap[G]>;
      nextRuntime: GroupRuntimeMap[G];
    }> => {
      const existingRow = await this.loadSingleRow(group, tx, true);
      const fallback = this.buildEnvFallbackRuntime(group);
      const existingRuntime = existingRow
        ? this.parseRuntimeByGroup(group, {
            ...fallback,
            ...this.decryptRowPayload(existingRow),
          })
        : fallback;

      const beforeMasked = this.buildMaskedState(group, existingRuntime, existingRow);
      const { nextRuntime, changedSecretFields } = this.mergeGroupPayload(
        group,
        existingRuntime,
        validatedPatch,
        input.clearSecretFields ?? [],
      );

      if (group === 'email_oauth') {
        const emailCfg = nextRuntime as EmailOAuthRuntimeConfig;
        if (emailCfg.emailMode === 'LIVE_SMTP') {
          if (!emailCfg.smtpHost.trim() || !emailCfg.smtpUser.trim() || !emailCfg.smtpPass.trim()) {
            throw new ApiDomainException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              'Khi bật chế độ gửi Email thật (LIVE_SMTP), vui lòng nhập đầy đủ Máy chủ SMTP, Địa chỉ Email gửi đi và Mật khẩu ứng dụng.',
            );
          }
          const isProd =
            (this.config.nodeEnv ?? '').trim().toLowerCase() === 'production' ||
            (process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production' ||
            (process.env.APP_ENV ?? '').trim().toLowerCase() === 'production';
          await assertPublicLiveSmtpTarget(emailCfg.smtpHost, emailCfg.smtpPort, {
            isProduction: isProd,
            allowUnresolvedInMockTest: (this.config.nodeEnv ?? '').trim().toLowerCase() === 'test',
          });
        }
      }

      const nextVersionSeq = existingRow ? Number(existingRow.version_seq) + 1 : 1;
      const encrypted = this.encryptPayload(
        group,
        nextVersionSeq,
        nextRuntime as unknown as Record<string, unknown>,
      );

      const nextVerifyOk =
        params.markVerifiedOk !== undefined
          ? params.markVerifiedOk
          : changedSecretFields.length > 0
            ? null
            : (existingRow?.last_verify_ok ?? null);
      const nextVerifiedAt =
        params.markVerifiedOk !== undefined
          ? new Date().toISOString()
          : changedSecretFields.length > 0
            ? null
            : toIsoOrNull(existingRow?.last_verified_at);

      const provisionalMasked = this.buildMaskedState(group, nextRuntime, {
        setting_group: group,
        encrypted_payload: encrypted.encryptedPayload,
        payload_iv: encrypted.payloadIv,
        payload_auth_tag: encrypted.payloadAuthTag,
        key_salt: encrypted.keySalt,
        key_version: encrypted.keyVersion,
        public_summary_jsonb: {},
        last_verified_at: nextVerifiedAt,
        last_verify_ok: nextVerifyOk,
        updated_by_user_id: params.actorId ?? null,
        updated_by_email: params.actorEmail ?? null,
        version_seq: nextVersionSeq,
        updated_at: new Date().toISOString(),
      });

      const publicSummary = this.buildPublicSummaryForRow(group, provisionalMasked);

      const upsertedRes = await tx.query<AgencySystemSettingRow>(
        `INSERT INTO agency_system_settings (
           setting_group,
           encrypted_payload,
           payload_iv,
           payload_auth_tag,
           key_salt,
           key_version,
           public_summary_jsonb,
           last_verified_at,
           last_verify_ok,
           updated_by_user_id,
           updated_by_email,
           version_seq,
           updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz, $9, $10, $11, $12, NOW()
         )
         ON CONFLICT (setting_group) DO UPDATE
         SET encrypted_payload = EXCLUDED.encrypted_payload,
             payload_iv = EXCLUDED.payload_iv,
             payload_auth_tag = EXCLUDED.payload_auth_tag,
             key_salt = EXCLUDED.key_salt,
             key_version = EXCLUDED.key_version,
             public_summary_jsonb = EXCLUDED.public_summary_jsonb,
             last_verified_at = EXCLUDED.last_verified_at,
             last_verify_ok = EXCLUDED.last_verify_ok,
             updated_by_user_id = EXCLUDED.updated_by_user_id,
             updated_by_email = EXCLUDED.updated_by_email,
             version_seq = EXCLUDED.version_seq,
             updated_at = NOW()
         RETURNING *`,
        [
          group,
          encrypted.encryptedPayload,
          encrypted.payloadIv,
          encrypted.payloadAuthTag,
          encrypted.keySalt,
          encrypted.keyVersion,
          JSON.stringify(publicSummary),
          nextVerifiedAt,
          nextVerifyOk,
          params.actorId ?? null,
          params.actorEmail ?? null,
          nextVersionSeq,
        ],
      );

      const savedRow = upsertedRes.rows[0]!;
      const afterMasked = this.buildMaskedState(group, nextRuntime, savedRow);

      // Strictly record ONLY masked display & secret hints — ZERO plaintext secrets in audit_logs!
      await this.audit.record(
        {
          actorId: params.actorId ?? null,
          actorEmail: params.actorEmail ?? null,
          actorType: params.actorId ? AuditActorType.USER : AuditActorType.SYSTEM,
          action: 'AGENCY_SETTINGS_UPDATED',
          resourceType: 'agency_system_settings',
          resourceId: group,
          beforeJsonb: {
            display: beforeMasked.display as unknown as Record<string, unknown>,
            maskedHints: beforeMasked.maskedHints,
            healthMode: beforeMasked.healthMode,
            versionSeq: beforeMasked.versionSeq,
          },
          afterJsonb: {
            display: afterMasked.display as unknown as Record<string, unknown>,
            maskedHints: afterMasked.maskedHints,
            healthMode: afterMasked.healthMode,
            versionSeq: afterMasked.versionSeq,
            changedSecretFields,
          },
          correlationId: params.correlationId ?? null,
          ipAddress: params.ipAddress ?? null,
        },
        tx,
      );

      return { masked: afterMasked, nextRuntime };
    };

    const result = externalTx
      ? await runInTx(externalTx)
      : await this.db.transaction(runInTx);

    if (group === 'email_oauth') {
      const nextEmailOAuth = result.nextRuntime as EmailOAuthRuntimeConfig;
      this.applyEmailAndOAuthRuntime(nextEmailOAuth);
      void this.pushEmailRuntimeToNotifyReviewNonFatal(nextEmailOAuth);
    }

    return result.masked;
  }

  private async pushEmailRuntimeToNotifyReviewNonFatal(
    emailOAuth: EmailOAuthRuntimeConfig,
  ): Promise<void> {
    if ((this.config.nodeEnv ?? '').trim().toLowerCase() === 'test') {
      return;
    }
    const notifyBase = (
      process.env.NOTIFY_REVIEW_SERVICE_URL?.trim() || 'http://127.0.0.1:4008'
    ).replace(/\/+$/, '');
    try {
      await fetch(`${notifyBase}/internal/runtime-config/apply`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-internal-secret': this.config.security.internalServiceSecret,
        },
        body: JSON.stringify({ email_oauth: emailOAuth }),
        signal: AbortSignal.timeout(3000),
      });
    } catch {
      // Non-fatal best-effort hot-sync to notify-review (:4008)
    }
  }

  async markVerificationResult<G extends AgencySettingGroup>(
    group: G,
    ok: boolean,
  ): Promise<AgencyGroupMaskedState<GroupDisplayMap[G]>> {
    return this.db.transaction(async (tx) => {
      let existingRow = await this.loadSingleRow(group, tx, true);
      const fallback = this.buildEnvFallbackRuntime(group);
      const runtime = existingRow
        ? this.parseRuntimeByGroup(group, {
            ...fallback,
            ...this.decryptRowPayload(existingRow),
          })
        : fallback;

      if (!existingRow) {
        const encrypted = this.encryptPayload(
          group,
          1,
          runtime as unknown as Record<string, unknown>,
        );
        const inserted = await tx.query<AgencySystemSettingRow>(
          `INSERT INTO agency_system_settings (
             setting_group, encrypted_payload, payload_iv, payload_auth_tag,
             key_salt, key_version, public_summary_jsonb,
             last_verified_at, last_verify_ok, version_seq, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, '{}'::jsonb, NOW(), $7, 1, NOW())
           RETURNING *`,
          [
            group,
            encrypted.encryptedPayload,
            encrypted.payloadIv,
            encrypted.payloadAuthTag,
            encrypted.keySalt,
            encrypted.keyVersion,
            ok,
          ],
        );
        existingRow = inserted.rows[0]!;
      } else {
        const updated = await tx.query<AgencySystemSettingRow>(
          `UPDATE agency_system_settings
           SET last_verified_at = NOW(),
               last_verify_ok = $1
           WHERE setting_group = $2
           RETURNING *`,
          [ok, group],
        );
        existingRow = updated.rows[0]!;
      }

      const masked = this.buildMaskedState(group, runtime, existingRow);
      const publicSummary = this.buildPublicSummaryForRow(group, masked);
      await tx.query(
        'UPDATE agency_system_settings SET public_summary_jsonb = $1::jsonb WHERE setting_group = $2',
        [JSON.stringify(publicSummary), group],
      );

      return masked;
    });
  }

  async testEmailIntegration(params: {
    recipientEmail?: string;
    actorEmail?: string | null;
    candidatePayload?: Record<string, unknown>;
  }): Promise<TestAgencyIntegrationResponse> {
    const currentEmailRuntime = await this.getDecryptedGroupRuntime('email_oauth');
    let candidateRuntime = currentEmailRuntime;

    if (params.candidatePayload && Object.keys(params.candidatePayload).length > 0) {
      const validatedPatch = parseWithZod(UpdateEmailOAuthConfigSchema, params.candidatePayload);
      candidateRuntime = this.mergeGroupPayload(
        'email_oauth',
        currentEmailRuntime,
        validatedPatch,
        [],
      ).nextRuntime;
    }

    const recipientEmail = (
      params.recipientEmail?.trim() ||
      params.actorEmail?.trim() ||
      candidateRuntime.smtpUser?.trim() ||
      candidateRuntime.smtpFromEmail?.trim() ||
      ''
    ).toLowerCase();

    if (!recipientEmail || !recipientEmail.includes('@')) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Vui lòng nhập địa chỉ Email nhận thư kiểm tra.',
      );
    }

    const probe = await this.mailService.verifyAndSendTestEmail({
      recipientEmail,
      candidateConfig: {
        emailMode: candidateRuntime.emailMode,
        smtpHost: candidateRuntime.smtpHost,
        smtpPort: candidateRuntime.smtpPort,
        smtpSecure: candidateRuntime.smtpSecure,
        smtpUser: candidateRuntime.smtpUser,
        smtpPass: candidateRuntime.smtpPass,
        smtpFromName: candidateRuntime.smtpFromName,
        smtpFromEmail: candidateRuntime.smtpFromEmail,
      },
    });

    if (probe.ok && (!params.candidatePayload || Object.keys(params.candidatePayload).length === 0)) {
      await this.markVerificationResult('email_oauth', true);
    }

    return {
      group: 'email_oauth',
      provider: candidateRuntime.emailMode === 'LIVE_SMTP' ? candidateRuntime.smtpPreset : 'LOCAL_MAILBOX',
      ok: probe.ok,
      latencyMs: probe.latencyMs,
      summaryVi: probe.summaryVi,
      checkedAt: new Date().toISOString(),
      errorCode: probe.ok ? null : ErrorCode.INTEGRATION_VERIFY_FAILED,
      errorDetail: probe.errorDetail,
      previewPayload: {
        recipientEmail: probe.recipientEmail,
        smtpHost: probe.smtpHost,
        smtpPort: probe.smtpPort,
        smtpSecure: probe.smtpSecure,
        from: probe.from,
      },
    };
  }
}
