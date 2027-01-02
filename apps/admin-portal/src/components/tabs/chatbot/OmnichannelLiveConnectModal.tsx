'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { ErrorCode, formatDateTimeVi } from '@atelier/contracts';
import { AdminModalShell } from '@/components/AdminModalShell';
import {
  adminFetch,
  getBffBaseUrl,
  isSafeExternalHttpUrl,
  resolveAdminOAuthStartBaseUrl,
  type ApiFetchResult,
} from '@/lib/api-client';

export type OmnichannelLivePlatformKey =
  | 'FACEBOOK_MESSENGER'
  | 'ZALO_OA'
  | 'SHOPEE_SHOP'
  | 'TIKTOK_SHOP';

export type OmnichannelLiveRouteSlug =
  | 'facebook-messenger'
  | 'zalo-oa'
  | 'shopee'
  | 'tiktok-shop';

export type OmnichannelConnectorMode = 'LIVE_API' | 'UNCONFIGURED';

export type OmnichannelPlatformStatusTone = 'emerald' | 'amber' | 'stone';

export interface OmnichannelConnectorProbeSummaryDto {
  platform?: OmnichannelLivePlatformKey;
  ok: boolean;
  statusCode?: number | null;
  checkedAt: string;
  accountId: string | null;
  accountName: string | null;
  latencyMs: number;
  error: string | null;
}

export interface OmnichannelPlatformConnectorDto {
  platform: OmnichannelLivePlatformKey;
  routeSlug: OmnichannelLiveRouteSlug;
  mode: OmnichannelConnectorMode;
  inboundReady: boolean;
  outboundReady: boolean;
  webhookCallbackUrl: string;
  verifyTokenConfigured: boolean;
  verifyTokenHint: string | null;
  missingFieldsVi: string[];
  configuredFields: Record<string, boolean>;
  maskedHints: Record<string, string | null>;
  apiBaseUrl: string;
  connectedAccountId: string | null;
  connectedAccountName: string | null;
  oauthConnectedAt: string | null;
  tokenExpiresAt: string | null;
  persistedInVault: boolean;
  lastLiveInboundAt: string | null;
  lastLiveOutboundAt: string | null;
  lastProbeResult: OmnichannelConnectorProbeSummaryDto | null;
}

export interface OmnichannelConnectorsStatusDto {
  publicWebhookBaseUrl: string;
  persistedInVault: boolean;
  platforms: OmnichannelPlatformConnectorDto[];
}

export interface FacebookMessengerConnectorPatch {
  appId?: string;
  appSecret?: string;
  pageId?: string;
  pageAccessToken?: string;
  refreshToken?: string;
  verifyToken?: string;
  graphApiVersion?: string;
}

export interface ZaloOaConnectorPatch {
  oaId?: string;
  appId?: string;
  appSecret?: string;
  oaSecret?: string;
  accessToken?: string;
  refreshToken?: string;
}

export interface ShopeeShopConnectorPatch {
  partnerId?: string;
  partnerKey?: string;
  shopId?: string;
  accessToken?: string;
  refreshToken?: string;
  webhookSecret?: string;
  apiBaseUrl?: string;
}

export interface TiktokShopConnectorPatch {
  appKey?: string;
  appSecret?: string;
  shopCipher?: string;
  accessToken?: string;
  refreshToken?: string;
  webhookSecret?: string;
  apiBaseUrl?: string;
}

export interface UpdateOmnichannelConnectorsPayload {
  publicWebhookBaseUrl?: string;
  persistToVault?: boolean;
  persistToEnv?: boolean;
  facebookMessenger?: FacebookMessengerConnectorPatch;
  zaloOa?: ZaloOaConnectorPatch;
  shopeeShop?: ShopeeShopConnectorPatch;
  tiktokShop?: TiktokShopConnectorPatch;
}

export interface OmnichannelLiveFormState {
  publicWebhookBaseUrl: string;
  persistToVault: boolean;
  persistToEnv: boolean;
  facebookMessenger: {
    appId: string;
    appSecret: string;
    pageId: string;
    pageAccessToken: string;
    refreshToken: string;
    verifyToken: string;
    graphApiVersion: string;
  };
  zaloOa: {
    oaId: string;
    appId: string;
    appSecret: string;
    oaSecret: string;
    accessToken: string;
    refreshToken: string;
  };
  shopeeShop: {
    partnerId: string;
    partnerKey: string;
    shopId: string;
    accessToken: string;
    refreshToken: string;
    webhookSecret: string;
    apiBaseUrl: string;
  };
  tiktokShop: {
    appKey: string;
    appSecret: string;
    shopCipher: string;
    accessToken: string;
    refreshToken: string;
    webhookSecret: string;
    apiBaseUrl: string;
  };
}

export interface OmnichannelOAuthStartDto {
  platform: OmnichannelLivePlatformKey;
  routeSlug: OmnichannelLiveRouteSlug;
  authorizationUrl: string;
  redirectUri: string;
  state: string;
}

export interface OmnichannelOrderSyncSummaryDto {
  syncedCount: number;
  createdCount: number;
  updatedCount: number;
  skippedCount: number;
  messageVi: string;
}

export interface OmnichannelLiveConnectModalProps {
  open: boolean;
  initialPlatform?: OmnichannelLivePlatformKey;
  darkMode?: boolean;
  isSuperAdmin: boolean;
  mfaVerified?: boolean;
  onClose: () => void;
  onConfigUpdated?: (status: OmnichannelConnectorsStatusDto) => void;
  onNotify?: (payload: {
    kind: 'success' | 'error' | 'info';
    title?: string;
    message: string;
  }) => void;
}

export interface PlatformTabMeta {
  platform: OmnichannelLivePlatformKey;
  routeSlug: OmnichannelLiveRouteSlug;
  tabTitle: string;
  shortName: string;
  monogram: string;
  defaultApiBaseUrl: string;
  supportsOrderSync: boolean;
  consoleSetupHintVi: string;
}

export const OMNICHANNEL_LIVE_PLATFORM_TABS: readonly PlatformTabMeta[] = [
  {
    platform: 'FACEBOOK_MESSENGER',
    routeSlug: 'facebook-messenger',
    tabTitle: 'Fanpage Facebook Messenger',
    shortName: 'Facebook Messenger',
    monogram: 'FB',
    defaultApiBaseUrl: 'https://graph.facebook.com/v21.0',
    supportsOrderSync: false,
    consoleSetupHintVi:
      'Sao chép Đường dẫn nhận sự kiện và Khóa xác thực sự kiện dán vào trang quản trị ứng dụng Meta (mục Messenger -> Webhooks) để nhận tin nhắn khách hàng tức thì.',
  },
  {
    platform: 'ZALO_OA',
    routeSlug: 'zalo-oa',
    tabTitle: 'Tài khoản Zalo Official Account',
    shortName: 'Zalo Official Account',
    monogram: 'ZL',
    defaultApiBaseUrl: 'https://openapi.zalo.me',
    supportsOrderSync: false,
    consoleSetupHintVi:
      'Dán Đường dẫn nhận sự kiện vào trang quản trị Zalo Official Account (mục Cài đặt Webhook); hệ thống tự động xoay vòng gia hạn khóa truy cập trước khi hết hạn.',
  },
  {
    platform: 'SHOPEE_SHOP',
    routeSlug: 'shopee',
    tabTitle: 'Gian hàng Shopee',
    shortName: 'Shopee',
    monogram: 'SP',
    defaultApiBaseUrl: 'https://partner.shopeemobile.com',
    supportsOrderSync: true,
    consoleSetupHintVi:
      'Bật tính năng đẩy sự kiện tin nhắn và đơn hàng trên cổng đối tác Shopee trỏ về Đường dẫn nhận sự kiện bên dưới; đơn hàng mới tự động trừ tồn kho thực tế.',
  },
  {
    platform: 'TIKTOK_SHOP',
    routeSlug: 'tiktok-shop',
    tabTitle: 'Gian hàng TikTok Shop',
    shortName: 'TikTok Shop',
    monogram: 'TT',
    defaultApiBaseUrl: 'https://open-api.tiktokglobalshop.com',
    supportsOrderSync: true,
    consoleSetupHintVi:
      'Đăng ký Đường dẫn nhận sự kiện tin nhắn và đơn hàng trên trung tâm đối tác TikTok Shop; hệ thống tự động đồng bộ đơn, phí sàn và hoa hồng nhà sáng tạo.',
  },
] as const;

export interface CredentialFieldDescriptor {
  formGroup:
    | 'facebookMessenger'
    | 'zaloOa'
    | 'shopeeShop'
    | 'tiktokShop';
  fieldKey: string;
  aliasKeys: readonly string[];
  labelVi: string;
  secret: boolean;
  requiredForLive: boolean;
  fallbackPlaceholder: string;
}

export const PLATFORM_CREDENTIAL_FIELDS: Readonly<
  Record<OmnichannelLivePlatformKey, readonly CredentialFieldDescriptor[]>
> = {
  FACEBOOK_MESSENGER: [
    {
      formGroup: 'facebookMessenger',
      fieldKey: 'appId',
      aliasKeys: ['appId'],
      labelVi: 'Mã ứng dụng (App ID / Partner ID)',
      secret: false,
      requiredForLive: false,
      fallbackPlaceholder: 'VD: 918273645019283',
    },
    {
      formGroup: 'facebookMessenger',
      fieldKey: 'appSecret',
      aliasKeys: ['appSecret'],
      labelVi: 'Khóa bí mật ứng dụng (App Secret / Partner Key)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Dán Khóa bí mật ứng dụng Meta',
    },
    {
      formGroup: 'facebookMessenger',
      fieldKey: 'pageAccessToken',
      aliasKeys: ['pageAccessToken', 'accessToken'],
      labelVi: 'Mã truy cập (Access Token)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Dán Mã truy cập Fanpage hoặc bấm Đăng nhập OAuth',
    },
    {
      formGroup: 'facebookMessenger',
      fieldKey: 'refreshToken',
      aliasKeys: ['refreshToken'],
      labelVi: 'Mã gia hạn tự động (Refresh Token)',
      secret: true,
      requiredForLive: false,
      fallbackPlaceholder: 'Tự động điền khi đăng nhập OAuth (tùy chọn)',
    },
    {
      formGroup: 'facebookMessenger',
      fieldKey: 'pageId',
      aliasKeys: ['pageId', 'accountId'],
      labelVi: 'Mã Trang / Cửa hàng (Page ID / OA ID / Shop ID)',
      secret: false,
      requiredForLive: false,
      fallbackPlaceholder: 'VD: 108294719283741',
    },
    {
      formGroup: 'facebookMessenger',
      fieldKey: 'verifyToken',
      aliasKeys: ['verifyToken', 'webhookSecret'],
      labelVi: 'Khóa xác thực sự kiện (Webhook Secret / Verify Token)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Nhập chuỗi xác thực khớp với trang quản trị Meta',
    },
  ],
  ZALO_OA: [
    {
      formGroup: 'zaloOa',
      fieldKey: 'appId',
      aliasKeys: ['appId'],
      labelVi: 'Mã ứng dụng (App ID / Partner ID)',
      secret: false,
      requiredForLive: true,
      fallbackPlaceholder: 'VD: 3819204718293041234',
    },
    {
      formGroup: 'zaloOa',
      fieldKey: 'appSecret',
      aliasKeys: ['appSecret'],
      labelVi: 'Khóa bí mật ứng dụng (App Secret / Partner Key)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Dán Khóa bí mật ứng dụng Zalo',
    },
    {
      formGroup: 'zaloOa',
      fieldKey: 'accessToken',
      aliasKeys: ['accessToken'],
      labelVi: 'Mã truy cập (Access Token)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Dán Mã truy cập Zalo OA hoặc bấm Đăng nhập OAuth',
    },
    {
      formGroup: 'zaloOa',
      fieldKey: 'refreshToken',
      aliasKeys: ['refreshToken'],
      labelVi: 'Mã gia hạn tự động (Refresh Token)',
      secret: true,
      requiredForLive: false,
      fallbackPlaceholder: 'Dán Mã gia hạn tự động Zalo OA',
    },
    {
      formGroup: 'zaloOa',
      fieldKey: 'oaId',
      aliasKeys: ['oaId', 'accountId'],
      labelVi: 'Mã Trang / Cửa hàng (Page ID / OA ID / Shop ID)',
      secret: false,
      requiredForLive: false,
      fallbackPlaceholder: 'VD: 4029183746501928374',
    },
    {
      formGroup: 'zaloOa',
      fieldKey: 'oaSecret',
      aliasKeys: ['oaSecret', 'webhookSecret', 'verifyToken'],
      labelVi: 'Khóa xác thực sự kiện (Webhook Secret / Verify Token)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Dán Khóa xác thực sự kiện Zalo OA',
    },
  ],
  SHOPEE_SHOP: [
    {
      formGroup: 'shopeeShop',
      fieldKey: 'partnerId',
      aliasKeys: ['partnerId', 'appId'],
      labelVi: 'Mã ứng dụng (App ID / Partner ID)',
      secret: false,
      requiredForLive: true,
      fallbackPlaceholder: 'VD: 2008419',
    },
    {
      formGroup: 'shopeeShop',
      fieldKey: 'partnerKey',
      aliasKeys: ['partnerKey', 'appSecret'],
      labelVi: 'Khóa bí mật ứng dụng (App Secret / Partner Key)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Dán Khóa đối tác Shopee',
    },
    {
      formGroup: 'shopeeShop',
      fieldKey: 'accessToken',
      aliasKeys: ['accessToken'],
      labelVi: 'Mã truy cập (Access Token)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Dán Mã truy cập gian hàng hoặc bấm Đăng nhập OAuth',
    },
    {
      formGroup: 'shopeeShop',
      fieldKey: 'refreshToken',
      aliasKeys: ['refreshToken'],
      labelVi: 'Mã gia hạn tự động (Refresh Token)',
      secret: true,
      requiredForLive: false,
      fallbackPlaceholder: 'Dán Mã gia hạn tự động Shopee',
    },
    {
      formGroup: 'shopeeShop',
      fieldKey: 'shopId',
      aliasKeys: ['shopId', 'accountId'],
      labelVi: 'Mã Trang / Cửa hàng (Page ID / OA ID / Shop ID)',
      secret: false,
      requiredForLive: true,
      fallbackPlaceholder: 'VD: 819204712',
    },
    {
      formGroup: 'shopeeShop',
      fieldKey: 'webhookSecret',
      aliasKeys: ['webhookSecret', 'verifyToken', 'partnerKey'],
      labelVi: 'Khóa xác thực sự kiện (Webhook Secret / Verify Token)',
      secret: true,
      requiredForLive: false,
      fallbackPlaceholder: 'Để trống nếu dùng chung Khóa bí mật ứng dụng Shopee',
    },
  ],
  TIKTOK_SHOP: [
    {
      formGroup: 'tiktokShop',
      fieldKey: 'appKey',
      aliasKeys: ['appKey', 'appId'],
      labelVi: 'Mã ứng dụng (App ID / Partner ID)',
      secret: false,
      requiredForLive: true,
      fallbackPlaceholder: 'VD: 6abc91def0234',
    },
    {
      formGroup: 'tiktokShop',
      fieldKey: 'appSecret',
      aliasKeys: ['appSecret'],
      labelVi: 'Khóa bí mật ứng dụng (App Secret / Partner Key)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Dán Khóa bí mật ứng dụng TikTok Shop',
    },
    {
      formGroup: 'tiktokShop',
      fieldKey: 'accessToken',
      aliasKeys: ['accessToken'],
      labelVi: 'Mã truy cập (Access Token)',
      secret: true,
      requiredForLive: true,
      fallbackPlaceholder: 'Dán Mã truy cập TikTok Shop hoặc bấm Đăng nhập OAuth',
    },
    {
      formGroup: 'tiktokShop',
      fieldKey: 'refreshToken',
      aliasKeys: ['refreshToken'],
      labelVi: 'Mã gia hạn tự động (Refresh Token)',
      secret: true,
      requiredForLive: false,
      fallbackPlaceholder: 'Dán Mã gia hạn tự động TikTok Shop',
    },
    {
      formGroup: 'tiktokShop',
      fieldKey: 'shopCipher',
      aliasKeys: ['shopCipher', 'shopId', 'accountId'],
      labelVi: 'Mã Trang / Cửa hàng (Page ID / OA ID / Shop ID)',
      secret: false,
      requiredForLive: true,
      fallbackPlaceholder: 'Nhập mã định danh cửa hàng TikTok Shop',
    },
    {
      formGroup: 'tiktokShop',
      fieldKey: 'webhookSecret',
      aliasKeys: ['webhookSecret', 'verifyToken', 'appSecret'],
      labelVi: 'Khóa xác thực sự kiện (Webhook Secret / Verify Token)',
      secret: true,
      requiredForLive: false,
      fallbackPlaceholder: 'Để trống nếu dùng chung Khóa bí mật ứng dụng TikTok Shop',
    },
  ],
};

export function createEmptyOmnichannelLiveFormState(
  publicWebhookBaseUrl = '',
): OmnichannelLiveFormState {
  return {
    publicWebhookBaseUrl,
    persistToVault: true,
    persistToEnv: false,
    facebookMessenger: {
      appId: '',
      appSecret: '',
      pageId: '',
      pageAccessToken: '',
      refreshToken: '',
      verifyToken: '',
      graphApiVersion: '',
    },
    zaloOa: {
      oaId: '',
      appId: '',
      appSecret: '',
      oaSecret: '',
      accessToken: '',
      refreshToken: '',
    },
    shopeeShop: {
      partnerId: '',
      partnerKey: '',
      shopId: '',
      accessToken: '',
      refreshToken: '',
      webhookSecret: '',
      apiBaseUrl: '',
    },
    tiktokShop: {
      appKey: '',
      appSecret: '',
      shopCipher: '',
      accessToken: '',
      refreshToken: '',
      webhookSecret: '',
      apiBaseUrl: '',
    },
  };
}

function isLocalhostHttpUrl(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return true;
  return /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(
    trimmed,
  );
}

export function detectEffectivePublicWebhookBaseUrl(
  configuredOrServerBaseUrl?: string | null,
  browserOrigin?: string | null,
): {
  baseUrl: string;
  isHttpsPublic: boolean;
  sourceLabelVi: string;
} {
  const cleanConfigured = (configuredOrServerBaseUrl ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (cleanConfigured.startsWith('https://') && !isLocalhostHttpUrl(cleanConfigured)) {
    return {
      baseUrl: cleanConfigured,
      isHttpsPublic: true,
      sourceLabelVi: 'Đã nhận diện tên miền HTTPS công khai từ Két sắt cấu hình',
    };
  }

  const resolvedBrowser =
    (browserOrigin ?? '').trim().replace(/\/+$/, '') ||
    (typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin.replace(/\/+$/, '')
      : '');
  if (resolvedBrowser.startsWith('https://') && !isLocalhostHttpUrl(resolvedBrowser)) {
    return {
      baseUrl: resolvedBrowser,
      isHttpsPublic: true,
      sourceLabelVi: 'Tự động nhận diện từ tên miền HTTPS đang truy cập',
    };
  }

  if (cleanConfigured.length > 0) {
    return {
      baseUrl: cleanConfigured,
      isHttpsPublic: cleanConfigured.startsWith('https://'),
      sourceLabelVi: 'Đang chạy trên địa chỉ máy trạm nội bộ',
    };
  }

  return {
    baseUrl: resolvedBrowser || 'http://127.0.0.1:4000',
    isHttpsPublic: false,
    sourceLabelVi: 'Đang chạy trên máy cục bộ (cần mở qua tên miền HTTPS khi đăng ký lên hãng)',
  };
}

export function computeCanonicalOmnichannelWebhookUrl(
  publicWebhookBaseUrl: string | null | undefined,
  routeSlug: OmnichannelLiveRouteSlug,
  serverFallbackUrl?: string | null,
): string {
  const cleanBase = (publicWebhookBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (cleanBase.length > 0) {
    return `${cleanBase}/api/v1/webhooks/omnichannel/${routeSlug}`;
  }
  const cleanFallback = (serverFallbackUrl ?? '').trim();
  if (cleanFallback.length > 0) {
    return cleanFallback;
  }
  return `http://127.0.0.1:4000/api/v1/webhooks/omnichannel/${routeSlug}`;
}

export function maskOmnichannelAccountIdVi(
  accountId?: string | null,
): string | null {
  const clean = (accountId ?? '').trim();
  if (!clean) return null;
  if (clean.includes('••••')) return clean;
  if (clean.length <= 4) return `#${clean}`;
  return `#••••${clean.slice(-4)}`;
}

export function resolveOmnichannelPlatformStatusVi(
  connector?: Pick<
    OmnichannelPlatformConnectorDto,
    'mode' | 'inboundReady' | 'outboundReady' | 'configuredFields'
  > | null,
): {
  code: 'CONNECTED' | 'PARTIAL' | 'DISCONNECTED';
  labelVi: 'Đã kết nối trực tuyến' | 'Chờ hoàn tất khóa' | 'Chưa kết nối';
  tone: OmnichannelPlatformStatusTone;
} {
  if (!connector) {
    return {
      code: 'DISCONNECTED',
      labelVi: 'Chưa kết nối',
      tone: 'stone',
    };
  }
  if (
    connector.mode === 'LIVE_API' ||
    (connector.inboundReady && connector.outboundReady)
  ) {
    return {
      code: 'CONNECTED',
      labelVi: 'Đã kết nối trực tuyến',
      tone: 'emerald',
    };
  }
  const hasAnyConfigured =
    connector.inboundReady ||
    connector.outboundReady ||
    Object.values(connector.configuredFields ?? {}).some(Boolean);
  if (hasAnyConfigured) {
    return {
      code: 'PARTIAL',
      labelVi: 'Chờ hoàn tất khóa',
      tone: 'amber',
    };
  }
  return {
    code: 'DISCONNECTED',
    labelVi: 'Chưa kết nối',
    tone: 'stone',
  };
}

function compactNonEmptyFields<T extends Record<string, string>>(
  input: T,
): Partial<T> | undefined {
  const out: Partial<T> = {};
  let count = 0;
  for (const [key, rawValue] of Object.entries(input)) {
    const trimmed = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (trimmed.length > 0 && !trimmed.includes('••••')) {
      (out as Record<string, string>)[key] = trimmed;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

/**
 * Builds the `PUT /api/v1/admin/omnichannel/connectors` request body.
 * Blank or masked (`••••`) inputs are strictly omitted so existing encrypted
 * AES-256-GCM secrets in PostgreSQL 16 are preserved without overwrite.
 */
export function buildUpdateOmnichannelConnectorsPayload(
  form: OmnichannelLiveFormState,
): UpdateOmnichannelConnectorsPayload {
  const payload: UpdateOmnichannelConnectorsPayload = {
    persistToVault: form.persistToVault !== false,
    persistToEnv: Boolean(form.persistToEnv),
  };

  const cleanBaseUrl = form.publicWebhookBaseUrl.trim().replace(/\/+$/, '');
  if (cleanBaseUrl.length > 0) {
    payload.publicWebhookBaseUrl = cleanBaseUrl;
  }

  const fb = compactNonEmptyFields(form.facebookMessenger);
  if (fb) payload.facebookMessenger = fb;

  const zalo = compactNonEmptyFields(form.zaloOa);
  if (zalo) payload.zaloOa = zalo;

  const shopee = compactNonEmptyFields(form.shopeeShop);
  if (shopee) payload.shopeeShop = shopee;

  const tiktok = compactNonEmptyFields(form.tiktokShop);
  if (tiktok) payload.tiktokShop = tiktok;

  return payload;
}

export function hasTypedCredentialOverrides(
  form: OmnichannelLiveFormState,
  loadedBaseUrl: string,
): boolean {
  const cleanCurrentBase = form.publicWebhookBaseUrl.trim().replace(/\/+$/, '');
  const cleanLoadedBase = loadedBaseUrl.trim().replace(/\/+$/, '');
  if (cleanCurrentBase !== cleanLoadedBase && cleanCurrentBase.length > 0) {
    return true;
  }
  return Boolean(
    compactNonEmptyFields(form.facebookMessenger) ||
      compactNonEmptyFields(form.zaloOa) ||
      compactNonEmptyFields(form.shopeeShop) ||
      compactNonEmptyFields(form.tiktokShop),
  );
}

export function resolveConnectorFieldHint(
  connector: OmnichannelPlatformConnectorDto | null | undefined,
  fieldKey: string,
  aliasKeyOrList?: string | readonly string[],
): { configured: boolean; maskedHint: string | null } {
  if (!connector) {
    return { configured: false, maskedHint: null };
  }
  const aliases = Array.isArray(aliasKeyOrList)
    ? aliasKeyOrList
    : typeof aliasKeyOrList === 'string' && aliasKeyOrList.trim().length > 0
      ? [aliasKeyOrList]
      : [];
  const candidateKeys = [fieldKey, ...aliases];

  let candidateHint: string | null = null;
  for (const key of candidateKeys) {
    const val = connector.maskedHints?.[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      candidateHint = val.trim();
      break;
    }
  }
  if (!candidateHint && fieldKey === 'verifyToken') {
    candidateHint = connector.verifyTokenHint;
  }

  let configuredFlag: boolean | undefined;
  for (const key of candidateKeys) {
    if (typeof connector.configuredFields?.[key] === 'boolean') {
      configuredFlag = connector.configuredFields[key];
      if (configuredFlag) break;
    }
  }
  if (configuredFlag === undefined && fieldKey === 'verifyToken') {
    configuredFlag = connector.verifyTokenConfigured;
  }

  const configured =
    typeof configuredFlag === 'boolean'
      ? configuredFlag
      : Boolean(candidateHint);

  return { configured, maskedHint: candidateHint };
}

export function buildOmnichannelEnvPlaceholderVi(options: {
  configured: boolean;
  maskedHint: string | null;
  fallbackPlaceholder: string;
}): string {
  const hint = options.maskedHint?.trim() || null;
  if (hint) {
    return `Đã lưu trong Két sắt bảo mật: ${hint} — để trống nếu giữ nguyên`;
  }
  if (options.configured) {
    return 'Đã lưu trong Két sắt bảo mật — để trống nếu giữ nguyên';
  }
  return options.fallbackPlaceholder;
}

function sanitizeUserMessageVi(raw: string | null | undefined, fallbackVi: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallbackVi;
  if (/^[A-Z0-9_]{8,}$/.test(trimmed)) {
    return fallbackVi;
  }
  const cleaned = trimmed
    .replace(/\b[A-Z]+(?:_[A-Z0-9]+){2,}\b/g, 'khóa kết nối')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallbackVi;
}

export function formatOmnichannelProbeBannerVi(
  probe: OmnichannelConnectorProbeSummaryDto | null | undefined,
): {
  visible: boolean;
  ok: boolean;
  messageVi: string;
  checkedAt: string | null;
} {
  if (!probe) {
    return { visible: false, ok: false, messageVi: '', checkedAt: null };
  }
  const latencyMs =
    typeof probe.latencyMs === 'number' && Number.isFinite(probe.latencyMs)
      ? Math.max(0, Math.round(probe.latencyMs))
      : 0;

  if (probe.ok) {
    const accountName =
      probe.accountName?.trim() || 'Tài khoản chính thức đã xác thực';
    const accountId = probe.accountId?.trim() || 'TRUC-TUYEN';
    return {
      visible: true,
      ok: true,
      messageVi: `Đã xác thực kết nối thật với Fanpage / OA / Cửa hàng: ${accountName} (#${accountId}) · ${latencyMs} ms`,
      checkedAt: probe.checkedAt || null,
    };
  }

  const statusSuffix =
    typeof probe.statusCode === 'number' && probe.statusCode > 0
      ? ` (HTTP ${probe.statusCode})`
      : '';
  const exactError = sanitizeUserMessageVi(
    probe.error,
    'Chưa thể xác thực khóa kết nối với máy chủ nền tảng đối tác.',
  );

  return {
    visible: true,
    ok: false,
    messageVi: `Kiểm tra kết nối trực tuyến chưa thành công${statusSuffix}: ${exactError}`,
    checkedAt: probe.checkedAt || null,
  };
}

const EXTERNAL_OMNICHANNEL_SET = new Set<string>([
  'FACEBOOK_MESSENGER',
  'ZALO_OA',
  'SHOPEE_SHOP',
  'TIKTOK_SHOP',
]);

export function resolveExternalSessionLiveOriginBadge(session: {
  sourcePlatform?: string | null;
  isSandboxSimulation?: boolean | null;
}): {
  visible: boolean;
  mode: 'LIVE' | 'TEST' | null;
  label: 'Trực tuyến' | 'Mô phỏng' | '';
  titleVi: string;
} {
  const normalizedPlatform = (session.sourcePlatform ?? '')
    .trim()
    .toUpperCase();
  if (!EXTERNAL_OMNICHANNEL_SET.has(normalizedPlatform)) {
    return {
      visible: false,
      mode: null,
      label: '',
      titleVi: '',
    };
  }
  if (session.isSandboxSimulation === true) {
    return {
      visible: true,
      mode: 'TEST',
      label: 'Mô phỏng',
      titleVi: 'Phiên kiểm tra mô phỏng chữ ký nhận tin nhắn nội bộ',
    };
  }
  return {
    visible: true,
    mode: 'LIVE',
    label: 'Trực tuyến',
    titleVi: 'Phiên tin nhắn trực tuyến từ mạng xã hội hoặc sàn thương mại điện tử',
  };
}

function unwrapEnvelopePayload(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  if (
    obj.data &&
    typeof obj.data === 'object' &&
    !Array.isArray(obj.data)
  ) {
    const inner = obj.data as Record<string, unknown>;
    if (
      inner.data &&
      typeof inner.data === 'object' &&
      !Array.isArray(inner.data)
    ) {
      return inner.data as Record<string, unknown>;
    }
    return inner;
  }
  return obj;
}

function normalizeProbeSummary(
  raw: unknown,
  fallbackPlatform?: OmnichannelLivePlatformKey,
): OmnichannelConnectorProbeSummaryDto | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const item = raw as Record<string, unknown>;
  if (typeof item.ok !== 'boolean') {
    return null;
  }
  const platformRaw =
    typeof item.platform === 'string'
      ? (item.platform.trim().toUpperCase() as OmnichannelLivePlatformKey)
      : fallbackPlatform;
  return {
    ...(platformRaw ? { platform: platformRaw } : {}),
    ok: item.ok,
    statusCode:
      typeof item.statusCode === 'number' && Number.isFinite(item.statusCode)
        ? item.statusCode
        : null,
    checkedAt:
      typeof item.checkedAt === 'string' && item.checkedAt.trim().length > 0
        ? item.checkedAt
        : new Date().toISOString(),
    accountId:
      typeof item.accountId === 'string' && item.accountId.trim().length > 0
        ? item.accountId.trim()
        : null,
    accountName:
      typeof item.accountName === 'string' && item.accountName.trim().length > 0
        ? item.accountName.trim()
        : null,
    latencyMs:
      typeof item.latencyMs === 'number' && Number.isFinite(item.latencyMs)
        ? Math.max(0, Math.round(item.latencyMs))
        : 0,
    error:
      typeof item.error === 'string' && item.error.trim().length > 0
        ? item.error.trim()
        : null,
  };
}

export function normalizeOmnichannelProbeResponse(
  raw: unknown,
  fallbackPlatform?: OmnichannelLivePlatformKey,
): OmnichannelConnectorProbeSummaryDto {
  const payload = unwrapEnvelopePayload(raw);
  return (
    normalizeProbeSummary(payload, fallbackPlatform) ?? {
      ...(fallbackPlatform ? { platform: fallbackPlatform } : {}),
      ok: false,
      statusCode: null,
      checkedAt: new Date().toISOString(),
      accountId: null,
      accountName: null,
      latencyMs: 0,
      error: 'Phản hồi kiểm tra kết nối không hợp lệ.',
    }
  );
}

function toBooleanRecord(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] = Boolean(v);
  }
  return out;
}

function toNullableStringRecord(raw: unknown): Record<string, string | null> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    out[k] =
      typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
  }
  return out;
}

function computeMissingFieldsVi(
  platform: OmnichannelLivePlatformKey,
  configuredFields: Record<string, boolean>,
  maskedHints: Record<string, string | null>,
  verifyTokenConfigured: boolean,
  verifyTokenHint: string | null,
): string[] {
  const tempConnector = {
    configuredFields,
    maskedHints,
    verifyTokenConfigured,
    verifyTokenHint,
  } as OmnichannelPlatformConnectorDto;

  const missing: string[] = [];
  for (const field of PLATFORM_CREDENTIAL_FIELDS[platform]) {
    if (!field.requiredForLive) continue;
    const { configured } = resolveConnectorFieldHint(
      tempConnector,
      field.fieldKey,
      field.aliasKeys,
    );
    if (!configured) {
      missing.push(field.labelVi);
    }
  }
  return missing;
}

export function normalizeOmnichannelConnectorsResponse(
  raw: unknown,
): OmnichannelConnectorsStatusDto {
  const payload = unwrapEnvelopePayload(raw);
  const publicWebhookBaseUrl =
    typeof payload.publicWebhookBaseUrl === 'string'
      ? payload.publicWebhookBaseUrl.trim().replace(/\/+$/, '')
      : '';
  const persistedInVault = payload.persistedInVault !== false;

  const rawPlatforms = Array.isArray(payload.platforms)
    ? (payload.platforms as Array<Record<string, unknown>>)
    : [];

  const byPlatform = new Map<
    OmnichannelLivePlatformKey,
    Record<string, unknown>
  >();
  for (const entry of rawPlatforms) {
    if (!entry || typeof entry !== 'object') continue;
    const key =
      typeof entry.platform === 'string'
        ? (entry.platform.trim().toUpperCase() as OmnichannelLivePlatformKey)
        : null;
    if (key && EXTERNAL_OMNICHANNEL_SET.has(key)) {
      byPlatform.set(key, entry);
    }
  }

  const platforms: OmnichannelPlatformConnectorDto[] =
    OMNICHANNEL_LIVE_PLATFORM_TABS.map((meta) => {
      const entry = byPlatform.get(meta.platform);
      const routeSlug =
        typeof entry?.routeSlug === 'string' &&
        (entry.routeSlug === 'facebook-messenger' ||
          entry.routeSlug === 'zalo-oa' ||
          entry.routeSlug === 'shopee' ||
          entry.routeSlug === 'tiktok-shop')
          ? entry.routeSlug
          : meta.routeSlug;

      const mode: OmnichannelConnectorMode =
        entry?.mode === 'LIVE_API' ? 'LIVE_API' : 'UNCONFIGURED';
      const configuredFields = toBooleanRecord(entry?.configuredFields);
      const maskedHints = toNullableStringRecord(entry?.maskedHints);
      const verifyTokenConfigured = Boolean(entry?.verifyTokenConfigured);
      const verifyTokenHint =
        typeof entry?.verifyTokenHint === 'string' &&
        entry.verifyTokenHint.trim().length > 0
          ? entry.verifyTokenHint.trim()
          : null;

      const missingFieldsVi =
        mode === 'LIVE_API'
          ? []
          : computeMissingFieldsVi(
              meta.platform,
              configuredFields,
              maskedHints,
              verifyTokenConfigured,
              verifyTokenHint,
            );

      const rawCallbackUrl =
        typeof entry?.webhookCallbackUrl === 'string' &&
        entry.webhookCallbackUrl.trim().length > 0
          ? entry.webhookCallbackUrl.trim()
          : null;

      const lastProbeResult = normalizeProbeSummary(
        entry?.lastProbeResult,
        meta.platform,
      );

      const connectedAccountName =
        (typeof entry?.connectedAccountName === 'string' &&
        entry.connectedAccountName.trim().length > 0
          ? entry.connectedAccountName.trim()
          : null) ??
        lastProbeResult?.accountName ??
        null;

      const connectedAccountId =
        (typeof entry?.connectedAccountId === 'string' &&
        entry.connectedAccountId.trim().length > 0
          ? entry.connectedAccountId.trim()
          : null) ??
        lastProbeResult?.accountId ??
        null;

      return {
        platform: meta.platform,
        routeSlug,
        mode,
        inboundReady: Boolean(entry?.inboundReady),
        outboundReady: Boolean(entry?.outboundReady),
        webhookCallbackUrl: computeCanonicalOmnichannelWebhookUrl(
          publicWebhookBaseUrl,
          routeSlug,
          rawCallbackUrl,
        ),
        verifyTokenConfigured,
        verifyTokenHint,
        missingFieldsVi,
        configuredFields,
        maskedHints,
        apiBaseUrl:
          typeof entry?.apiBaseUrl === 'string' &&
          entry.apiBaseUrl.trim().length > 0
            ? entry.apiBaseUrl.trim()
            : meta.defaultApiBaseUrl,
        connectedAccountId,
        connectedAccountName,
        oauthConnectedAt:
          typeof entry?.oauthConnectedAt === 'string' &&
          entry.oauthConnectedAt.trim().length > 0
            ? entry.oauthConnectedAt.trim()
            : null,
        tokenExpiresAt:
          typeof entry?.tokenExpiresAt === 'string' &&
          entry.tokenExpiresAt.trim().length > 0
            ? entry.tokenExpiresAt.trim()
            : null,
        persistedInVault:
          typeof entry?.persistedInVault === 'boolean'
            ? entry.persistedInVault
            : persistedInVault,
        lastLiveInboundAt:
          typeof entry?.lastLiveInboundAt === 'string' &&
          entry.lastLiveInboundAt.trim().length > 0
            ? entry.lastLiveInboundAt
            : null,
        lastLiveOutboundAt:
          typeof entry?.lastLiveOutboundAt === 'string' &&
          entry.lastLiveOutboundAt.trim().length > 0
            ? entry.lastLiveOutboundAt
            : null,
        lastProbeResult,
      };
    });

  return {
    publicWebhookBaseUrl,
    persistedInVault,
    platforms,
  };
}

export async function fetchAdminOmnichannelConnectors(): Promise<
  ApiFetchResult<OmnichannelConnectorsStatusDto>
> {
  const res = await adminFetch<unknown>(
    '/api/v1/admin/omnichannel/connectors',
  );
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: res.error,
      headers: res.headers,
    };
  }
  return {
    ok: true,
    status: res.status,
    data: normalizeOmnichannelConnectorsResponse(res.data),
    error: null,
    headers: res.headers,
  };
}

export async function updateAdminOmnichannelConnectors(
  payload: UpdateOmnichannelConnectorsPayload,
): Promise<ApiFetchResult<OmnichannelConnectorsStatusDto>> {
  const res = await adminFetch<unknown>(
    '/api/v1/admin/omnichannel/connectors',
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: res.error,
      headers: res.headers,
    };
  }
  return {
    ok: true,
    status: res.status,
    data: normalizeOmnichannelConnectorsResponse(res.data),
    error: null,
    headers: res.headers,
  };
}

export async function probeAdminOmnichannelConnector(
  routeSlug: OmnichannelLiveRouteSlug,
  platform?: OmnichannelLivePlatformKey,
): Promise<ApiFetchResult<OmnichannelConnectorProbeSummaryDto>> {
  const res = await adminFetch<unknown>(
    `/api/v1/admin/omnichannel/connectors/${encodeURIComponent(routeSlug)}/probe`,
    {
      method: 'POST',
      body: JSON.stringify({}),
      timeoutMs: 15000,
    },
  );
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: res.error,
      headers: res.headers,
    };
  }
  return {
    ok: true,
    status: res.status,
    data: normalizeOmnichannelProbeResponse(res.data, platform),
    error: null,
    headers: res.headers,
  };
}

export async function startAdminOmnichannelOAuth(
  routeSlug: OmnichannelLiveRouteSlug,
  portalOrigin?: string,
): Promise<ApiFetchResult<OmnichannelOAuthStartDto>> {
  const resolvedOrigin =
    (portalOrigin ?? '').trim() ||
    (typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : '');
  const qs = resolvedOrigin
    ? `?portalOrigin=${encodeURIComponent(resolvedOrigin)}`
    : '';
  const res = await adminFetch<unknown>(
    `/api/v1/admin/omnichannel/oauth/${encodeURIComponent(routeSlug)}/start${qs}`,
  );
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: res.error,
      headers: res.headers,
    };
  }
  const payload = unwrapEnvelopePayload(res.data);
  const authorizationUrl =
    (typeof payload.authorizationUrl === 'string'
      ? payload.authorizationUrl.trim()
      : '') ||
    (typeof payload.authorizeUrl === 'string'
      ? payload.authorizeUrl.trim()
      : '');
  if (!authorizationUrl) {
    return {
      ok: false,
      status: 422,
      data: null,
      error: {
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'Vui lòng lưu Mã ứng dụng (App ID / Partner ID) và Khóa bí mật ứng dụng trước khi mở cửa sổ cấp quyền OAuth.',
      },
      headers: res.headers,
    };
  }
  return {
    ok: true,
    status: res.status,
    data: {
      platform:
        (typeof payload.platform === 'string'
          ? (payload.platform as OmnichannelLivePlatformKey)
          : undefined) ?? 'FACEBOOK_MESSENGER',
      routeSlug,
      authorizationUrl,
      redirectUri:
        typeof payload.redirectUri === 'string'
          ? payload.redirectUri
          : typeof payload.callbackUrl === 'string'
            ? payload.callbackUrl
            : '',
      state: typeof payload.state === 'string' ? payload.state : '',
    },
    error: null,
    headers: res.headers,
  };
}

export async function syncAdminPlatformMarketplaceOrders(
  routeSlug: OmnichannelLiveRouteSlug,
  options?: { sinceHours?: number; limitPerPlatform?: number },
): Promise<ApiFetchResult<OmnichannelOrderSyncSummaryDto>> {
  const res = await adminFetch<unknown>(
    `/api/v1/admin/omnichannel/connectors/${encodeURIComponent(routeSlug)}/sync-orders`,
    {
      method: 'POST',
      body: JSON.stringify({
        sinceHours: options?.sinceHours ?? 72,
        limitPerPlatform: options?.limitPerPlatform ?? 50,
      }),
      timeoutMs: 20000,
    },
  );
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: res.error,
      headers: res.headers,
    };
  }
  const payload = unwrapEnvelopePayload(res.data);
  const syncedCount = Math.max(0, Number(payload.syncedCount ?? 0) || 0);
  const createdCount = Math.max(0, Number(payload.createdCount ?? 0) || 0);
  const updatedCount = Math.max(0, Number(payload.updatedCount ?? 0) || 0);
  const skippedCount = Math.max(0, Number(payload.skippedCount ?? 0) || 0);
  const messageVi =
    typeof payload.messageVi === 'string' && payload.messageVi.trim().length > 0
      ? sanitizeUserMessageVi(
          payload.messageVi,
          `Đã đối chiếu ${syncedCount} đơn hàng sàn (${createdCount} đơn mới, ${updatedCount} đơn cập nhật).`,
        )
      : `Đã đối chiếu ${syncedCount} đơn hàng sàn (${createdCount} đơn mới, ${updatedCount} đơn cập nhật).`;

  return {
    ok: true,
    status: res.status,
    data: {
      syncedCount,
      createdCount,
      updatedCount,
      skippedCount,
      messageVi,
    },
    error: null,
    headers: res.headers,
  };
}

export function OmnichannelLiveConnectModal({
  open,
  initialPlatform = 'FACEBOOK_MESSENGER',
  darkMode = false,
  isSuperAdmin,
  mfaVerified = false,
  onClose,
  onConfigUpdated,
  onNotify,
}: OmnichannelLiveConnectModalProps) {
  const [activePlatform, setActivePlatform] =
    useState<OmnichannelLivePlatformKey>(initialPlatform);
  const [statusData, setStatusData] =
    useState<OmnichannelConnectorsStatusDto>(() =>
      normalizeOmnichannelConnectorsResponse(null),
    );
  const [formState, setFormState] = useState<OmnichannelLiveFormState>(() =>
    createEmptyOmnichannelLiveFormState(''),
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [syncingOrders, setSyncingOrders] = useState(false);
  const [probingPlatform, setProbingPlatform] =
    useState<OmnichannelLivePlatformKey | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [saveSuccessBanner, setSaveSuccessBanner] = useState<string | null>(
    null,
  );
  const [orderSyncBanner, setOrderSyncBanner] = useState<string | null>(null);
  const [probeOverrides, setProbeOverrides] = useState<
    Partial<
      Record<OmnichannelLivePlatformKey, OmnichannelConnectorProbeSummaryDto>
    >
  >({});
  const [revealedFields, setRevealedFields] = useState<Record<string, boolean>>(
    {},
  );
  const [copiedTokenKey, setCopiedTokenKey] = useState<string | null>(null);
  const oauthPopupRef = useRef<Window | null>(null);

  useEffect(() => {
    if (open) {
      setActivePlatform(initialPlatform);
    }
  }, [open, initialPlatform]);

  const loadConnectorsStatus = useCallback(async () => {
    setLoading(true);
    setErrorBanner(null);
    const res = await fetchAdminOmnichannelConnectors();
    if (res.ok && res.data) {
      setStatusData(res.data);
      setFormState(
        createEmptyOmnichannelLiveFormState(res.data.publicWebhookBaseUrl ?? ''),
      );
    } else {
      setErrorBanner(
        sanitizeUserMessageVi(
          res.error?.message,
          'Chưa thể tải trạng thái Két sắt kết nối đa kênh từ máy chủ lúc này.',
        ),
      );
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    setSaveSuccessBanner(null);
    setOrderSyncBanner(null);
    setErrorBanner(null);
    setRevealedFields({});
    void loadConnectorsStatus();
    return undefined;
  }, [open, loadConnectorsStatus]);

  // Listen for Popup OAuth completion message (`TRYVIBE_OMNICHANNEL_OAUTH_RESULT`) from trusted origin
  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;

    const allowedOrigins = new Set<string>();
    if (window.location?.origin) {
      allowedOrigins.add(window.location.origin.replace(/\/+$/, ''));
    }
    const bffBase = getBffBaseUrl().trim().replace(/\/+$/, '');
    if (bffBase.startsWith('http')) {
      try {
        allowedOrigins.add(new URL(bffBase).origin);
      } catch {
        // Ignore malformed URL
      }
    }
    const oauthBase = resolveAdminOAuthStartBaseUrl().trim().replace(/\/+$/, '');
    if (oauthBase.startsWith('http')) {
      try {
        allowedOrigins.add(new URL(oauthBase).origin);
      } catch {
        // Ignore malformed URL
      }
    }

    const handleMessage = (event: MessageEvent) => {
      if (!event.origin || !allowedOrigins.has(event.origin.replace(/\/+$/, ''))) {
        return;
      }
      const data =
        event.data && typeof event.data === 'object'
          ? (event.data as Record<string, unknown>)
          : null;
      if (!data || data.type !== 'TRYVIBE_OMNICHANNEL_OAUTH_RESULT') {
        return;
      }

      setOauthBusy(false);
      const ok = Boolean(data.ok);
      const msgVi = sanitizeUserMessageVi(
        typeof data.messageVi === 'string' ? data.messageVi : null,
        ok
          ? 'Đã đăng nhập nhanh và lưu khóa tự động vào Két sắt bảo mật PostgreSQL 16.'
          : 'Quá trình cấp quyền OAuth chưa hoàn tất. Bạn có thể thử lại hoặc dán khóa trực tiếp bên dưới.',
      );

      if (ok) {
        setErrorBanner(null);
        setSaveSuccessBanner(msgVi);
        onNotify?.({
          kind: 'success',
          title: 'Đã liên kết OAuth tự động',
          message: msgVi,
        });
        void fetchAdminOmnichannelConnectors().then((fresh) => {
          if (fresh.ok && fresh.data) {
            setStatusData(fresh.data);
            onConfigUpdated?.(fresh.data);
          }
        });
      } else {
        setErrorBanner(msgVi);
        onNotify?.({
          kind: 'error',
          title: 'Chưa hoàn tất cấp quyền OAuth',
          message: msgVi,
        });
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
    };
  }, [open, onConfigUpdated, onNotify]);

  const activeTabMeta = useMemo(
    () =>
      OMNICHANNEL_LIVE_PLATFORM_TABS.find(
        (item) => item.platform === activePlatform,
      ) ?? OMNICHANNEL_LIVE_PLATFORM_TABS[0]!,
    [activePlatform],
  );

  const activeConnector = useMemo(
    () =>
      statusData.platforms.find((p) => p.platform === activePlatform) ??
      statusData.platforms[0],
    [statusData.platforms, activePlatform],
  );

  const activeStatusMeta = useMemo(
    () => resolveOmnichannelPlatformStatusVi(activeConnector),
    [activeConnector],
  );

  const detectedWebhookDomain = useMemo(
    () =>
      detectEffectivePublicWebhookBaseUrl(
        formState.publicWebhookBaseUrl || statusData.publicWebhookBaseUrl,
      ),
    [formState.publicWebhookBaseUrl, statusData.publicWebhookBaseUrl],
  );

  const liveWebhookCallbackUrl = useMemo(
    () =>
      computeCanonicalOmnichannelWebhookUrl(
        detectedWebhookDomain.baseUrl,
        activeTabMeta.routeSlug,
        activeConnector?.webhookCallbackUrl,
      ),
    [
      detectedWebhookDomain.baseUrl,
      activeTabMeta.routeSlug,
      activeConnector?.webhookCallbackUrl,
    ],
  );

  const activeProbeResult =
    probeOverrides[activePlatform] ?? activeConnector?.lastProbeResult ?? null;
  const activeProbeBanner = useMemo(
    () => formatOmnichannelProbeBannerVi(activeProbeResult),
    [activeProbeResult],
  );

  const hasUnsavedInputs = useMemo(
    () =>
      hasTypedCredentialOverrides(
        formState,
        statusData.publicWebhookBaseUrl,
      ),
    [formState, statusData.publicWebhookBaseUrl],
  );

  const liveReadyCount = useMemo(
    () =>
      statusData.platforms.filter(
        (p) => resolveOmnichannelPlatformStatusVi(p).code === 'CONNECTED',
      ).length,
    [statusData.platforms],
  );

  const handleCopyText = async (key: string, value: string) => {
    try {
      if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
      ) {
        await navigator.clipboard.writeText(value);
      }
      setCopiedTokenKey(key);
      window.setTimeout(() => {
        setCopiedTokenKey((prev) => (prev === key ? null : prev));
      }, 2200);
    } catch {
      setCopiedTokenKey(null);
    }
  };

  const handleFieldChange = (
    formGroup: 'facebookMessenger' | 'zaloOa' | 'shopeeShop' | 'tiktokShop',
    fieldKey: string,
    nextValue: string,
  ) => {
    setSaveSuccessBanner(null);
    setFormState((prev) => ({
      ...prev,
      [formGroup]: {
        ...prev[formGroup],
        [fieldKey]: nextValue,
      },
    }));
  };

  const runLiveProbe = useCallback(
    async (
      routeSlug: OmnichannelLiveRouteSlug,
      platform: OmnichannelLivePlatformKey,
      shortName: string,
    ): Promise<OmnichannelConnectorProbeSummaryDto> => {
      setProbingPlatform(platform);
      const res = await probeAdminOmnichannelConnector(routeSlug, platform);
      setProbingPlatform(null);

      if (!res.ok || !res.data) {
        const failedSummary: OmnichannelConnectorProbeSummaryDto = {
          platform,
          ok: false,
          statusCode: res.status || null,
          checkedAt: new Date().toISOString(),
          accountId: null,
          accountName: null,
          latencyMs: 0,
          error: sanitizeUserMessageVi(
            res.error?.message,
            'Yêu cầu kiểm tra kết nối trực tuyến bị từ chối hoặc quá thời gian chờ.',
          ),
        };
        setProbeOverrides((prev) => ({
          ...prev,
          [platform]: failedSummary,
        }));
        return failedSummary;
      }

      setProbeOverrides((prev) => ({
        ...prev,
        [platform]: res.data!,
      }));

      if (res.data.ok) {
        onNotify?.({
          kind: 'success',
          title: `Đã xác thực ${shortName}`,
          message: formatOmnichannelProbeBannerVi(res.data).messageVi,
        });
      }
      return res.data;
    },
    [onNotify],
  );

  const handleSaveAndProbeSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isSuperAdmin || saving || probingPlatform || oauthBusy || syncingOrders) {
      return;
    }

    setSaving(true);
    setErrorBanner(null);
    setSaveSuccessBanner(null);

    const payload = buildUpdateOmnichannelConnectorsPayload(formState);
    const res = await updateAdminOmnichannelConnectors(payload);
    setSaving(false);

    if (!res.ok || !res.data) {
      const msg = sanitizeUserMessageVi(
        res.error?.message,
        'Không thể lưu khóa vào Két sắt bảo mật. Vui lòng kiểm tra quyền Quản trị cao nhất kèm xác thực 2 lớp.',
      );
      setErrorBanner(msg);
      onNotify?.({
        kind: 'error',
        title: 'Lưu khóa kết nối thất bại',
        message: msg,
      });
      return;
    }

    setStatusData(res.data);
    setFormState(
      createEmptyOmnichannelLiveFormState(res.data.publicWebhookBaseUrl ?? ''),
    );
    setRevealedFields({});

    const probeOutcome = await runLiveProbe(
      activeTabMeta.routeSlug,
      activePlatform,
      activeTabMeta.shortName,
    );

    const refreshed = await fetchAdminOmnichannelConnectors();
    const latestStatus = refreshed.ok && refreshed.data ? refreshed.data : res.data;
    setStatusData(latestStatus);
    onConfigUpdated?.(latestStatus);

    const vaultMsg = probeOutcome.ok
      ? `Đã mã hóa lưu vào Két sắt PostgreSQL 16 (AES-256-GCM) và xác thực kết nối trực tuyến ${activeTabMeta.shortName} thành công (0 giây khởi động lại).`
      : `Đã mã hóa lưu thông tin vào Két sắt PostgreSQL 16 (AES-256-GCM). Hãy hoàn tất đủ các ô khóa còn thiếu của ${activeTabMeta.shortName} để bật kết nối trực tuyến.`;
    setSaveSuccessBanner(vaultMsg);
    onNotify?.({
      kind: probeOutcome.ok ? 'success' : 'info',
      title: 'Đã lưu vào Két sắt bảo mật',
      message: vaultMsg,
    });
  };

  const handleStartPopupOAuth = async () => {
    if (!isSuperAdmin || saving || probingPlatform || oauthBusy) return;

    setOauthBusy(true);
    setErrorBanner(null);
    setSaveSuccessBanner(null);

    // Save any newly typed App ID / App Secret into the DB Vault first so OAuth start uses it immediately
    if (hasUnsavedInputs) {
      const preSave = await updateAdminOmnichannelConnectors(
        buildUpdateOmnichannelConnectorsPayload(formState),
      );
      if (preSave.ok && preSave.data) {
        setStatusData(preSave.data);
        setFormState(
          createEmptyOmnichannelLiveFormState(
            preSave.data.publicWebhookBaseUrl ?? '',
          ),
        );
        onConfigUpdated?.(preSave.data);
      }
    }

    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : '';
    const startRes = await startAdminOmnichannelOAuth(
      activeTabMeta.routeSlug,
      origin,
    );

    if (!startRes.ok || !startRes.data?.authorizationUrl) {
      setOauthBusy(false);
      const guidanceMsg = sanitizeUserMessageVi(
        startRes.error?.message,
        `Để mở cửa sổ đăng nhập nhanh OAuth cho ${activeTabMeta.shortName}, vui lòng điền "Mã ứng dụng (App ID / Partner ID)" và "Khóa bí mật ứng dụng" ở mục (b) bên dưới trước.`,
      );
      setErrorBanner(guidanceMsg);
      onNotify?.({
        kind: 'info',
        title: 'Cần khai báo Mã ứng dụng trước khi mở OAuth',
        message: guidanceMsg,
      });
      return;
    }

    const authUrl = startRes.data.authorizationUrl.trim();
    if (!/^https?:\/\//i.test(authUrl) || !isSafeExternalHttpUrl(authUrl)) {
      setOauthBusy(false);
      setErrorBanner(
        'Đường dẫn cấp quyền OAuth trả về không hợp lệ hoặc không an toàn.',
      );
      return;
    }

    if (typeof window !== 'undefined') {
      const width = 620;
      const height = 720;
      const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
      const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
      const popup = window.open(
        authUrl,
        `tryvibe_oauth_${activeTabMeta.routeSlug}`,
        `width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes,noopener,noreferrer`,
      );
      oauthPopupRef.current = popup;
      const onFocusRefresh = () => {
        setOauthBusy(false);
        void fetchAdminOmnichannelConnectors().then((fresh) => {
          if (fresh.ok && fresh.data) {
            setStatusData(fresh.data);
            onConfigUpdated?.(fresh.data);
          }
        });
      };
      window.addEventListener('focus', onFocusRefresh, { once: true });
      window.setTimeout(() => setOauthBusy(false), 15000);
    } else {
      setOauthBusy(false);
    }
  };

  const handleSyncMarketplaceOrders = async () => {
    if (!activeTabMeta.supportsOrderSync || syncingOrders || saving) return;
    setSyncingOrders(true);
    setOrderSyncBanner(null);
    setErrorBanner(null);

    const res = await syncAdminPlatformMarketplaceOrders(activeTabMeta.routeSlug);
    setSyncingOrders(false);

    if (!res.ok || !res.data) {
      const errMsg = sanitizeUserMessageVi(
        res.error?.message,
        `Chưa thể đồng bộ đơn hàng từ ${activeTabMeta.shortName} lúc này.`,
      );
      setErrorBanner(errMsg);
      return;
    }

    setOrderSyncBanner(res.data.messageVi);
    onNotify?.({
      kind: 'success',
      title: `Đồng bộ đơn ${activeTabMeta.shortName}`,
      message: res.data.messageVi,
    });
  };

  const cardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const innerSurfaceCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[var(--adm-border)] bg-white text-[var(--adm-text)]';
  const inputCls = darkMode
    ? 'border-white/15 bg-[#0F1012] text-[#F4F4F5] placeholder:text-zinc-400/70 focus:border-white'
    : 'border-[var(--adm-border-strong)] bg-white text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)]/80 focus:border-[var(--adm-text)]';
  const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[var(--adm-text-muted)]';

  const activeFields = PLATFORM_CREDENTIAL_FIELDS[activePlatform];
  const maskedAccountId = maskOmnichannelAccountIdVi(
    activeConnector?.connectedAccountId,
  );

  return (
    <AdminModalShell
      open={open}
      darkMode={darkMode}
      layout="drawer"
      maxWidthClassName="max-w-3xl"
      zIndexClassName="z-[1200]"
      testId="omnichannel-live-connect-modal"
      ariaLabel="Ngăn kéo kết nối đa kênh mạng xã hội và sàn thương mại điện tử"
      eyebrow="KẾT NỐI ĐA KÊNH · KÉT SẮT MÃ HÓA POSTGRESQL 16 (AES-256-GCM)"
      title="Kết nối Facebook Messenger, Zalo OA, Shopee & TikTok Shop"
      headerExtra={
        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] font-semibold tabular-nums ${
              liveReadyCount > 0
                ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)]'
            }`}
          >
            {liveReadyCount}/4 kênh đã kết nối trực tuyến
          </span>
          <span className={`text-[11.5px] ${mutedCls}`}>
            Lưu trực tiếp vào Két sắt cơ sở dữ liệu, kích hoạt ngay lập tức không cần khởi động lại máy chủ.
          </span>
        </div>
      }
      headerActions={
        <button
          type="button"
          onClick={() => void loadConnectorsStatus()}
          disabled={loading || saving}
          className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
        >
          {loading ? 'Đang tải...' : 'Làm mới'}
        </button>
      }
      footerExtra={
        <button
          type="button"
          data-testid="probe-omnichannel-live-api-btn"
          disabled={!isSuperAdmin || saving || Boolean(probingPlatform) || oauthBusy}
          onClick={() =>
            void runLiveProbe(
              activeTabMeta.routeSlug,
              activePlatform,
              activeTabMeta.shortName,
            )
          }
          className="whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          {probingPlatform === activePlatform
            ? `Đang kiểm tra ${activeTabMeta.shortName}...`
            : 'Kiểm tra kết nối'}
        </button>
      }
      onClose={() => {
        if (!saving && !probingPlatform) onClose();
      }}
      onSubmit={handleSaveAndProbeSubmit}
      cancelLabel="Đóng"
      submitLabel="Kiểm tra & Lưu ngay"
      submittingLabel="Đang lưu & kiểm tra..."
      submitting={saving || Boolean(probingPlatform)}
      submitDisabled={!isSuperAdmin || oauthBusy || syncingOrders}
      submitTestId="save-omnichannel-live-env-btn"
    >
      <div className="space-y-4 text-xs">
        {/* RBAC / 2FA Notices */}
        {!isSuperAdmin ? (
          <div
            role="status"
            data-testid="omnichannel-live-readonly-notice"
            className="rounded-xl border border-amber-500/40 bg-amber-500/12 px-4 py-3 text-xs leading-relaxed text-amber-900 dark:text-amber-200"
          >
            <strong>Chế độ Chỉ xem (Nhân viên vận hành):</strong> Bạn có thể xem trạng thái kết nối của từng kênh và sao chép Đường dẫn nhận sự kiện, nhưng thao tác lưu khóa bảo mật yêu cầu tài khoản{' '}
            <strong>Quản trị cao nhất đã xác thực 2 lớp</strong>.
          </div>
        ) : !mfaVerified ? (
          <div
            role="status"
            data-testid="omnichannel-live-mfa-reminder"
            className="rounded-xl border border-amber-500/40 bg-amber-500/12 px-4 py-2.5 text-xs text-amber-900 dark:text-amber-200"
          >
            <strong>Lưu ý bảo mật 2 lớp:</strong> Thao tác lưu khóa kết nối vào Két sắt bảo mật và kiểm tra trực tuyến yêu cầu phiên Quản trị cao nhất đã xác thực 2 lớp.
          </div>
        ) : null}

        {errorBanner ? (
          <div
            role="alert"
            data-testid="omnichannel-live-error-banner"
            className="rounded-xl border border-rose-500/45 bg-rose-500/12 px-4 py-3 text-xs font-medium text-rose-800 dark:text-rose-200"
          >
            {errorBanner}
          </div>
        ) : null}

        {saveSuccessBanner ? (
          <div
            role="status"
            data-testid="omnichannel-live-save-success-banner"
            className="rounded-xl border border-emerald-500/45 bg-emerald-500/12 px-4 py-3 text-xs font-semibold text-emerald-800 dark:text-emerald-200"
          >
            {saveSuccessBanner}
          </div>
        ) : null}

        {orderSyncBanner ? (
          <div
            role="status"
            data-testid="omnichannel-order-sync-banner"
            className="rounded-xl border border-blue-500/45 bg-blue-500/12 px-4 py-3 text-xs font-semibold text-blue-800 dark:text-blue-200"
          >
            {orderSyncBanner}
          </div>
        ) : null}

        {/* Top 4-Platform Switcher Pills */}
        <div
          role="tablist"
          aria-label="Chọn nền tảng kết nối trực tuyến"
          className="grid grid-cols-2 gap-2 sm:grid-cols-4"
        >
          {OMNICHANNEL_LIVE_PLATFORM_TABS.map((tab) => {
            const conn = statusData.platforms.find(
              (p) => p.platform === tab.platform,
            );
            const stMeta = resolveOmnichannelPlatformStatusVi(conn);
            const isSelected = activePlatform === tab.platform;

            return (
              <button
                key={tab.platform}
                type="button"
                role="tab"
                aria-selected={isSelected}
                data-testid={`omnichannel-live-tab-${tab.routeSlug}`}
                onClick={() => {
                  setActivePlatform(tab.platform);
                  setOrderSyncBanner(null);
                }}
                className={`flex flex-col items-start gap-1.5 rounded-xl border p-2.5 text-left transition-colors ${
                  isSelected
                    ? 'border-[var(--adm-text)] bg-[var(--adm-surface)] ring-1 ring-[var(--adm-text)]'
                    : `${innerSurfaceCls} hover:border-[var(--adm-border-strong)]`
                }`}
              >
                <div className="flex w-full items-center justify-between gap-1.5">
                  <span className="inline-flex min-w-0 items-center gap-1.5 font-bold">
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--adm-text)] font-mono text-[10px] font-bold text-[var(--adm-surface)]">
                      {tab.monogram}
                    </span>
                    <span className="truncate text-[11.5px]">{tab.shortName}</span>
                  </span>
                </div>
                <span
                  data-testid={`omnichannel-tab-mode-badge-${tab.routeSlug}`}
                  className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-semibold ${
                    stMeta.tone === 'emerald'
                      ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                      : stMeta.tone === 'amber'
                        ? 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                        : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                  }`}
                >
                  {stMeta.labelVi}
                </span>
              </button>
            );
          })}
        </div>

        {/* Active Platform Summary Header */}
        <section className={`space-y-2 rounded-2xl border p-4 ${cardCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--adm-text)] font-mono text-xs font-bold text-[var(--adm-surface)]">
                {activeTabMeta.monogram}
              </span>
              <div>
                <h3 className="text-sm font-bold">{activeTabMeta.tabTitle}</h3>
                <p className={`text-[11px] ${mutedCls}`}>
                  {activeConnector?.connectedAccountName
                    ? `Đang liên kết: ${activeConnector.connectedAccountName}${maskedAccountId ? ` (${maskedAccountId})` : ''}`
                    : 'Chưa liên kết tài khoản cửa hàng chính thức'}
                  {activeConnector?.tokenExpiresAt
                    ? ` · Tự động gia hạn trước ${formatDateTimeVi(activeConnector.tokenExpiresAt)}`
                    : ''}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
              <span
                className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-semibold ${
                  activeConnector?.inboundReady
                    ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)]'
                }`}
              >
                Nhận tin &amp; đơn: {activeConnector?.inboundReady ? 'Sẵn sàng' : 'Chờ khóa'}
              </span>
              <span
                className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 font-semibold ${
                  activeConnector?.outboundReady
                    ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                    : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)]'
                }`}
              >
                Phản hồi ra ngoài: {activeConnector?.outboundReady ? 'Sẵn sàng' : 'Chờ khóa'}
              </span>
            </div>
          </div>

          {activeStatusMeta.code !== 'CONNECTED' &&
          (activeConnector?.missingFieldsVi.length ?? 0) > 0 ? (
            <div
              data-testid={`omnichannel-missing-fields-${activeTabMeta.routeSlug}`}
              className="rounded-xl border border-amber-500/35 bg-amber-500/12 px-3 py-2 text-[11px] text-amber-900 dark:text-amber-200"
            >
              <span className="font-semibold">
                Cần bổ sung để hoàn tất kết nối trực tuyến:{' '}
              </span>
              <span>{activeConnector?.missingFieldsVi.join(' · ')}</span>
            </div>
          ) : null}
        </section>

        {/* STEP 1 — TWO CONNECTION METHODS (POPUP OAUTH + DIRECT DB VAULT PASTE) */}
        <section
          aria-label="Bước 1: Kết nối tài khoản qua OAuth hoặc dán khóa bảo mật"
          className={`space-y-3.5 rounded-2xl border p-4 ${cardCls}`}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <span className="font-mono text-[10.5px] font-bold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                BƯỚC 1 · HAI CÁCH KẾT NỐI NHANH (KHÔNG CẦN CHẠM TỆP HỆ THỐNG)
              </span>
              <h4 className="mt-0.5 text-sm font-bold">
                Đăng nhập cấp quyền tự động hoặc dán khóa vào Két sắt bảo mật
              </h4>
            </div>
            <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-0.5 font-mono text-[10px] font-semibold">
              Mã hóa AES-256-GCM
            </span>
          </div>

          {/* 1(a) Popup OAuth Quick Authorization Card */}
          <div
            className={`flex flex-col justify-between gap-3 rounded-xl border p-3.5 sm:flex-row sm:items-center ${innerSurfaceCls}`}
          >
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-bold">
                Cách 1: Cấp quyền nhanh qua cửa sổ đăng nhập {activeTabMeta.shortName}
              </p>
              <p className={`text-[11px] leading-relaxed ${mutedCls}`}>
                Mở cửa sổ chính thức của {activeTabMeta.shortName} để chọn Fanpage / OA / Gian hàng, tự động lấy khóa truy cập và tự gia hạn trước khi hết hạn.
              </p>
            </div>
            <button
              type="button"
              data-testid="omnichannel-oauth-popup-btn"
              disabled={!isSuperAdmin || saving || oauthBusy || Boolean(probingPlatform)}
              onClick={() => void handleStartPopupOAuth()}
              className="shrink-0 whitespace-nowrap rounded-xl bg-[var(--adm-text)] px-4 py-2.5 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {oauthBusy
                ? 'Đang chờ cửa sổ cấp quyền...'
                : 'Đăng nhập nhanh & Cấp quyền tự động (OAuth)'}
            </button>
          </div>

          {/* 1(b) Direct Credential Paste into PostgreSQL 16 AES-256-GCM Vault */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-bold">
                Cách 2: Dán khóa kết nối trực tiếp vào Két sắt cơ sở dữ liệu
              </p>
              <span className={`text-[11px] ${mutedCls}`}>
                Để trống ô mật khẩu nếu muốn giữ nguyên khóa đang lưu an toàn
              </span>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              {activeFields.map((field) => {
                const { configured, maskedHint } = resolveConnectorFieldHint(
                  activeConnector,
                  field.fieldKey,
                  field.aliasKeys,
                );
                const groupValues = formState[field.formGroup] as Record<
                  string,
                  string
                >;
                const currentValue = groupValues[field.fieldKey] ?? '';
                const revealKey = `${activePlatform}.${field.fieldKey}`;
                const isRevealed = Boolean(revealedFields[revealKey]);
                const inputType =
                  field.secret && !isRevealed ? 'password' : 'text';
                const placeholderText = buildOmnichannelEnvPlaceholderVi({
                  configured,
                  maskedHint,
                  fallbackPlaceholder: field.fallbackPlaceholder,
                });
                const inputId = `omni-vault-${activeTabMeta.routeSlug}-${field.fieldKey}`;

                return (
                  <div
                    key={revealKey}
                    className={`flex flex-col justify-between rounded-xl border p-3 ${innerSurfaceCls}`}
                  >
                    <div className="mb-1.5 flex items-start justify-between gap-2">
                      <label
                        htmlFor={inputId}
                        className="text-xs font-semibold leading-snug"
                      >
                        {field.labelVi}
                      </label>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {configured ? (
                          <span className="whitespace-nowrap rounded-full border border-emerald-500/40 bg-emerald-500/12 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                            Đã lưu{maskedHint ? ` (${maskedHint})` : ''}
                          </span>
                        ) : null}
                        {field.secret && isSuperAdmin ? (
                          <button
                            type="button"
                            onClick={() =>
                              setRevealedFields((prev) => ({
                                ...prev,
                                [revealKey]: !prev[revealKey],
                              }))
                            }
                            className={`whitespace-nowrap text-[10.5px] font-semibold hover:underline ${mutedCls}`}
                          >
                            {isRevealed ? 'Ẩn' : 'Hiện'}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    <input
                      id={inputId}
                      type={inputType}
                      autoComplete="off"
                      spellCheck={false}
                      data-testid={`omnichannel-vault-input-${activeTabMeta.routeSlug}-${field.fieldKey}`}
                      readOnly={!isSuperAdmin}
                      disabled={!isSuperAdmin || saving}
                      value={currentValue}
                      onChange={(e) =>
                        handleFieldChange(
                          field.formGroup,
                          field.fieldKey,
                          e.target.value,
                        )
                      }
                      placeholder={placeholderText}
                      className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none transition-colors disabled:opacity-60 ${inputCls}`}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          {/* Live Probe Verification Banner */}
          {activeProbeBanner.visible ? (
            <div
              role="status"
              data-testid="omnichannel-live-probe-result-banner"
              className={`rounded-xl border px-4 py-3 text-xs font-semibold ${
                activeProbeBanner.ok
                  ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-800 dark:text-emerald-200'
                  : 'border-rose-500/45 bg-rose-500/12 text-rose-800 dark:text-rose-200'
              }`}
            >
              {activeProbeBanner.messageVi}
            </div>
          ) : null}

          {hasUnsavedInputs && isSuperAdmin ? (
            <p className={`text-[11px] font-medium ${mutedCls}`}>
              Bạn vừa nhập khóa mới chưa lưu — bấm <strong>Kiểm tra &amp; Lưu ngay</strong> ở cuối ngăn kéo để mã hóa vào Két sắt và xác thực trực tuyến ngay.
            </p>
          ) : null}
        </section>

        {/* STEP 2 — AUTO-DETECTED HTTPS WEBHOOK URL + 1-CLICK COPY + MARKETPLACE ORDER SYNC */}
        <section
          aria-label="Bước 2: Sao chép Đường dẫn nhận sự kiện tự nhận diện HTTPS"
          className={`space-y-3 rounded-2xl border p-4 ${cardCls}`}
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <span className="font-mono text-[10.5px] font-bold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                BƯỚC 2 · ĐƯỜNG DẪN NHẬN SỰ KIỆN TỰ ĐỘNG NHẬN DIỆN HTTPS
              </span>
              <h4 className="mt-0.5 text-sm font-bold">
                Sao chép 1 chạm Đường dẫn nhận tin nhắn &amp; đơn hàng ({activeTabMeta.shortName})
              </h4>
            </div>
            <span
              className={`whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                detectedWebhookDomain.isHttpsPublic
                  ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                  : 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300'
              }`}
            >
              {detectedWebhookDomain.isHttpsPublic
                ? 'Đã nhận diện HTTPS công khai'
                : 'Đang mở trên máy cục bộ'}
            </span>
          </div>

          <p className={`text-[11px] leading-relaxed ${mutedCls}`}>
            {activeTabMeta.consoleSetupHintVi}
          </p>

          {!detectedWebhookDomain.isHttpsPublic ? (
            <div
              data-testid="omnichannel-localhost-https-hint"
              className="rounded-xl border border-amber-500/35 bg-amber-500/12 px-3.5 py-2.5 text-[11px] leading-relaxed text-amber-900 dark:text-amber-200"
            >
              Bạn đang mở cổng quản trị qua địa chỉ nội bộ (<code className="font-mono">localhost:3001</code>). Khi mở qua tên miền HTTPS chính thức hoặc đường hầm HTTPS công khai, đường dẫn bên dưới sẽ tự động chuyển sang HTTPS chuẩn để dán ngay lên {activeTabMeta.shortName}, hoặc bạn có thể nhập sẵn tên miền HTTPS công khai ở ô bên dưới.
            </div>
          ) : null}

          {/* Ready-to-copy Webhook Callback URL */}
          <div className="flex flex-wrap items-center gap-2">
            <code
              data-testid="omnichannel-webhook-callback-url"
              title={liveWebhookCallbackUrl}
              className={`min-w-0 flex-1 truncate rounded-xl border px-3 py-2.5 font-mono text-xs font-semibold ${innerSurfaceCls}`}
            >
              {liveWebhookCallbackUrl}
            </code>
            <button
              type="button"
              data-testid="copy-webhook-callback-url-btn"
              onClick={() =>
                void handleCopyText(
                  `webhook-${activeTabMeta.routeSlug}`,
                  liveWebhookCallbackUrl,
                )
              }
              className={`shrink-0 whitespace-nowrap rounded-xl px-4 py-2.5 text-xs font-semibold transition-colors ${
                copiedTokenKey === `webhook-${activeTabMeta.routeSlug}`
                  ? 'bg-emerald-600 text-white'
                  : 'bg-[var(--adm-text)] text-[var(--adm-surface)] hover:opacity-90'
              }`}
            >
              {copiedTokenKey === `webhook-${activeTabMeta.routeSlug}`
                ? 'Đã sao chép đường dẫn'
                : 'Sao chép đường dẫn'}
            </button>
          </div>

          {/* Optional Custom HTTPS Domain Override */}
          <div className="grid gap-2 pt-1 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
            <label className="block">
              <span className={`mb-1 block text-[11px] font-semibold ${mutedCls}`}>
                Tên miền HTTPS nhận sự kiện công khai (tự động nhận diện nếu để trống)
              </span>
              <input
                type="url"
                data-testid="omnichannel-public-webhook-base-url-input"
                aria-label="Tên miền HTTPS nhận sự kiện công khai"
                readOnly={!isSuperAdmin}
                disabled={!isSuperAdmin || saving}
                value={formState.publicWebhookBaseUrl}
                onChange={(e) => {
                  setSaveSuccessBanner(null);
                  setFormState((prev) => ({
                    ...prev,
                    publicWebhookBaseUrl: e.target.value,
                  }));
                }}
                placeholder={
                  detectedWebhookDomain.isHttpsPublic
                    ? `Đang nhận diện tự động: ${detectedWebhookDomain.baseUrl}`
                    : 'VD: https://quan-tri.tryvibe.vn'
                }
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none transition-colors disabled:opacity-60 ${inputCls}`}
              />
            </label>

            {activeTabMeta.supportsOrderSync ? (
              <button
                type="button"
                data-testid="drawer-sync-marketplace-orders-btn"
                disabled={syncingOrders || saving}
                onClick={() => void handleSyncMarketplaceOrders()}
                className="whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-4 py-2 text-xs font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
              >
                {syncingOrders
                  ? `Đang đồng bộ đơn ${activeTabMeta.shortName}...`
                  : 'Đồng bộ đơn sàn ngay'}
              </button>
            ) : null}
          </div>
        </section>
      </div>
    </AdminModalShell>
  );
}
