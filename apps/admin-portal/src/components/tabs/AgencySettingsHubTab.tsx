'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  AGENCY_GROUP_SECRET_FIELDS,
  AGENCY_NAPAS_BANKS,
  AgencyConnectionHealthMode,
  AgencySettingGroup,
  EmailOAuthDisplayConfigSchema,
  LegalEinvoiceDisplayConfigSchema,
  OmnichannelDisplayConfigSchema,
  PaymentBankingDisplayConfigSchema,
  Permission,
  Role,
  ShippingWarehouseDisplayConfigSchema,
  findNapasBankByCodeOrBin,
  formatDateTimeVi,
  isStepUpRequiredForSettingGroup,
  type AgencyEInvoiceProvider,
  type AgencyEmailMode,
  type AgencyGroupMaskedState,
  type AgencyNapasBankEntry,
  type AgencySettingsOverviewResponse,
  type AgencySmtpPreset,
  type AgencyVietQrProvider,
  type EmailOAuthDisplayConfig,
  type LegalEinvoiceDisplayConfig,
  type OmnichannelDisplayConfig,
  type PaymentBankingDisplayConfig,
  type ShippingWarehouseDisplayConfig,
  type TestAgencyIntegrationResponse,
  type UpdateAgencySettingsGroupRequest,
} from '@atelier/contracts';
import type { MyAccountTabKey } from '@/components/auth/MyAccountSecurityModal';
import type { AdminTabKey } from '@/lib/admin-navigation';
import {
  adminFetch,
  buildStorefrontLiveUrl,
  getStorefrontBaseUrl,
  hasAdminPermission,
  type AdminStoredSession,
} from '@/lib/api-client';
import { AdminModalShell } from '../AdminModalShell';
import { emitPortalToast } from '../PortalToastBanner';
import {
  OMNICHANNEL_LIVE_PLATFORM_TABS,
  OmnichannelLiveConnectModal,
  fetchAdminOmnichannelConnectors,
  formatOmnichannelProbeBannerVi,
  maskOmnichannelAccountIdVi,
  normalizeOmnichannelConnectorsResponse,
  probeAdminOmnichannelConnector,
  resolveOmnichannelPlatformStatusVi,
  type OmnichannelConnectorsStatusDto,
  type OmnichannelLivePlatformKey,
  type OmnichannelLiveRouteSlug,
} from './chatbot/OmnichannelLiveConnectModal';
import { ShowroomGeoManagerPanel } from './inventory/ShowroomGeoManagerPanel';

export type AgencyActiveTabSection =
  | 'legal_einvoice'
  | 'showrooms_geo'
  | 'payment_banking'
  | 'shipping_warehouse'
  | 'omnichannel'
  | 'email_oauth';

export const AGENCY_HORIZONTAL_TABS: ReadonlyArray<{
  id: AgencyActiveTabSection;
  labelVi: string;
}> = [
  { id: 'legal_einvoice', labelVi: '1. Pháp lý & Hóa đơn' },
  { id: 'showrooms_geo', labelVi: '2. Địa chỉ & Giờ mở cửa Cửa hàng' },
  { id: 'payment_banking', labelVi: '3. Ngân hàng nhận VietQR' },
  { id: 'shipping_warehouse', labelVi: '4. Hãng vận chuyển' },
  { id: 'omnichannel', labelVi: '5. Kết nối Zalo, FB & Sàn' },
  { id: 'email_oauth', labelVi: '6. Email & Đăng nhập Google' },
];

const EINVOICE_PROVIDER_LABELS_VI: Readonly<Record<AgencyEInvoiceProvider, string>> = {
  SANDBOX_LOCAL: 'Chứng từ biên lai nội bộ',
  MISA_MEINVOICE: 'Phần mềm hóa đơn điện tử MISA',
  VNPT_INVOICE: 'Hệ thống hóa đơn điện tử VNPT',
  VIETTEL_SINVOICE: 'Hệ thống hóa đơn điện tử Viettel',
};

export interface AgencySettingsHubTabProps {
  roles: readonly Role[];
  session?: AdminStoredSession | null;
  mfaVerified?: boolean;
  darkMode?: boolean;
  showAllSectionsForTest?: boolean;
  onNavigateTab?: (tab: AdminTabKey) => void;
  onOpenMyAccount?: (tab?: MyAccountTabKey) => void;
  onRefreshOverview?: () => void;
}

export interface AgencyHubSectionGuideMeta {
  id:
    | 'quick_account'
    | 'legal_einvoice'
    | 'payment_banking'
    | 'shipping_warehouse'
    | 'omnichannel'
    | 'email_oauth';
  numberLabel: string;
  titleVi: string;
  subtitleVi: string;
  stepsVi: readonly [string, string, string];
  stepUpProtected: boolean;
}

export const AGENCY_HUB_SECTIONS_META: readonly AgencyHubSectionGuideMeta[] = [
  {
    id: 'quick_account',
    numberLabel: '01',
    titleVi: 'Tài khoản cá nhân & Nhân sự nhanh',
    subtitleVi:
      'Đổi mật khẩu cá nhân, tải Bộ 8 Mã Khôi Phục Khẩn Cấp hoặc cấp mật khẩu bàn giao ca 1 chạm cho nhân viên kho & CSKH.',
    stepsVi: [
      'Bấm "Tài khoản & Mật khẩu của tôi" để cập nhật SĐT, Email hoặc mật khẩu riêng.',
      'Chủ đại lý có thể tạo mới Bộ 8 Mã Khôi Phục Khẩn Cấp bất kỳ lúc nào để dự phòng ngoại tuyến.',
      'Vào "Nhân sự & Phân quyền" để bấm 1 chạm cấp lại mật khẩu tạm thời khi đổi ca nhân viên.',
    ],
    stepUpProtected: false,
  },
  {
    id: 'legal_einvoice',
    numberLabel: '02',
    titleVi: 'Hồ sơ Pháp lý Đại lý & Biên lai / HĐĐT',
    subtitleVi:
      'Thông tin doanh nghiệp/hộ kinh doanh tự động đồng bộ tức thì lên Biên lai PDF, trang tra cứu biên lai và chân trang cửa hàng.',
    stepsVi: [
      'Điền Tên cửa hàng hiển thị, Tên pháp lý công ty/hộ kinh doanh, Mã số thuế, Địa chỉ và Hotline.',
      'Xem trước ngay tiêu đề Biên lai điện tử ở khung bên phải để kiểm tra chính tả trước khi lưu.',
      'Chọn "Chứng từ nội bộ" để vận hành ngay, hoặc nối MISA / VNPT / Viettel SInvoice khi cần xuất hóa đơn thuế.',
    ],
    stepUpProtected: true,
  },
  {
    id: 'payment_banking',
    numberLabel: '03',
    titleVi: 'Ngân hàng Nhận tiền & Cổng Thanh toán',
    subtitleVi:
      'Chọn ngân hàng Việt Nam (NAPAS 247), tạo thử mã VietQR để quét kiểm tra bằng điện thoại của bạn trước khi áp dụng cho khách mua hàng.',
    stepsVi: [
      'Chọn Ngân hàng nhận tiền, nhập Số tài khoản và Tên chủ tài khoản in hoa không dấu.',
      'Bấm "Tạo thử mã QR kiểm tra" và mở ứng dụng ngân hàng trên điện thoại quét thử để đối chiếu đúng tên chủ tài khoản.',
      'Bật nhận tiền tự động (SePay / PayOS / VNPay / MoMo) và nhập mật khẩu Chủ đại lý để khóa bảo vệ số tài khoản.',
    ],
    stepUpProtected: true,
  },
  {
    id: 'shipping_warehouse',
    numberLabel: '04',
    titleVi: 'Vận chuyển & Kho xuất hàng',
    subtitleVi:
      'Địa chỉ kho lấy hàng mặc định và công tắc kết nối độc lập cho Giao Hàng Nhanh (GHN), GHTK, AhaMove và ViettelPost.',
    stepsVi: [
      'Khai báo Tên kho xuất hàng, Số điện thoại thủ kho và Địa chỉ Phường/Quận/Tỉnh lấy hàng.',
      'Hãng vận chuyển nào đại lý đang có hợp đồng thì bật công tắc và dán mã kết nối của hãng đó.',
      'Bấm "Kiểm tra kết nối ngay" để xác nhận hãng vận chuyển thông suốt; hãng nào tắt sẽ dùng chế độ vận đơn nội bộ an toàn.',
    ],
    stepUpProtected: false,
  },
  {
    id: 'omnichannel',
    numberLabel: '05',
    titleVi: 'Đa kênh Mạng xã hội, Sàn TMĐT & Zalo ZNS',
    subtitleVi:
      'Gom tin nhắn khách hàng từ Facebook Messenger, Zalo OA, Shopee, TikTok Shop về một bàn trực và tự động báo đơn qua Zalo ZNS.',
    stepsVi: [
      'Bấm "Mở Trạm Kết Nối Đa Kênh MXH & Sàn" để liên kết Fanpage Messenger, Zalo OA, Shopee và TikTok Shop.',
      'Theo dõi bảng tổng hợp 4 kênh ngay bên dưới để biết kênh nào đã sẵn sàng nhận và trả lời tin nhắn thật.',
      'Bật thông báo tự động Zalo ZNS nếu đại lý muốn gửi tin xác nhận đơn hàng & đổi trả tới Zalo khách mua.',
    ],
    stepUpProtected: false,
  },
  {
    id: 'email_oauth',
    numberLabel: '06',
    titleVi: 'Email Hệ thống (OTP/Hóa đơn) & Đăng nhập nhanh Google',
    subtitleVi:
      'Cấu hình Gmail gửi mã OTP bảo mật & biên lai cho khách hàng (có chốt chặn gửi thư thử chống tự khóa tài khoản) và bật Đăng nhập nhanh Google.',
    stepsVi: [
      'Chọn nhanh "Gmail", nhập địa chỉ Gmail của đại lý và dán Mật khẩu ứng dụng Google gồm 16 ký tự.',
      'Bấm "Gửi Email kiểm tra" tới hộp thư của bạn — hệ thống chỉ bật Email thật sau khi thư kiểm tra gửi thành công.',
      'Tùy chọn bật Đăng nhập nhanh bằng Google hoặc GitHub và khai báo danh sách Email quản trị được phép đăng nhập nhanh.',
    ],
    stepUpProtected: true,
  },
] as const;

export function normalizeBankAccountHolderUpper(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^A-Za-z0-9 .,&/-]/g, '')
    .toUpperCase();
}

export function formatConnectionHealthBadgeVi(
  mode?: AgencyConnectionHealthMode | string | null,
): {
  labelVi: string;
  tone: 'emerald' | 'amber' | 'stone';
} {
  switch (mode) {
    case AgencyConnectionHealthMode.LIVE_CONNECTED:
      return {
        labelVi: 'Đang kết nối thật',
        tone: 'emerald',
      };
    case AgencyConnectionHealthMode.NEEDS_VERIFICATION:
      return {
        labelVi: 'Cần kiểm tra kết nối',
        tone: 'amber',
      };
    case AgencyConnectionHealthMode.LOCAL_FALLBACK:
    default:
      return {
        labelVi: 'Chế độ nội bộ an toàn',
        tone: 'stone',
      };
  }
}

export function applyEmailSmtpPresetValues(
  preset: AgencySmtpPreset,
  current: Pick<EmailOAuthDisplayConfig, 'smtpHost' | 'smtpPort' | 'smtpSecure'>,
): {
  smtpPreset: AgencySmtpPreset;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
} {
  if (preset === 'GMAIL') {
    return {
      smtpPreset: 'GMAIL',
      smtpHost: 'smtp.gmail.com',
      smtpPort: 465,
      smtpSecure: true,
    };
  }
  if (preset === 'MICROSOFT_365') {
    return {
      smtpPreset: 'MICROSOFT_365',
      smtpHost: 'smtp.office365.com',
      smtpPort: 587,
      smtpSecure: false,
    };
  }
  return {
    smtpPreset: 'CUSTOM',
    smtpHost: current.smtpHost,
    smtpPort: current.smtpPort,
    smtpSecure: current.smtpSecure,
  };
}

export function buildVietQrQuicklinkPreviewUrl(options: {
  bankBin: string;
  bankAccountNo: string;
  bankAccountName: string;
  amountVnd?: number;
  transferContent?: string;
}): string {
  const cleanBin = options.bankBin.trim() || '970422';
  const cleanAcc = options.bankAccountNo.trim() || '0000000000';
  const amount = Math.max(1000, Math.round(options.amountVnd ?? 10000));
  const addInfo = (options.transferContent ?? 'KIEM TRA VIETQR TRYVIBE').trim();
  const accountName = normalizeBankAccountHolderUpper(
    options.bankAccountName || 'TRYVIBE FASHION STORE',
  );
  const qs = new URLSearchParams({
    amount: String(amount),
    addInfo,
    accountName,
  });
  return `https://img.vietqr.io/image/${encodeURIComponent(cleanBin)}-${encodeURIComponent(cleanAcc)}-compact2.png?${qs.toString()}`;
}

export type AgencyGroupStepUpUpdateRequest = UpdateAgencySettingsGroupRequest & {
  otpCode?: string;
  otpMethod?: 'EMAIL_OTP' | 'TOTP';
};

export function buildAgencyGroupUpdateRequest(options: {
  group: AgencySettingGroup;
  displayPayload: Record<string, unknown>;
  secretInputs: Record<string, string>;
  clearSecretFields?: readonly string[];
  currentPassword?: string;
  otpCode?: string;
  otpMethod?: 'EMAIL_OTP' | 'TOTP';
  skipLiveVerify?: boolean;
}): AgencyGroupStepUpUpdateRequest {
  const secretFieldSet = new Set<string>(
    AGENCY_GROUP_SECRET_FIELDS[options.group] ?? [],
  );
  const clearSet = new Set<string>(
    (options.clearSecretFields ?? []).filter((f) => secretFieldSet.has(f)),
  );

  const mergedPayload: Record<string, unknown> = {
    ...options.displayPayload,
  };

  for (const [key, rawVal] of Object.entries(options.secretInputs ?? {})) {
    if (!secretFieldSet.has(key)) continue;
    if (clearSet.has(key)) continue;
    const trimmed = typeof rawVal === 'string' ? rawVal.trim() : '';
    if (trimmed.length > 0) {
      mergedPayload[key] = trimmed;
    }
  }

  const req: AgencyGroupStepUpUpdateRequest = {
    skipLiveVerify: Boolean(options.skipLiveVerify),
    clearSecretFields: Array.from(clearSet),
    payload: mergedPayload,
  };

  if (isStepUpRequiredForSettingGroup(options.group)) {
    if (options.currentPassword && options.currentPassword.length > 0) {
      req.currentPassword = options.currentPassword;
    }
    const cleanOtp = options.otpCode?.trim() ?? '';
    if (cleanOtp.length >= 6) {
      req.otpCode = cleanOtp;
      req.otpMethod = options.otpMethod ?? 'EMAIL_OTP';
    }
  }

  return req;
}

export function parseAdminExceptionEmailsInput(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,;]+/)
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.includes('@') && item.length >= 5),
    ),
  );
}

export function resolveCurrentNetworkStorefrontUrl(
  rawLiveUrl?: string,
): string {
  const candidate = (rawLiveUrl ?? buildStorefrontLiveUrl(''))
    .trim()
    .replace(/\/+$/, '');
  if (!candidate) return '';
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '');
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '0.0.0.0'
    ) {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

type EmailOAuthFormState = EmailOAuthDisplayConfig & {
  publicStorefrontUrl?: string;
};

interface VietQrPreviewState {
  bankCode: string;
  bankBin: string;
  bankName: string;
  accountNo: string;
  accountName: string;
  amountVnd: number;
  transferContent: string;
  qrImageUrl: string;
  verifiedByServer: boolean;
}

function makeDefaultGroupMeta(
  group: AgencySettingGroup,
): Omit<AgencyGroupMaskedState<Record<string, unknown>>, 'display'> {
  return {
    group,
    healthMode: AgencyConnectionHealthMode.LOCAL_FALLBACK,
    stepUpRequired: isStepUpRequiredForSettingGroup(group),
    persistedInVault: false,
    configuredSecrets: {},
    maskedHints: {},
    lastVerifiedAt: null,
    lastVerifyOk: null,
    updatedByEmail: null,
    versionSeq: 0,
    updatedAt: null,
  };
}

export function AgencySettingsHubTab({
  roles,
  session,
  mfaVerified = false,
  darkMode = false,
  showAllSectionsForTest = false,
  onNavigateTab,
  onOpenMyAccount,
  onRefreshOverview,
}: AgencySettingsHubTabProps) {
  const isSuperAdmin = roles.includes(Role.SUPER_ADMIN);
  const [activeSection, setActiveSection] =
    useState<AgencyActiveTabSection>('legal_einvoice');
  const [showQuickAccountDrawer, setShowQuickAccountDrawer] = useState(false);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [napasBanks, setNapasBanks] = useState<readonly AgencyNapasBankEntry[]>(
    AGENCY_NAPAS_BANKS,
  );

  // Group Meta states
  const [groupMetas, setGroupMetas] = useState<
    Record<
      AgencySettingGroup,
      Omit<AgencyGroupMaskedState<Record<string, unknown>>, 'display'>
    >
  >(() => ({
    legal_einvoice: makeDefaultGroupMeta('legal_einvoice'),
    payment_banking: makeDefaultGroupMeta('payment_banking'),
    shipping_warehouse: makeDefaultGroupMeta('shipping_warehouse'),
    omnichannel: makeDefaultGroupMeta('omnichannel'),
    email_oauth: makeDefaultGroupMeta('email_oauth'),
  }));

  // Group Display Form States
  const [legalForm, setLegalForm] = useState<LegalEinvoiceDisplayConfig>(() =>
    LegalEinvoiceDisplayConfigSchema.parse({}),
  );
  const [legalSecrets, setLegalSecrets] = useState<Record<string, string>>({});
  const [legalClearSecrets, setLegalClearSecrets] = useState<string[]>([]);

  const [paymentForm, setPaymentForm] = useState<PaymentBankingDisplayConfig>(
    () => PaymentBankingDisplayConfigSchema.parse({}),
  );
  const [paymentSecrets, setPaymentSecrets] = useState<Record<string, string>>(
    {},
  );
  const [paymentClearSecrets, setPaymentClearSecrets] = useState<string[]>([]);
  const [vietQrPreview, setVietQrPreview] = useState<VietQrPreviewState | null>(
    null,
  );

  const [shippingForm, setShippingForm] =
    useState<ShippingWarehouseDisplayConfig>(() =>
      ShippingWarehouseDisplayConfigSchema.parse({}),
    );
  const [shippingSecrets, setShippingSecrets] = useState<
    Record<string, string>
  >({});
  const [shippingClearSecrets, setShippingClearSecrets] = useState<string[]>(
    [],
  );

  const [omnichannelForm, setOmnichannelForm] =
    useState<OmnichannelDisplayConfig>(() =>
      OmnichannelDisplayConfigSchema.parse({}),
    );
  const [omnichannelSecrets, setOmnichannelSecrets] = useState<
    Record<string, string>
  >({});
  const [omnichannelClearSecrets, setOmnichannelClearSecrets] = useState<
    string[]
  >([]);
  const [omnichannelModalOpen, setOmnichannelModalOpen] = useState(false);
  const [selectedOmnichannelPlatform, setSelectedOmnichannelPlatform] =
    useState<OmnichannelLivePlatformKey>('FACEBOOK_MESSENGER');
  const [liveOmnichannelConnectors, setLiveOmnichannelConnectors] =
    useState<OmnichannelConnectorsStatusDto | null>(null);
  const [probingPlatformSlug, setProbingPlatformSlug] =
    useState<OmnichannelLiveRouteSlug | null>(null);

  const [emailForm, setEmailForm] = useState<EmailOAuthFormState>(() => ({
    ...EmailOAuthDisplayConfigSchema.parse({}),
    publicStorefrontUrl: '',
  }));
  const [oauthEmailsText, setOauthEmailsText] = useState('');
  const [emailSecrets, setEmailSecrets] = useState<Record<string, string>>({});
  const [emailClearSecrets, setEmailClearSecrets] = useState<string[]>([]);
  const [testRecipientEmail, setTestRecipientEmail] = useState(
    session?.user.email ?? '',
  );

  // Per-group Probe & Save Feedback
  const [probingGroup, setProbingGroup] = useState<string | null>(null);
  const [savingGroup, setSavingGroup] = useState<AgencySettingGroup | null>(
    null,
  );
  const [probeResults, setProbeResults] = useState<
    Partial<Record<AgencySettingGroup, TestAgencyIntegrationResponse>>
  >({});
  const [groupMessages, setGroupMessages] = useState<
    Partial<
      Record<AgencySettingGroup, { kind: 'success' | 'error'; text: string }>
    >
  >({});

  // Step-Up Password or 2FA OTP/TOTP Re-Verification Modal State (supports Google/GitHub OAuth owners)
  const [pendingStepUpGroup, setPendingStepUpGroup] =
    useState<AgencySettingGroup | null>(null);
  const [stepUpMode, setStepUpMode] = useState<'PASSWORD' | 'OTP_2FA'>(
    'PASSWORD',
  );
  const [stepUpPassword, setStepUpPassword] = useState('');
  const [stepUpOtpMethod, setStepUpOtpMethod] = useState<'EMAIL_OTP' | 'TOTP'>(
    'EMAIL_OTP',
  );
  const [stepUpOtpCode, setStepUpOtpCode] = useState('');
  const [sendingStepUpOtp, setSendingStepUpOtp] = useState(false);
  const [stepUpOtpNotice, setStepUpOtpNotice] = useState<string | null>(null);
  const [stepUpError, setStepUpError] = useState<string | null>(null);

  const hydrateGroupFromState = useCallback(
    (
      group: AgencySettingGroup,
      maskedState: AgencyGroupMaskedState<Record<string, unknown>>,
    ) => {
      const { display, ...meta } = maskedState;
      setGroupMetas((prev) => ({
        ...prev,
        [group]: meta,
      }));

      if (group === 'legal_einvoice') {
        const parsed = LegalEinvoiceDisplayConfigSchema.safeParse(display);
        if (parsed.success) setLegalForm(parsed.data);
        setLegalSecrets({});
        setLegalClearSecrets([]);
      } else if (group === 'payment_banking') {
        const parsed = PaymentBankingDisplayConfigSchema.safeParse(display);
        if (parsed.success) setPaymentForm(parsed.data);
        setPaymentSecrets({});
        setPaymentClearSecrets([]);
      } else if (group === 'shipping_warehouse') {
        const parsed = ShippingWarehouseDisplayConfigSchema.safeParse(display);
        if (parsed.success) setShippingForm(parsed.data);
        setShippingSecrets({});
        setShippingClearSecrets([]);
      } else if (group === 'omnichannel') {
        const parsed = OmnichannelDisplayConfigSchema.safeParse(display);
        if (parsed.success) setOmnichannelForm(parsed.data);
        setOmnichannelSecrets({});
        setOmnichannelClearSecrets([]);
      } else if (group === 'email_oauth') {
        const parsed = EmailOAuthDisplayConfigSchema.safeParse(display);
        const rawPublicUrl =
          typeof display?.publicStorefrontUrl === 'string'
            ? display.publicStorefrontUrl.trim()
            : '';
        if (parsed.success) {
          setEmailForm({
            ...parsed.data,
            publicStorefrontUrl:
              (parsed.data as EmailOAuthFormState).publicStorefrontUrl ??
              rawPublicUrl,
          });
          setOauthEmailsText(parsed.data.oauthAdminExceptionEmails.join(', '));
        }
        setEmailSecrets({});
        setEmailClearSecrets([]);
      }
    },
    [],
  );

  const loadAgencyOverview = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await adminFetch<AgencySettingsOverviewResponse>(
      '/api/v1/admin/agency-settings',
    );
    setLoading(false);

    if (!res.ok || !res.data) {
      setLoadError(
        res.error?.message ||
          'Không thể tải cấu hình Trung tâm Cài đặt & Kết nối Đại lý lúc này.',
      );
      return;
    }

    if (Array.isArray(res.data.napasBanks) && res.data.napasBanks.length > 0) {
      setNapasBanks(res.data.napasBanks);
    }

    const groups = res.data.groups;
    if (groups) {
      hydrateGroupFromState(
        'legal_einvoice',
        groups.legal_einvoice as unknown as AgencyGroupMaskedState,
      );
      hydrateGroupFromState(
        'payment_banking',
        groups.payment_banking as unknown as AgencyGroupMaskedState,
      );
      hydrateGroupFromState(
        'shipping_warehouse',
        groups.shipping_warehouse as unknown as AgencyGroupMaskedState,
      );
      hydrateGroupFromState(
        'omnichannel',
        groups.omnichannel as unknown as AgencyGroupMaskedState,
      );
      hydrateGroupFromState(
        'email_oauth',
        groups.email_oauth as unknown as AgencyGroupMaskedState,
      );
    }
  }, [hydrateGroupFromState]);

  useEffect(() => {
    if (session?.user.email && !testRecipientEmail) {
      setTestRecipientEmail(session.user.email);
    }
  }, [session?.user.email, testRecipientEmail]);

  useEffect(() => {
    if (!isSuperAdmin) {
      setLoading(false);
      return;
    }
    void loadAgencyOverview();
  }, [isSuperAdmin, loadAgencyOverview]);

  const buildCandidatePayloadForGroup = useCallback(
    (group: AgencySettingGroup): {
      displayPayload: Record<string, unknown>;
      secretInputs: Record<string, string>;
      clearSecrets: string[];
    } => {
      switch (group) {
        case 'legal_einvoice':
          return {
            displayPayload: { ...legalForm },
            secretInputs: legalSecrets,
            clearSecrets: legalClearSecrets,
          };
        case 'payment_banking':
          return {
            displayPayload: {
              ...paymentForm,
              bankAccountName: normalizeBankAccountHolderUpper(
                paymentForm.bankAccountName,
              ),
            },
            secretInputs: paymentSecrets,
            clearSecrets: paymentClearSecrets,
          };
        case 'shipping_warehouse':
          return {
            displayPayload: { ...shippingForm },
            secretInputs: shippingSecrets,
            clearSecrets: shippingClearSecrets,
          };
        case 'omnichannel': {
          const { connectorsStatus: _omitStatus, ...restOmni } =
            omnichannelForm;
          void _omitStatus;
          return {
            displayPayload: { ...restOmni },
            secretInputs: omnichannelSecrets,
            clearSecrets: omnichannelClearSecrets,
          };
        }
        case 'email_oauth':
          return {
            displayPayload: {
              ...emailForm,
              publicStorefrontUrl: (emailForm.publicStorefrontUrl ?? '')
                .trim()
                .replace(/\/+$/, ''),
              oauthAdminExceptionEmails:
                parseAdminExceptionEmailsInput(oauthEmailsText),
            },
            secretInputs: emailSecrets,
            clearSecrets: emailClearSecrets,
          };
      }
    },
    [
      legalForm,
      legalSecrets,
      legalClearSecrets,
      paymentForm,
      paymentSecrets,
      paymentClearSecrets,
      shippingForm,
      shippingSecrets,
      shippingClearSecrets,
      omnichannelForm,
      omnichannelSecrets,
      omnichannelClearSecrets,
      emailForm,
      oauthEmailsText,
      emailSecrets,
      emailClearSecrets,
    ],
  );

  const handleProbeIntegration = async (
    group: AgencySettingGroup,
    provider?: string,
    extra?: { amountVnd?: number; recipientEmail?: string },
  ) => {
    if (probingGroup || savingGroup) return;
    const probeKey = `${group}:${provider ?? 'default'}`;
    setProbingGroup(probeKey);
    setGroupMessages((prev) => ({ ...prev, [group]: undefined }));

    const { displayPayload, secretInputs, clearSecrets } =
      buildCandidatePayloadForGroup(group);
    const updateEnvelope = buildAgencyGroupUpdateRequest({
      group,
      displayPayload,
      secretInputs,
      clearSecretFields: clearSecrets,
    });

    // If probing VietQR preview, immediately prepare client preview card and enrich from server probe
    if (group === 'payment_banking' && provider === 'vietqr') {
      const bankMeta =
        findNapasBankByCodeOrBin(paymentForm.bankCode) ??
        findNapasBankByCodeOrBin(paymentForm.bankBin);
      const fallbackTransfer = `${paymentForm.sepayOrderPrefix || 'TRYVIBE'} KIEMTRA`;
      setVietQrPreview({
        bankCode: bankMeta?.code || paymentForm.bankCode || 'MB',
        bankBin: bankMeta?.bin || paymentForm.bankBin || '970422',
        bankName: bankMeta?.nameVi || paymentForm.bankCode || 'MB Bank',
        accountNo: paymentForm.bankAccountNo || '0000000000',
        accountName: normalizeBankAccountHolderUpper(
          paymentForm.bankAccountName,
        ),
        amountVnd: extra?.amountVnd ?? 10000,
        transferContent: fallbackTransfer,
        qrImageUrl: buildVietQrQuicklinkPreviewUrl({
          bankBin: bankMeta?.bin || paymentForm.bankBin,
          bankAccountNo: paymentForm.bankAccountNo,
          bankAccountName: paymentForm.bankAccountName,
          amountVnd: extra?.amountVnd ?? 10000,
          transferContent: fallbackTransfer,
        }),
        verifiedByServer: false,
      });
    }

    const res = await adminFetch<TestAgencyIntegrationResponse>(
      '/api/v1/admin/agency-settings/test',
      {
        method: 'POST',
        timeoutMs: 18000,
        body: JSON.stringify({
          group,
          category: group,
          ...(provider ? { provider } : {}),
          ...(extra?.amountVnd ? { amountVnd: extra.amountVnd } : {}),
          ...(extra?.recipientEmail
            ? { recipientEmail: extra.recipientEmail }
            : {}),
          candidatePayload: updateEnvelope.payload,
        }),
      },
    );
    setProbingGroup(null);

    if (!res.ok || !res.data) {
      const errText =
        res.error?.message ||
        'Kiểm tra kết nối không thành công. Vui lòng rà soát lại thông tin tài khoản hoặc khóa kết nối.';
      setGroupMessages((prev) => ({
        ...prev,
        [group]: { kind: 'error', text: errText },
      }));
      emitPortalToast({
        kind: 'error',
        title: 'KIỂM TRA KẾT NỐI CHƯA ĐẠT',
        message: errText,
      });
      return;
    }

    setProbeResults((prev) => ({ ...prev, [group]: res.data! }));

    if (
      group === 'payment_banking' &&
      res.data.previewPayload &&
      typeof res.data.previewPayload === 'object'
    ) {
      const p = res.data.previewPayload as Record<string, unknown>;
      const bankMeta =
        findNapasBankByCodeOrBin(String(p.bankCode ?? paymentForm.bankCode)) ??
        findNapasBankByCodeOrBin(String(p.bankBin ?? paymentForm.bankBin));
      const accNo = String(p.accountNo ?? paymentForm.bankAccountNo);
      const accName = normalizeBankAccountHolderUpper(
        String(p.accountName ?? paymentForm.bankAccountName),
      );
      const bin = String(p.bankBin ?? bankMeta?.bin ?? paymentForm.bankBin);
      const amt =
        typeof p.amountVnd === 'number' && Number.isFinite(p.amountVnd)
          ? p.amountVnd
          : 10000;
      const content = String(
        p.transferContent ?? `${paymentForm.sepayOrderPrefix || 'TRYVIBE'} KIEMTRA`,
      );
      const qrUrl =
        typeof p.qrSvgDataUrl === 'string' && p.qrSvgDataUrl.trim().length > 0
          ? p.qrSvgDataUrl.trim()
          : typeof p.qrImageUrl === 'string' && p.qrImageUrl.trim().length > 0
            ? p.qrImageUrl.trim()
            : buildVietQrQuicklinkPreviewUrl({
                bankBin: bin,
                bankAccountNo: accNo,
                bankAccountName: accName,
                amountVnd: amt,
                transferContent: content,
              });
      setVietQrPreview({
        bankCode: String(p.bankCode ?? bankMeta?.code ?? paymentForm.bankCode),
        bankBin: bin,
        bankName: String(
          p.bankName ?? bankMeta?.nameVi ?? paymentForm.bankCode,
        ),
        accountNo: accNo,
        accountName: accName,
        amountVnd: amt,
        transferContent: content,
        qrImageUrl: qrUrl,
        verifiedByServer: res.data.ok,
      });
    }

    emitPortalToast({
      kind: res.data.ok ? 'success' : 'error',
      title: res.data.ok
        ? 'KẾT NỐI THÔNG SUỐT'
        : 'KIỂM TRA KẾT NỐI CHƯA THÀNH CÔNG',
      message: res.data.summaryVi,
    });
  };

  const handleSendStepUpEmailOtp = async () => {
    if (sendingStepUpOtp) return;
    setSendingStepUpOtp(true);
    setStepUpError(null);
    setStepUpOtpNotice(null);
    const res = await adminFetch<{ sent?: boolean; message?: string }>(
      '/api/v1/auth/2fa/email-otp/send',
      {
        method: 'POST',
        body: JSON.stringify({ purpose: 'MFA_LOGIN' }),
      },
    );
    setSendingStepUpOtp(false);
    if (res.ok) {
      setStepUpOtpNotice(
        'Đã gửi mã xác thực 6 chữ số tới Email Chủ đại lý của bạn.',
      );
    } else {
      setStepUpError(
        res.error?.message ||
          'Chưa thể gửi mã Email OTP lúc này. Bạn có thể dùng mã ứng dụng TOTP.',
      );
    }
  };

  const executeSaveGroup = async (
    group: AgencySettingGroup,
    stepUpAuth?: {
      currentPassword?: string;
      otpCode?: string;
      otpMethod?: 'EMAIL_OTP' | 'TOTP';
    },
  ) => {
    setSavingGroup(group);
    setStepUpError(null);
    setGroupMessages((prev) => ({ ...prev, [group]: undefined }));

    const { displayPayload, secretInputs, clearSecrets } =
      buildCandidatePayloadForGroup(group);
    const requestBody = buildAgencyGroupUpdateRequest({
      group,
      displayPayload,
      secretInputs,
      clearSecretFields: clearSecrets,
      currentPassword: stepUpAuth?.currentPassword,
      otpCode: stepUpAuth?.otpCode,
      otpMethod: stepUpAuth?.otpMethod,
    });

    const res = await adminFetch<AgencyGroupMaskedState>(
      `/api/v1/admin/agency-settings/${encodeURIComponent(group)}`,
      {
        method: 'PUT',
        timeoutMs: 20000,
        body: JSON.stringify(requestBody),
      },
    );
    setSavingGroup(null);

    if (!res.ok || !res.data) {
      const errMsg =
        res.error?.message ||
        'Không thể lưu cấu hình nhóm này. Vui lòng kiểm tra lại mật khẩu / mã 2FA hoặc kết nối dịch vụ.';
      if (pendingStepUpGroup === group) {
        setStepUpError(errMsg);
      }
      setGroupMessages((prev) => ({
        ...prev,
        [group]: { kind: 'error', text: errMsg },
      }));
      emitPortalToast({
        kind: 'error',
        title: 'LƯU CẤU HÌNH THẤT BẠI',
        message: errMsg,
      });
      return;
    }

    hydrateGroupFromState(group, res.data);
    setPendingStepUpGroup(null);
    setStepUpPassword('');
    setStepUpOtpCode('');
    setStepUpOtpNotice(null);
    setStepUpError(null);

    const okMsg =
      'Đã mã hóa bảo mật & đồng bộ nóng sang toàn bộ dịch vụ bán hàng, thanh toán và thông báo ngay lập tức (0 giây khởi động lại).';
    setGroupMessages((prev) => ({
      ...prev,
      [group]: { kind: 'success', text: okMsg },
    }));
    emitPortalToast({
      kind: 'success',
      title: 'ĐỒNG BỘ NÓNG THÀNH CÔNG',
      message: okMsg,
    });
    onRefreshOverview?.();
  };

  const handleRequestSaveGroup = (group: AgencySettingGroup) => {
    if (savingGroup || probingGroup) return;
    if (isStepUpRequiredForSettingGroup(group)) {
      setPendingStepUpGroup(group);
      setStepUpPassword('');
      setStepUpOtpCode('');
      setStepUpOtpNotice(null);
      setStepUpError(null);
      return;
    }
    void executeSaveGroup(group);
  };

  const handleConfirmStepUpSubmit = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!pendingStepUpGroup || savingGroup) return;
    if (stepUpMode === 'OTP_2FA') {
      const cleanOtp = stepUpOtpCode.replace(/\D/g, '');
      if (cleanOtp.length < 6) {
        setStepUpError(
          'Vui lòng nhập đủ mã xác thực 2FA 6 chữ số (Email OTP hoặc TOTP).',
        );
        return;
      }
      await executeSaveGroup(pendingStepUpGroup, {
        otpCode: cleanOtp,
        otpMethod: stepUpOtpMethod,
      });
      return;
    }
    if (!stepUpPassword) {
      setStepUpError(
        'Vui lòng nhập mật khẩu Chủ đại lý hiện tại (hoặc chuyển sang Xác thực bằng Mã 2FA nếu đăng nhập Google/GitHub).',
      );
      return;
    }
    await executeSaveGroup(pendingStepUpGroup, {
      currentPassword: stepUpPassword,
    });
  };

  const loadLiveOmnichannelConnectors = useCallback(async () => {
    const res = await fetchAdminOmnichannelConnectors();
    if (res.ok && res.data) {
      setLiveOmnichannelConnectors(res.data);
    }
  }, []);

  useEffect(() => {
    if (!isSuperAdmin) return;
    if (activeSection === 'omnichannel' || showAllSectionsForTest) {
      void loadLiveOmnichannelConnectors();
    }
  }, [
    isSuperAdmin,
    activeSection,
    showAllSectionsForTest,
    loadLiveOmnichannelConnectors,
  ]);

  const omnichannelPlatformsSummary = useMemo(() => {
    if (liveOmnichannelConnectors) {
      return liveOmnichannelConnectors.platforms;
    }
    const normalized = normalizeOmnichannelConnectorsResponse(
      omnichannelForm.connectorsStatus ?? null,
    );
    return normalized.platforms;
  }, [liveOmnichannelConnectors, omnichannelForm.connectorsStatus]);

  const handleOpenOmnichannelPlatformDrawer = (
    platform: OmnichannelLivePlatformKey,
  ) => {
    setSelectedOmnichannelPlatform(platform);
    setOmnichannelModalOpen(true);
  };

  const handleQuickProbePlatformCard = async (
    routeSlug: OmnichannelLiveRouteSlug,
    platform: OmnichannelLivePlatformKey,
    shortName: string,
  ) => {
    if (probingPlatformSlug || Boolean(probingGroup)) return;
    setProbingPlatformSlug(routeSlug);
    const res = await probeAdminOmnichannelConnector(routeSlug, platform);
    setProbingPlatformSlug(null);

    if (res.ok && res.data) {
      const banner = formatOmnichannelProbeBannerVi(res.data);
      setGroupMessages((prev) => ({
        ...prev,
        omnichannel: {
          kind: res.data!.ok ? 'success' : 'error',
          text: banner.messageVi,
        },
      }));
      emitPortalToast({
        kind: res.data.ok ? 'success' : 'error',
        title: res.data.ok
          ? `Đã kết nối ${shortName}`
          : `Kiểm tra ${shortName} chưa thông`,
        message: banner.messageVi,
      });
      void loadLiveOmnichannelConnectors();
    } else {
      const msg =
        res.error?.message ||
        `Chưa thể kiểm tra kết nối trực tuyến ${shortName} lúc này.`;
      setGroupMessages((prev) => ({
        ...prev,
        omnichannel: { kind: 'error', text: msg },
      }));
      emitPortalToast({
        kind: 'error',
        title: `Kiểm tra ${shortName} thất bại`,
        message: msg,
      });
    }
  };

  const surfaceCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const subtleCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const inputCls =
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';

  const renderHealthBadge = (group: AgencySettingGroup) => {
    const meta = groupMetas[group];
    const badge = formatConnectionHealthBadgeVi(meta.healthMode);
    const toneCls =
      badge.tone === 'emerald'
        ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
        : badge.tone === 'amber'
          ? 'border-amber-500/35 bg-amber-500/15 text-amber-700 dark:text-amber-300'
          : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';

    return (
      <div className="flex flex-wrap items-center gap-2">
        <span
          data-testid={`agency-health-badge-${group}`}
          className={`inline-flex items-center whitespace-nowrap rounded-full border px-3 py-1 text-[11px] font-semibold ${toneCls}`}
        >
          {badge.labelVi}
        </span>
        {meta.versionSeq > 0 ? (
          <span className="whitespace-nowrap rounded-full border border-[var(--adm-border)] px-2.5 py-0.5 font-mono text-[10.5px] tabular-nums opacity-80">
            Phiên bản #{meta.versionSeq}
          </span>
        ) : null}
        {meta.lastVerifiedAt ? (
          <span
            className={`whitespace-nowrap font-mono text-[10.5px] tabular-nums ${mutedCls}`}
          >
            Kiểm tra:{' '}
            {new Date(meta.lastVerifiedAt).toLocaleTimeString('vi-VN')}
          </span>
        ) : null}
      </div>
    );
  };

  const renderGuideBox = (meta: AgencyHubSectionGuideMeta) => (
    <div
      className={`rounded-2xl border p-3.5 text-xs leading-relaxed ${subtleCls}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[10.5px] font-bold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
          Hướng dẫn 3 bước cho Cửa hàng (Không cần kỹ thuật)
        </span>
        {meta.stepUpProtected ? (
          <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-text)] px-2.5 py-0.5 text-[10px] font-semibold text-[var(--adm-surface)]">
            Có khóa xác nhận mật khẩu Chủ cửa hàng
          </span>
        ) : null}
      </div>
      <ol className="mt-2 grid gap-2 md:grid-cols-3">
        {meta.stepsVi.map((step, index) => (
          <li
            key={step}
            className="rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface)] px-3 py-2 text-[11.5px]"
          >
            <strong className="text-[var(--adm-text)]">Bước {index + 1}:</strong> {step}
          </li>
        ))}
      </ol>
    </div>
  );

  const renderSecretInput = (options: {
    group: AgencySettingGroup;
    fieldKey: string;
    labelVi: string;
    value: string;
    onChange: (val: string) => void;
    clearList: string[];
    onToggleClear: (fieldKey: string) => void;
    placeholder?: string;
  }) => {
    const meta = groupMetas[options.group];
    const hint = meta.maskedHints?.[options.fieldKey] ?? null;
    const isConfigured = Boolean(
      meta.configuredSecrets?.[options.fieldKey] || hint,
    );
    const markedForClear = options.clearList.includes(options.fieldKey);

    return (
      <div className="block text-xs">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="font-semibold text-[var(--adm-text)]">{options.labelVi}</span>
          <div className="flex items-center gap-2">
            {isConfigured && !markedForClear ? (
              <span className="whitespace-nowrap rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                ✓ Đã mã hóa {hint ? `· ${hint}` : ''}
              </span>
            ) : null}
            {isConfigured ? (
              <button
                type="button"
                onClick={() => options.onToggleClear(options.fieldKey)}
                className="whitespace-nowrap text-[10.5px] font-semibold text-rose-600 hover:underline"
              >
                {markedForClear ? 'Hoàn tác xóa khóa' : 'Xóa khóa cũ'}
              </button>
            ) : null}
          </div>
        </div>
        <input
          type="password"
          autoComplete="off"
          disabled={markedForClear}
          value={markedForClear ? '' : options.value}
          onChange={(e) => options.onChange(e.target.value)}
          placeholder={
            markedForClear
              ? 'Sẽ xóa khóa cũ khi bấm Lưu'
              : hint
                ? `Đang lưu mã hóa ${hint} — để trống nếu giữ nguyên`
                : isConfigured
                  ? 'Đang lưu mã hóa an toàn — để trống nếu giữ nguyên'
                  : (options.placeholder ?? 'Nhập mã kết nối bảo mật')
          }
          className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none disabled:opacity-55 ${inputCls}`}
        />
      </div>
    );
  };

  const renderGroupFeedbackAndProbe = (group: AgencySettingGroup) => {
    const probe = probeResults[group];
    const msg = groupMessages[group];

    return (
      <div className="space-y-2">
        {probe ? (
          <div
            role="status"
            data-testid={`agency-probe-banner-${group}`}
            className={`rounded-2xl border px-4 py-3 text-xs ${
              probe.ok
                ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-800 dark:text-emerald-200'
                : 'border-rose-500/35 bg-rose-500/15 text-rose-800 dark:text-rose-200'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
              <span>
                {probe.ok ? '✓ ' : '✕ '}
                {probe.summaryVi}
              </span>
              <span className="whitespace-nowrap font-mono text-[10.5px] tabular-nums">
                {Math.round(probe.latencyMs)} ms
              </span>
            </div>
            {probe.errorDetail ? (
              <p className="mt-1 text-[11px] opacity-90">{probe.errorDetail}</p>
            ) : null}
          </div>
        ) : null}

        {msg ? (
          <div
            role={msg.kind === 'error' ? 'alert' : 'status'}
            className={`rounded-2xl border px-4 py-2.5 text-xs font-medium ${
              msg.kind === 'success'
                ? 'border-emerald-500/35 bg-emerald-500/12 text-emerald-800 dark:text-emerald-200'
                : 'border-rose-500/35 bg-rose-500/15 text-rose-800 dark:text-rose-200'
            }`}
          >
            {msg.text}
          </div>
        ) : null}
      </div>
    );
  };

  if (!isSuperAdmin) {
    return (
      <div
        data-testid="agency-settings-hub-forbidden"
        className={`rounded-xl border p-8 text-center ${surfaceCls}`}
      >
        <h2 className="font-editorial text-3xl">
          Khu vực dành riêng cho Chủ Đại Lý
        </h2>
        <p className={`mt-2 text-xs ${mutedCls}`}>
          Trung tâm Cài đặt &amp; Kết nối Đại lý chỉ mở cho tài khoản Chủ đại lý
          đã xác thực bảo mật 2 lớp.
        </p>
      </div>
    );
  }

  const toggleClearField = (
    setter: React.Dispatch<React.SetStateAction<string[]>>,
    key: string,
  ) => {
    setter((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    );
  };

  return (
    <div data-testid="agency-settings-hub-tab" className="space-y-5">
      {/* Compact Top Header + 6 Horizontal Section Selector Tabs */}
      <header className={`rounded-2xl border px-5 py-3.5 shadow-xs ${surfaceCls}`}>
        <div className="flex min-h-[44px] flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-base font-semibold tracking-tight">
              Cài đặt Cửa hàng &amp; Kết nối Đối tác
            </h2>
            <span className="rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
              Đồng bộ tức thì · Bảo mật khóa kết nối
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="btn-open-quick-account-drawer"
              onClick={() => setShowQuickAccountDrawer(true)}
              className="shrink-0 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs font-semibold hover:border-[var(--adm-text)]"
            >
              Tài khoản cá nhân &amp; Khôi phục
            </button>

            <button
              type="button"
              data-testid="agency-hub-refresh-btn"
              disabled={loading}
              onClick={() => void loadAgencyOverview()}
              className="shrink-0 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-xs font-semibold hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
            >
              {loading ? 'Đang đồng bộ...' : 'Tải lại cấu hình'}
            </button>
          </div>
        </div>

        {loadError ? (
          <p
            role="alert"
            className="mt-3 rounded-2xl border border-amber-500/35 bg-amber-500/15 px-4 py-2.5 text-xs text-amber-800 dark:text-amber-200"
          >
            {loadError}
          </p>
        ) : null}

        {/* 6 Horizontal Section Selector Tabs — Renders strictly 1 section at a time */}
        <div
          role="tablist"
          aria-label="Phân mục cài đặt cửa hàng"
          className="mt-3 flex flex-wrap gap-1.5 border-t border-[var(--adm-border)] pt-3"
        >
          {AGENCY_HORIZONTAL_TABS.map((tab) => {
            const active = activeSection === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`agency-tab-btn-${tab.id}`}
                onClick={() => setActiveSection(tab.id)}
                className={`whitespace-nowrap rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  active
                    ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : `border border-[var(--adm-border-strong)] ${subtleCls} hover:border-[var(--adm-text)]`
                }`}
              >
                {tab.labelVi}
              </button>
            );
          })}
        </div>
      </header>

      {/* Slide-Over Drawer: Quick Account & Emergency Recovery Codes */}
      <AdminModalShell
        open={showQuickAccountDrawer || showAllSectionsForTest}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Tài khoản cá nhân và mã khôi phục khẩn cấp"
        maxWidthClassName="max-w-lg"
        eyebrow=""
        title={AGENCY_HUB_SECTIONS_META[0]!.titleVi}
        onClose={() => setShowQuickAccountDrawer(false)}
      >
        <section
          id="agency-sec-quick_account"
          data-testid="agency-hub-section-quick_account"
          className="space-y-4 text-xs"
        >
          <p className={mutedCls}>{AGENCY_HUB_SECTIONS_META[0]!.subtitleVi}</p>
          {renderGuideBox(AGENCY_HUB_SECTIONS_META[0]!)}

          <div className="space-y-3">
            <div className={`flex flex-col justify-between rounded-2xl border p-4 ${subtleCls}`}>
              <div>
                <p className="text-xs font-bold text-[var(--adm-text)]">
                  Hồ sơ &amp; Đổi mật khẩu riêng
                </p>
                <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
                  Đổi mật khẩu đang dùng, cập nhật Họ tên, Số điện thoại hoặc
                  Email đăng nhập của Chủ cửa hàng.
                </p>
              </div>
              <button
                type="button"
                data-testid="hub-quick-open-my-password-btn"
                onClick={() => {
                  setShowQuickAccountDrawer(false);
                  onOpenMyAccount?.('password');
                }}
                className="mt-3 w-full rounded-full bg-[var(--adm-text)] py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
              >
                Mở Đổi mật khẩu của tôi →
              </button>
            </div>

            <div className={`flex flex-col justify-between rounded-2xl border p-4 ${subtleCls}`}>
              <div>
                <p className="text-xs font-bold text-[var(--adm-text)]">
                  Bộ 8 Mã Khôi Phục Khẩn Cấp
                </p>
                <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
                  Sinh bộ 8 mã dự phòng mới (tải tệp .txt lưu trữ) để luôn tự mở
                  khóa được tài khoản Chủ cửa hàng kể cả khi mất mạng ngoài.
                </p>
              </div>
              <button
                type="button"
                data-testid="hub-quick-open-recovery-codes-btn"
                onClick={() => {
                  setShowQuickAccountDrawer(false);
                  onOpenMyAccount?.('recovery');
                }}
                className="mt-3 w-full rounded-full border border-[var(--adm-border-strong)] py-2 text-xs font-semibold hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
              >
                Quản lý 8 Mã khẩn cấp →
              </button>
            </div>

            <div className={`flex flex-col justify-between rounded-2xl border p-4 ${subtleCls}`}>
              <div>
                <p className="text-xs font-bold text-[var(--adm-text)]">
                  Cấp mật khẩu nhân viên &amp; Phân quyền
                </p>
                <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
                  Tạo tài khoản nhân viên kho/CSKH mới, sửa liên hệ hoặc bấm 1
                  chạm cấp lại mật khẩu tạm thời khi bàn giao ca.
                </p>
              </div>
              <button
                type="button"
                data-testid="hub-quick-jump-iam-btn"
                onClick={() => {
                  setShowQuickAccountDrawer(false);
                  onNavigateTab?.('staff-rbac');
                }}
                className="mt-3 w-full rounded-full border border-[var(--adm-border-strong)] py-2 text-xs font-semibold hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
              >
                Mở Nhân sự &amp; Phân quyền →
              </button>
            </div>
          </div>
        </section>
      </AdminModalShell>

      {/* =====================================================================
          TAB 2: ĐỊA CHỈ & GIỜ MỞ CỬA CỬA HÀNG (`showrooms_geo`)
      ====================================================================== */}
      {activeSection === 'showrooms_geo' || showAllSectionsForTest ? (
        <section
          id="agency-sec-showrooms_geo"
          data-testid="agency-hub-section-showrooms_geo"
          className={`space-y-4 rounded-xl border p-5 ${surfaceCls}`}
        >
          <ShowroomGeoManagerPanel
            canWriteInventory={
              isSuperAdmin ||
              hasAdminPermission(roles, Permission.INVENTORY_STOCK_WRITE)
            }
            darkMode={darkMode}
          />
        </section>
      ) : null}

      {/* =====================================================================
          TAB 1: HỒ SƠ PHÁP LÝ ĐẠI LÝ & BIÊN LAI / HĐĐT (`legal_einvoice`)
      ====================================================================== */}
      {activeSection === 'legal_einvoice' || showAllSectionsForTest ? (
      <section
        id="agency-sec-legal_einvoice"
        data-testid="agency-hub-section-legal_einvoice"
        className={`space-y-4 rounded-xl border p-6 ${surfaceCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <span className="font-mono text-[10.5px] font-bold uppercase tracking-[0.16em] text-[var(--adm-text-muted)]">
              NHÓM 02 · PHÁP LÝ ĐẠI LÝ, BIÊN LAI PDF &amp; HÓA ĐƠN ĐIỆN TỬ
            </span>
            <h3 className="font-editorial mt-1 text-2xl font-semibold sm:text-3xl">
              {AGENCY_HUB_SECTIONS_META[1]!.titleVi}
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              {AGENCY_HUB_SECTIONS_META[1]!.subtitleVi}
            </p>
          </div>
          {renderHealthBadge('legal_einvoice')}
        </div>

        {renderGuideBox(AGENCY_HUB_SECTIONS_META[1]!)}

        <div className="grid gap-5 lg:grid-cols-[1.35fr_1fr]">
          <div className="space-y-3.5 text-xs">
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Tên Cửa hàng / Đại lý hiển thị *
                </span>
                <input
                  type="text"
                  data-testid="legal-agency-display-name-input"
                  value={legalForm.agencyDisplayName}
                  onChange={(e) =>
                    setLegalForm((prev) => ({
                      ...prev,
                      agencyDisplayName: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Mã số thuế Doanh nghiệp / Hộ KD
                </span>
                <input
                  type="text"
                  data-testid="legal-tax-code-input"
                  value={legalForm.sellerTaxCode}
                  onChange={(e) =>
                    setLegalForm((prev) => ({
                      ...prev,
                      sellerTaxCode: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>
            </div>

            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                Tên Pháp lý đầy đủ trên Biên lai / Hóa đơn *
              </span>
              <input
                type="text"
                data-testid="legal-seller-name-input"
                value={legalForm.sellerLegalName}
                onChange={(e) =>
                  setLegalForm((prev) => ({
                    ...prev,
                    sellerLegalName: e.target.value,
                  }))
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                Địa chỉ Trụ sở / Cửa hàng chính
              </span>
              <input
                type="text"
                data-testid="legal-seller-address-input"
                value={legalForm.sellerAddress}
                onChange={(e) =>
                  setLegalForm((prev) => ({
                    ...prev,
                    sellerAddress: e.target.value,
                  }))
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Số điện thoại Hotline CSKH
                </span>
                <input
                  type="tel"
                  data-testid="legal-hotline-input"
                  value={legalForm.hotlinePhone}
                  onChange={(e) =>
                    setLegalForm((prev) => ({
                      ...prev,
                      hotlinePhone: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Email Liên hệ Biên lai &amp; CSKH
                </span>
                <input
                  type="email"
                  data-testid="legal-billing-email-input"
                  value={legalForm.billingEmail}
                  onChange={(e) =>
                    setLegalForm((prev) => ({
                      ...prev,
                      billingEmail: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Ký hiệu Biên lai / HĐĐT
                </span>
                <input
                  type="text"
                  value={legalForm.defaultSymbol}
                  onChange={(e) =>
                    setLegalForm((prev) => ({
                      ...prev,
                      defaultSymbol: e.target.value.toUpperCase(),
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Thuế suất VAT mặc định (%)
                </span>
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={legalForm.defaultVatRatePct}
                  onChange={(e) =>
                    setLegalForm((prev) => ({
                      ...prev,
                      defaultVatRatePct: Number(e.target.value) || 0,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Nhà cung cấp Hóa đơn điện tử
                </span>
                <select
                  data-testid="legal-einvoice-provider-select"
                  value={legalForm.einvoiceProvider}
                  onChange={(e) =>
                    setLegalForm((prev) => ({
                      ...prev,
                      einvoiceProvider: e.target
                        .value as AgencyEInvoiceProvider,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="SANDBOX_LOCAL">Chứng từ nội bộ</option>
                  <option value="MISA_MEINVOICE">MISA meInvoice</option>
                  <option value="VNPT_INVOICE">VNPT Invoice</option>
                  <option value="VIETTEL_SINVOICE">Viettel SInvoice</option>
                </select>
              </label>
            </div>

            {legalForm.einvoiceProvider === 'MISA_MEINVOICE' ? (
              <div className={`grid gap-3 rounded-2xl border p-3.5 sm:grid-cols-2 ${subtleCls}`}>
                <label className="block">
                  <span className="font-semibold text-[var(--adm-text)]">
                    Đường dẫn dịch vụ MISA meInvoice
                  </span>
                  <input
                    type="url"
                    value={legalForm.misaApiUrl}
                    onChange={(e) =>
                      setLegalForm((prev) => ({
                        ...prev,
                        misaApiUrl: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <label className="block">
                  <span className="font-semibold text-[var(--adm-text)]">
                    Mã ứng dụng MISA
                  </span>
                  <input
                    type="text"
                    value={legalForm.misaAppId}
                    onChange={(e) =>
                      setLegalForm((prev) => ({
                        ...prev,
                        misaAppId: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <label className="block">
                  <span className="font-semibold text-[var(--adm-text)]">
                    Tài khoản đăng nhập MISA
                  </span>
                  <input
                    type="text"
                    value={legalForm.misaUsername}
                    onChange={(e) =>
                      setLegalForm((prev) => ({
                        ...prev,
                        misaUsername: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                  />
                </label>
                {renderSecretInput({
                  group: 'legal_einvoice',
                  fieldKey: 'misaPassword',
                  labelVi: 'Mật khẩu kết nối MISA',
                  value: legalSecrets.misaPassword ?? '',
                  onChange: (val) =>
                    setLegalSecrets((prev) => ({ ...prev, misaPassword: val })),
                  clearList: legalClearSecrets,
                  onToggleClear: (k) => toggleClearField(setLegalClearSecrets, k),
                })}
              </div>
            ) : null}

            {legalForm.einvoiceProvider === 'VNPT_INVOICE' ? (
              <div className={`grid gap-3 rounded-2xl border p-3.5 sm:grid-cols-2 ${subtleCls}`}>
                <label className="block sm:col-span-2">
                  <span className="font-semibold text-[var(--adm-text)]">
                    Đường dẫn cổng VNPT Invoice
                  </span>
                  <input
                    type="url"
                    value={legalForm.vnptApiUrl}
                    onChange={(e) =>
                      setLegalForm((prev) => ({
                        ...prev,
                        vnptApiUrl: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <label className="block">
                  <span className="font-semibold text-[var(--adm-text)]">
                    Tài khoản phát hành VNPT
                  </span>
                  <input
                    type="text"
                    value={legalForm.vnptAccount}
                    onChange={(e) =>
                      setLegalForm((prev) => ({
                        ...prev,
                        vnptAccount: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                  />
                </label>
                {renderSecretInput({
                  group: 'legal_einvoice',
                  fieldKey: 'vnptAcPass',
                  labelVi: 'Mật khẩu phát hành VNPT',
                  value: legalSecrets.vnptAcPass ?? '',
                  onChange: (val) =>
                    setLegalSecrets((prev) => ({ ...prev, vnptAcPass: val })),
                  clearList: legalClearSecrets,
                  onToggleClear: (k) => toggleClearField(setLegalClearSecrets, k),
                })}
                <label className="block">
                  <span className="font-semibold text-[var(--adm-text)]">
                    Tài khoản dịch vụ VNPT
                  </span>
                  <input
                    type="text"
                    value={legalForm.vnptUsername}
                    onChange={(e) =>
                      setLegalForm((prev) => ({
                        ...prev,
                        vnptUsername: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                  />
                </label>
                {renderSecretInput({
                  group: 'legal_einvoice',
                  fieldKey: 'vnptPassword',
                  labelVi: 'Mật khẩu dịch vụ VNPT',
                  value: legalSecrets.vnptPassword ?? '',
                  onChange: (val) =>
                    setLegalSecrets((prev) => ({ ...prev, vnptPassword: val })),
                  clearList: legalClearSecrets,
                  onToggleClear: (k) => toggleClearField(setLegalClearSecrets, k),
                })}
              </div>
            ) : null}

            {legalForm.einvoiceProvider === 'VIETTEL_SINVOICE' ? (
              <div className={`grid gap-3 rounded-2xl border p-3.5 sm:grid-cols-2 ${subtleCls}`}>
                <label className="block sm:col-span-2">
                  <span className="font-semibold text-[var(--adm-text)]">
                    Đường dẫn cổng Viettel SInvoice
                  </span>
                  <input
                    type="url"
                    value={legalForm.viettelApiUrl}
                    onChange={(e) =>
                      setLegalForm((prev) => ({
                        ...prev,
                        viettelApiUrl: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <label className="block">
                  <span className="font-semibold text-[var(--adm-text)]">
                    Tài khoản Viettel SInvoice
                  </span>
                  <input
                    type="text"
                    value={legalForm.viettelUsername}
                    onChange={(e) =>
                      setLegalForm((prev) => ({
                        ...prev,
                        viettelUsername: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                  />
                </label>
                {renderSecretInput({
                  group: 'legal_einvoice',
                  fieldKey: 'viettelPassword',
                  labelVi: 'Mật khẩu Viettel SInvoice',
                  value: legalSecrets.viettelPassword ?? '',
                  onChange: (val) =>
                    setLegalSecrets((prev) => ({
                      ...prev,
                      viettelPassword: val,
                    })),
                  clearList: legalClearSecrets,
                  onToggleClear: (k) => toggleClearField(setLegalClearSecrets, k),
                })}
              </div>
            ) : null}
          </div>

          {/* Live Receipt Header Preview Card */}
          <div
            data-testid="live-receipt-header-preview"
            className="flex flex-col justify-between rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-5 text-[var(--adm-text)] shadow-xs"
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between border-b border-[var(--adm-border)] pb-2.5">
                <span className="font-mono text-[10px] font-bold uppercase tracking-[0.16em] text-[var(--adm-text-muted)]">
                  XEM TRƯỚC TIÊU ĐỀ BIÊN LAI PDF &amp; BẢN MỀM
                </span>
                <span className="rounded bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-surface)]">
                  {legalForm.defaultSymbol || '1C26TTR'}
                </span>
              </div>

              <div>
                <p className="font-editorial text-2xl font-semibold text-[var(--adm-text)]">
                  {legalForm.agencyDisplayName || 'Tên cửa hàng đại lý'}
                </p>
                <p className="mt-1 text-xs font-bold uppercase tracking-wide text-[var(--adm-text-muted)]">
                  {legalForm.sellerLegalName || 'TÊN PHÁP LÝ ĐƠN VỊ BÁN HÀNG'}
                </p>
              </div>

              <div className="space-y-1 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3.5 text-[11.5px] leading-relaxed text-[var(--adm-text-muted)]">
                <p>
                  <strong>Mã số thuế:</strong>{' '}
                  <span className="font-mono tabular-nums">
                    {legalForm.sellerTaxCode || '—'}
                  </span>
                </p>
                <p>
                  <strong>Địa chỉ:</strong> {legalForm.sellerAddress || '—'}
                </p>
                <p>
                  <strong>Hotline:</strong>{' '}
                  <span className="font-mono tabular-nums">
                    {legalForm.hotlinePhone || '—'}
                  </span>{' '}
                  · <strong>Email:</strong>{' '}
                  <span className="font-mono">
                    {legalForm.billingEmail || '—'}
                  </span>
                </p>
                <p>
                  <strong>Chế độ phát hành:</strong>{' '}
                  {EINVOICE_PROVIDER_LABELS_VI[legalForm.einvoiceProvider] ??
                    'Chứng từ biên lai nội bộ'}{' '}
                  (VAT mặc định {legalForm.defaultVatRatePct}%)
                </p>
              </div>
            </div>

            <p className="mt-4 text-[11px] text-[var(--adm-text-muted)]">
              Tự động áp dụng cho mọi Biên lai PDF mới, trang{' '}
              <code className="font-mono">/bien-lai/[token]</code> và chân trang
              cửa hàng ngay sau khi bấm Lưu.
            </p>
          </div>
        </div>

        {renderGroupFeedbackAndProbe('legal_einvoice')}

        <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[var(--adm-border)] pt-4">
          <button
            type="button"
            data-testid="probe-legal_einvoice-btn"
            disabled={Boolean(probingGroup) || Boolean(savingGroup)}
            onClick={() =>
              void handleProbeIntegration(
                'legal_einvoice',
                legalForm.einvoiceProvider,
              )
            }
            className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs font-semibold hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
          >
            {probingGroup?.startsWith('legal_einvoice:')
              ? 'Đang kiểm tra...'
              : 'Kiểm tra kết nối ngay'}
          </button>

          <button
            type="button"
            data-testid="save-legal_einvoice-btn"
            disabled={Boolean(savingGroup) || Boolean(probingGroup)}
            onClick={() => handleRequestSaveGroup('legal_einvoice')}
            className="rounded-full bg-[var(--adm-text)] px-6 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
          >
            {savingGroup === 'legal_einvoice'
              ? 'Đang lưu & đồng bộ nóng...'
              : 'Lưu Hồ sơ Pháp lý & Biên lai'}
          </button>
        </div>
      </section>
      ) : null}

      {/* =====================================================================
          TAB 3: NGÂN HÀNG NHẬN TIỀN & CỔNG THANH TOÁN (`payment_banking`)
      ====================================================================== */}
      {activeSection === 'payment_banking' || showAllSectionsForTest ? (
      <section
        id="agency-sec-payment_banking"
        data-testid="agency-hub-section-payment_banking"
        className={`space-y-4 rounded-xl border p-6 ${surfaceCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <span className="font-mono text-[10.5px] font-bold uppercase tracking-[0.16em] text-[var(--adm-text-muted)]">
              NHÓM 03 · TÀI KHOẢN NHẬN TIỀN VIETQR NAPAS 247 &amp; CỔNG THANH TOÁN
            </span>
            <h3 className="font-editorial mt-1 text-2xl font-semibold sm:text-3xl">
              {AGENCY_HUB_SECTIONS_META[2]!.titleVi}
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              {AGENCY_HUB_SECTIONS_META[2]!.subtitleVi}
            </p>
          </div>
          {renderHealthBadge('payment_banking')}
        </div>

        {renderGuideBox(AGENCY_HUB_SECTIONS_META[2]!)}

        <div className="grid gap-5 lg:grid-cols-[1.35fr_1fr]">
          <div className="space-y-4 text-xs">
            <label className={`flex cursor-pointer items-center justify-between gap-3 rounded-2xl border p-3.5 ${subtleCls}`}>
              <div>
                <p className="font-semibold">
                  Bật nhận tiền chuyển khoản VietQR &amp; đối soát tự động
                </p>
                <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                  Khi tắt, cửa hàng vẫn nhận đơn bình thường qua hình thức Thanh
                  toán khi nhận hàng (COD) an toàn.
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="payment-live-enabled-toggle"
                checked={paymentForm.livePaymentEnabled}
                onChange={(e) =>
                  setPaymentForm((prev) => ({
                    ...prev,
                    livePaymentEnabled: e.target.checked,
                  }))
                }
                className="h-5 w-5 accent-[var(--adm-text)]"
              />
            </label>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Ngân hàng Nhận tiền (NAPAS Việt Nam) *
                </span>
                <select
                  data-testid="payment-napas-bank-select"
                  value={paymentForm.bankCode}
                  onChange={(e) => {
                    const chosen =
                      napasBanks.find((b) => b.code === e.target.value) ??
                      findNapasBankByCodeOrBin(e.target.value);
                    setPaymentForm((prev) => ({
                      ...prev,
                      bankCode: chosen?.code ?? e.target.value,
                      bankBin: chosen?.bin ?? prev.bankBin,
                    }));
                  }}
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  {napasBanks.map((bank) => (
                    <option key={bank.code} value={bank.code}>
                      {bank.shortName} — {bank.nameVi} (BIN {bank.bin})
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Kênh ưu tiên tạo &amp; báo có VietQR
                </span>
                <select
                  value={paymentForm.vietqrProvider}
                  onChange={(e) =>
                    setPaymentForm((prev) => ({
                      ...prev,
                      vietqrProvider: e.target.value as AgencyVietQrProvider,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                >
                  <option value="sepay">SePay (Nhận tiền thẳng vào TK Ngân hàng)</option>
                  <option value="payos">PayOS (Cổng VietQR tự động)</option>
                  <option value="auto">Tự động chọn kênh khả dụng</option>
                </select>
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Số tài khoản nhận tiền *
                </span>
                <input
                  type="text"
                  data-testid="payment-bank-account-no-input"
                  value={paymentForm.bankAccountNo}
                  onChange={(e) =>
                    setPaymentForm((prev) => ({
                      ...prev,
                      bankAccountNo: e.target.value.replace(/\s+/g, ''),
                    }))
                  }
                  placeholder="VD: 090123456789"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Tên chủ tài khoản (Tự chuyển IN HOA KHÔNG DẤU) *
                </span>
                <input
                  type="text"
                  data-testid="payment-bank-account-name-input"
                  value={paymentForm.bankAccountName}
                  onChange={(e) =>
                    setPaymentForm((prev) => ({
                      ...prev,
                      bankAccountName: normalizeBankAccountHolderUpper(
                        e.target.value,
                      ),
                    }))
                  }
                  placeholder="VD: CONG TY TNHH THOI TRANG MINH ANH"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs uppercase outline-none ${inputCls}`}
                />
              </label>
            </div>

            {/* SePay & PayOS Credentials */}
            <div className={`grid gap-3 rounded-2xl border p-3.5 sm:grid-cols-2 ${subtleCls}`}>
              <div className="sm:col-span-2 flex items-center justify-between">
                <span className="font-bold text-[var(--adm-text)]">
                  Đối soát tự động SePay &amp; PayOS
                </span>
                <label className="inline-flex items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    checked={paymentForm.sepayAutoPollEnabled}
                    onChange={(e) =>
                      setPaymentForm((prev) => ({
                        ...prev,
                        sepayAutoPollEnabled: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 accent-[var(--adm-text)]"
                  />
                  <span>Tự động đối soát biến động số dư SePay</span>
                </label>
              </div>

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Tiền tố nội dung chuyển khoản SePay
                </span>
                <input
                  type="text"
                  value={paymentForm.sepayOrderPrefix}
                  onChange={(e) =>
                    setPaymentForm((prev) => ({
                      ...prev,
                      sepayOrderPrefix: e.target.value.toUpperCase(),
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              {renderSecretInput({
                group: 'payment_banking',
                fieldKey: 'sepayWebhookApiKey',
                labelVi: 'Khóa xác thực báo có tự động SePay',
                value: paymentSecrets.sepayWebhookApiKey ?? '',
                onChange: (val) =>
                  setPaymentSecrets((prev) => ({
                    ...prev,
                    sepayWebhookApiKey: val,
                  })),
                clearList: paymentClearSecrets,
                onToggleClear: (k) => toggleClearField(setPaymentClearSecrets, k),
              })}

              {renderSecretInput({
                group: 'payment_banking',
                fieldKey: 'sepayApiToken',
                labelVi: 'Mã kết nối tra cứu giao dịch SePay',
                value: paymentSecrets.sepayApiToken ?? '',
                onChange: (val) =>
                  setPaymentSecrets((prev) => ({
                    ...prev,
                    sepayApiToken: val,
                  })),
                clearList: paymentClearSecrets,
                onToggleClear: (k) => toggleClearField(setPaymentClearSecrets, k),
              })}

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Mã định danh ứng dụng PayOS
                </span>
                <input
                  type="text"
                  value={paymentForm.payosClientId}
                  onChange={(e) =>
                    setPaymentForm((prev) => ({
                      ...prev,
                      payosClientId: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              {renderSecretInput({
                group: 'payment_banking',
                fieldKey: 'payosApiKey',
                labelVi: 'Khóa kết nối dịch vụ PayOS',
                value: paymentSecrets.payosApiKey ?? '',
                onChange: (val) =>
                  setPaymentSecrets((prev) => ({ ...prev, payosApiKey: val })),
                clearList: paymentClearSecrets,
                onToggleClear: (k) => toggleClearField(setPaymentClearSecrets, k),
              })}

              {renderSecretInput({
                group: 'payment_banking',
                fieldKey: 'payosChecksumKey',
                labelVi: 'Khóa kiểm tra chữ ký bảo mật PayOS',
                value: paymentSecrets.payosChecksumKey ?? '',
                onChange: (val) =>
                  setPaymentSecrets((prev) => ({
                    ...prev,
                    payosChecksumKey: val,
                  })),
                clearList: paymentClearSecrets,
                onToggleClear: (k) => toggleClearField(setPaymentClearSecrets, k),
              })}
            </div>

            {/* VNPay & MoMo Optional Gateways */}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className={`space-y-2.5 rounded-2xl border p-3.5 ${subtleCls}`}>
                <div className="flex items-center justify-between">
                  <span className="font-bold text-[var(--adm-text)]">Ví &amp; Thẻ VNPay</span>
                  <input
                    type="checkbox"
                    checked={paymentForm.vnpayEnabled}
                    onChange={(e) =>
                      setPaymentForm((prev) => ({
                        ...prev,
                        vnpayEnabled: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 accent-[var(--adm-text)]"
                  />
                </div>
                <label className="block">
                  <span className="text-[11px] font-semibold">Mã điểm chấp nhận VNPay</span>
                  <input
                    type="text"
                    value={paymentForm.vnpayTmnCode}
                    onChange={(e) =>
                      setPaymentForm((prev) => ({
                        ...prev,
                        vnpayTmnCode: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>
                {renderSecretInput({
                  group: 'payment_banking',
                  fieldKey: 'vnpayHashSecret',
                  labelVi: 'Chuỗi ký bảo mật VNPay',
                  value: paymentSecrets.vnpayHashSecret ?? '',
                  onChange: (val) =>
                    setPaymentSecrets((prev) => ({
                      ...prev,
                      vnpayHashSecret: val,
                    })),
                  clearList: paymentClearSecrets,
                  onToggleClear: (k) => toggleClearField(setPaymentClearSecrets, k),
                })}
                <label className="inline-flex items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    checked={paymentForm.vnpaySandbox}
                    onChange={(e) =>
                      setPaymentForm((prev) => ({
                        ...prev,
                        vnpaySandbox: e.target.checked,
                      }))
                    }
                    className="h-3.5 w-3.5 accent-[var(--adm-text)]"
                  />
                  <span>Môi trường thử nghiệm VNPay</span>
                </label>
              </div>

              <div className={`space-y-2.5 rounded-2xl border p-3.5 ${subtleCls}`}>
                <div className="flex items-center justify-between">
                  <span className="font-bold text-[var(--adm-text)]">Ví điện tử MoMo</span>
                  <input
                    type="checkbox"
                    checked={paymentForm.momoEnabled}
                    onChange={(e) =>
                      setPaymentForm((prev) => ({
                        ...prev,
                        momoEnabled: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 accent-[var(--adm-text)]"
                  />
                </div>
                <label className="block">
                  <span className="text-[11px] font-semibold">Mã đối tác MoMo</span>
                  <input
                    type="text"
                    value={paymentForm.momoPartnerCode}
                    onChange={(e) =>
                      setPaymentForm((prev) => ({
                        ...prev,
                        momoPartnerCode: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>
                <label className="block">
                  <span className="text-[11px] font-semibold">Mã truy cập MoMo</span>
                  <input
                    type="text"
                    value={paymentForm.momoAccessKey}
                    onChange={(e) =>
                      setPaymentForm((prev) => ({
                        ...prev,
                        momoAccessKey: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>
                {renderSecretInput({
                  group: 'payment_banking',
                  fieldKey: 'momoSecretKey',
                  labelVi: 'Khóa bí mật MoMo',
                  value: paymentSecrets.momoSecretKey ?? '',
                  onChange: (val) =>
                    setPaymentSecrets((prev) => ({
                      ...prev,
                      momoSecretKey: val,
                    })),
                  clearList: paymentClearSecrets,
                  onToggleClear: (k) => toggleClearField(setPaymentClearSecrets, k),
                })}
                <label className="inline-flex items-center gap-1.5 text-[11px]">
                  <input
                    type="checkbox"
                    checked={paymentForm.momoSandbox}
                    onChange={(e) =>
                      setPaymentForm((prev) => ({
                        ...prev,
                        momoSandbox: e.target.checked,
                      }))
                    }
                    className="h-3.5 w-3.5 accent-[var(--adm-text)]"
                  />
                  <span>Môi trường thử nghiệm MoMo</span>
                </label>
              </div>
            </div>
          </div>

          {/* Live VietQR Scan-Verify Preview Card */}
          <div
            data-testid="live-vietqr-preview-card"
            className="flex flex-col justify-between rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-5 text-[var(--adm-text)]"
          >
            <div className="space-y-3">
              <div className="flex items-center justify-between border-b border-[var(--adm-border)] pb-2.5">
                <span className="font-mono text-[10px] font-bold uppercase tracking-[0.15em] text-[var(--adm-text-muted)]">
                  QUÉT THỬ MÃ VIETQR TRƯỚC KHI LƯU
                </span>
                <span className="rounded bg-[var(--adm-text)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-surface)] tabular-nums">
                  BIN {paymentForm.bankBin}
                </span>
              </div>

              <button
                type="button"
                data-testid="generate-test-vietqr-btn"
                disabled={Boolean(probingGroup) || Boolean(savingGroup)}
                onClick={() =>
                  void handleProbeIntegration('payment_banking', 'vietqr', {
                    amountVnd: 10000,
                  })
                }
                className="w-full rounded-full bg-[var(--adm-text)] py-2.5 text-xs font-semibold text-[var(--adm-surface)] shadow-xs hover:opacity-90 disabled:opacity-50"
              >
                {probingGroup === 'payment_banking:vietqr'
                  ? 'Đang tạo mã QR kiểm tra...'
                  : 'Tạo thử mã QR kiểm tra (10.000 ₫)'}
              </button>

              {vietQrPreview ? (
                <div className="space-y-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4 text-center">
                  <img
                    src={vietQrPreview.qrImageUrl}
                    alt={`Mã VietQR kiểm tra ${vietQrPreview.bankCode} ${vietQrPreview.accountNo}`}
                    className="mx-auto h-52 w-52 rounded-xl border border-[var(--adm-border)] bg-white object-contain p-1.5"
                  />
                  <div className="space-y-1 text-left text-[11.5px] text-[var(--adm-text-muted)]">
                    <p>
                      <strong>Ngân hàng:</strong> {vietQrPreview.bankName} ·{' '}
                      <span className="font-mono">{vietQrPreview.bankBin}</span>
                    </p>
                    <p>
                      <strong>Số tài khoản:</strong>{' '}
                      <span className="font-mono font-bold tabular-nums text-[var(--adm-text)]">
                        {vietQrPreview.accountNo}
                      </span>
                    </p>
                    <p>
                      <strong>Chủ tài khoản:</strong>{' '}
                      <span className="font-mono font-semibold text-[var(--adm-text)]">
                        {vietQrPreview.accountName}
                      </span>
                    </p>
                    <p>
                      <strong>Số tiền thử:</strong>{' '}
                      <span className="font-mono tabular-nums">
                        {vietQrPreview.amountVnd.toLocaleString('vi-VN')} ₫
                      </span>
                    </p>
                    <p>
                      <strong>Nội dung:</strong>{' '}
                      <span className="font-mono">
                        {vietQrPreview.transferContent}
                      </span>
                    </p>
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-6 text-center text-xs text-[var(--adm-text-muted)]">
                  Bấm <strong>&ldquo;Tạo thử mã QR kiểm tra&rdquo;</strong> để
                  hiển thị mã VietQR mẫu ngay tại đây và dùng ứng dụng ngân hàng
                  trên điện thoại của bạn quét đối chiếu tên chủ tài khoản.
                </div>
              )}
            </div>

            <p className="mt-4 text-[11px] text-[var(--adm-text-muted)]">
              Hệ thống luôn yêu cầu nhập mật khẩu Chủ cửa hàng trước khi lưu thay
              đổi Số tài khoản nhận tiền.
            </p>
          </div>
        </div>

        {renderGroupFeedbackAndProbe('payment_banking')}

        <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[var(--adm-border)] pt-4">
          <button
            type="button"
            data-testid="probe-payment_banking-btn"
            disabled={Boolean(probingGroup) || Boolean(savingGroup)}
            onClick={() =>
              void handleProbeIntegration(
                'payment_banking',
                paymentForm.vietqrProvider,
              )
            }
            className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs font-semibold hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
          >
            Kiểm tra kết nối ngay
          </button>

          <button
            type="button"
            data-testid="save-payment_banking-btn"
            disabled={Boolean(savingGroup) || Boolean(probingGroup)}
            onClick={() => handleRequestSaveGroup('payment_banking')}
            className="rounded-full bg-[var(--adm-text)] px-6 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
          >
            {savingGroup === 'payment_banking'
              ? 'Đang lưu & đồng bộ nóng...'
              : 'Lưu Ngân hàng & Cổng Thanh toán'}
          </button>
        </div>
      </section>
      ) : null}

      {/* =====================================================================
          TAB 4: VẬN CHUYỂN & KHO XUẤT HÀNG (`shipping_warehouse`)
      ====================================================================== */}
      {activeSection === 'shipping_warehouse' || showAllSectionsForTest ? (
      <section
        id="agency-sec-shipping_warehouse"
        data-testid="agency-hub-section-shipping_warehouse"
        className={`space-y-4 rounded-xl border p-6 ${surfaceCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <span className="font-mono text-[10.5px] font-bold uppercase tracking-[0.16em] text-[var(--adm-text-muted)]">
              NHÓM 04 · ĐỊA CHỈ KHO GỬI HÀNG &amp; 4 HÃNG VẬN CHUYỂN
            </span>
            <h3 className="font-editorial mt-1 text-2xl font-semibold sm:text-3xl">
              {AGENCY_HUB_SECTIONS_META[3]!.titleVi}
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              {AGENCY_HUB_SECTIONS_META[3]!.subtitleVi}
            </p>
          </div>
          {renderHealthBadge('shipping_warehouse')}
        </div>

        {renderGuideBox(AGENCY_HUB_SECTIONS_META[3]!)}

        {/* Origin Warehouse Details */}
        <div className={`grid gap-3 rounded-2xl border p-4 text-xs sm:grid-cols-3 ${subtleCls}`}>
          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              Tên Kho xuất hàng mặc định *
            </span>
            <input
              type="text"
              data-testid="shipping-origin-name-input"
              value={shippingForm.originWarehouseName}
              onChange={(e) =>
                setShippingForm((prev) => ({
                  ...prev,
                  originWarehouseName: e.target.value,
                }))
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              SĐT liên hệ lấy hàng tại kho *
            </span>
            <input
              type="tel"
              data-testid="shipping-origin-phone-input"
              value={shippingForm.originPhone}
              onChange={(e) =>
                setShippingForm((prev) => ({
                  ...prev,
                  originPhone: e.target.value,
                }))
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
            />
          </label>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              Tỉnh / Thành phố kho gửi
            </span>
            <input
              type="text"
              value={shippingForm.originProvinceName}
              onChange={(e) =>
                setShippingForm((prev) => ({
                  ...prev,
                  originProvinceName: e.target.value,
                }))
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              Quận / Huyện kho gửi
            </span>
            <input
              type="text"
              value={shippingForm.originDistrictName}
              onChange={(e) =>
                setShippingForm((prev) => ({
                  ...prev,
                  originDistrictName: e.target.value,
                }))
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              Phường / Xã kho gửi
            </span>
            <input
              type="text"
              value={shippingForm.originWardName}
              onChange={(e) =>
                setShippingForm((prev) => ({
                  ...prev,
                  originWardName: e.target.value,
                }))
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>

          <label className="block">
            <span className="font-semibold text-[var(--adm-text)]">
              Số nhà, đường phố chi tiết *
            </span>
            <input
              type="text"
              data-testid="shipping-origin-address-input"
              value={shippingForm.originAddress}
              onChange={(e) =>
                setShippingForm((prev) => ({
                  ...prev,
                  originAddress: e.target.value,
                }))
              }
              className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
            />
          </label>
        </div>

        {/* 4 Independent Carrier Cards */}
        <div className="grid gap-4 text-xs md:grid-cols-2">
          {/* GHN */}
          <div className={`space-y-3 rounded-2xl border p-4 ${subtleCls}`}>
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="font-bold">Giao Hàng Nhanh (GHN)</p>
                <p className={`text-[11px] ${mutedCls}`}>
                  Tự động đẩy vận đơn &amp; tính phí giao hàng GHN
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="shipping-ghn-toggle"
                checked={shippingForm.ghnEnabled}
                onChange={(e) =>
                  setShippingForm((prev) => ({
                    ...prev,
                    ghnEnabled: e.target.checked,
                  }))
                }
                className="h-4 w-4 accent-[var(--adm-text)]"
              />
            </div>

            <div className="grid gap-2.5 sm:grid-cols-3">
              <label className="block">
                <span className="text-[11px] font-semibold">Mã Shop GHN</span>
                <input
                  type="text"
                  value={shippingForm.ghnShopId}
                  onChange={(e) =>
                    setShippingForm((prev) => ({
                      ...prev,
                      ghnShopId: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </label>
              <label className="block">
                <span className="text-[11px] font-semibold">Mã Quận GHN</span>
                <input
                  type="number"
                  value={shippingForm.ghnFromDistrictId}
                  onChange={(e) =>
                    setShippingForm((prev) => ({
                      ...prev,
                      ghnFromDistrictId: Number(e.target.value) || 0,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </label>
              <label className="block">
                <span className="text-[11px] font-semibold">Mã Phường GHN</span>
                <input
                  type="text"
                  value={shippingForm.ghnFromWardCode}
                  onChange={(e) =>
                    setShippingForm((prev) => ({
                      ...prev,
                      ghnFromWardCode: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-2.5 py-1.5 font-mono text-xs ${inputCls}`}
                />
              </label>
            </div>

            {renderSecretInput({
              group: 'shipping_warehouse',
              fieldKey: 'ghnToken',
              labelVi: 'Mã kết nối dịch vụ GHN',
              value: shippingSecrets.ghnToken ?? '',
              onChange: (val) =>
                setShippingSecrets((prev) => ({ ...prev, ghnToken: val })),
              clearList: shippingClearSecrets,
              onToggleClear: (k) => toggleClearField(setShippingClearSecrets, k),
            })}

            <div className="flex items-center justify-between pt-1">
              <label className="inline-flex items-center gap-1.5 text-[11px]">
                <input
                  type="checkbox"
                  checked={shippingForm.ghnSandbox}
                  onChange={(e) =>
                    setShippingForm((prev) => ({
                      ...prev,
                      ghnSandbox: e.target.checked,
                    }))
                  }
                  className="h-3.5 w-3.5 accent-[var(--adm-text)]"
                />
                <span>Môi trường thử nghiệm GHN</span>
              </label>
              <button
                type="button"
                onClick={() =>
                  void handleProbeIntegration('shipping_warehouse', 'ghn')
                }
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-semibold hover:bg-[var(--adm-surface-subtle)]"
              >
                Kiểm tra GHN
              </button>
            </div>
          </div>

          {/* GHTK */}
          <div className={`space-y-3 rounded-2xl border p-4 ${subtleCls}`}>
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="font-bold">Giao Hàng Tiết Kiệm (GHTK)</p>
                <p className={`text-[11px] ${mutedCls}`}>
                  Tự động tạo mã vận đơn liên tỉnh GHTK
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="shipping-ghtk-toggle"
                checked={shippingForm.ghtkEnabled}
                onChange={(e) =>
                  setShippingForm((prev) => ({
                    ...prev,
                    ghtkEnabled: e.target.checked,
                  }))
                }
                className="h-4 w-4 accent-[var(--adm-text)]"
              />
            </div>

            {renderSecretInput({
              group: 'shipping_warehouse',
              fieldKey: 'ghtkToken',
              labelVi: 'Mã kết nối dịch vụ GHTK',
              value: shippingSecrets.ghtkToken ?? '',
              onChange: (val) =>
                setShippingSecrets((prev) => ({ ...prev, ghtkToken: val })),
              clearList: shippingClearSecrets,
              onToggleClear: (k) => toggleClearField(setShippingClearSecrets, k),
            })}

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() =>
                  void handleProbeIntegration('shipping_warehouse', 'ghtk')
                }
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-semibold hover:bg-[var(--adm-surface-subtle)]"
              >
                Kiểm tra GHTK
              </button>
            </div>
          </div>

          {/* AhaMove */}
          <div className={`space-y-3 rounded-2xl border p-4 ${subtleCls}`}>
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="font-bold">AhaMove (Giao hỏa tốc nội thành)</p>
                <p className={`text-[11px] ${mutedCls}`}>
                  Giao nhanh 2 giờ nội thành cho khách cần đồ gấp
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="shipping-ahamove-toggle"
                checked={shippingForm.ahamoveEnabled}
                onChange={(e) =>
                  setShippingForm((prev) => ({
                    ...prev,
                    ahamoveEnabled: e.target.checked,
                  }))
                }
                className="h-4 w-4 accent-[var(--adm-text)]"
              />
            </div>

            {renderSecretInput({
              group: 'shipping_warehouse',
              fieldKey: 'ahamoveToken',
              labelVi: 'Mã kết nối dịch vụ AhaMove',
              value: shippingSecrets.ahamoveToken ?? '',
              onChange: (val) =>
                setShippingSecrets((prev) => ({ ...prev, ahamoveToken: val })),
              clearList: shippingClearSecrets,
              onToggleClear: (k) => toggleClearField(setShippingClearSecrets, k),
            })}

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() =>
                  void handleProbeIntegration('shipping_warehouse', 'ahamove')
                }
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-semibold hover:bg-[var(--adm-surface-subtle)]"
              >
                Kiểm tra AhaMove
              </button>
            </div>
          </div>

          {/* ViettelPost */}
          <div className={`space-y-3 rounded-2xl border p-4 ${subtleCls}`}>
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="font-bold">ViettelPost</p>
                <p className={`text-[11px] ${mutedCls}`}>
                  Phủ sóng giao hàng toàn quốc tới mọi huyện xã
                </p>
              </div>
              <input
                type="checkbox"
                data-testid="shipping-viettelpost-toggle"
                checked={shippingForm.viettelpostEnabled}
                onChange={(e) =>
                  setShippingForm((prev) => ({
                    ...prev,
                    viettelpostEnabled: e.target.checked,
                  }))
                }
                className="h-4 w-4 accent-[var(--adm-text)]"
              />
            </div>

            <label className="block">
              <span className="text-[11px] font-semibold">
                Mã điểm lấy hàng ViettelPost
              </span>
              <input
                type="number"
                value={shippingForm.viettelpostGroupAddressId}
                onChange={(e) =>
                  setShippingForm((prev) => ({
                    ...prev,
                    viettelpostGroupAddressId: Number(e.target.value) || 0,
                  }))
                }
                className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
              />
            </label>

            {renderSecretInput({
              group: 'shipping_warehouse',
              fieldKey: 'viettelpostToken',
              labelVi: 'Mã kết nối dịch vụ ViettelPost',
              value: shippingSecrets.viettelpostToken ?? '',
              onChange: (val) =>
                setShippingSecrets((prev) => ({
                  ...prev,
                  viettelpostToken: val,
                })),
              clearList: shippingClearSecrets,
              onToggleClear: (k) => toggleClearField(setShippingClearSecrets, k),
            })}

            <div className="flex justify-end pt-1">
              <button
                type="button"
                onClick={() =>
                  void handleProbeIntegration(
                    'shipping_warehouse',
                    'viettelpost',
                  )
                }
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-[11px] font-semibold hover:bg-[var(--adm-surface-subtle)]"
              >
                Kiểm tra ViettelPost
              </button>
            </div>
          </div>
        </div>

        {renderGroupFeedbackAndProbe('shipping_warehouse')}

        <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[var(--adm-border)] pt-4">
          <button
            type="button"
            data-testid="probe-shipping_warehouse-btn"
            disabled={Boolean(probingGroup) || Boolean(savingGroup)}
            onClick={() =>
              void handleProbeIntegration('shipping_warehouse', 'shipping')
            }
            className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs font-semibold hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
          >
            Kiểm tra kết nối ngay
          </button>

          <button
            type="button"
            data-testid="save-shipping_warehouse-btn"
            disabled={Boolean(savingGroup) || Boolean(probingGroup)}
            onClick={() => handleRequestSaveGroup('shipping_warehouse')}
            className="rounded-full bg-[var(--adm-text)] px-6 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
          >
            {savingGroup === 'shipping_warehouse'
              ? 'Đang lưu & đồng bộ nóng...'
              : 'Lưu Kho xuất hàng & Vận chuyển'}
          </button>
        </div>
      </section>
      ) : null}

      {/* =====================================================================
          TAB 5: ĐA KÊNH MẠNG XÃ HỘI, SÀN TMĐT & ZALO ZNS (`omnichannel`)
      ====================================================================== */}
      {activeSection === 'omnichannel' || showAllSectionsForTest ? (
      <section
        id="agency-sec-omnichannel"
        data-testid="agency-hub-section-omnichannel"
        className={`space-y-4 rounded-xl border p-6 ${surfaceCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <span className="font-mono text-[10.5px] font-bold uppercase tracking-[0.16em] text-[var(--adm-text-muted)]">
              NHÓM 05 · MESSENGER · ZALO OA · SHOPEE · TIKTOK SHOP &amp; ZALO ZNS
            </span>
            <h3 className="font-editorial mt-1 text-2xl font-semibold sm:text-3xl">
              {AGENCY_HUB_SECTIONS_META[4]!.titleVi}
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              {AGENCY_HUB_SECTIONS_META[4]!.subtitleVi}
            </p>
          </div>
          {renderHealthBadge('omnichannel')}
        </div>

        {renderGuideBox(AGENCY_HUB_SECTIONS_META[4]!)}

        {/* 4-Card Omnichannel Hub + Step-by-Step Slide-Over Drawer Launcher */}
        <div className={`space-y-4 rounded-2xl border p-4 text-xs ${subtleCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-bold text-[var(--adm-text)]">
                Trung tâm 4 kênh Mạng xã hội &amp; Sàn thương mại điện tử
              </p>
              <p className={`mt-0.5 text-[11.5px] ${mutedCls}`}>
                Lưu trữ khóa mã hóa trực tiếp trong Két sắt PostgreSQL 16 (AES-256-GCM), hỗ trợ đăng nhập cấp quyền tự động và tự gia hạn khóa.
              </p>
            </div>
            <button
              type="button"
              data-testid="hub-open-omnichannel-modal-btn"
              onClick={() =>
                handleOpenOmnichannelPlatformDrawer(selectedOmnichannelPlatform)
              }
              className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90"
            >
              Mở ngăn kéo kết nối Đa kênh
            </button>
          </div>

          <div className="grid gap-3.5 sm:grid-cols-2 xl:grid-cols-4">
            {OMNICHANNEL_LIVE_PLATFORM_TABS.map((tab) => {
              const st = omnichannelPlatformsSummary.find(
                (p) => p.platform === tab.platform,
              );
              const statusMeta = resolveOmnichannelPlatformStatusVi(st);
              const maskedId = maskOmnichannelAccountIdVi(
                st?.connectedAccountId,
              );
              const isProbingThis = probingPlatformSlug === tab.routeSlug;

              return (
                <div
                  key={tab.platform}
                  data-testid={`omnichannel-hub-card-${tab.routeSlug}`}
                  className="flex flex-col justify-between rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-4 shadow-2xs"
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--adm-text)] font-mono text-xs font-bold text-[var(--adm-surface)]">
                          {tab.monogram}
                        </span>
                        <div className="min-w-0">
                          <p
                            className="truncate text-xs font-bold text-[var(--adm-text)]"
                            title={tab.shortName}
                          >
                            {tab.shortName}
                          </p>
                          <p
                            className={`truncate text-[10.5px] ${mutedCls}`}
                            title={tab.tabTitle}
                          >
                            {tab.tabTitle}
                          </p>
                        </div>
                      </div>
                      <span
                        data-testid={`omnichannel-hub-status-${tab.routeSlug}`}
                        className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
                          statusMeta.tone === 'emerald'
                            ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                            : statusMeta.tone === 'amber'
                              ? 'border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                              : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                        }`}
                      >
                        {statusMeta.labelVi}
                      </span>
                    </div>

                    <div className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-2 text-[11px]">
                      <p
                        className="truncate font-semibold text-[var(--adm-text)]"
                        title={
                          st?.connectedAccountName ||
                          'Chưa liên kết tài khoản cửa hàng'
                        }
                      >
                        {st?.connectedAccountName
                          ? `${st.connectedAccountName}${maskedId ? ` (${maskedId})` : ''}`
                          : maskedId
                            ? `Tài khoản ${maskedId}`
                            : 'Chưa liên kết tài khoản cửa hàng'}
                      </p>
                      <p className={`mt-0.5 truncate text-[10.5px] ${mutedCls}`}>
                        {st?.tokenExpiresAt
                          ? `Tự gia hạn trước: ${formatDateTimeVi(st.tokenExpiresAt)}`
                          : statusMeta.code === 'CONNECTED'
                            ? 'Khóa bảo mật lưu trong Két sắt AES-256-GCM'
                            : `Nhận tin: ${st?.inboundReady ? 'Sẵn sàng' : 'Chờ khóa'} · Gửi tin: ${st?.outboundReady ? 'Sẵn sàng' : 'Chờ khóa'}`}
                      </p>
                    </div>
                  </div>

                  <div className="mt-3 grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      data-testid={`omnichannel-card-probe-btn-${tab.routeSlug}`}
                      disabled={Boolean(probingPlatformSlug) || Boolean(probingGroup)}
                      onClick={() =>
                        void handleQuickProbePlatformCard(
                          tab.routeSlug,
                          tab.platform,
                          tab.shortName,
                        )
                      }
                      className="whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] px-2.5 py-2 text-[11px] font-semibold text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                    >
                      {isProbingThis ? 'Đang kiểm tra...' : 'Kiểm tra kết nối'}
                    </button>

                    <button
                      type="button"
                      data-testid={`omnichannel-card-configure-btn-${tab.routeSlug}`}
                      onClick={() =>
                        handleOpenOmnichannelPlatformDrawer(tab.platform)
                      }
                      className="whitespace-nowrap rounded-xl bg-[var(--adm-text)] px-2.5 py-2 text-[11px] font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
                    >
                      Kết nối / Cấu hình
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Zalo ZNS Automated Notifications */}
        <div className={`space-y-3.5 rounded-2xl border p-4 text-xs ${subtleCls}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-bold text-[var(--adm-text)]">
                Thông báo tự động Zalo ZNS (Xác nhận đơn, Giao hàng &amp; Đổi trả)
              </p>
              <p className={`text-[11px] ${mutedCls}`}>
                Tự động gửi tin nhắn chăm sóc tới số điện thoại Zalo của khách
                mua hàng theo mẫu đã duyệt.
              </p>
            </div>
            <label className="inline-flex items-center gap-2 font-semibold">
              <input
                type="checkbox"
                data-testid="omnichannel-zalo-zns-toggle"
                checked={omnichannelForm.zaloZnsEnabled}
                onChange={(e) =>
                  setOmnichannelForm((prev) => ({
                    ...prev,
                    zaloZnsEnabled: e.target.checked,
                  }))
                }
                className="h-4 w-4 accent-[var(--adm-text)]"
              />
              <span>Bật Zalo ZNS</span>
            </label>
          </div>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                Tên miền HTTPS nhận sự kiện
              </span>
              <input
                type="url"
                value={omnichannelForm.publicWebhookBaseUrl}
                onChange={(e) =>
                  setOmnichannelForm((prev) => ({
                    ...prev,
                    publicWebhookBaseUrl: e.target.value,
                  }))
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                Zalo App ID (ZNS)
              </span>
              <input
                type="text"
                value={omnichannelForm.zaloZnsAppId}
                onChange={(e) =>
                  setOmnichannelForm((prev) => ({
                    ...prev,
                    zaloZnsAppId: e.target.value,
                  }))
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                Mã mẫu ZNS Xác nhận đơn
              </span>
              <input
                type="text"
                value={omnichannelForm.zaloZnsTemplateOrderConfirmed}
                onChange={(e) =>
                  setOmnichannelForm((prev) => ({
                    ...prev,
                    zaloZnsTemplateOrderConfirmed: e.target.value,
                  }))
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>

            <label className="block">
              <span className="font-semibold text-[var(--adm-text)]">
                Mã mẫu ZNS Giao hàng / Đổi trả
              </span>
              <input
                type="text"
                value={omnichannelForm.zaloZnsTemplateOrderShipped}
                onChange={(e) =>
                  setOmnichannelForm((prev) => ({
                    ...prev,
                    zaloZnsTemplateOrderShipped: e.target.value,
                  }))
                }
                className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
              />
            </label>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            {renderSecretInput({
              group: 'omnichannel',
              fieldKey: 'zaloZnsSecretKey',
              labelVi: 'Khóa bí mật ứng dụng Zalo ZNS',
              value: omnichannelSecrets.zaloZnsSecretKey ?? '',
              onChange: (val) =>
                setOmnichannelSecrets((prev) => ({
                  ...prev,
                  zaloZnsSecretKey: val,
                })),
              clearList: omnichannelClearSecrets,
              onToggleClear: (k) => toggleClearField(setOmnichannelClearSecrets, k),
            })}

            {renderSecretInput({
              group: 'omnichannel',
              fieldKey: 'zaloZnsAccessToken',
              labelVi: 'Khóa gửi tin Zalo ZNS',
              value: omnichannelSecrets.zaloZnsAccessToken ?? '',
              onChange: (val) =>
                setOmnichannelSecrets((prev) => ({
                  ...prev,
                  zaloZnsAccessToken: val,
                })),
              clearList: omnichannelClearSecrets,
              onToggleClear: (k) => toggleClearField(setOmnichannelClearSecrets, k),
            })}

            {renderSecretInput({
              group: 'omnichannel',
              fieldKey: 'zaloZnsRefreshToken',
              labelVi: 'Khóa tự động gia hạn Zalo ZNS',
              value: omnichannelSecrets.zaloZnsRefreshToken ?? '',
              onChange: (val) =>
                setOmnichannelSecrets((prev) => ({
                  ...prev,
                  zaloZnsRefreshToken: val,
                })),
              clearList: omnichannelClearSecrets,
              onToggleClear: (k) => toggleClearField(setOmnichannelClearSecrets, k),
            })}
          </div>
        </div>

        {renderGroupFeedbackAndProbe('omnichannel')}

        <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[var(--adm-border)] pt-4">
          <button
            type="button"
            data-testid="probe-omnichannel-btn"
            disabled={Boolean(probingGroup) || Boolean(savingGroup)}
            onClick={() =>
              void handleProbeIntegration('omnichannel', 'zalo_zns')
            }
            className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs font-semibold hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
          >
            Kiểm tra kết nối ngay
          </button>

          <button
            type="button"
            data-testid="save-omnichannel-btn"
            disabled={Boolean(savingGroup) || Boolean(probingGroup)}
            onClick={() => handleRequestSaveGroup('omnichannel')}
            className="rounded-full bg-[var(--adm-text)] px-6 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
          >
            {savingGroup === 'omnichannel'
              ? 'Đang lưu & đồng bộ nóng...'
              : 'Lưu Cấu hình Đa kênh & Zalo ZNS'}
          </button>
        </div>
      </section>
      ) : null}

      {/* =====================================================================
          TAB 6: EMAIL HỆ THỐNG (OTP/HÓA ĐƠN) & ĐĂNG NHẬP NHANH GOOGLE (`email_oauth`)
      ====================================================================== */}
      {activeSection === 'email_oauth' || showAllSectionsForTest ? (
      <section
        id="agency-sec-email_oauth"
        data-testid="agency-hub-section-email_oauth"
        className={`space-y-4 rounded-xl border p-6 ${surfaceCls}`}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <span className="font-mono text-[10.5px] font-bold uppercase tracking-[0.16em] text-[var(--adm-text-muted)]">
              NHÓM 06 · EMAIL GỬI OTP / BIÊN LAI &amp; ĐĂNG NHẬP NHANH GOOGLE / GITHUB
            </span>
            <h3 className="font-editorial mt-1 text-2xl font-semibold sm:text-3xl">
              {AGENCY_HUB_SECTIONS_META[5]!.titleVi}
            </h3>
            <p className={`mt-1 text-xs ${mutedCls}`}>
              {AGENCY_HUB_SECTIONS_META[5]!.subtitleVi}
            </p>
          </div>
          {renderHealthBadge('email_oauth')}
        </div>

        {renderGuideBox(AGENCY_HUB_SECTIONS_META[5]!)}

        {/* Email Mode Toggle + 1-Click Gmail / Microsoft 365 Presets */}
        <div className="grid gap-5 lg:grid-cols-[1.35fr_1fr]">
          <div className="space-y-3.5 text-xs">
            <div className={`space-y-2 rounded-2xl border p-3.5 ${subtleCls}`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="email-public-storefront-url-input"
                  className="font-semibold text-[var(--adm-text)]"
                >
                  Đường dẫn Website Bán hàng trong Email &amp; Mã QR (Tùy chọn)
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="email-fill-current-network-url-btn"
                    onClick={() => {
                      const detected = resolveCurrentNetworkStorefrontUrl();
                      setEmailForm((prev) => ({
                        ...prev,
                        publicStorefrontUrl: detected,
                      }));
                    }}
                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1 text-[11px] font-semibold hover:bg-[var(--adm-text)] hover:text-[var(--adm-surface)]"
                  >
                    Điền theo địa chỉ mạng hiện tại
                  </button>
                  {(emailForm.publicStorefrontUrl ?? '').trim() ? (
                    <button
                      type="button"
                      onClick={() =>
                        setEmailForm((prev) => ({
                          ...prev,
                          publicStorefrontUrl: '',
                        }))
                      }
                      className="whitespace-nowrap rounded-full border border-[var(--adm-border)] px-2.5 py-1 text-[11px] text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]"
                    >
                      Đặt về tự động
                    </button>
                  ) : null}
                </div>
              </div>
              <input
                id="email-public-storefront-url-input"
                type="url"
                data-testid="email-public-storefront-url-input"
                value={emailForm.publicStorefrontUrl ?? ''}
                onChange={(e) =>
                  setEmailForm((prev) => ({
                    ...prev,
                    publicStorefrontUrl: e.target.value,
                  }))
                }
                placeholder="Để trống = Tự động dùng link HTTPS Tunnel hoặc địa chỉ Wi-Fi máy chủ để điện thoại mở được ngay (VD: https://ten-shop.vn hoặc https://...-3000.asse.devtunnels.ms)"
                className={`w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
              />
              <p className={`text-[11px] leading-relaxed ${mutedCls}`}>
                Để trống = Tự động dùng link HTTPS Tunnel hoặc địa chỉ Wi-Fi máy
                chủ để điện thoại mở được ngay (VD: https://ten-shop.vn hoặc
                https://...-3000.asse.devtunnels.ms)
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2 rounded-2xl border border-[var(--adm-border)] p-1.5">
              {(
                [
                  {
                    mode: 'LOCAL_MAILBOX',
                    label: 'Hộp thư nội bộ an toàn',
                  },
                  {
                    mode: 'LIVE_SMTP',
                    label: 'Kết nối Email thật (Gmail / SMTP)',
                  },
                ] as Array<{ mode: AgencyEmailMode; label: string }>
              ).map((opt) => (
                <button
                  key={opt.mode}
                  type="button"
                  data-testid={`email-mode-${opt.mode}`}
                  onClick={() =>
                    setEmailForm((prev) => ({ ...prev, emailMode: opt.mode }))
                  }
                  className={`rounded-xl px-3 py-2 text-xs font-semibold transition-colors ${
                    emailForm.emailMode === opt.mode
                      ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'opacity-80 hover:opacity-100'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* 1-Click Presets */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--adm-text)]">
                Chọn nhanh nhà cung cấp Email:
              </span>
              {(
                [
                  { preset: 'GMAIL', label: 'Chọn nhanh Gmail' },
                  { preset: 'MICROSOFT_365', label: 'Chọn nhanh Microsoft 365' },
                  { preset: 'CUSTOM', label: 'Máy chủ SMTP riêng' },
                ] as Array<{ preset: AgencySmtpPreset; label: string }>
              ).map((item) => (
                <button
                  key={item.preset}
                  type="button"
                  data-testid={`smtp-preset-${item.preset}`}
                  onClick={() =>
                    setEmailForm((prev) => ({
                      ...prev,
                      ...applyEmailSmtpPresetValues(item.preset, prev),
                    }))
                  }
                  className={`rounded-full border px-3 py-1 text-[11px] font-semibold ${
                    emailForm.smtpPreset === item.preset
                      ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                      : 'border-[var(--adm-border-strong)] hover:bg-[var(--adm-surface-subtle)]'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block sm:col-span-2">
                <span className="font-semibold text-[var(--adm-text)]">
                  Máy chủ gửi thư đi
                </span>
                <input
                  type="text"
                  value={emailForm.smtpHost}
                  onChange={(e) =>
                    setEmailForm((prev) => ({
                      ...prev,
                      smtpHost: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Cổng kết nối
                </span>
                <input
                  type="number"
                  value={emailForm.smtpPort}
                  onChange={(e) =>
                    setEmailForm((prev) => ({
                      ...prev,
                      smtpPort: Number(e.target.value) || 465,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Địa chỉ Email đăng nhập gửi đi *
                </span>
                <input
                  type="email"
                  data-testid="email-smtp-user-input"
                  value={emailForm.smtpUser}
                  onChange={(e) => {
                    const nextUser = e.target.value;
                    setEmailForm((prev) => ({
                      ...prev,
                      smtpUser: nextUser,
                      smtpFromEmail:
                        !prev.smtpFromEmail ||
                        prev.smtpFromEmail.endsWith('.local')
                          ? nextUser
                          : prev.smtpFromEmail,
                    }));
                  }}
                  placeholder="cskh.tendaily@gmail.com"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>

              {renderSecretInput({
                group: 'email_oauth',
                fieldKey: 'smtpPass',
                labelVi: 'Mật khẩu ứng dụng Email (16 ký tự)',
                value: emailSecrets.smtpPass ?? '',
                onChange: (val) =>
                  setEmailSecrets((prev) => ({ ...prev, smtpPass: val })),
                clearList: emailClearSecrets,
                onToggleClear: (k) => toggleClearField(setEmailClearSecrets, k),
                placeholder: 'Dán mật khẩu ứng dụng 16 ký tự',
              })}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Tên thương hiệu người gửi
                </span>
                <input
                  type="text"
                  value={emailForm.smtpFromName}
                  onChange={(e) =>
                    setEmailForm((prev) => ({
                      ...prev,
                      smtpFromName: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs ${inputCls}`}
                />
              </label>

              <label className="block">
                <span className="font-semibold text-[var(--adm-text)]">
                  Địa chỉ Email hiển thị người gửi
                </span>
                <input
                  type="email"
                  value={emailForm.smtpFromEmail}
                  onChange={(e) =>
                    setEmailForm((prev) => ({
                      ...prev,
                      smtpFromEmail: e.target.value,
                    }))
                  }
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>
            </div>

            {/* Send Test Email Verification Bar */}
            <div className={`space-y-2 rounded-2xl border p-3.5 ${subtleCls}`}>
              <p className="font-semibold text-[var(--adm-text)]">
                Gửi Email kiểm tra trước khi bật chính thức (Chống tự khóa
                tài khoản)
              </p>
              <div className="flex flex-wrap gap-2">
                <input
                  type="email"
                  data-testid="test-recipient-email-input"
                  value={testRecipientEmail}
                  onChange={(e) => setTestRecipientEmail(e.target.value)}
                  placeholder="Nhập hộp thư nhận Email kiểm tra..."
                  className={`min-w-[220px] flex-1 rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
                <button
                  type="button"
                  data-testid="send-test-email-btn"
                  disabled={Boolean(probingGroup) || Boolean(savingGroup)}
                  onClick={() =>
                    void handleProbeIntegration('email_oauth', 'smtp', {
                      recipientEmail:
                        testRecipientEmail.trim() || session?.user.email,
                    })
                  }
                  className="shrink-0 whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
                >
                  {probingGroup === 'email_oauth:smtp'
                    ? 'Đang gửi thư thử...'
                    : 'Gửi Email kiểm tra'}
                </button>
              </div>
            </div>
          </div>

          {/* Right Column: 3-Step Google 16-Char App Password Guide + Google/GitHub OAuth */}
          <div className="space-y-4 text-xs">
            <div className="rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-4 text-[var(--adm-text)]">
              <p className="font-mono text-[10.5px] font-bold uppercase tracking-[0.14em] text-[var(--adm-text-muted)]">
                Cách lấy Mật khẩu ứng dụng Google 16 ký tự
              </p>
              <ol className="mt-2 space-y-1.5 text-[11.5px] leading-relaxed text-[var(--adm-text-muted)]">
                <li>
                  <strong>Bước 1:</strong> Mở{' '}
                  <span className="font-semibold">
                    Quản lý Tài khoản Google → Bảo mật
                  </span>{' '}
                  và bật <strong>Xác minh 2 bước</strong>.
                </li>
                <li>
                  <strong>Bước 2:</strong> Gõ tìm mục{' '}
                  <strong>&ldquo;Mật khẩu ứng dụng&rdquo;</strong>,
                  đặt tên &ldquo;Cửa hàng&rdquo; để nhận mã gồm{' '}
                  <strong>16 chữ cái</strong>.
                </li>
                <li>
                  <strong>Bước 3:</strong> Dán mã 16 ký tự đó vào ô{' '}
                  <strong>Mật khẩu ứng dụng Email</strong> bên trái và bấm{' '}
                  <strong>Gửi Email kiểm tra</strong>.
                </li>
              </ol>
            </div>

            {/* Google & GitHub Quick Login OAuth */}
            <div className={`space-y-3 rounded-2xl border p-4 ${subtleCls}`}>
              <p className="font-bold text-[var(--adm-text)]">
                Đăng nhập nhanh bằng Google &amp; GitHub
              </p>

              <div className="space-y-2.5">
                <label className="inline-flex items-center gap-2 font-semibold">
                  <input
                    type="checkbox"
                    data-testid="google-oauth-enabled-toggle"
                    checked={emailForm.googleOAuthEnabled}
                    onChange={(e) =>
                      setEmailForm((prev) => ({
                        ...prev,
                        googleOAuthEnabled: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 accent-[var(--adm-text)]"
                  />
                  <span>Bật Đăng nhập nhanh bằng Google</span>
                </label>

                <label className="block">
                  <span className="text-[11px] font-semibold">
                    Mã ứng dụng đăng nhập Google
                  </span>
                  <input
                    type="text"
                    value={emailForm.googleClientId}
                    onChange={(e) =>
                      setEmailForm((prev) => ({
                        ...prev,
                        googleClientId: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>

                {renderSecretInput({
                  group: 'email_oauth',
                  fieldKey: 'googleClientSecret',
                  labelVi: 'Khóa bảo mật ứng dụng Google',
                  value: emailSecrets.googleClientSecret ?? '',
                  onChange: (val) =>
                    setEmailSecrets((prev) => ({
                      ...prev,
                      googleClientSecret: val,
                    })),
                  clearList: emailClearSecrets,
                  onToggleClear: (k) => toggleClearField(setEmailClearSecrets, k),
                })}

                <div
                  data-testid="google-oauth-redirect-uris-helper"
                  className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2.5 text-[11px]"
                >
                  <p className="font-semibold text-[var(--adm-text)]">
                    Đường dẫn chuyển hướng được phép trên bảng điều khiển Google:
                  </p>
                  <ul className="mt-1 space-y-1 font-mono text-[10.5px] text-[var(--adm-text-muted)]">
                    {Array.from(
                      new Set([
                        'http://localhost:3000/api/v1/auth/oauth/google/callback',
                        'http://localhost:3001/api/v1/auth/oauth/google/callback',
                        ...(typeof window !== 'undefined' &&
                        window.location?.origin &&
                        !['localhost', '127.0.0.1', '::1', '[::1]'].includes(
                          window.location.hostname,
                        )
                          ? [
                              `${getStorefrontBaseUrl()}/api/v1/auth/oauth/google/callback`,
                              `${window.location.origin}/api/v1/auth/oauth/google/callback`,
                            ]
                          : []),
                      ]),
                    ).map((uri) => (
                      <li key={uri} className="select-all break-all">
                        {uri}
                      </li>
                    ))}
                  </ul>
                </div>
              </div>

              <div className="space-y-2.5 border-t border-[var(--adm-border)] pt-2.5">
                <label className="inline-flex items-center gap-2 font-semibold">
                  <input
                    type="checkbox"
                    checked={emailForm.githubOAuthEnabled}
                    onChange={(e) =>
                      setEmailForm((prev) => ({
                        ...prev,
                        githubOAuthEnabled: e.target.checked,
                      }))
                    }
                    className="h-4 w-4 accent-[var(--adm-text)]"
                  />
                  <span>Bật Đăng nhập nhanh bằng GitHub</span>
                </label>

                <label className="block">
                  <span className="text-[11px] font-semibold">
                    Mã ứng dụng đăng nhập GitHub
                  </span>
                  <input
                    type="text"
                    value={emailForm.githubClientId}
                    onChange={(e) =>
                      setEmailForm((prev) => ({
                        ...prev,
                        githubClientId: e.target.value,
                      }))
                    }
                    className={`mt-1 w-full rounded-xl border px-3 py-1.5 font-mono text-xs ${inputCls}`}
                  />
                </label>

                {renderSecretInput({
                  group: 'email_oauth',
                  fieldKey: 'githubClientSecret',
                  labelVi: 'Khóa bảo mật ứng dụng GitHub',
                  value: emailSecrets.githubClientSecret ?? '',
                  onChange: (val) =>
                    setEmailSecrets((prev) => ({
                      ...prev,
                      githubClientSecret: val,
                    })),
                  clearList: emailClearSecrets,
                  onToggleClear: (k) => toggleClearField(setEmailClearSecrets, k),
                })}
              </div>

              <label className="block border-t border-[var(--adm-border)] pt-2.5">
                <span className="text-[11px] font-semibold text-[var(--adm-text)]">
                  Danh sách Email Chủ đại lý được phép đăng nhập nhanh Quản trị
                  (ngăn cách bởi dấu phẩy)
                </span>
                <textarea
                  rows={2}
                  value={oauthEmailsText}
                  onChange={(e) => setOauthEmailsText(e.target.value)}
                  placeholder="owner@tencongty.vn, quanly@gmail.com"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs ${inputCls}`}
                />
              </label>
            </div>
          </div>
        </div>

        {renderGroupFeedbackAndProbe('email_oauth')}

        <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-[var(--adm-border)] pt-4">
          <button
            type="button"
            data-testid="probe-email_oauth-btn"
            disabled={Boolean(probingGroup) || Boolean(savingGroup)}
            onClick={() =>
              void handleProbeIntegration('email_oauth', 'smtp', {
                recipientEmail:
                  testRecipientEmail.trim() || session?.user.email,
              })
            }
            className="rounded-full border border-[var(--adm-border-strong)] px-4 py-2 text-xs font-semibold hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
          >
            Kiểm tra kết nối ngay
          </button>

          <button
            type="button"
            data-testid="save-email_oauth-btn"
            disabled={Boolean(savingGroup) || Boolean(probingGroup)}
            onClick={() => handleRequestSaveGroup('email_oauth')}
            className="rounded-full bg-[var(--adm-text)] px-6 py-2 text-xs font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
          >
            {savingGroup === 'email_oauth'
              ? 'Đang kiểm tra & đồng bộ nóng...'
              : 'Lưu Email Hệ thống & Đăng nhập nhanh'}
          </button>
        </div>
      </section>
      ) : null}

      {/* Step-Up Current Password or 2FA OTP/TOTP Confirmation Drawer */}
      <AdminModalShell
        open={Boolean(pendingStepUpGroup)}
        darkMode={darkMode}
        layout="drawer"
        ariaLabel="Xác nhận chính chủ Chủ đại lý"
        zIndexClassName="z-[1300]"
        maxWidthClassName="max-w-md"
        eyebrow=""
        title="Xác nhận chính chủ Chủ đại lý"
        error={stepUpError}
        errorTestId="agency-step-up-error-banner"
        onClose={() => {
          setPendingStepUpGroup(null);
          setStepUpPassword('');
          setStepUpOtpCode('');
          setStepUpOtpNotice(null);
          setStepUpError(null);
        }}
        onSubmit={(e) => void handleConfirmStepUpSubmit(e)}
        submitLabel="Xác nhận & Lưu ngay"
        submittingLabel="Đang xác minh & lưu..."
        submitting={Boolean(savingGroup)}
        submitTestId="agency-step-up-confirm-btn"
      >
        <div data-testid="agency-step-up-password-modal" className="space-y-3.5">
          <p className="mt-3 text-xs leading-relaxed text-[var(--adm-text-muted)]">
            Bạn đang lưu thay đổi quan trọng (Pháp lý Biên lai, Tài khoản Ngân
            hàng nhận tiền hoặc Email &amp; Đăng nhập nhanh). Chọn phương thức
            xác nhận chính chủ phù hợp với tài khoản của bạn:
          </p>

          <div
            role="tablist"
            aria-label="Phương thức xác thực chính chủ"
            className="grid grid-cols-2 gap-1.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-1 text-xs"
          >
            <button
              type="button"
              role="tab"
              data-testid="agency-step-up-mode-password"
              aria-selected={stepUpMode === 'PASSWORD'}
              onClick={() => {
                setStepUpMode('PASSWORD');
                setStepUpError(null);
              }}
              className={`rounded-lg px-2.5 py-2 font-semibold transition-colors ${
                stepUpMode === 'PASSWORD'
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
              }`}
            >
              Mật khẩu hiện tại
            </button>
            <button
              type="button"
              role="tab"
              data-testid="agency-step-up-mode-2fa"
              aria-selected={stepUpMode === 'OTP_2FA'}
              onClick={() => {
                setStepUpMode('OTP_2FA');
                setStepUpError(null);
              }}
              className={`rounded-lg px-2.5 py-2 font-semibold transition-colors ${
                stepUpMode === 'OTP_2FA'
                  ? 'bg-[var(--adm-text)] text-[var(--adm-surface)]'
                  : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
              }`}
            >
              Mã xác thực 2FA
            </button>
          </div>

          {stepUpMode === 'PASSWORD' ? (
            <label className="block text-xs">
              <span className="font-semibold uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                Mật khẩu Chủ đại lý hiện tại *
              </span>
              <input
                type="password"
                required
                autoFocus
                data-testid="agency-step-up-password-input"
                value={stepUpPassword}
                onChange={(e) => setStepUpPassword(e.target.value)}
                placeholder="Nhập mật khẩu đăng nhập hiện tại"
                className="mt-1.5 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2.5 text-sm outline-none focus:border-[var(--adm-text)]"
              />
            </label>
          ) : (
            <div className="space-y-3 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[var(--adm-text)]">
                  Xác thực bằng Mã 2FA (Email OTP / TOTP)
                </span>
                <div className="inline-flex gap-1">
                  {(
                    [
                      ['EMAIL_OTP', 'Email OTP'],
                      ['TOTP', 'Ứng dụng TOTP'],
                    ] as const
                  ).map(([method, label]) => (
                    <button
                      key={method}
                      type="button"
                      onClick={() => {
                        setStepUpOtpMethod(method);
                        setStepUpError(null);
                      }}
                      className={`rounded-md border px-2 py-1 text-[11px] font-medium ${
                        stepUpOtpMethod === method
                          ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                          : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text-muted)]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  inputMode="numeric"
                  required
                  autoFocus
                  maxLength={8}
                  data-testid="agency-step-up-otp-input"
                  value={stepUpOtpCode}
                  onChange={(e) =>
                    setStepUpOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))
                  }
                  placeholder="Nhập mã 6 chữ số"
                  className="min-w-0 flex-1 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3.5 py-2 font-mono text-sm tracking-[0.22em] tabular-nums outline-none focus:border-[var(--adm-text)]"
                />
                {stepUpOtpMethod === 'EMAIL_OTP' ? (
                  <button
                    type="button"
                    data-testid="agency-step-up-send-email-otp-btn"
                    disabled={sendingStepUpOtp || Boolean(savingGroup)}
                    onClick={() => void handleSendStepUpEmailOtp()}
                    className="shrink-0 whitespace-nowrap rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs font-semibold text-[var(--adm-text)] hover:border-[var(--adm-text)] disabled:opacity-50"
                  >
                    {sendingStepUpOtp ? 'Đang gửi...' : 'Gửi mã Email OTP'}
                  </button>
                ) : null}
              </div>

              {stepUpOtpNotice ? (
                <p className="text-[11px] font-medium text-[#15803D]">
                  ✓ {stepUpOtpNotice}
                </p>
              ) : (
                <p className="text-[11px] text-[var(--adm-text-muted)]">
                  Dành cho Chủ cửa hàng đăng nhập nhanh bằng Google hoặc GitHub
                  không dùng mật khẩu nội bộ.
                </p>
              )}
            </div>
          )}
        </div>
      </AdminModalShell>

      {/* Reused 4-Channel Omnichannel Step-by-Step Slide-Over Drawer */}
      <OmnichannelLiveConnectModal
        open={omnichannelModalOpen}
        initialPlatform={selectedOmnichannelPlatform}
        darkMode={darkMode}
        isSuperAdmin={isSuperAdmin}
        mfaVerified={mfaVerified}
        onClose={() => setOmnichannelModalOpen(false)}
        onNotify={emitPortalToast}
        onConfigUpdated={(updatedStatus) => {
          setLiveOmnichannelConnectors(updatedStatus);
          void loadAgencyOverview();
        }}
      />
    </div>
  );
}
