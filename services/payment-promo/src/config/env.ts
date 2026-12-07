import * as path from 'node:path';
import { loadRootEnv } from '@atelier/db-client';
import { resolveSePayBankMeta } from '../payments/adapters/sepay-banks';

export const SERVICE_NAME = '@atelier/payment-promo';
export const BOUNDED_CONTEXT = 'payment-promo';
export const DEFAULT_PORT = 4007;
export const DATABASE_ENV_VAR = 'PAYMENT_DATABASE_URL';
export const EXPECTED_DATABASE_NAME = 'payment_db';
export const FREE_SHIP_THRESHOLD_VND = 2_000_000;

export type VietQrProviderPreference = 'sepay' | 'payos' | 'auto';

const DEFAULT_CORS_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:4000',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:4000',
  'https://localhost',
  'https://admin.localhost',
  'https://partner.localhost',
] as const;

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
    sellerTaxCode: string;
    sellerLegalName: string;
    sellerAddress: string;
    sellerBankAccount: string;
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

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port value "${raw}" for ${SERVICE_NAME}.`);
  }
  return parsed;
}

function parseCorsOrigins(raw: string | undefined): string[] {
  const merged = new Set<string>(DEFAULT_CORS_ORIGINS);
  if (raw && raw.trim() !== '') {
    for (const entry of raw.split(',')) {
      const cleaned = entry.trim().replace(/\/+$/, '');
      if (cleaned) {
        merged.add(cleaned);
      }
    }
  }
  return Array.from(merged);
}

export const DEV_DEFAULT_SECRETS = {
  INTERNAL_SERVICE_SECRET: 'Atelier_Internal_Svc_2026!',
  VIETQR_WEBHOOK_SECRET: 'Atelier_VietQR_Hmac_2026!',
  VNPAY_WEBHOOK_SECRET: 'Atelier_VNPay_Hmac_2026!',
  MOMO_WEBHOOK_SECRET: 'Atelier_MoMo_Hmac_2026!',
  SEPAY_WEBHOOK_API_KEY: 'Atelier_SePay_ApiKey_2026!',
  RECEIPT_HMAC_SECRET: 'Atelier_Receipt_Hmac_2026!',
} as const;

export function isAllowedCorsOrigin(
  origin: string | undefined,
  allowedOrigins: readonly string[],
  nodeEnv: string = process.env.NODE_ENV ?? 'development',
): boolean {
  if (!origin) {
    return true;
  }
  const normalized = origin.trim().replace(/\/+$/, '');
  if (allowedOrigins.includes(normalized)) {
    return true;
  }
  if (nodeEnv.trim().toLowerCase() === 'production') {
    return false;
  }
  if (/^https?:\/\/(localhost|127\.0\.0\.1):(3000|3001|4000|4007)$/i.test(normalized)) {
    return true;
  }
  if (/^https:\/\/([a-z0-9-]+\.)*localhost(:\d+)?$/i.test(normalized)) {
    return true;
  }
  return false;
}

function parseIsolatedDatabaseTarget(rawUrl: string | undefined): PaymentPromoConfig['database'] {
  const fallbackUrl =
    'postgresql://svc_payment:Atelier_Pay2026!@127.0.0.1:5432/payment_db?schema=public';
  if (!rawUrl || rawUrl.trim() === '') {
    return {
      envVar: DATABASE_ENV_VAR,
      url: fallbackUrl,
      configured: false,
      targetDatabase: EXPECTED_DATABASE_NAME,
      host: '127.0.0.1',
      port: 5432,
    };
  }
  const parsed = new URL(rawUrl);
  const dbName = parsed.pathname.replace(/^\//, '') || EXPECTED_DATABASE_NAME;
  return {
    envVar: DATABASE_ENV_VAR,
    url: rawUrl.trim(),
    configured: true,
    targetDatabase: dbName,
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port ? Number.parseInt(parsed.port, 10) : 5432,
  };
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

  const redisUrl =
    process.env.REDIS_URL?.trim() || 'redis://:Atelier_Redis2026!@127.0.0.1:6379';
  const rabbitmqUrl =
    process.env.RABBITMQ_URL?.trim() || 'amqp://atelier_mq:Atelier_Mq2026!@127.0.0.1:5672';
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
  const previewHmacSecret =
    process.env.HERO_PREVIEW_HMAC_SECRET?.trim() || internalServiceSecret;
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
    'TRYVIBE ATELIER';
  const sepayOrderPrefix =
    (process.env.SEPAY_ORDER_PREFIX?.trim() || 'TRYVIBE')
      .replace(/[^A-Za-z0-9]/g, '')
      .toUpperCase() || 'TRYVIBE';
  const sepayQrTemplate = process.env.SEPAY_QR_TEMPLATE?.trim() || 'compact';
  const rawSePayWebhookApiKey = process.env.SEPAY_WEBHOOK_API_KEY?.trim() || '';
  const sepayWebhookApiKey = rawSePayWebhookApiKey || 'Atelier_SePay_ApiKey_2026!';
  const sepayWebhookApiKeyConfigured = Boolean(rawSePayWebhookApiKey);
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
  const minioPort = parsePort(process.env.MINIO_PORT, 9000);
  const minioUseSsl = parseBooleanEnv(process.env.MINIO_USE_SSL, false);
  const minioEndpointUrl = (
    process.env.MINIO_PUBLIC_URL?.trim() ||
    `${minioUseSsl ? 'https' : 'http'}://${minioHost}:${minioPort}`
  ).replace(/\/+$/, '');
  const minioAccessKey =
    process.env.MINIO_ROOT_USER?.trim() || process.env.MINIO_ACCESS_KEY?.trim() || 'atelier_minio';
  const minioSecretKey =
    process.env.MINIO_ROOT_PASSWORD?.trim() ||
    process.env.MINIO_SECRET_KEY?.trim() ||
    'Atelier_Minio2026!';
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

  const nodeEnv = process.env.NODE_ENV ?? 'development';
  if (nodeEnv.trim().toLowerCase() === 'production') {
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
    if (
      !rawSePayWebhookApiKey ||
      rawSePayWebhookApiKey === DEV_DEFAULT_SECRETS.SEPAY_WEBHOOK_API_KEY
    ) {
      violations.push('SEPAY_WEBHOOK_API_KEY');
    }
    if (
      !rawReceiptHmacSecret ||
      rawReceiptHmacSecret === DEV_DEFAULT_SECRETS.RECEIPT_HMAC_SECRET
    ) {
      violations.push('RECEIPT_HMAC_SECRET');
    }

    if (violations.length > 0) {
      throw new Error(
        `[SECURITY FAIL-CLOSED] ${SERVICE_NAME} refuses to start in NODE_ENV=production with missing or dev-default secrets: ${violations.join(', ')}`,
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
    port: parsePort(process.env.PAYMENT_PROMO_PORT ?? process.env.PORT, DEFAULT_PORT),
    nodeEnv,
    corsAllowedOrigins: parseCorsOrigins(process.env.CORS_ALLOWED_ORIGINS),
    internalServiceSecret,
    storefrontPublicUrl,
    bffPublicUrl,
    database: parseIsolatedDatabaseTarget(process.env.PAYMENT_DATABASE_URL),
    infra: {
      redisUrl,
      redisConfigured: Boolean(process.env.REDIS_URL?.trim()),
      rabbitmqUrl,
      rabbitmqConfigured: Boolean(process.env.RABBITMQ_URL?.trim()),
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
      sellerTaxCode: process.env.EINVOICE_SELLER_TAX_CODE?.trim() || '0109998888',
      sellerLegalName:
        process.env.EINVOICE_SELLER_LEGAL_NAME?.trim() ||
        'CÔNG TY TNHH THỜI TRANG TRYVIBE ATELIER',
      sellerAddress:
        process.env.EINVOICE_SELLER_ADDRESS?.trim() ||
        'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội, Việt Nam',
      sellerBankAccount:
        process.env.EINVOICE_SELLER_BANK_ACCOUNT?.trim() ||
        `${sepayAccountNo} (${sepayAccountName}) - Ngân hàng TMCP Quân đội (MB Bank)`,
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
  return (
    config.receipts?.hmacSecret ||
    process.env.RECEIPT_HMAC_SECRET?.trim() ||
    'Atelier_Receipt_Hmac_2026!'
  );
}

export function resolveMinioDocumentsConfig(config: PaymentPromoConfig): NonNullable<PaymentPromoConfig['minio']> {
  if (config.minio) {
    return config.minio;
  }
  const projectTmpRoot =
    process.env.TRYON_TMP_DIR?.trim() ||
    process.env.TEMP?.trim() ||
    path.resolve(process.cwd(), '.project-data/tmp');
  return {
    endpointUrl: 'http://127.0.0.1:9000',
    accessKey: process.env.MINIO_ROOT_USER?.trim() || 'atelier_minio',
    secretKey: process.env.MINIO_ROOT_PASSWORD?.trim() || 'Atelier_Minio2026!',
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
    sellerTaxCode: '0109998888',
    sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE ATELIER',
    sellerAddress:
      'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội, Việt Nam',
    sellerBankAccount: '0000000000 (TRYVIBE ATELIER) - Ngân hàng TMCP Quân đội (MB Bank)',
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
