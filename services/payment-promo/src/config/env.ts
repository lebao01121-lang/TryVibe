import * as path from 'node:path';
import { YAME_FREESHIP_THRESHOLD_VND } from '@atelier/contracts';
import {
  isAllowedCorsOrigin,
  loadRootEnv,
  parseCorsOrigins,
  parseIsolatedDatabaseTarget,
  parsePort,
} from '@atelier/db-client';
import { isProductionRuntime } from '@atelier/observability';
import { resolveSePayBankMeta } from '../payments/adapters/sepay-banks';

export { isAllowedCorsOrigin, isProductionRuntime };

export const SERVICE_NAME = '@atelier/payment-promo';
export const BOUNDED_CONTEXT = 'payment-promo';
export const DEFAULT_PORT = 4007;
export const DATABASE_ENV_VAR = 'PAYMENT_DATABASE_URL';
export const EXPECTED_DATABASE_NAME = 'payment_db';
export const FREE_SHIP_THRESHOLD_VND = YAME_FREESHIP_THRESHOLD_VND;
const DEFAULT_PAYMENT_DATABASE_URL =
  'postgresql://svc_payment:Atelier_Pay2026!@127.0.0.1:5432/payment_db?schema=public';

export type VietQrProviderPreference = 'sepay' | 'payos' | 'auto';

export interface PaymentPromoConfig {
  serviceName: string;
  boundedContext: string;
  port: number;
  nodeEnv: string;
  corsAllowedOrigins: string[];
  internalServiceSecret: string;
  storefrontPublicUrl: string;
  bffPublicUrl: string;
  database: {
    envVar: string;
    url: string;
    configured: boolean;
    targetDatabase: string;
    host: string;
    port: number;
  };
  infra: {
    redisUrl: string;
    redisConfigured: boolean;
    rabbitmqUrl: string;
    rabbitmqConfigured: boolean;
  };
  upstreams: {
    orderRmaServiceUrl: string;
    inventoryServiceUrl?: string;
    catalogLookbookServiceUrl?: string;
    authCustomerServiceUrl?: string;
    notifyReviewServiceUrl?: string;
  };
  marketing?: {
    previewHmacSecret: string;
    socialWebhookSecret: string;
    metaPageId: string;
    metaPageAccessToken: string;
    ollamaBaseUrl: string;
    ollamaModel: string;
  };
  webhookSecrets: {
    VIETQR: string;
    VNPAY: string;
    MOMO: string;
  };
  vietqrProvider: VietQrProviderPreference;
  vietqr: {
    bankBin: string;
    accountNo: string;
    accountName: string;
  };
  sepay: {
    bankCode: string;
    bankBin: string;
    bankName: string;
    accountNo: string;
    accountName: string;
    orderPrefix: string;
    qrTemplate: string;
    webhookApiKey: string;
    webhookApiKeyConfigured: boolean;
    apiToken: string;
    apiTokenConfigured: boolean;
    apiBaseUrl: string;
    autoPollEnabled: boolean;
    pollIntervalMs: number;
    isLiveConfigured: boolean;
  };
  payos: {
    clientId: string;
    apiKey: string;
    checksumKey: string;
    baseUrl: string;
    isLiveConfigured: boolean;
  };
  vnpay: {
    tmnCode: string;
    hashSecret: string;
    paymentUrl: string;
    apiUrl: string;
    returnUrl: string;
    isLiveConfigured: boolean;
    liveApiEnabled: boolean;
  };
  momo: {
    partnerCode: string;
    accessKey: string;
    secretKey: string;
    apiUrl: string;
    redirectUrl: string;
    ipnUrl: string;
    isLiveConfigured: boolean;
  };
  minio?: {
    endpointUrl: string;
    accessKey: string;
    secretKey: string;
    documentsBucket: string;
    localFallbackDir: string;
  };
  receipts?: {
    hmacSecret: string;
  };
  einvoice?: {
    provider: 'SANDBOX_LOCAL' | 'MISA_MEINVOICE' | 'VNPT_INVOICE' | 'VIETTEL_SINVOICE';
    defaultVatRatePct: number;
    defaultSymbol: string;
    agencyDisplayName?: string;
    sellerTaxCode: string;
    sellerLegalName: string;
    sellerAddress: string;
    sellerBankAccount: string;
    hotlinePhone?: string;
    billingEmail?: string;
    misa: {
      apiUrl: string;
      appId: string;
      taxCode: string;
      username: string;
      password: string;
    };
    vnpt: {
      apiUrl: string;
      account: string;
      acPass: string;
      username: string;
      password: string;
    };
    viettel: {
      apiUrl: string;
      username: string;
      password: string;
      supplierTaxCode: string;
    };
  };
}

export const DEV_DEFAULT_SECRETS = {
  INTERNAL_SERVICE_SECRET: 'Atelier_Internal_Svc_2026!',
  VIETQR_WEBHOOK_SECRET: 'Atelier_VietQR_Hmac_2026!',
  VNPAY_WEBHOOK_SECRET: 'Atelier_VNPay_Hmac_2026!',
  MOMO_WEBHOOK_SECRET: 'Atelier_MoMo_Hmac_2026!',
  SEPAY_WEBHOOK_API_KEY: 'Atelier_SePay_ApiKey_2026!',
  RECEIPT_HMAC_SECRET: 'Atelier_Receipt_Hmac_2026!',
  MINIO_ROOT_PASSWORD: 'Atelier_Minio2026!',
  HERO_PREVIEW_HMAC_SECRET: 'Atelier_Hero_Preview_Hmac_2026!',
} as const;

export function isInsecureSePayWebhookKey(raw: string | undefined): boolean {
  const trimmed = raw?.trim() ?? '';
  return (
    trimmed.length < 16 ||
    trimmed === DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY ||
    /^your_sepay_webhook_api_key_here$/i.test(trimmed) ||
    /^atelier_.*sepay.*2026!?$/i.test(trimmed)
  );
}

function parseVietQrProvider(raw: string | undefined): VietQrProviderPreference {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'payos') {
    return 'payos';
  }
  if (normalized === 'auto') {
    return 'auto';
  }
  return 'sepay';
}

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false;
  }
  if (['true', '1', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  return fallback;
}

function parsePollIntervalMs(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 3000) {
    return fallback;
  }
  return Math.min(300_000, parsed);
}

export function loadPaymentPromoConfig(): PaymentPromoConfig {
  loadRootEnv();

  const nodeEnv = process.env.NODE_ENV ?? 'development';
  const isProd = isProductionRuntime(nodeEnv);
  const database = parseIsolatedDatabaseTarget(
    process.env.PAYMENT_DATABASE_URL,
    DEFAULT_PAYMENT_DATABASE_URL,
    { envVar: DATABASE_ENV_VAR, expectedDbName: EXPECTED_DATABASE_NAME },
  );
  const rawRedisUrl = process.env.REDIS_URL?.trim() || '';
  const redisUrl = rawRedisUrl || 'redis://:Atelier_Redis2026!@127.0.0.1:6379';
  const rawRabbitmqUrl = process.env.RABBITMQ_URL?.trim() || '';
  const rabbitmqUrl = rawRabbitmqUrl || 'amqp://atelier_mq:Atelier_Mq2026!@127.0.0.1:5672';
  const orderRmaServiceUrl = (
    process.env.ORDER_RMA_SERVICE_URL?.trim() || 'http://127.0.0.1:4006'
  ).replace(/\/+$/, '');
  const inventoryServiceUrl = (
    process.env.INVENTORY_SERVICE_URL?.trim() || 'http://127.0.0.1:4004'
  ).replace(/\/+$/, '');
  const catalogLookbookServiceUrl = (
    process.env.CATALOG_LOOKBOOK_SERVICE_URL?.trim() ||
    process.env.CATALOG_SERVICE_URL?.trim() ||
    'http://127.0.0.1:4002'
  ).replace(/\/+$/, '');
  const authCustomerServiceUrl = (
    process.env.AUTH_CUSTOMER_SERVICE_URL?.trim() ||
    process.env.AUTH_SERVICE_URL?.trim() ||
    'http://127.0.0.1:4001'
  ).replace(/\/+$/, '');
  const notifyReviewServiceUrl = (
    process.env.NOTIFY_REVIEW_SERVICE_URL?.trim() ||
    process.env.NOTIFY_SERVICE_URL?.trim() ||
    'http://127.0.0.1:4008'
  ).replace(/\/+$/, '');
  const rawInternalServiceSecret = process.env.INTERNAL_SERVICE_SECRET?.trim() || '';
  const internalServiceSecret =
    rawInternalServiceSecret || DEV_DEFAULT_SECRETS.INTERNAL_SERVICE_SECRET;
  const rawPreviewHmacSecret =
    process.env.HERO_PREVIEW_HMAC_SECRET?.trim() ||
    process.env.RECEIPT_PREVIEW_HMAC_SECRET?.trim() ||
    '';
  const previewHmacSecret = rawPreviewHmacSecret || (isProd ? '' : internalServiceSecret);
  // NEVER fall back outbound social webhook signing secret to INTERNAL_SERVICE_SECRET!
  const socialWebhookSecret = process.env.SOCIAL_WEBHOOK_HMAC_SECRET?.trim() || '';
  const metaPageId = process.env.META_PAGE_ID?.trim() || '';
  const metaPageAccessToken = process.env.META_PAGE_ACCESS_TOKEN?.trim() || '';
  const ollamaBaseUrl = (
    process.env.OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434'
  ).replace(/\/+$/, '');
  const ollamaModel =
    process.env.OLLAMA_MODEL?.trim() ||
    process.env.OLLAMA_MAIN_MODEL?.trim() ||
    'qwen3.5:4b';
  const storefrontPublicUrl = (
    process.env.NEXT_PUBLIC_STOREFRONT_URL?.trim() ||
    process.env.STOREFRONT_URL?.trim() ||
    'http://localhost:3000'
  ).replace(/\/+$/, '');
  const bffPublicUrl = (
    process.env.BFF_PUBLIC_URL?.trim() ||
    process.env.NEXT_PUBLIC_BFF_URL?.trim() ||
    'http://localhost:4000'
  ).replace(/\/+$/, '');

  const defaultReturnUrl = `${storefrontPublicUrl}/thanh-toan/ket-qua`;

  const rawVietqrWebhookSecret = process.env.VIETQR_WEBHOOK_SECRET?.trim() || '';
  const rawVnpayWebhookSecret = process.env.VNPAY_WEBHOOK_SECRET?.trim() || '';
  const rawMomoWebhookSecret = process.env.MOMO_WEBHOOK_SECRET?.trim() || '';
  const vietqrWebhookSecret =
    rawVietqrWebhookSecret || DEV_DEFAULT_SECRETS.VIETQR_WEBHOOK_SECRET;
  const vnpayWebhookSecret =
    rawVnpayWebhookSecret || DEV_DEFAULT_SECRETS.VNPAY_WEBHOOK_SECRET;
  const momoWebhookSecret =
    rawMomoWebhookSecret || DEV_DEFAULT_SECRETS.MOMO_WEBHOOK_SECRET;

  const vietqrProvider = parseVietQrProvider(process.env.VIETQR_PROVIDER);
  const rawSePayBankCode = process.env.SEPAY_BANK_CODE?.trim() || '';
  const rawSePayBankBin =
    process.env.SEPAY_BANK_BIN?.trim() || process.env.VIETQR_BANK_BIN?.trim() || '';
  const resolvedSePayBank = resolveSePayBankMeta(rawSePayBankCode, rawSePayBankBin);
  const sepayAccountNo =
    process.env.SEPAY_ACCOUNT_NO?.trim() ||
    process.env.VIETQR_ACCOUNT_NO?.trim() ||
    '0000000000';
  const sepayAccountName =
    process.env.SEPAY_ACCOUNT_NAME?.trim() ||
    process.env.VIETQR_ACCOUNT_NAME?.trim() ||
    'TRYVIBE FASHION STORE';
  const sepayOrderPrefix =
    (process.env.SEPAY_ORDER_PREFIX?.trim() || 'TRYVIBE')
      .replace(/[^A-Za-z0-9]/g, '')
      .toUpperCase() || 'TRYVIBE';
  const sepayQrTemplate = process.env.SEPAY_QR_TEMPLATE?.trim() || 'compact';
  const rawSePayWebhookApiKey = process.env.SEPAY_WEBHOOK_API_KEY?.trim() || '';
  const sepayWebhookApiKey =
    rawSePayWebhookApiKey || (isProd ? '' : DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY);
  const sepayWebhookApiKeyConfigured = Boolean(
    rawSePayWebhookApiKey &&
      (isProd
        ? !isInsecureSePayWebhookKey(rawSePayWebhookApiKey)
        : rawSePayWebhookApiKey !== DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY &&
          !/^your_sepay_webhook_api_key_here$/i.test(rawSePayWebhookApiKey)),
  );
  const sepayApiToken = process.env.SEPAY_API_TOKEN?.trim() || '';
  const sepayApiTokenConfigured = Boolean(sepayApiToken);
  const sepayApiBaseUrl = (
    process.env.SEPAY_API_BASE_URL?.trim() || 'https://my.sepay.vn/userapi'
  ).replace(/\/+$/, '');
  const sepayAutoPollEnabled = parseBooleanEnv(process.env.SEPAY_AUTO_POLL_ENABLED, true);
  const sepayPollIntervalMs = parsePollIntervalMs(process.env.SEPAY_POLL_INTERVAL_MS, 15_000);
  const sepayIsLiveConfigured = Boolean(
    sepayApiTokenConfigured ||
      (sepayWebhookApiKeyConfigured && Boolean(sepayAccountNo)),
  );

  const payosClientId = process.env.PAYOS_CLIENT_ID?.trim() || '';
  const payosApiKey = process.env.PAYOS_API_KEY?.trim() || '';
  const payosChecksumKey = process.env.PAYOS_CHECKSUM_KEY?.trim() || '';
  const payosBaseUrl = (
    process.env.PAYOS_BASE_URL?.trim() || 'https://api-merchant.payos.vn'
  ).replace(/\/+$/, '');
  const payosLiveConfigured = Boolean(payosClientId && payosApiKey && payosChecksumKey);

  const rawVnpayTmnCode = process.env.VNPAY_TMN_CODE?.trim() || '';
  const rawVnpayHashSecret = process.env.VNPAY_HASH_SECRET?.trim() || '';
  const rawVnpayApiUrl = process.env.VNPAY_API_URL?.trim() || '';
  const vnpayIsLiveConfigured = Boolean(rawVnpayTmnCode && rawVnpayHashSecret);
  const vnpayLiveApiEnabled = Boolean(
    vnpayIsLiveConfigured &&
      (process.env.VNPAY_LIVE_API?.trim().toLowerCase() === 'true' ||
        (rawVnpayApiUrl.length > 0 && rawVnpayHashSecret !== vnpayWebhookSecret)),
  );

  const rawMomoPartnerCode = process.env.MOMO_PARTNER_CODE?.trim() || '';
  const rawMomoAccessKey = process.env.MOMO_ACCESS_KEY?.trim() || '';
  const rawMomoSecretKey = process.env.MOMO_SECRET_KEY?.trim() || '';
  const momoIsLiveConfigured = Boolean(
    rawMomoPartnerCode && rawMomoAccessKey && rawMomoSecretKey,
  );

  const minioHost = process.env.MINIO_ENDPOINT?.trim() || '127.0.0.1';
  const minioPort = parsePort(process.env.MINIO_PORT, 9000, SERVICE_NAME);
  const minioUseSsl = parseBooleanEnv(process.env.MINIO_USE_SSL, false);
  const minioEndpointUrl = (
    process.env.MINIO_PUBLIC_URL?.trim() ||
    `${minioUseSsl ? 'https' : 'http'}://${minioHost}:${minioPort}`
  ).replace(/\/+$/, '');
  const minioAccessKey =
    process.env.MINIO_ROOT_USER?.trim() || process.env.MINIO_ACCESS_KEY?.trim() || 'atelier_minio';
  const rawMinioSecretKey =
    process.env.MINIO_ROOT_PASSWORD?.trim() || process.env.MINIO_SECRET_KEY?.trim() || '';
  const minioSecretKey = rawMinioSecretKey || DEV_DEFAULT_SECRETS.MINIO_ROOT_PASSWORD;
  const minioDocumentsBucket =
    process.env.MINIO_BUCKET_DOCUMENTS?.trim() || 'atelier-documents';
  const projectTmpRoot =
    process.env.TRYON_TMP_DIR?.trim() ||
    process.env.TEMP?.trim() ||
    path.resolve(process.cwd(), '.project-data/tmp');
  const localFallbackDir = path.join(projectTmpRoot, 'atelier-documents');

  const rawReceiptHmacSecret = process.env.RECEIPT_HMAC_SECRET?.trim() || '';
  const receiptHmacSecret =
    rawReceiptHmacSecret || DEV_DEFAULT_SECRETS.RECEIPT_HMAC_SECRET;

  if (isProd) {
    const violations: string[] = [];
    if (
      !rawInternalServiceSecret ||
      rawInternalServiceSecret === DEV_DEFAULT_SECRETS.INTERNAL_SERVICE_SECRET
    ) {
      violations.push('INTERNAL_SERVICE_SECRET');
    }
    if (
      !rawVietqrWebhookSecret ||
      rawVietqrWebhookSecret === DEV_DEFAULT_SECRETS.VIETQR_WEBHOOK_SECRET
    ) {
      violations.push('VIETQR_WEBHOOK_SECRET');
    }
    if (
      !rawVnpayWebhookSecret ||
      rawVnpayWebhookSecret === DEV_DEFAULT_SECRETS.VNPAY_WEBHOOK_SECRET
    ) {
      violations.push('VNPAY_WEBHOOK_SECRET');
    }
    if (
      !rawMomoWebhookSecret ||
      rawMomoWebhookSecret === DEV_DEFAULT_SECRETS.MOMO_WEBHOOK_SECRET
    ) {
      violations.push('MOMO_WEBHOOK_SECRET');
    }
    if (isInsecureSePayWebhookKey(rawSePayWebhookApiKey)) {
      violations.push('SEPAY_WEBHOOK_API_KEY');
    }
    if (
      !rawReceiptHmacSecret ||
      rawReceiptHmacSecret === DEV_DEFAULT_SECRETS.RECEIPT_HMAC_SECRET
    ) {
      violations.push('RECEIPT_HMAC_SECRET');
    }
    if (!database.configured || database.url.includes('Atelier_Pay2026!')) {
      violations.push(DATABASE_ENV_VAR);
    }
    if (!rawRedisUrl || rawRedisUrl.includes('Atelier_Redis2026!')) {
      violations.push('REDIS_URL');
    }
    if (!rawRabbitmqUrl || rawRabbitmqUrl.includes('Atelier_Mq2026!')) {
      violations.push('RABBITMQ_URL');
    }
    if (
      !rawMinioSecretKey ||
      rawMinioSecretKey === DEV_DEFAULT_SECRETS.MINIO_ROOT_PASSWORD
    ) {
      violations.push('MINIO_ROOT_PASSWORD');
    }
    if (
      !rawPreviewHmacSecret ||
      rawPreviewHmacSecret === DEV_DEFAULT_SECRETS.HERO_PREVIEW_HMAC_SECRET ||
      rawPreviewHmacSecret === rawInternalServiceSecret
    ) {
      violations.push('HERO_PREVIEW_HMAC_SECRET/RECEIPT_PREVIEW_HMAC_SECRET');
    }

    if (violations.length > 0) {
      throw new Error(
        `[SECURITY FAIL-CLOSED] ${SERVICE_NAME} refuses to start in production with missing or dev-default secrets: ${violations.join(', ')}`,
      );
    }
  }

  const rawEInvoiceProvider = (process.env.EINVOICE_PROVIDER?.trim() || 'SANDBOX_LOCAL').toUpperCase();
  const einvoiceProvider:
    | 'SANDBOX_LOCAL'
    | 'MISA_MEINVOICE'
    | 'VNPT_INVOICE'
    | 'VIETTEL_SINVOICE' =
    rawEInvoiceProvider === 'MISA_MEINVOICE' ||
    rawEInvoiceProvider === 'VNPT_INVOICE' ||
    rawEInvoiceProvider === 'VIETTEL_SINVOICE'
      ? rawEInvoiceProvider
      : 'SANDBOX_LOCAL';

  const rawVatRate = Number(process.env.EINVOICE_DEFAULT_VAT_RATE_PCT ?? '8');
  const defaultVatRatePct = [0, 5, 8, 10].includes(rawVatRate) ? rawVatRate : 8;

  return {
    serviceName: SERVICE_NAME,
    boundedContext: BOUNDED_CONTEXT,
    port: parsePort(process.env.PAYMENT_PROMO_PORT ?? process.env.PORT, DEFAULT_PORT, SERVICE_NAME),
    nodeEnv,
    corsAllowedOrigins: parseCorsOrigins(process.env.CORS_ALLOWED_ORIGINS),
    internalServiceSecret,
    storefrontPublicUrl,
    bffPublicUrl,
    database,
    infra: {
      redisUrl,
      redisConfigured: Boolean(rawRedisUrl),
      rabbitmqUrl,
      rabbitmqConfigured: Boolean(rawRabbitmqUrl),
    },
    upstreams: {
      orderRmaServiceUrl,
      inventoryServiceUrl,
      catalogLookbookServiceUrl,
      authCustomerServiceUrl,
      notifyReviewServiceUrl,
    },
    marketing: {
      previewHmacSecret,
      socialWebhookSecret,
      metaPageId,
      metaPageAccessToken,
      ollamaBaseUrl,
      ollamaModel,
    },
    webhookSecrets: {
      VIETQR: vietqrWebhookSecret,
      VNPAY: vnpayWebhookSecret,
      MOMO: momoWebhookSecret,
    },
    vietqrProvider,
    vietqr: {
      bankBin: process.env.VIETQR_BANK_BIN?.trim() || resolvedSePayBank.bankBin,
      accountNo: process.env.VIETQR_ACCOUNT_NO?.trim() || sepayAccountNo,
      accountName: process.env.VIETQR_ACCOUNT_NAME?.trim() || sepayAccountName,
    },
    sepay: {
      bankCode: resolvedSePayBank.bankCode,
      bankBin: resolvedSePayBank.bankBin,
      bankName: resolvedSePayBank.bankName,
      accountNo: sepayAccountNo,
      accountName: sepayAccountName,
      orderPrefix: sepayOrderPrefix,
      qrTemplate: sepayQrTemplate,
      webhookApiKey: sepayWebhookApiKey,
      webhookApiKeyConfigured: sepayWebhookApiKeyConfigured,
      apiToken: sepayApiToken,
      apiTokenConfigured: sepayApiTokenConfigured,
      apiBaseUrl: sepayApiBaseUrl,
      autoPollEnabled: sepayAutoPollEnabled,
      pollIntervalMs: sepayPollIntervalMs,
      isLiveConfigured: sepayIsLiveConfigured,
    },
    payos: {
      clientId: payosClientId,
      apiKey: payosApiKey,
      checksumKey: payosChecksumKey,
      baseUrl: payosBaseUrl,
      isLiveConfigured: payosLiveConfigured,
    },
    vnpay: {
      tmnCode: rawVnpayTmnCode || 'ATELIER01',
      hashSecret: rawVnpayHashSecret || vnpayWebhookSecret,
      paymentUrl:
        process.env.VNPAY_PAYMENT_URL?.trim() ||
        'https://sandbox.vnpayment.vn/paymentv2/vpcpay.html',
      apiUrl:
        rawVnpayApiUrl ||
        'https://sandbox.vnpayment.vn/merchant_webapi/api/transaction',
      returnUrl: process.env.VNPAY_RETURN_URL?.trim() || defaultReturnUrl,
      isLiveConfigured: vnpayIsLiveConfigured,
      liveApiEnabled: vnpayLiveApiEnabled,
    },
    momo: {
      partnerCode: rawMomoPartnerCode || 'ATELIER_MOMO',
      accessKey: rawMomoAccessKey || 'ATELIER_MOMO_ACCESS_KEY',
      secretKey: rawMomoSecretKey || momoWebhookSecret,
      apiUrl: (
        process.env.MOMO_API_URL?.trim() || 'https://test-payment.momo.vn'
      ).replace(/\/+$/, ''),
      redirectUrl: process.env.MOMO_REDIRECT_URL?.trim() || defaultReturnUrl,
      ipnUrl:
        process.env.MOMO_IPN_URL?.trim() || `${bffPublicUrl}/bff/v1/payments/momo/ipn`,
      isLiveConfigured: momoIsLiveConfigured,
    },
    minio: {
      endpointUrl: minioEndpointUrl,
      accessKey: minioAccessKey,
      secretKey: minioSecretKey,
      documentsBucket: minioDocumentsBucket,
      localFallbackDir,
    },
    receipts: {
      hmacSecret: receiptHmacSecret,
    },
    einvoice: {
      provider: einvoiceProvider,
      defaultVatRatePct,
      defaultSymbol: process.env.EINVOICE_DEFAULT_SYMBOL?.trim() || '1C26TTR',
      agencyDisplayName: process.env.AGENCY_DISPLAY_NAME?.trim() || 'TRYVIBE FASHION STORE',
      sellerTaxCode: process.env.EINVOICE_SELLER_TAX_CODE?.trim() || '0109998888',
      sellerLegalName:
        process.env.EINVOICE_SELLER_LEGAL_NAME?.trim() ||
        'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
      sellerAddress:
        process.env.EINVOICE_SELLER_ADDRESS?.trim() ||
        'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội, Việt Nam',
      sellerBankAccount:
        process.env.EINVOICE_SELLER_BANK_ACCOUNT?.trim() ||
        `${sepayAccountNo} (${sepayAccountName}) - Ngân hàng TMCP Quân đội (MB Bank)`,
      hotlinePhone: process.env.AGENCY_HOTLINE_PHONE?.trim() || '02438882026',
      billingEmail: process.env.AGENCY_BILLING_EMAIL?.trim() || 'billing@tryvibe.local',
      misa: {
        apiUrl: (process.env.MISA_EINVOICE_API_URL?.trim() || 'https://testapi.meinvoice.vn').replace(
          /\/+$/,
          '',
        ),
        appId: process.env.MISA_EINVOICE_APP_ID?.trim() || '',
        taxCode: process.env.MISA_EINVOICE_TAX_CODE?.trim() || '',
        username: process.env.MISA_EINVOICE_USERNAME?.trim() || '',
        password: process.env.MISA_EINVOICE_PASSWORD?.trim() || '',
      },
      vnpt: {
        apiUrl: (process.env.VNPT_EINVOICE_API_URL?.trim() || '').replace(/\/+$/, ''),
        account: process.env.VNPT_EINVOICE_ACCOUNT?.trim() || '',
        acPass: process.env.VNPT_EINVOICE_ACPASS?.trim() || '',
        username: process.env.VNPT_EINVOICE_USERNAME?.trim() || '',
        password: process.env.VNPT_EINVOICE_PASSWORD?.trim() || '',
      },
      viettel: {
        apiUrl: (
          process.env.VIETTEL_EINVOICE_API_URL?.trim() ||
          'https://api-vinvoice.viettel.vn/services/einvoiceapplication/api'
        ).replace(/\/+$/, ''),
        username: process.env.VIETTEL_EINVOICE_USERNAME?.trim() || '',
        password: process.env.VIETTEL_EINVOICE_PASSWORD?.trim() || '',
        supplierTaxCode: process.env.VIETTEL_EINVOICE_SUPPLIER_TAX_CODE?.trim() || '',
      },
    },
  };
}

export function resolveReceiptHmacSecret(config: PaymentPromoConfig): string {
  const configured =
    config.receipts?.hmacSecret?.trim() || process.env.RECEIPT_HMAC_SECRET?.trim() || '';
  if (isProductionRuntime(config.nodeEnv)) {
    return configured && configured !== DEV_DEFAULT_SECRETS.RECEIPT_HMAC_SECRET ? configured : '';
  }
  return configured || DEV_DEFAULT_SECRETS.RECEIPT_HMAC_SECRET;
}

export function resolveMinioDocumentsConfig(config: PaymentPromoConfig): NonNullable<PaymentPromoConfig['minio']> {
  if (config.minio) {
    return config.minio;
  }
  const projectTmpRoot =
    process.env.TRYON_TMP_DIR?.trim() ||
    process.env.TEMP?.trim() ||
    path.resolve(process.cwd(), '.project-data/tmp');
  const rawSecret =
    process.env.MINIO_ROOT_PASSWORD?.trim() || process.env.MINIO_SECRET_KEY?.trim() || '';
  const secretKey = isProductionRuntime(config.nodeEnv)
    ? rawSecret && rawSecret !== DEV_DEFAULT_SECRETS.MINIO_ROOT_PASSWORD
      ? rawSecret
      : ''
    : rawSecret || DEV_DEFAULT_SECRETS.MINIO_ROOT_PASSWORD;
  return {
    endpointUrl: 'http://127.0.0.1:9000',
    accessKey: process.env.MINIO_ROOT_USER?.trim() || 'atelier_minio',
    secretKey,
    documentsBucket: process.env.MINIO_BUCKET_DOCUMENTS?.trim() || 'atelier-documents',
    localFallbackDir: path.join(projectTmpRoot, 'atelier-documents'),
  };
}

export function resolveEInvoiceConfig(config: PaymentPromoConfig): NonNullable<PaymentPromoConfig['einvoice']> {
  if (config.einvoice) {
    return config.einvoice;
  }
  return {
    provider: 'SANDBOX_LOCAL',
    defaultVatRatePct: 8,
    defaultSymbol: '1C26TTR',
    agencyDisplayName: 'TRYVIBE FASHION STORE',
    sellerTaxCode: '0109998888',
    sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
    sellerAddress:
      'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội, Việt Nam',
    sellerBankAccount: '0000000000 (TRYVIBE FASHION STORE) - Ngân hàng TMCP Quân đội (MB Bank)',
    hotlinePhone: '02438882026',
    billingEmail: 'billing@tryvibe.local',
    misa: {
      apiUrl: 'https://testapi.meinvoice.vn',
      appId: '',
      taxCode: '',
      username: '',
      password: '',
    },
    vnpt: {
      apiUrl: '',
      account: '',
      acPass: '',
      username: '',
      password: '',
    },
    viettel: {
      apiUrl: 'https://api-vinvoice.viettel.vn/services/einvoiceapplication/api',
      username: '',
      password: '',
      supplierTaxCode: '',
    },
  };
}

export const PAYMENT_CONFIG_TOKEN = 'PAYMENT_CONFIG_TOKEN';
