'use client';

import dynamic from 'next/dynamic';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import {
  AUTH_PERMISSIONS_UPDATED_EVENT,
  BRAND_IDENTITY,
  Role,
  WarehouseTransferStatus,
  foldVietnamese,
  formatRoleLabelVi,
  getRoleDescriptionVi,
  isMfaRequiredForRoles,
  type LoginResponse,
  type WarehouseTransferOrderDto,
} from '@atelier/contracts';
import { LiveMotionTogglePill } from '@atelier/motion-kit';
import type {
  AdminLiveOverviewData,
  AdminOverviewStatus,
} from '@/lib/admin-overview';
import {
  canAccessAdminTab,
  getAdminNavItem,
  getDefaultAdminTab,
  getVisibleAdminNavGroups,
  getVisibleAdminTabs,
  resolveAdminWorkspaceRoleTransition,
  resolveAdminWorkspaceTarget,
  type AdminNavGroupId,
  type AdminTabKey,
  type CanonicalAdminTabKey,
} from '@/lib/admin-navigation';
import {
  recordAdminNavigateIntent,
  type AdminNavigateIntentDetail,
} from '@/lib/admin-cross-tab-intent';
import {
  adminFetch,
  clearAdminSession,
  consumeAdminSessionRevokedNoticeVi,
  extractList,
  getAdminSession,
  hasAdminSessionHint,
  refreshAdminSession,
  resolveAdminOAuthStartBaseUrl,
  setAdminSession,
  subscribeAdminSession,
  type AdminStoredSession,
  type ApiFetchResult,
} from '@/lib/api-client';
import { AdminChatRealtimeClient } from '@/lib/chat-realtime-client';
import {
  AdminNavGroupIcon,
  AdminNavIcon,
  AlertTriangleIcon,
  BellIcon,
  BotIcon,
  BoxIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  ExternalLinkIcon,
  MenuIcon,
  MoonIcon,
  RefreshIcon,
  SearchIcon,
  SparklesIcon,
  SunIcon,
} from './AdminIcons';
import { AdminRoleGuard, hasStrictAdminRole } from './AdminRoleGuard';
import { AdminForgotPasswordModal } from './auth/AdminForgotPasswordModal';
import {
  FirstRunOwnerSetupCard,
  normalizeFirstRunStatus,
} from './auth/FirstRunOwnerSetupCard';
import {
  MyAccountSecurityModal,
  shouldEnforcePasswordHandover,
  type MyAccountTabKey,
} from './auth/MyAccountSecurityModal';
import { PortalToastBanner, emitPortalToast } from './PortalToastBanner';
import type { CatalogWorkspaceSubTab } from './tabs/CatalogMatrixTab';
import type { DashboardLiveBadges } from './tabs/DashboardOverviewTab';
import type { OrdersRmaExternalOrderFilter } from './tabs/OrdersRmaTab';

function AdminTabLoadingSkeleton() {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="Đang tải phân hệ quản trị"
      className="space-y-4 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5 shadow-2xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--adm-border)] pb-4">
        <div className="space-y-2">
          <div className="h-3 w-28 animate-pulse rounded bg-[var(--adm-border-strong)]" />
          <div className="h-6 w-56 animate-pulse rounded-md bg-[var(--adm-border)]" />
        </div>
        <div className="inline-flex items-center gap-2 rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-3 py-1.5 text-[11px] text-[var(--adm-text-muted)]">
          <span className="h-3 w-3 animate-spin rounded-full border-2 border-[var(--adm-text)] border-t-transparent" />
          <span>Đang nạp mô-đun sổ cái...</span>
        </div>
      </div>

      <div aria-hidden="true" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div
            key={idx}
            className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3.5"
          >
            <div className="h-2.5 w-20 animate-pulse rounded bg-[var(--adm-border-strong)]" />
            <div className="mt-2.5 h-6 w-24 animate-pulse rounded bg-[var(--adm-border)]" />
          </div>
        ))}
      </div>

      <div aria-hidden="true" className="space-y-2.5 pt-1">
        {Array.from({ length: 5 }).map((_, rowIdx) => (
          <div
            key={rowIdx}
            className="flex items-center gap-3 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]/70 px-3.5 py-2.5"
          >
            <div className="h-3 w-20 shrink-0 animate-pulse rounded bg-[var(--adm-border-strong)]" />
            <div className="h-3 flex-1 animate-pulse rounded bg-[var(--adm-border)]" />
            <div className="h-4 w-16 shrink-0 animate-pulse rounded-full bg-[var(--adm-border-strong)]" />
          </div>
        ))}
      </div>
    </div>
  );
}

function CopilotLoadingFallback() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed right-5 bottom-5 z-50 inline-flex items-center gap-2.5 rounded-full border border-white/15 bg-[#111214] px-4 py-3 text-xs font-medium text-white shadow-xl sm:right-6 sm:bottom-6"
    >
      <span className="h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" />
      <span>Đang mở {BRAND_IDENTITY.aiAssistantName}...</span>
    </div>
  );
}

const TwoFactorGate = dynamic(
  () => import('./TwoFactorGate').then((m) => m.TwoFactorGate),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const DashboardOverviewTab = dynamic(
  () =>
    import('./tabs/DashboardOverviewTab').then((m) => m.DashboardOverviewTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const McpCopilotDrawer = dynamic(
  () => import('./McpCopilotDrawer').then((m) => m.McpCopilotDrawer),
  { ssr: false, loading: () => <CopilotLoadingFallback /> },
);
const AiOpsHealthTab = dynamic(
  () => import('./tabs/AiOpsHealthTab').then((m) => m.AiOpsHealthTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const AffiliateReferralTab = dynamic(
  () =>
    import('./tabs/AffiliateReferralTab').then((m) => m.AffiliateReferralTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const AnalyticsBiTab = dynamic(
  () => import('./tabs/AnalyticsBiTab').then((m) => m.AnalyticsBiTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const InboundAnalyticsTab = dynamic(
  () => import('./tabs/InboundAnalyticsTab').then((m) => m.InboundAnalyticsTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const CashflowLedgerTab = dynamic(
  () => import('./tabs/CashflowLedgerTab').then((m) => m.CashflowLedgerTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const CampaignsFlashSaleTab = dynamic(
  () =>
    import('./tabs/CampaignsFlashSaleTab').then((m) => m.CampaignsFlashSaleTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const CatalogMatrixTab = dynamic(
  () => import('./tabs/CatalogMatrixTab').then((m) => m.CatalogMatrixTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const ChatbotSessionsTab = dynamic(
  () => import('./tabs/ChatbotSessionsTab').then((m) => m.ChatbotSessionsTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const CrmModerationTab = dynamic(
  () => import('./tabs/CrmModerationTab').then((m) => m.CrmModerationTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const EditorialCmsTab = dynamic(
  () => import('./tabs/EditorialCmsTab').then((m) => m.EditorialCmsTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const HomepageCampaignTab = dynamic(
  () =>
    import('./tabs/HomepageCampaignTab').then((m) => m.HomepageCampaignTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const IamAuditTab = dynamic(
  () => import('./tabs/IamAuditTab').then((m) => m.IamAuditTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const InventoryLedgerTab = dynamic(
  () => import('./tabs/InventoryLedgerTab').then((m) => m.InventoryLedgerTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const StockTransfersTab = dynamic(
  () => import('./tabs/StockTransfersTab').then((m) => m.StockTransfersTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const ModelStylingStudioTab = dynamic(
  () =>
    import('./tabs/ModelStylingStudioTab').then((m) => m.ModelStylingStudioTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const OrdersRmaTab = dynamic(
  () => import('./tabs/OrdersRmaTab').then((m) => m.OrdersRmaTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const PaymentLedgerTab = dynamic(
  () => import('./tabs/PaymentLedgerTab').then((m) => m.PaymentLedgerTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const ProcurementTab = dynamic(
  () => import('./tabs/ProcurementTab').then((m) => m.ProcurementTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const PromotionsTab = dynamic(
  () => import('./tabs/PromotionsTab').then((m) => m.PromotionsTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const RagKnowledgeBaseTab = dynamic(
  () =>
    import('./tabs/RagKnowledgeBaseTab').then((m) => m.RagKnowledgeBaseTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const AgencySettingsHubTab = dynamic(
  () =>
    import('./tabs/AgencySettingsHubTab').then((m) => m.AgencySettingsHubTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);
const SystemAuditLogsTab = dynamic(
  () =>
    import('./tabs/SystemAuditLogsTab').then((m) => m.SystemAuditLogsTab),
  { ssr: false, loading: () => <AdminTabLoadingSkeleton /> },
);

export interface AdminLedgerWorkspaceProps {
  overviewStatus: AdminOverviewStatus;
}

type ThemeMode = 'light' | 'dark';

const THEME_STORAGE_KEY = 'atelier_admin_theme';
const SIDEBAR_STORAGE_KEY = 'atelier_admin_sidebar_collapsed';
const STOREFRONT_LIVE_URL =
  process.env.NEXT_PUBLIC_STOREFRONT_URL || 'http://127.0.0.1:3000';

interface NavigatorPerfHints extends Navigator {
  deviceMemory?: number;
  connection?: {
    saveData?: boolean;
    effectiveType?: string;
    downlink?: number;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  };
}

function detectAdminPerfTier(): {
  tier: 'LOW' | 'MEDIUM' | 'HIGH';
  networkSave: boolean;
} {
  if (typeof window === 'undefined') {
    return { tier: 'HIGH', networkSave: false };
  }

  const nav = navigator as NavigatorPerfHints;
  const conn = nav.connection;
  const effectiveType = (conn?.effectiveType || '').toLowerCase();
  const networkSave = Boolean(
    conn?.saveData ||
      effectiveType === 'slow-2g' ||
      effectiveType === '2g' ||
      effectiveType === '3g' ||
      (typeof conn?.downlink === 'number' &&
        conn.downlink > 0 &&
        conn.downlink < 2.5),
  );

  try {
    const queryTier = new URLSearchParams(window.location.search)
      .get('perfTier')
      ?.trim()
      .toUpperCase();
    if (queryTier === 'LOW' || queryTier === 'MEDIUM' || queryTier === 'HIGH') {
      return { tier: queryTier, networkSave };
    }
  } catch {
    // Ignore malformed query string
  }

  const reducedMotion = Boolean(
    window.matchMedia &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  const cores = typeof nav.hardwareConcurrency === 'number' ? nav.hardwareConcurrency : 8;
  const mem = typeof nav.deviceMemory === 'number' ? nav.deviceMemory : 8;

  if (
    reducedMotion ||
    networkSave ||
    cores <= 2 ||
    mem <= 2 ||
    (mem <= 4 && cores <= 4)
  ) {
    return { tier: 'LOW', networkSave };
  }

  if (mem <= 4 || cores <= 4) {
    return { tier: 'MEDIUM', networkSave };
  }

  return { tier: 'HIGH', networkSave };
}

function resolveStorefrontLiveHref(): string {
  const configured = process.env.NEXT_PUBLIC_STOREFRONT_URL?.trim();
  if (typeof window === 'undefined') {
    return configured || STOREFRONT_LIVE_URL;
  }
  const host = window.location.hostname || '';
  const isLocal =
    host === 'localhost' || host === '127.0.0.1' || host === '::1';
  if (configured && !/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/i.test(configured)) {
    return configured;
  }
  if (!isLocal && /-3001(?=\.)/.test(window.location.host)) {
    return `${window.location.protocol}//${window.location.host.replace(/-3001(?=\.)/, '-3000')}`;
  }
  return configured || STOREFRONT_LIVE_URL;
}

function getUserMonogram(email?: string): string {
  if (!email) return 'TV';
  const local = email.split('@')[0]?.replace(/[^a-zA-Z0-9]/g, '') || 'TV';
  return local.slice(0, 2).toUpperCase();
}

function normalizeCommandSearch(value: string): string {
  return foldVietnamese(value);
}

type AdminOAuthProvider = 'google' | 'github';

interface AdminOAuthProvidersStatus {
  google: { enabled: boolean; callbackUrl: string };
  github: { enabled: boolean; callbackUrl: string };
  adminExceptionConfigured?: boolean;
}

const inFlightAdminOAuthExchanges = new Map<
  string,
  Promise<ApiFetchResult<LoginResponse>>
>();

function resolveAdminOAuthError(
  oauthError: string | null,
  oauthErrorCode: string | null,
): string {
  switch (oauthErrorCode) {
    case 'OAUTH_RAW_IP_ORIGIN_UNSUPPORTED':
      return 'Google OAuth2 không cho phép đăng nhập trực tiếp trên IP nội bộ trần (192.168.x.x). Vui lòng mở qua http://localhost:3001 (VS Code Port Forwarding), link HTTPS Dev Tunnel (*.devtunnels.ms), hoặc <ip>.nip.io:3001.';
    case 'ADMIN_OAUTH_FORBIDDEN':
      return 'Tài khoản này không có quyền quản trị trên TryVibe Admin Portal.';
    case 'OAUTH_LOCAL_ACCOUNT_CONFLICT':
      return 'Email này đã được đăng ký tài khoản nội bộ trên website. Không thể đăng nhập nhanh bằng Google/GitHub — vui lòng dùng Email & Mật khẩu.';
    case 'OAUTH_PROVIDER_MISMATCH':
      return 'Email này đã được liên kết với nhà cung cấp đăng nhập nhanh khác.';
    case 'OAUTH_NOT_CONFIGURED':
      return 'Phương thức đăng nhập nhanh này chưa được bật. Chủ đại lý có thể bật trực tiếp trong mục Cài đặt & Kết nối Đại lý → Email & Đăng nhập nhanh.';
    case 'OAUTH_CANCELLED':
      return 'Bạn đã hủy quá trình đăng nhập nhanh quản trị.';
    case 'OAUTH_STATE_INVALID':
      return 'Phiên xác thực OAuth2 quản trị đã hết hạn hoặc không hợp lệ. Vui lòng thử lại.';
    case 'OAUTH_EMAIL_UNVERIFIED':
      return 'Email từ Google/GitHub chưa được xác minh nên không thể đăng nhập Admin Portal.';
    case 'OAUTH_PROVIDER_ERROR':
      return 'Không thể kết nối nhà cung cấp OAuth2. Vui lòng thử lại sau giây lát.';
    case 'OAUTH_TICKET_INVALID':
      return 'Mã xác thực OAuth2 đã hết hạn hoặc đã được sử dụng. Vui lòng đăng nhập lại.';
    default:
      if (
        oauthError &&
        oauthError.trim().length > 0 &&
        !/https?:\/\/|\/\//i.test(oauthError)
      ) {
        return oauthError.trim();
      }
      return 'Đăng nhập nhanh OAuth2 không thành công. Vui lòng thử lại hoặc dùng Email & Mật khẩu.';
  }
}

function cleanAdminOAuthQueryParams(): void {
  if (typeof window === 'undefined') return;
  const current = new URL(window.location.href);
  let changed = false;
  for (const key of [
    'oauthTicket',
    'oauthError',
    'oauthErrorCode',
    'returnTo',
  ]) {
    if (current.searchParams.has(key)) {
      current.searchParams.delete(key);
      changed = true;
    }
  }
  if (changed) {
    const nextSearch = current.searchParams.toString();
    const nextUrl = `${current.pathname}${nextSearch ? `?${nextSearch}` : ''}${current.hash}`;
    window.history.replaceState({}, '', nextUrl);
  }
}

function AdminGoogleIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={18}
      height={18}
      aria-hidden="true"
      className="shrink-0"
    >
      <path
        fill="#4285F4"
        d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
      />
      <path
        fill="#34A853"
        d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z"
      />
      <path
        fill="#FBBC05"
        d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z"
      />
      <path
        fill="#EA4335"
        d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
      />
    </svg>
  );
}

function AdminGitHubIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width={17}
      height={17}
      fill="currentColor"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

function resolveUrlRequestedAdminTab(
  roles: readonly Role[],
): { primaryKey: string; subKey: string; tab: CanonicalAdminTabKey } | null {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  const rawQueryTab = params.get('tab')?.trim() || '';
  const rawQuerySub = params.get('sub')?.trim() || '';
  const cleanPathname = window.location.pathname.replace(/\/+$/, '');
  const pathTarget = cleanPathname.startsWith('/admin/') ? cleanPathname : '';

  const candidates = [
    rawQueryTab ? { primaryKey: rawQueryTab, subKey: rawQuerySub } : null,
    pathTarget ? { primaryKey: pathTarget, subKey: rawQuerySub } : null,
    !rawQueryTab && rawQuerySub
      ? { primaryKey: rawQuerySub, subKey: '' }
      : null,
  ];
  for (const cand of candidates) {
    if (!cand) continue;
    const resolved = resolveAdminWorkspaceTarget(cand.primaryKey, cand.subKey);
    if (resolved && canAccessAdminTab(roles, resolved.tab)) {
      return { ...cand, tab: resolved.tab };
    }
  }
  return null;
}

export function AdminLedgerWorkspace({
  overviewStatus,
}: AdminLedgerWorkspaceProps) {
  const [session, setSession] = useState<AdminStoredSession | null>(null);
  const sessionRef = useRef<AdminStoredSession | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [liveOverview, setLiveOverview] =
    useState<AdminLiveOverviewData | null>(null);
  const [bffOnline, setBffOnline] = useState<boolean>(
    overviewStatus.bffOnline || overviewStatus.source === 'live-bff',
  );

  // Login Form (always starts empty — real credentials or OAuth only)
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [oauthProviders, setOauthProviders] =
    useState<AdminOAuthProvidersStatus | null>(null);
  const [oauthProvidersLoaded, setOauthProvidersLoaded] = useState(false);
  const [oauthExchanging, setOauthExchanging] = useState(false);
  const [oauthRedirecting, setOauthRedirecting] =
    useState<AdminOAuthProvider | null>(null);
  const [oauthConfigHint, setOauthConfigHint] = useState<string | null>(null);
  const [firstRunNeedsSetup, setFirstRunNeedsSetup] = useState(false);
  const [firstRunAgencyName, setFirstRunAgencyName] = useState<string>(
    BRAND_IDENTITY.fullName,
  );
  const [forgotPasswordOpen, setForgotPasswordOpen] = useState(false);
  const [myAccountOpen, setMyAccountOpen] = useState(false);
  const [myAccountInitialTab, setMyAccountInitialTab] =
    useState<MyAccountTabKey>('profile');

  // Enterprise Shell UI State (33 Single-Purpose Pages across 8 Auto-Accordion Groups)
  const [activeTab, setActiveTab] = useState<CanonicalAdminTabKey>('dashboard');
  const activeTabRef = useRef<CanonicalAdminTabKey>('dashboard');
  const lastPermSyncAtRef = useRef<number>(0);
  const permSyncInFlightRef = useRef(false);
  const [catalogInitialSubTab, setCatalogInitialSubTab] =
    useState<CatalogWorkspaceSubTab>('PRODUCTS');
  const [openNavGroupId, setOpenNavGroupId] = useState<AdminNavGroupId | null>(
    'overview',
  );
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [copilotEverOpened, setCopilotEverOpened] = useState(false);
  const [pendingCopilotPrompt, setPendingCopilotPrompt] = useState<
    string | null
  >(null);
  const [pendingOrderRmaJump, setPendingOrderRmaJump] =
    useState<OrdersRmaExternalOrderFilter | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [themeMode, setThemeMode] = useState<ThemeMode>('light');
  const [storefrontHref, setStorefrontHref] = useState<string>(
    STOREFRONT_LIVE_URL,
  );
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [syncTick, setSyncTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [bgSyncing, setBgSyncing] = useState(false);
  const lastBgSyncAtRef = useRef<number>(0);
  const overviewInFlightRef = useRef(false);
  const overviewAbortRef = useRef<AbortController | null>(null);
  const prevEffectiveTabRef = useRef<CanonicalAdminTabKey | null>(null);
  const mainScrollRef = useRef<HTMLElement | null>(null);
  const [urlTabHydrated, setUrlTabHydrated] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const alertsContainerRef = useRef<HTMLDivElement | null>(null);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandQuery, setCommandQuery] = useState('');
  const [commandActiveIdx, setCommandActiveIdx] = useState(0);
  const commandInputRef = useRef<HTMLInputElement | null>(null);

  const [liveBadges, setLiveBadges] = useState<
    DashboardLiveBadges & { inTransitTransferCount: number }
  >({
    pendingOrdersRma: 0,
    lowStockCount: 0,
    openPoCount: 0,
    servicesReady: 0,
    servicesTotal: 11,
    inTransitTransferCount: 0,
  });
  const [pendingCskhCount, setPendingCskhCount] = useState<number>(0);

  // Hydrate shell preferences & silently restore RAM session via HttpOnly refresh cookie on F5
  useEffect(() => {
    let active = true;
    try {
      const savedTheme = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (savedTheme === 'dark' || savedTheme === 'light') {
        setThemeMode(savedTheme);
      }
      const savedCollapsed = window.localStorage.getItem(SIDEBAR_STORAGE_KEY);
      if (savedCollapsed === 'true') {
        setSidebarCollapsed(true);
      }
    } catch {
      // Ignore storage access restrictions
    }

    setStorefrontHref(resolveStorefrontLiveHref());

    const existing = getAdminSession();
    if (existing) {
      sessionRef.current = existing;
      setSession(existing);
      if (existing.user.roles?.length) {
        setActiveTab(
          resolveUrlRequestedAdminTab(existing.user.roles)?.tab ??
            getDefaultAdminTab(existing.user.roles),
        );
      }
      setHydrated(true);
      return undefined;
    }

    const hasOAuthTicket =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).has('oauthTicket');

    if (!hasOAuthTicket && hasAdminSessionHint()) {
      void refreshAdminSession().then((refreshed) => {
        if (!active) return;
        sessionRef.current = refreshed;
        setSession(refreshed);
        if (refreshed?.user.roles?.length) {
          setActiveTab(
            resolveUrlRequestedAdminTab(refreshed.user.roles)?.tab ??
              getDefaultAdminTab(refreshed.user.roles),
          );
        }
        setHydrated(true);
      });
      return () => {
        active = false;
      };
    }

    setHydrated(true);
    return undefined;
  }, []);

  // Lightweight zero-rerender hardware & network performance tier detection
  // sets `html[data-perf-tier]` & `html[data-network-save]` for 60fps low-end CSS fast path.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }

    const applyTier = () => {
      const { tier, networkSave } = detectAdminPerfTier();
      document.documentElement.dataset.perfTier = tier;
      if (networkSave) {
        document.documentElement.dataset.networkSave = 'true';
      } else {
        delete document.documentElement.dataset.networkSave;
      }
    };

    applyTier();
    const mql = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    mql?.addEventListener?.('change', applyTier);
    const conn = (navigator as NavigatorPerfHints).connection;
    conn?.addEventListener?.('change', applyTier);

    return () => {
      mql?.removeEventListener?.('change', applyTier);
      conn?.removeEventListener?.('change', applyTier);
    };
  }, []);

  useEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  // Keep React workspace session synchronized with api-client silent refreshes & expirations
  // so tabs never stay mounted in a "zombie logged-in" state without a valid Bearer token.
  useEffect(() => {
    return subscribeAdminSession((nextSession, reason) => {
      const prevSession = sessionRef.current;
      const hadSession = prevSession !== null;
      sessionRef.current = nextSession;
      setSession(nextSession);

      if (nextSession) {
        if (reason === 'updated' || reason === 'refreshed') {
          setLoginError(null);
        }
        if (prevSession && prevSession.user.id === nextSession.user.id) {
          const prevMustMfa = Boolean(
            (prevSession.mfaRequired ||
              isMfaRequiredForRoles(prevSession.user.roles)) &&
              !prevSession.mfaVerified,
          );
          const transition = resolveAdminWorkspaceRoleTransition({
            previousRoles: prevSession.user.roles,
            nextRoles: nextSession.user.roles,
            currentTab: activeTabRef.current,
            mfaRequired: nextSession.mfaRequired,
            mfaVerified: nextSession.mfaVerified,
          });
          if (transition.rolesChanged) {
            const nextCanCopilot =
              nextSession.user.roles.includes(Role.SUPER_ADMIN) ||
              nextSession.user.roles.includes(Role.WAREHOUSE_MANAGER) ||
              nextSession.user.roles.includes(Role.CATALOG_AI_OPERATOR);
            if (!nextCanCopilot) {
              setDrawerOpen(false);
            }
            if (transition.tabRedirected) {
              activeTabRef.current = transition.nextTab;
              setActiveTab(transition.nextTab);
              if (typeof window !== 'undefined') {
                const url = new URL(window.location.href);
                if (
                  url.pathname === '/admin' ||
                  url.pathname.startsWith('/admin/')
                ) {
                  url.pathname = getAdminNavItem(transition.nextTab).pathSlug;
                  url.searchParams.delete('tab');
                } else {
                  url.searchParams.set('tab', transition.nextTab);
                }
                url.searchParams.delete('sub');
                const nextSearch = url.searchParams.toString();
                window.history.replaceState(
                  null,
                  '',
                  `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`,
                );
              }
              emitPortalToast({
                kind: 'info',
                title: 'CẬP NHẬT PHÂN QUYỀN',
                message:
                  'Vai trò của bạn vừa thay đổi — đã chuyển về trang phù hợp với quyền hạn mới.',
              });
            } else if (transition.mustCompleteMfa && !prevMustMfa) {
              setDrawerOpen(false);
              emitPortalToast({
                kind: 'info',
                title: 'YÊU CẦU XÁC THỰC BẢO MẬT 2 LỚP',
                message: `Tài khoản vừa được nâng lên vai trò ${nextSession.user.roles.map(formatRoleLabelVi).join(', ')} — vui lòng hoàn tất xác thực OTP 2 lớp để tiếp tục.`,
              });
            } else {
              emitPortalToast({
                kind: 'success',
                title: 'ĐÃ ĐỒNG BỘ QUYỀN HẠN',
                message: `Quyền hạn tài khoản vừa được cập nhật trực tiếp: ${nextSession.user.roles.map(formatRoleLabelVi).join(', ')}.`,
              });
            }
          } else if (transition.mustCompleteMfa && !prevMustMfa) {
            setDrawerOpen(false);
          }
        }
        return;
      }

      setLiveOverview(null);
      setDrawerOpen(false);
      setAlertsOpen(false);
      setMobileNavOpen(false);
      setPendingOrderRmaJump(null);
      setCommandPaletteOpen(false);
      setCommandQuery('');
      setCommandActiveIdx(0);
      appliedUrlTabRef.current = false;
      setUrlTabHydrated(false);

      if (reason === 'expired' && hadSession) {
        const revokedNotice = consumeAdminSessionRevokedNoticeVi();
        const messageVi =
          revokedNotice ||
          'Quyền quản trị của tài khoản đã thay đổi hoặc bị thu hồi. Vui lòng đăng nhập lại.';
        setLoginError(messageVi);
        emitPortalToast({
          kind: 'error',
          title: revokedNotice
            ? 'THU HỒI QUYỀN QUẢN TRỊ'
            : 'PHIÊN ĐĂNG NHẬP HẾT HẠN',
          message: messageVi,
        });
      }
    });
  }, []);

  // Load First-Run Owner Setup Status & OAuth provider availability when unauthenticated
  useEffect(() => {
    if (!hydrated || session) return undefined;
    const abortController = new AbortController();
    let cancelled = false;
    void adminFetch<unknown>('/api/v1/auth/first-run-status', {
      method: 'GET',
      skipAuthRefresh: true,
      signal: abortController.signal,
    }).then((res) => {
      if (cancelled || abortController.signal.aborted) return;
      if (res.ok && res.data) {
        const parsed = normalizeFirstRunStatus(res.data);
        if (parsed) {
          setFirstRunNeedsSetup(parsed.needsOwnerSetup);
          setFirstRunAgencyName(parsed.agencyDisplayName);
        }
      }
    });
    void adminFetch<AdminOAuthProvidersStatus>('/api/v1/auth/oauth/providers', {
      method: 'GET',
      skipAuthRefresh: true,
      signal: abortController.signal,
    }).then((res) => {
      if (cancelled || abortController.signal.aborted) return;
      if (res.ok && res.data) {
        setOauthProviders(res.data);
      }
      setOauthProvidersLoaded(true);
    });
    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [hydrated, session]);

  // Handle OAuth2 callback (?oauthTicket=... or ?oauthError=...) when unauthenticated
  useEffect(() => {
    if (!hydrated || session || typeof window === 'undefined') {
      return undefined;
    }

    const params = new URLSearchParams(window.location.search);
    const oauthTicket = params.get('oauthTicket')?.trim() || '';
    const oauthError = params.get('oauthError');
    const oauthErrorCode = params.get('oauthErrorCode');

    if (oauthError || oauthErrorCode) {
      setLoginError(resolveAdminOAuthError(oauthError, oauthErrorCode));
      cleanAdminOAuthQueryParams();
      return undefined;
    }

    if (!oauthTicket) {
      return undefined;
    }

    let active = true;
    setOauthExchanging(true);
    setLoginError(null);
    setOauthConfigHint(null);

    let exchangePromise = inFlightAdminOAuthExchanges.get(oauthTicket);
    if (!exchangePromise) {
      exchangePromise = adminFetch<LoginResponse>(
        '/api/v1/auth/oauth/exchange',
        {
          method: 'POST',
          skipAuthRefresh: true,
          body: JSON.stringify({ ticket: oauthTicket }),
        },
      ).finally(() => {
        inFlightAdminOAuthExchanges.delete(oauthTicket);
      });
      inFlightAdminOAuthExchanges.set(oauthTicket, exchangePromise);
    }

    void exchangePromise.then((res) => {
      if (!active) return;
      cleanAdminOAuthQueryParams();

      if (res.ok && res.data) {
        const verified = Boolean(res.data.user.mfaVerified);
        const mfaReq = Boolean(
          (res.data.mfaRequired ||
            isMfaRequiredForRoles(res.data.user.roles)) &&
            !verified,
        );
        const nextSession: AdminStoredSession = {
          accessToken: res.data.accessToken,
          csrfToken: res.data.csrfToken,
          mfaRequired: mfaReq,
          mfaVerified: verified,
          user: res.data.user,
        };
        setAdminSession(nextSession);
        setSession(nextSession);
        setActiveTab(
          resolveUrlRequestedAdminTab(res.data.user.roles)?.tab ??
            getDefaultAdminTab(res.data.user.roles),
        );
        setDrawerOpen(false);
        emitPortalToast({
          kind: 'success',
          title: 'ĐĂNG NHẬP NHANH QUẢN TRỊ',
          message: `Đã xác thực OAuth2 cho ${res.data.user.email} (${res.data.user.roles.map(formatRoleLabelVi).join(', ')}).`,
        });
      } else {
        setLoginError(
          res.error?.message ||
            'Không thể hoàn tất đăng nhập nhanh quản trị. Mã xác thực đã hết hạn hoặc không hợp lệ.',
        );
      }
      setOauthExchanging(false);
    });

    return () => {
      active = false;
    };
  }, [hydrated, session]);

  // Close notification popover on outside click or Escape
  useEffect(() => {
    if (!alertsOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        alertsContainerRef.current &&
        !alertsContainerRef.current.contains(event.target as Node)
      ) {
        setAlertsOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAlertsOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [alertsOpen]);

  // Close mobile slide-over navigation drawer on Escape
  useEffect(() => {
    if (!mobileNavOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileNavOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileNavOpen]);

  // Global scroll lock whenever any visible modal or slide-over drawer ([role="dialog"][aria-modal="true"]) is open
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      return undefined;
    }

    let isLocked = false;
    let savedBodyOverflow = '';
    let savedHtmlOverflow = '';
    let savedBodyPaddingRight = '';
    let lockedMainEl: HTMLElement | null = null;

    const syncModalScrollLock = () => {
      const hasActiveModal = Array.from(
        document.querySelectorAll('[role="dialog"][aria-modal="true"]'),
      ).some(
        (el) =>
          el.getClientRects().length > 0 &&
          window.getComputedStyle(el).visibility !== 'hidden',
      );

      if (hasActiveModal && !isLocked) {
        const scrollbarWidth = Math.max(
          0,
          window.innerWidth - document.documentElement.clientWidth,
        );
        savedBodyOverflow = document.body.style.overflow;
        savedHtmlOverflow = document.documentElement.style.overflow;
        savedBodyPaddingRight = document.body.style.paddingRight;

        document.documentElement.style.overflow = 'hidden';
        document.body.style.overflow = 'hidden';
        if (scrollbarWidth > 0) {
          document.body.style.paddingRight = `${scrollbarWidth}px`;
        }
        const mainEl = mainScrollRef.current;
        if (mainEl) {
          mainEl.style.overflowY = 'hidden';
          lockedMainEl = mainEl;
        }
        document.body.dataset.adminModalOpen = 'true';
        isLocked = true;
      } else if (!hasActiveModal && isLocked) {
        document.documentElement.style.overflow = savedHtmlOverflow;
        document.body.style.overflow = savedBodyOverflow;
        document.body.style.paddingRight = savedBodyPaddingRight;
        if (lockedMainEl) {
          lockedMainEl.style.overflowY = '';
          lockedMainEl = null;
        }
        if (mainScrollRef.current) {
          mainScrollRef.current.style.overflowY = '';
        }
        delete document.body.dataset.adminModalOpen;
        isLocked = false;
      } else if (hasActiveModal && isLocked) {
        const mainEl = mainScrollRef.current;
        if (mainEl && mainEl !== lockedMainEl) {
          if (lockedMainEl) lockedMainEl.style.overflowY = '';
          mainEl.style.overflowY = 'hidden';
          lockedMainEl = mainEl;
        }
      }
    };

    syncModalScrollLock();
    const observer = new MutationObserver(syncModalScrollLock);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['role', 'aria-modal', 'class', 'hidden', 'style'],
    });

    return () => {
      observer.disconnect();
      if (isLocked) {
        document.documentElement.style.overflow = savedHtmlOverflow;
        document.body.style.overflow = savedBodyOverflow;
        document.body.style.paddingRight = savedBodyPaddingRight;
        if (lockedMainEl) {
          lockedMainEl.style.overflowY = '';
          lockedMainEl = null;
        }
        delete document.body.dataset.adminModalOpen;
      }
    };
  }, []);

  const handleToggleTheme = () => {
    setThemeMode((prev) => {
      const next: ThemeMode = prev === 'light' ? 'dark' : 'light';
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // Ignore storage write errors
      }
      return next;
    });
  };

  const handleToggleSidebar = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage write errors
      }
      return next;
    });
  };

  const roles = useMemo(
    () => session?.user.roles ?? ([] as readonly Role[]),
    [session],
  );

  const handleNavigateTab = useCallback(
    (rawTab: AdminTabKey | string, rawSub?: string | null) => {
      const resolved = resolveAdminWorkspaceTarget(rawTab, rawSub);
      if (!resolved) return;
      const cleanedKey = String(rawTab ?? '')
        .trim()
        .replace(/^\/admin\//, '')
        .toLowerCase();
      if (
        cleanedKey &&
        cleanedKey !== resolved.tab &&
        !canAccessAdminTab(roles, cleanedKey as AdminTabKey)
      ) {
        if (!canAccessAdminTab(roles, resolved.tab)) return;
      } else if (resolved.tab === 'catalog-taxonomy') {
        if (canAccessAdminTab(roles, 'categories')) {
          setCatalogInitialSubTab('CATEGORIES');
        }
      } else if (resolved.tab === 'catalog') {
        setCatalogInitialSubTab('PRODUCTS');
      }
      if (
        resolved.tab === 'audit-logs' &&
        (resolved.subView === 'webhooks' ||
          resolved.subView === 'notifications')
      ) {
        recordAdminNavigateIntent({
          tab: 'audit-logs',
          subTab: resolved.subView,
        });
      }

      setActiveTab((prev) => {
        if (prev !== resolved.tab) {
          overviewAbortRef.current?.abort();
          overviewAbortRef.current = null;
        }
        return resolved.tab;
      });
      setMobileNavOpen(false);
      setAlertsOpen(false);
    },
    [roles],
  );

  const handleOpenCopilot = useCallback(() => {
    setCopilotEverOpened(true);
    setDrawerOpen(true);
  }, []);

  const handleToggleCopilot = useCallback(() => {
    setCopilotEverOpened(true);
    setDrawerOpen((prev) => !prev);
  }, []);

  const handleOpenCopilotWithPrompt = useCallback((prompt: string) => {
    setPendingCopilotPrompt(prompt);
    setCopilotEverOpened(true);
    setDrawerOpen(true);
  }, []);

  const handleConsumeInitialPrompt = useCallback(() => {
    setPendingCopilotPrompt(null);
  }, []);

  const handleNavigateOrderRma = useCallback(
    (orderCode: string, opts?: { focusRma?: boolean }) => {
      const cleaned = orderCode.replace(/^#+/, '').trim();
      if (!cleaned) return;
      setPendingOrderRmaJump({
        orderCode: cleaned,
        focusRma: opts?.focusRma,
        token: Date.now(),
      });
      handleNavigateTab(opts?.focusRma ? 'rma-warranty' : 'orders');
    },
    [handleNavigateTab],
  );

  const handleConsumeExternalOrderFilter = useCallback(() => {
    setPendingOrderRmaJump(null);
  }, []);

  const handleLiveBadgesChange = useCallback((badges: DashboardLiveBadges) => {
    setLiveBadges((prev) => {
      if (
        prev.pendingOrdersRma === badges.pendingOrdersRma &&
        prev.lowStockCount === badges.lowStockCount &&
        prev.openPoCount === badges.openPoCount &&
        prev.servicesReady === badges.servicesReady &&
        prev.servicesTotal === badges.servicesTotal
      ) {
        return prev;
      }
      return {
        ...badges,
        inTransitTransferCount: prev.inTransitTransferCount,
      };
    });
  }, []);

  const handleInTransitCountChange = useCallback((count: number) => {
    setLiveBadges((prev) =>
      prev.inTransitTransferCount === count
        ? prev
        : { ...prev, inTransitTransferCount: count },
    );
  }, []);

  const syncLiveAdminPermissions = useCallback(async (force = false) => {
    if (!sessionRef.current?.accessToken || permSyncInFlightRef.current) {
      return;
    }
    const now = Date.now();
    if (!force && now - lastPermSyncAtRef.current < 3_000) {
      return;
    }
    lastPermSyncAtRef.current = now;
    permSyncInFlightRef.current = true;
    try {
      await refreshAdminSession();
    } finally {
      permSyncInFlightRef.current = false;
    }
  }, []);

  const handleManualRefresh = () => {
    lastBgSyncAtRef.current = Date.now();
    setRefreshing(true);
    void syncLiveAdminPermissions(true);
    setRefreshNonce((prev) => prev + 1);
    window.setTimeout(() => setRefreshing(false), 550);
  };

  const handleTriggerRefreshOverview = useCallback(() => {
    setRefreshNonce((prev) => prev + 1);
  }, []);

  const handleToggleNavGroup = useCallback((groupId: AdminNavGroupId) => {
    setOpenNavGroupId((prev) => (prev === groupId ? null : groupId));
  }, []);

  const handleLoginSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoginLoading(true);
    setLoginError(null);

    const res = await adminFetch<LoginResponse>('/api/v1/auth/login', {
      method: 'POST',
      skipAuthRefresh: true,
      body: JSON.stringify({ email: email.trim(), password }),
    });

    if (res.ok && res.data) {
      const verified = Boolean(res.data.user.mfaVerified);
      const mfaReq = Boolean(
        (res.data.mfaRequired || isMfaRequiredForRoles(res.data.user.roles)) &&
          !verified,
      );
      const nextSession: AdminStoredSession = {
        accessToken: res.data.accessToken,
        csrfToken: res.data.csrfToken,
        mfaRequired: mfaReq,
        mfaVerified: verified,
        user: res.data.user,
      };
      setAdminSession(nextSession);
      setSession(nextSession);
      setActiveTab(
        resolveUrlRequestedAdminTab(res.data.user.roles)?.tab ??
          getDefaultAdminTab(res.data.user.roles),
      );
      setDrawerOpen(false);
      emitPortalToast({
        kind: 'info',
        title: 'PHIÊN ĐIỀU HÀNH',
        message: `Đã đăng nhập ${res.data.user.email} (${res.data.user.roles.map(formatRoleLabelVi).join(', ')}).`,
      });
    } else {
      setLoginError(
        res.error?.message ||
          'Đăng nhập thất bại. Vui lòng kiểm tra tài khoản.',
      );
    }
    setLoginLoading(false);
  };

  const handleAdminOAuthStart = (provider: AdminOAuthProvider) => {
    if (loginLoading || oauthExchanging || oauthRedirecting !== null) return;

    const isEnabled =
      provider === 'google'
        ? oauthProviders
          ? Boolean(oauthProviders.google?.enabled)
          : true
        : oauthProviders
          ? Boolean(oauthProviders.github?.enabled)
          : false;

    if (oauthProvidersLoaded && !isEnabled) {
      setOauthConfigHint(
        provider === 'github'
          ? 'Đăng nhập nhanh GitHub chưa được bật. Chủ đại lý có thể bật trực tiếp trong mục Cài đặt & Kết nối Đại lý → Email & Đăng nhập nhanh.'
          : 'Đăng nhập nhanh Google chưa được bật. Chủ đại lý có thể bật trực tiếp trong mục Cài đặt & Kết nối Đại lý → Email & Đăng nhập nhanh.',
      );
      return;
    }

    setOauthConfigHint(null);
    setLoginError(null);
    setOauthRedirecting(provider);
    const qs = new URLSearchParams({
      portal: 'admin',
      ...(typeof window !== 'undefined' && window.location?.origin
        ? { portalOrigin: window.location.origin }
        : {}),
    });
    window.location.href = `${resolveAdminOAuthStartBaseUrl()}/api/v1/auth/oauth/${provider}/start?${qs.toString()}`;
  };

  const handleMfaSuccess = (payload: LoginResponse) => {
    const updated: AdminStoredSession = {
      accessToken: payload.accessToken,
      csrfToken: payload.csrfToken,
      mfaRequired: false,
      mfaVerified: true,
      user: { ...payload.user, mfaVerified: true },
    };
    setLoginError(null);
    setAdminSession(updated);
    setSession(updated);
    setActiveTab(
      resolveUrlRequestedAdminTab(payload.user.roles)?.tab ??
        getDefaultAdminTab(payload.user.roles),
    );
    emitPortalToast({
      kind: 'success',
      title: 'ĐÃ XÁC THỰC 2 LỚP',
      message: 'Đã xác thực bảo mật 2 lớp thành công — mở khóa toàn bộ quyền điều hành.',
    });
  };

  const handleLogout = async () => {
    await adminFetch('/api/v1/auth/logout', {
      method: 'POST',
      skipAuthRefresh: true,
    });
    clearAdminSession('logout');
    setSession(null);
    setLiveOverview(null);
    setPendingCskhCount(0);
    setDrawerOpen(false);
    setAlertsOpen(false);
    setMobileNavOpen(false);
    setCommandPaletteOpen(false);
    setCommandQuery('');
    setCommandActiveIdx(0);
    appliedUrlTabRef.current = false;
    setUrlTabHydrated(false);
  };

  const handleOpenMyAccount = useCallback((tab: MyAccountTabKey = 'profile') => {
    setMyAccountInitialTab(tab);
    setMyAccountOpen(true);
  }, []);

  const handleFirstRunOwnerActivated = useCallback(
    (claimedLogin: LoginResponse) => {
      const verified = Boolean(claimedLogin.user.mfaVerified);
      const mfaReq = Boolean(
        (claimedLogin.mfaRequired ||
          isMfaRequiredForRoles(claimedLogin.user.roles)) &&
          !verified,
      );
      const nextSession: AdminStoredSession = {
        accessToken: claimedLogin.accessToken,
        csrfToken: claimedLogin.csrfToken,
        mfaRequired: mfaReq,
        mfaVerified: verified,
        user: claimedLogin.user,
      };
      setFirstRunNeedsSetup(false);
      setAdminSession(nextSession);
      setSession(nextSession);
      setActiveTab(
        resolveUrlRequestedAdminTab(claimedLogin.user.roles)?.tab ??
          getDefaultAdminTab(claimedLogin.user.roles),
      );
      setDrawerOpen(false);
      emitPortalToast({
        kind: 'success',
        title: 'CHÀO MỪNG CHỦ ĐẠI LÝ',
        message: `Đã kích hoạt tài khoản quản trị gốc ${claimedLogin.user.email}.`,
      });
    },
    [],
  );

  const primaryRole: Role = roles[0] ?? Role.CUSTOMER;
  const isAllowed = session ? hasStrictAdminRole(roles) : false;
  const mustCompleteMfa =
    Boolean(session) &&
    (Boolean(session?.mfaRequired) || isMfaRequiredForRoles(roles)) &&
    !session?.mfaVerified;
  const isTwoFactorSatisfied = Boolean(session) && !mustCompleteMfa;
  const mustForcePasswordChange = shouldEnforcePasswordHandover(
    session,
    isTwoFactorSatisfied,
  );

  // Live < 1s Socket.IO permission sync ('auth:permissions_updated') + throttled ~3s window focus / visibility sync
  useEffect(() => {
    if (
      !session?.user?.id ||
      !session.accessToken ||
      !isAllowed ||
      typeof window === 'undefined'
    ) {
      return undefined;
    }

    const rtClient = new AdminChatRealtimeClient({ namespace: '/realtime' });
    const unsubscribeEvent = rtClient.on(
      AUTH_PERMISSIONS_UPDATED_EVENT,
      (payload) => {
        const targetUserId =
          typeof payload?.userId === 'string' ? payload.userId.trim() : '';
        const currentId = sessionRef.current?.user.id ?? '';
        if (!targetUserId || targetUserId === currentId) {
          void syncLiveAdminPermissions(true);
        }
      },
    );
    rtClient.connect();

    const handleFocusOrVisible = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return;
      }
      void syncLiveAdminPermissions(false);
    };

    window.addEventListener('focus', handleFocusOrVisible);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleFocusOrVisible);
    }

    return () => {
      unsubscribeEvent();
      rtClient.disconnect();
      window.removeEventListener('focus', handleFocusOrVisible);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleFocusOrVisible);
      }
    };
  }, [session?.accessToken, session?.user?.id, isAllowed, syncLiveAdminPermissions]);

  // Hydrate lightweight pending/escalated CSKH count for Sidebar #3 red badge (syncs on login & overview syncTick >= 15s)
  useEffect(() => {
    if (
      !session?.accessToken ||
      !isAllowed ||
      !isTwoFactorSatisfied ||
      !canAccessAdminTab(roles, 'chatbot-sessions')
    ) {
      setPendingCskhCount(0);
      return;
    }
    if (
      syncTick > 0 &&
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    let cancelled = false;
    void adminFetch<Record<string, unknown>>(
      '/api/v1/admin/chatbot/sessions?tab=NEEDS_ACTION&channel=STOREFRONT&page=1&limit=1',
    ).then((res) => {
      if (cancelled || !res.ok || !res.data) return;
      const raw = res.data;
      const tc =
        raw.tabCounts && typeof raw.tabCounts === 'object'
          ? (raw.tabCounts as Record<string, unknown>)
          : null;
      const nextCount = Number(
        tc?.needsActionCount ??
          tc?.needs_action_count ??
          raw.total ??
          raw.totalCount ??
          0,
      );
      if (Number.isFinite(nextCount) && nextCount >= 0) {
        setPendingCskhCount(Math.floor(nextCount));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    session?.accessToken,
    isAllowed,
    isTwoFactorSatisfied,
    roles,
    refreshNonce,
    syncTick,
  ]);

  // Hydrate lightweight IN_TRANSIT warehouse transfer count for 'stock-transfers' sidebar badge
  useEffect(() => {
    if (
      !session?.accessToken ||
      !isAllowed ||
      !isTwoFactorSatisfied ||
      !canAccessAdminTab(roles, 'stock-transfers')
    ) {
      setLiveBadges((prev) =>
        prev.inTransitTransferCount === 0
          ? prev
          : { ...prev, inTransitTransferCount: 0 },
      );
      return;
    }
    if (
      syncTick > 0 &&
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    let cancelled = false;
    void adminFetch<unknown>('/api/v1/admin/inventory/transfer-orders').then(
      (res) => {
        if (cancelled || !res.ok) return;
        const list = extractList<WarehouseTransferOrderDto>(res.data, [
          'items',
          'transferOrders',
          'transfers',
          'list',
        ]);
        const inTransit = list.filter(
          (t) => t.status === WarehouseTransferStatus.IN_TRANSIT,
        ).length;
        setLiveBadges((prev) =>
          prev.inTransitTransferCount === inTransit
            ? prev
            : { ...prev, inTransitTransferCount: inTransit },
        );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    session?.accessToken,
    isAllowed,
    isTwoFactorSatisfied,
    roles,
    refreshNonce,
    syncTick,
  ]);

  // Hydrate authenticated live Admin overview metrics once Bearer JWT & 2FA are satisfied
  useEffect(() => {
    if (!session?.accessToken || !isAllowed || !isTwoFactorSatisfied) {
      overviewAbortRef.current?.abort();
      overviewAbortRef.current = null;
      overviewInFlightRef.current = false;
      prevEffectiveTabRef.current = null;
      setLiveOverview(null);
      return;
    }
    if (
      syncTick > 0 &&
      ((typeof document !== 'undefined' &&
        document.visibilityState === 'hidden') ||
        overviewInFlightRef.current)
    ) {
      return;
    }

    overviewAbortRef.current?.abort();
    const abortController = new AbortController();
    overviewAbortRef.current = abortController;
    overviewInFlightRef.current = true;
    let cancelled = false;
    void adminFetch<AdminLiveOverviewData>('/api/v1/admin/overview', {
      signal: abortController.signal,
    })
      .then((res) => {
        if (cancelled || abortController.signal.aborted) return;
        if (res.ok && res.data) {
          const overviewData = res.data;
          setLiveOverview(overviewData);
          setBffOnline(true);
          const m = overviewData.liveMetrics;
          const mods = overviewData.ledger?.modules ?? [];
          if (m) {
            const sqlPendingOrdersRma =
              Math.max(0, Number(m.pendingOrders) || 0) +
              Math.max(0, Number(m.pendingRmas) || 0) +
              Math.max(0, Number(m.latePaymentAlerts) || 0);
            const sqlLowStock =
              Math.max(0, Number(m.lowStockSkus) || 0) +
              Math.max(0, Number(m.outOfStockSkus) || 0);
            const sqlOpenPos = Math.max(0, Number(m.pendingAiDraftPos) || 0);
            const readyMods = mods.filter((mod) => mod.status === 'active').length;
            setLiveBadges((prev) => ({
              ...prev,
              pendingOrdersRma: sqlPendingOrdersRma,
              lowStockCount: sqlLowStock,
              openPoCount: sqlOpenPos,
              servicesReady:
                prev.servicesReady > 0
                  ? prev.servicesReady
                  : readyMods || prev.servicesReady,
              servicesTotal:
                prev.servicesTotal > 0
                  ? prev.servicesTotal
                  : mods.length || 12,
            }));
          }
        }
      })
      .finally(() => {
        if (overviewAbortRef.current === abortController) {
          overviewAbortRef.current = null;
          overviewInFlightRef.current = false;
        }
      });

    return () => {
      cancelled = true;
      abortController.abort();
      if (overviewAbortRef.current === abortController) {
        overviewAbortRef.current = null;
        overviewInFlightRef.current = false;
      }
    };
  }, [session?.accessToken, isAllowed, isTwoFactorSatisfied, refreshNonce, syncTick]);

  // 2-Monitor Smart 60s background auto-sync (no tab remount, no white flash):
  // - Pauses ONLY when `document.visibilityState === 'hidden'` (multi-window / DevTools /
  //   2nd-monitor operations remain live without window-focus gating).
  // - Triggers one throttled (>= 10_000 ms) refresh when visibility returns to `'visible'`.
  useEffect(() => {
    if (!session?.accessToken || !isAllowed || !isTwoFactorSatisfied) {
      return undefined;
    }

    lastBgSyncAtRef.current = Date.now();
    let clearTimer: number | null = null;

    const triggerSilentSync = () => {
      lastBgSyncAtRef.current = Date.now();
      setBgSyncing(true);
      setSyncTick((prev) => prev + 1);
      if (clearTimer !== null) {
        window.clearTimeout(clearTimer);
      }
      clearTimer = window.setTimeout(() => {
        setBgSyncing(false);
        clearTimer = null;
      }, 1300);
    };

    const pollTimer = window.setInterval(() => {
      if (
        (typeof document !== 'undefined' &&
          document.visibilityState === 'hidden') ||
        overviewInFlightRef.current
      ) {
        return;
      }
      // Conserve bandwidth & CPU on low-end devices or constrained 2G/3G/Save-Data networks
      if (
        typeof document !== 'undefined' &&
        (document.documentElement.dataset.perfTier === 'LOW' ||
          document.documentElement.dataset.networkSave === 'true') &&
        Date.now() - lastBgSyncAtRef.current < 115_000
      ) {
        return;
      }
      triggerSilentSync();
    }, 60_000);

    const handleVisibilityChange = () => {
      if (
        typeof document === 'undefined' ||
        document.visibilityState !== 'visible' ||
        overviewInFlightRef.current
      ) {
        return;
      }
      if (Date.now() - lastBgSyncAtRef.current < 60_000) {
        return;
      }
      triggerSilentSync();
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      window.clearInterval(pollTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener(
          'visibilitychange',
          handleVisibilityChange,
        );
      }
      if (clearTimer !== null) {
        window.clearTimeout(clearTimer);
      }
    };
  }, [session?.accessToken, isAllowed, isTwoFactorSatisfied]);

  const visibleTabs = useMemo(() => getVisibleAdminTabs(roles), [roles]);
  const visibleNavGroups = useMemo(
    () => getVisibleAdminNavGroups(roles),
    [roles],
  );

  const allCommandTargets = useMemo(() => {
    const subTargets: ReadonlyArray<{
      key: AdminTabKey;
      iconTab: CanonicalAdminTabKey;
      label: string;
      shortLabel: string;
      subtitle: string;
      pathSlug: string;
    }> = [
      {
        key: 'categories',
        iconTab: 'catalog-taxonomy',
        label: 'Danh Mục & Bảng Size Chuẩn',
        shortLabel: 'Danh Mục & Size',
        subtitle: 'Cây danh mục sản phẩm & bảng thông số kích cỡ S/M/L/XL',
        pathSlug: '/admin/categories',
      },
      {
        key: 'model-styling-studio',
        iconTab: 'model-styling',
        label: 'Phối Đồ Người Mẫu & Lookbook Studio',
        shortLabel: 'Phối Đồ & Lookbook',
        subtitle: 'Hồ sơ người mẫu, điểm neo phụ kiện & bộ phối Lookbook AI',
        pathSlug: '/admin/model-styling',
      },
    ];

    const primary = visibleTabs.map((t) => ({
      key: t.key as AdminTabKey,
      iconTab: t.key,
      label: t.label,
      shortLabel: t.shortLabel,
      subtitle: t.subtitle,
      pathSlug: t.pathSlug,
    }));
    const seenKeys = new Set<string>(primary.map((p) => p.key));
    const allowedSubs = subTargets.filter(
      (sub) => !seenKeys.has(sub.key) && canAccessAdminTab(roles, sub.key),
    );
    return [...primary, ...allowedSubs];
  }, [visibleTabs, roles]);

  const filteredCommandTabs = useMemo(() => {
    const q = normalizeCommandSearch(commandQuery);
    if (!q) return allCommandTargets;
    return allCommandTargets.filter((tab) => {
      const haystack = normalizeCommandSearch(
        `${tab.label} ${tab.shortLabel} ${tab.subtitle} ${tab.pathSlug}`,
      );
      return haystack.includes(q);
    });
  }, [allCommandTargets, commandQuery]);

  const handleOpenCommandPalette = useCallback(() => {
    setAlertsOpen(false);
    setCommandQuery('');
    setCommandActiveIdx(0);
    setCommandPaletteOpen(true);
  }, []);

  const handleCloseCommandPalette = useCallback(() => {
    setCommandPaletteOpen(false);
    setCommandQuery('');
    setCommandActiveIdx(0);
  }, []);

  const handleSelectCommandTab = useCallback(
    (tabKey: AdminTabKey) => {
      handleNavigateTab(tabKey);
      handleCloseCommandPalette();
    },
    [handleNavigateTab, handleCloseCommandPalette],
  );

  // Global Cmd/Ctrl+K shortcut for Quick Command Palette
  useEffect(() => {
    if (!isAllowed || !isTwoFactorSatisfied || mustForcePasswordChange) {
      return undefined;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === 'k'
      ) {
        event.preventDefault();
        if (commandPaletteOpen) {
          handleCloseCommandPalette();
        } else {
          handleOpenCommandPalette();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isAllowed,
    isTwoFactorSatisfied,
    mustForcePasswordChange,
    commandPaletteOpen,
    handleOpenCommandPalette,
    handleCloseCommandPalette,
  ]);

  // Focus search input only when Command Palette opens
  useEffect(() => {
    if (!commandPaletteOpen) return undefined;
    const rafId = window.requestAnimationFrame(() => {
      commandInputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [commandPaletteOpen]);

  // Keyboard navigation while Command Palette is open (IME-safe)
  useEffect(() => {
    if (!commandPaletteOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        handleCloseCommandPalette();
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        setCommandActiveIdx((prev) =>
          filteredCommandTabs.length === 0
            ? 0
            : (prev + 1) % filteredCommandTabs.length,
        );
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        setCommandActiveIdx((prev) =>
          filteredCommandTabs.length === 0
            ? 0
            : (prev - 1 + filteredCommandTabs.length) %
              filteredCommandTabs.length,
        );
      } else if (
        event.key === 'Enter' &&
        document.activeElement === commandInputRef.current
      ) {
        const target = filteredCommandTabs[commandActiveIdx];
        if (target) {
          event.preventDefault();
          handleSelectCommandTab(target.key);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    commandPaletteOpen,
    filteredCommandTabs,
    commandActiveIdx,
    handleCloseCommandPalette,
    handleSelectCommandTab,
  ]);

  useEffect(() => {
    setCommandActiveIdx((prev) =>
      filteredCommandTabs.length === 0
        ? 0
        : Math.min(prev, filteredCommandTabs.length - 1),
    );
  }, [filteredCommandTabs.length]);

  // Hydrate initial tab from BOTH ?tab=/?sub= query parameters AND /admin/<tab> pathname on authenticated load
  const appliedUrlTabRef = useRef(false);
  useEffect(() => {
    if (
      appliedUrlTabRef.current ||
      !isAllowed ||
      !isTwoFactorSatisfied ||
      typeof window === 'undefined'
    ) {
      return;
    }
    appliedUrlTabRef.current = true;
    const requested = resolveUrlRequestedAdminTab(roles);
    if (requested) {
      handleNavigateTab(requested.primaryKey, requested.subKey);
    }
    setUrlTabHydrated(true);
  }, [isAllowed, isTwoFactorSatisfied, roles, handleNavigateTab]);

  // Listen for cross-tab navigation custom events (e.g. EditorialCmsTab -> model-styling-studio, Inventory <-> Procurement <-> Orders)
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onAdminNavigate = (event: Event) => {
      const detail = (
        event as CustomEvent<Partial<AdminNavigateIntentDetail> & { tab?: AdminTabKey | string }>
      ).detail;
      const targetTab = detail?.tab;
      if (!targetTab) return;
      const resolved = resolveAdminWorkspaceTarget(
        targetTab,
        detail.subTab ?? null,
      );
      const cleanedTarget = String(targetTab)
        .trim()
        .replace(/^\/admin\//, '')
        .toLowerCase();
      if (
        resolved &&
        canAccessAdminTab(roles, resolved.tab) &&
        (cleanedTarget === resolved.tab ||
          canAccessAdminTab(roles, cleanedTarget as AdminTabKey))
      ) {
        recordAdminNavigateIntent({
          ...detail,
          tab: resolved.tab,
        });
        if (
          resolved.tab === 'orders' ||
          resolved.tab === 'rma-warranty' ||
          resolved.tab === 'o2o-reservations' ||
          resolved.tab === 'pos-checkout'
        ) {
          const jumpCode =
            detail.orderCode?.trim() ||
            detail.rmaCode?.trim() ||
            detail.referenceCode?.trim() ||
            '';
          if (jumpCode) {
            setPendingOrderRmaJump({
              orderCode: jumpCode,
              focusRma: Boolean(
                resolved.tab === 'rma-warranty' ||
                  detail.focusRma ||
                  detail.rmaCode,
              ),
              token: Date.now(),
            });
          }
        }
        handleNavigateTab(targetTab, detail.subTab ?? null);
      } else {
        emitPortalToast({
          kind: 'error',
          title: 'KHÔNG ĐỦ QUYỀN TRUY CẬP',
          message:
            'Vai trò hiện tại không được phép mở phân hệ này theo chính sách RBAC v9.0.',
        });
      }
    };
    window.addEventListener('atelier:admin-navigate', onAdminNavigate);
    return () => {
      window.removeEventListener('atelier:admin-navigate', onAdminNavigate);
    };
  }, [roles, handleNavigateTab]);

  const effectiveTab: CanonicalAdminTabKey = visibleTabs.some(
    (t) => t.key === activeTab,
  )
    ? activeTab
    : (visibleTabs[0]?.key ?? 'dashboard');

  // Auto-open the parent sidebar accordion group whenever effectiveTab changes
  useEffect(() => {
    const activeGroup = getAdminNavItem(effectiveTab)?.group;
    if (activeGroup) {
      setOpenNavGroupId(activeGroup);
    }
  }, [effectiveTab]);

  // Reset <main> and window scroll position to top whenever effectiveTab changes
  useEffect(() => {
    mainScrollRef.current?.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    if (typeof window !== 'undefined') {
      window.scrollTo(0, 0);
    }
  }, [effectiveTab]);

  // Abort any in-flight background overview fetch immediately on tab switch or unmount
  useEffect(() => {
    if (
      prevEffectiveTabRef.current !== null &&
      prevEffectiveTabRef.current !== effectiveTab
    ) {
      overviewAbortRef.current?.abort();
      overviewAbortRef.current = null;
    }
    prevEffectiveTabRef.current = effectiveTab;
  }, [effectiveTab]);

  useEffect(() => {
    return () => {
      overviewAbortRef.current?.abort();
      overviewAbortRef.current = null;
    };
  }, []);

  const currentNavItem = getAdminNavItem(effectiveTab);
  const canSeeOrders = canAccessAdminTab(roles, 'orders');
  const canSeeStyling = canAccessAdminTab(roles, 'model-styling');
  const canSeeChatbot = canAccessAdminTab(roles, 'chatbot-sessions');
  const canSeeInventory = canAccessAdminTab(roles, 'inventory');
  const canSeeProcurement = canAccessAdminTab(roles, 'procurement');
  const canSeeOps = canAccessAdminTab(roles, 'system-health');
  const canUseCopilot =
    roles.includes(Role.SUPER_ADMIN) ||
    roles.includes(Role.WAREHOUSE_MANAGER) ||
    roles.includes(Role.CATALOG_AI_OPERATOR);

  const isDark = themeMode === 'dark';
  const isShellLocked = Boolean(session) && isAllowed && isTwoFactorSatisfied;

  // Sync .atelier-admin-dark class and colorScheme onto <html> & <body> so overscroll/canvas never flashes #F6F6F7 in Dark Mode
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const html = document.documentElement;
    const body = document.body;
    html.classList.toggle('atelier-admin-dark', isDark);
    body.classList.toggle('atelier-admin-dark', isDark);
    const scheme = isDark ? 'dark' : 'light';
    html.style.colorScheme = scheme;
    body.style.colorScheme = scheme;
    return () => {
      html.classList.remove('atelier-admin-dark');
      body.classList.remove('atelier-admin-dark');
      html.style.colorScheme = '';
      body.style.colorScheme = '';
    };
  }, [isDark]);

  // Lock <html> & <body> to 100dvh ONLY when the authenticated Admin dashboard shell is active (keep Login/2FA/403 scrollable)
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const html = document.documentElement;
    if (isShellLocked) {
      html.dataset.adminShellLocked = 'true';
    } else {
      delete html.dataset.adminShellLocked;
    }
    return () => {
      delete html.dataset.adminShellLocked;
    };
  }, [isShellLocked]);

  const totalAlertCount =
    liveBadges.pendingOrdersRma +
    liveBadges.lowStockCount +
    liveBadges.openPoCount +
    pendingCskhCount;

  // Keep browser URL (/admin/<effectiveTab> or ?tab=<effectiveTab>) synchronized so F5 reload preserves workspace
  useEffect(() => {
    if (
      !urlTabHydrated ||
      !appliedUrlTabRef.current ||
      !isAllowed ||
      !isTwoFactorSatisfied ||
      typeof window === 'undefined'
    ) {
      return;
    }
    const url = new URL(window.location.href);
    if (url.searchParams.has('oauthTicket')) return;
    if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
      url.pathname = getAdminNavItem(effectiveTab).pathSlug;
      url.searchParams.delete('tab');
    } else {
      url.searchParams.set('tab', effectiveTab);
    }
    url.searchParams.delete('sub');
    const nextSearch = url.searchParams.toString();
    const nextHref = `${url.pathname}${nextSearch ? `?${nextSearch}` : ''}${url.hash}`;
    const currHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextHref !== currHref) {
      window.history.replaceState(null, '', nextHref);
    }
  }, [urlTabHydrated, isAllowed, isTwoFactorSatisfied, effectiveTab]);

  const servicesReadyDisplay =
    liveBadges.servicesReady > 0
      ? liveBadges.servicesReady
      : liveOverview
        ? liveOverview.ledger.modules.filter((m) => m.status === 'active')
            .length
        : bffOnline
          ? 11
          : 0;
  const servicesTotalDisplay = liveBadges.servicesTotal || 11;

  const resolveNavBadge = (
    key: CanonicalAdminTabKey,
  ): { count: number; cls: string } | null => {
    if (key === 'orders' && liveBadges.pendingOrdersRma > 0) {
      return {
        count: liveBadges.pendingOrdersRma,
        cls: 'bg-[#B45309] text-white border border-amber-400/40 font-semibold',
      };
    }
    if (key === 'chatbot-sessions' && pendingCskhCount > 0) {
      return {
        count: pendingCskhCount,
        cls: 'bg-[#EF4444] text-white font-bold shadow-2xs',
      };
    }
    if (key === 'inventory' && liveBadges.lowStockCount > 0) {
      return {
        count: liveBadges.lowStockCount,
        cls: 'border border-amber-400/40 bg-amber-500/20 text-amber-300 font-semibold',
      };
    }
    if (key === 'stock-transfers' && liveBadges.inTransitTransferCount > 0) {
      return {
        count: liveBadges.inTransitTransferCount,
        cls: 'border border-sky-400/40 bg-sky-500/20 text-sky-300 font-semibold',
      };
    }
    if (key === 'procurement' && liveBadges.openPoCount > 0) {
      return {
        count: liveBadges.openPoCount,
        cls: 'border border-white/20 bg-white/12 text-zinc-100 font-semibold',
      };
    }
    return null;
  };

  // Shared sidebar nav content renderer (240px Modern Retail Ops 2-Level Auto-Accordion)
  const renderSidebarNavigation = (compact: boolean) => (
    <div className="flex h-full min-h-0 flex-col bg-[#111214] text-zinc-100">
      {/* Brand Header */}
      <div
        className={`flex h-16 shrink-0 items-center border-b border-white/10 ${
          compact ? 'justify-center px-2' : 'justify-between px-4'
        }`}
      >
        <button
          type="button"
          onClick={() => handleNavigateTab('dashboard')}
          className="flex min-w-0 items-center gap-2.5 text-left"
          title="TryVibe Fashion Store · Quản trị Hệ thống"
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-white text-sm font-bold tracking-tight text-[#111214]">
            TV
          </span>
          {!compact ? (
            <span className="min-w-0">
              <span className="block truncate text-[14px] font-semibold tracking-tight text-white">
                TryVibe
              </span>
              <span className="mt-0.5 block truncate font-mono text-[8.5px] uppercase tracking-[0.18em] text-zinc-400">
                FASHION STORE · QUẢN TRỊ
              </span>
            </span>
          ) : null}
        </button>

        {!compact ? (
          <button
            type="button"
            data-testid="sidebar-collapse-btn"
            onClick={handleToggleSidebar}
            aria-label="Thu gọn thanh điều hướng"
            title="Thu gọn thanh điều hướng"
            className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-zinc-400 transition-colors hover:border-white/25 hover:text-white lg:flex"
          >
            <ChevronLeftIcon size={15} />
          </button>
        ) : null}
      </div>

      {/* Expand button when collapsed on desktop */}
      {compact ? (
        <div className="hidden shrink-0 justify-center border-b border-white/10 py-2 lg:flex">
          <button
            type="button"
            data-testid="sidebar-collapse-btn"
            onClick={handleToggleSidebar}
            aria-label="Mở rộng thanh điều hướng"
            title="Mở rộng thanh điều hướng"
            className="flex h-7 w-7 items-center justify-center rounded-lg border border-white/10 bg-white/5 text-zinc-400 transition-colors hover:border-white/25 hover:text-white"
          >
            <ChevronRightIcon size={15} />
          </button>
        </div>
      ) : null}

      {/* 6-Group 2-Level Auto-Collapse Accordion Navigation */}
      <nav
        aria-label="Phân hệ điều hành TryVibe Fashion Store"
        className="relative adm-sidebar-scroll min-h-0 flex-1 space-y-1.5 overflow-x-hidden overflow-y-auto overscroll-contain px-2.5 py-3.5"
      >
        {visibleNavGroups.map((group) => {
          const isOpen = compact || openNavGroupId === group.id;
          const groupHasActive = group.items.some(
            (it) => it.key === effectiveTab,
          );
          const groupBadgeSum = group.items.reduce(
            (sum, it) => sum + (resolveNavBadge(it.key)?.count ?? 0),
            0,
          );

          const renderNavRow = (
            item: (typeof group.items)[number],
            nested: boolean,
          ) => {
            const isActive = effectiveTab === item.key;
            const badge = resolveNavBadge(item.key);
            return (
              <button
                key={item.key}
                id={`nav-item-${item.key}`}
                type="button"
                data-testid={`admin-nav-${item.key}`}
                onClick={() => handleNavigateTab(item.key)}
                title={item.label}
                className={`group relative flex w-full items-center rounded-lg border text-left text-[12.5px] transition-colors duration-150 ${
                  compact
                    ? 'justify-center px-2 py-2'
                    : nested
                      ? 'justify-between gap-2 py-1.5 pr-2.5 pl-3'
                      : 'justify-between gap-2 px-2.5 py-2'
                } ${
                  isActive
                    ? 'border-white/15 bg-white/12 font-medium text-white'
                    : 'border-transparent text-zinc-400 hover:bg-white/6 hover:text-white'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <AdminNavIcon
                    tab={item.key}
                    size={15}
                    className={`shrink-0 transition-colors ${
                      isActive
                        ? 'text-white'
                        : 'text-zinc-400 group-hover:text-white'
                    }`}
                  />
                  {!compact ? (
                    <span className="truncate">{item.label}</span>
                  ) : null}
                </span>

                {!compact && badge ? (
                  <span
                    data-testid={`nav-badge-${item.key}`}
                    className={`adm-tabular shrink-0 min-w-[20px] rounded-full px-1.5 py-0.5 text-center font-mono text-[10px] leading-none ${badge.cls}`}
                  >
                    {badge.count}
                  </span>
                ) : compact && badge ? (
                  <span
                    className={`absolute top-1.5 right-1.5 h-2 w-2 rounded-full ring-2 ring-[#111214] ${
                      item.key === 'chatbot-sessions'
                        ? 'bg-[#EF4444]'
                        : 'bg-[#B45309]'
                    }`}
                  />
                ) : null}
              </button>
            );
          };

          if (group.direct) {
            return (
              <div key={group.id} className="pb-1">
                {group.items.map((item) => renderNavRow(item, false))}
              </div>
            );
          }

          return (
            <div key={group.id} className="space-y-0.5">
              {!compact ? (
                <button
                  type="button"
                  data-testid={`admin-nav-group-toggle-${group.id}`}
                  onClick={() => handleToggleNavGroup(group.id)}
                  aria-expanded={isOpen}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] font-semibold transition-colors ${
                    groupHasActive && !isOpen
                      ? 'bg-white/10 text-white'
                      : isOpen
                        ? 'bg-white/5 text-zinc-100'
                        : 'text-zinc-300 hover:bg-white/6 hover:text-white'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <AdminNavGroupIcon
                      groupId={group.id}
                      size={16}
                      className="shrink-0 text-zinc-400"
                    />
                    <span className="truncate">{group.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {!isOpen && groupBadgeSum > 0 ? (
                      <span className="adm-tabular min-w-[20px] rounded-full bg-[#EF4444] px-1.5 py-0.5 text-center font-mono text-[10px] font-bold leading-none text-white">
                        {groupBadgeSum}
                      </span>
                    ) : null}
                    <ChevronDownIcon
                      size={13}
                      className={`shrink-0 text-zinc-400 transition-transform duration-150 ${
                        isOpen ? '' : '-rotate-90'
                      }`}
                    />
                  </span>
                </button>
              ) : (
                <div className="mx-auto my-1.5 h-px w-7 bg-white/10" />
              )}

              {isOpen ? (
                <div
                  className={
                    compact
                      ? 'space-y-0.5'
                      : 'ml-3 space-y-0.5 border-l border-white/10 pl-1.5'
                  }
                >
                  {group.items.map((item) => renderNavRow(item, !compact))}
                </div>
              ) : null}
            </div>
          );
        })}
      </nav>

      {/* Sidebar Footer: AI Assistant Drawer Trigger + Live Storefront (:3000) Link */}
      <div className="shrink-0 space-y-2 border-t border-white/10 p-3">
        {canUseCopilot ? (
          <button
            type="button"
            data-testid="nav-item-copilot"
            onClick={() => {
              handleOpenCopilot();
              setMobileNavOpen(false);
            }}
            title="Trợ lý AI Điều hành"
            className={`group flex w-full items-center rounded-lg border text-left text-[12px] transition-colors ${
              compact
                ? 'justify-center p-2'
                : 'justify-between gap-2 px-3 py-2'
            } ${
              drawerOpen
                ? 'border-white/25 bg-white/14 font-medium text-white'
                : 'border-white/10 bg-white/5 text-zinc-200 hover:border-white/25 hover:bg-white/10 hover:text-white'
            }`}
          >
            <span className="flex min-w-0 items-center gap-2">
              <BotIcon
                size={15}
                className="shrink-0 text-emerald-400 group-hover:text-emerald-300"
              />
              {!compact ? (
                <span className="truncate font-medium">
                  Trợ lý AI Điều hành
                </span>
              ) : null}
            </span>
          </button>
        ) : null}

        <a
          href={storefrontHref}
          target="_blank"
          rel="noreferrer"
          title="Mở trang bán hàng (:3000) — Xem trên cổng :3000 ↗"
          className={`flex items-center rounded-lg border border-white/10 bg-white/5 text-[12px] text-zinc-300 transition-colors hover:border-white/25 hover:bg-white/10 hover:text-white ${
            compact ? 'justify-center p-2' : 'justify-between gap-2 px-3 py-2'
          }`}
        >
          <span className="flex min-w-0 items-center gap-2">
            <ExternalLinkIcon size={15} className="shrink-0 text-zinc-300" />
            {!compact ? (
              <span className="truncate font-medium">
                Mở trang bán hàng (:3000)
              </span>
            ) : null}
          </span>
          {!compact ? (
            <span className="font-mono text-[10px] text-zinc-400">↗</span>
          ) : null}
        </a>
      </div>
    </div>
  );

  // Pre-auth / 2FA / 403 Minimal Header (zero dashboard shell or Copilot leakage!)
  const renderPreAuthHeader = () => (
    <header className="border-b border-white/10 bg-[#111214] px-6 py-4 text-white">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white text-lg font-bold text-[#111214]">
            TV
          </span>
          <div>
            <p className="ledger-eyebrow text-zinc-400">
              Cổng Quản trị · Hệ thống Điều hành Nội bộ
            </p>
            <h1 className="text-xl font-semibold tracking-tight text-white">
              TryVibe Fashion Store · Quản trị Hệ thống
            </h1>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-[11px] ${
              bffOnline
                ? 'border-emerald-400/35 bg-emerald-950/60 text-emerald-300'
                : 'border-amber-400/40 bg-amber-950/50 text-amber-200'
            }`}
          >
            <span
              className={`h-2 w-2 rounded-full ${
                bffOnline ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
            {bffOnline
              ? 'Hệ thống trực tuyến (:4000)'
              : 'Hệ thống ngoại tuyến (:4000)'}
          </span>

          {session ? (
            <>
              <span
                title={roles
                  .map((r) => `${getRoleDescriptionVi(r)} (${r})`)
                  .join(' · ')}
                className="rounded-lg border border-white/15 bg-white/8 px-3 py-1.5 text-[11px] text-zinc-100"
              >
                <span className="font-mono">{session.user.email}</span> ·{' '}
                {roles.map(formatRoleLabelVi).join(', ')}
              </span>
              <button
                type="button"
                onClick={() => void handleLogout()}
                className="rounded-lg border border-white/20 px-3.5 py-1.5 text-[11px] font-medium text-white transition-colors hover:bg-white hover:text-[#111111]"
              >
                Đăng xuất
              </button>
            </>
          ) : null}
        </div>
      </div>
    </header>
  );

  // Unauthenticated / Hydrating / Pre-2FA Gate Views
  if (!hydrated) {
    return (
      <div className="flex min-h-dvh flex-col bg-[#F6F6F7] text-[#111111]">
        {renderPreAuthHeader()}
        <main className="flex flex-1 items-center justify-center px-6 py-12">
          <div className="rounded-xl border border-[#E5E5E3] bg-white px-6 py-4 text-xs text-[#666660] shadow-xs">
            Đang khởi tạo phiên điều hành TryVibe Fashion Store...
          </div>
        </main>
        <PortalToastBanner />
      </div>
    );
  }

  if (!session) {
    return (
      <div className="flex min-h-dvh flex-col bg-[#F6F6F7] text-[#111111]">
        {renderPreAuthHeader()}

        <main className="flex flex-1 items-center justify-center px-4 py-8 sm:px-6 lg:py-12">
          <section className="grid w-full max-w-5xl overflow-hidden rounded-2xl border border-[#E5E5E3] bg-white shadow-lg lg:grid-cols-[1.02fr_1fr]">
            {/* Left Dark Retail Ops Brand Showcase */}
            <div className="flex flex-col justify-between bg-[#111214] p-8 text-white sm:p-10">
              <div>
                <div className="inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/8 px-3 py-1 font-mono text-[10px] tracking-[0.14em] text-zinc-200">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  TRYVIBE FASHION STORE · QUẢN TRỊ HỆ THỐNG
                </div>

                <h2 className="mt-6 text-3xl font-semibold leading-tight tracking-tight text-white sm:text-4xl">
                  Trung Tâm Chỉ Huy &amp; Sổ Cái Vận Hành
                </h2>

                <p className="mt-4 text-xs leading-relaxed text-zinc-400">
                  Cổng quản trị tách biệt vật lý cho bộ sưu tập thời trang may
                  đo, tồn kho đa chi nhánh, đơn hàng &amp; đổi size RMA, thu mua
                  B2B và phòng thử đồ AI cục bộ.
                </p>

                <ul className="mt-7 space-y-3 text-xs text-zinc-200">
                  <li className="flex items-start gap-2.5">
                    <CheckCircleIcon
                      size={16}
                      className="mt-0.5 shrink-0 text-zinc-400"
                    />
                    <span>
                      Xác thực <strong>RS256 JWKS</strong> kết hợp{' '}
                      <strong>Dual 2FA</strong> (Email OTP / TOTP QR) cho cấp
                      quản trị &amp; kho.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <CheckCircleIcon
                      size={16}
                      className="mt-0.5 shrink-0 text-zinc-400"
                    />
                    <span>
                      Trợ lý điều hành{' '}
                      <strong>Ollama Qwen 2.5 · MCP Copilot</strong> chạy 100%
                      nội bộ, khóa ghi ở trạng thái{' '}
                      <code className="rounded bg-white/10 px-1 py-0.5 text-zinc-200">NHAP_AI</code>.
                    </span>
                  </li>
                  <li className="flex items-start gap-2.5">
                    <CheckCircleIcon
                      size={16}
                      className="mt-0.5 shrink-0 text-zinc-400"
                    />
                    <span>
                      Cách ly cứng <strong>RBAC</strong> — chặn tuyệt đối tài
                      khoản{' '}
                      <strong
                        title={`${getRoleDescriptionVi(Role.CUSTOMER)} (${Role.CUSTOMER})`}
                      >
                        {formatRoleLabelVi(Role.CUSTOMER)}
                      </strong>{' '}
                      và{' '}
                      <strong
                        title={`${getRoleDescriptionVi(Role.SUPPLIER)} (${Role.SUPPLIER})`}
                      >
                        {formatRoleLabelVi(Role.SUPPLIER)}
                      </strong>
                      .
                    </span>
                  </li>
                </ul>
              </div>

              <div className="mt-8 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-5 font-mono text-[10px] text-zinc-400">
                <span>BFF Gateway :4000 · Ollama :11434</span>
                <span>
                  {bffOnline ? '● Sẵn sàng kết nối' : '○ Chế độ ngoại tuyến'}
                </span>
              </div>
            </div>

            {/* Right Login Form Panel (or First-Run Owner Activation Wizard) */}
            <div className="p-8 sm:p-10">
              {firstRunNeedsSetup ? (
                <FirstRunOwnerSetupCard
                  initialAgencyName={firstRunAgencyName}
                  onOwnerActivated={handleFirstRunOwnerActivated}
                  onAlreadyClaimed={() => setFirstRunNeedsSetup(false)}
                />
              ) : (
                <>
              <p className="ledger-eyebrow text-[#666660]">
                Xác thực nội bộ · RS256 JWKS + Dual 2FA
              </p>
              <h2 className="mt-2 text-3xl font-semibold tracking-tight text-[#111111]">
                Đăng nhập Sổ cái
              </h2>
              <p className="mt-2 text-xs leading-relaxed text-[#666660]">
                Đăng nhập trực tiếp dành cho đội ngũ điều hành đại lý. Vai trò{' '}
                <strong
                  title={`${getRoleDescriptionVi(Role.SUPER_ADMIN)} (${Role.SUPER_ADMIN})`}
                  className="text-[#111111]"
                >
                  {formatRoleLabelVi(Role.SUPER_ADMIN)}
                </strong>{' '}
                &amp;{' '}
                <strong
                  title={`${getRoleDescriptionVi(Role.WAREHOUSE_MANAGER)} (${Role.WAREHOUSE_MANAGER})`}
                  className="text-[#111111]"
                >
                  {formatRoleLabelVi(Role.WAREHOUSE_MANAGER)}
                </strong>{' '}
                bắt buộc qua cổng 2FA trước khi mở không gian điều hành.
              </p>

              <form onSubmit={handleLoginSubmit} className="mt-6 space-y-4">
                <label className="block text-xs">
                  <span className="font-medium uppercase tracking-[0.12em] text-[#666660]">
                    Email nội bộ
                  </span>
                  <input
                    type="email"
                    required
                    placeholder="Nhập email quản trị viên"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="mt-1.5 w-full rounded-xl border border-[#D4D4D0] bg-[#F6F6F7] px-4 py-3 text-sm text-[#111111] outline-none transition-colors focus:border-[#111111] focus:bg-white"
                  />
                </label>

                <div className="block text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="admin-login-password-input"
                      className="font-medium uppercase tracking-[0.12em] text-[#666660]"
                    >
                      Mật khẩu
                    </label>
                    <button
                      type="button"
                      data-testid="open-admin-forgot-password-btn"
                      onClick={() => setForgotPasswordOpen(true)}
                      className="text-[11.5px] font-semibold text-[#666660] hover:text-[#111111] hover:underline"
                    >
                      Quên mật khẩu?
                    </button>
                  </div>
                  <input
                    id="admin-login-password-input"
                    type="password"
                    required
                    placeholder="Nhập mật khẩu tài khoản nội bộ"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="mt-1.5 w-full rounded-xl border border-[#D4D4D0] bg-[#F6F6F7] px-4 py-3 text-sm text-[#111111] outline-none transition-colors focus:border-[#111111] focus:bg-white"
                  />
                </div>

                {loginError ? (
                  <p
                    role="alert"
                    data-testid="admin-login-error-alert"
                    className="rounded-xl border border-[#C81E1E]/35 bg-red-50 px-4 py-2.5 text-xs leading-relaxed text-[#C81E1E]"
                  >
                    {loginError}
                  </p>
                ) : null}

                {oauthExchanging ? (
                  <div
                    role="status"
                    data-testid="admin-oauth-exchanging-banner"
                    className="flex items-center gap-2.5 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] px-4 py-2.5 text-xs text-[#111111]"
                  >
                    <span className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-[#111111] border-t-transparent" />
                    <span>Đang hoàn tất xác thực nhanh quản trị...</span>
                  </div>
                ) : null}

                <button
                  type="submit"
                  disabled={
                    loginLoading || oauthExchanging || oauthRedirecting !== null
                  }
                  className="w-full rounded-xl bg-[#111111] py-3.5 text-xs font-semibold uppercase tracking-[0.14em] text-white shadow-xs transition-colors hover:bg-zinc-800 disabled:opacity-55"
                >
                  {loginLoading
                    ? 'Đang xác thực...'
                    : oauthExchanging
                      ? 'Đang hoàn tất xác thực nhanh...'
                      : 'Đăng nhập Admin Portal'}
                </button>
              </form>

              {/* Admin OAuth2 Quick-Login Section */}
              <div className="mt-6">
                <div className="relative flex items-center">
                  <div className="flex-1 border-t border-[#E5E5E3]" />
                  <span className="px-3 text-[10.5px] font-medium uppercase tracking-[0.14em] text-[#666660]">
                    hoặc đăng nhập nhanh quản trị
                  </span>
                  <div className="flex-1 border-t border-[#E5E5E3]" />
                </div>

                <div className="mt-4 space-y-2.5">
                  <button
                    type="button"
                    data-testid="admin-oauth-google-btn"
                    disabled={
                      loginLoading ||
                      oauthExchanging ||
                      oauthRedirecting !== null
                    }
                    onClick={() => handleAdminOAuthStart('google')}
                    className="flex w-full items-center justify-center gap-3 rounded-xl border border-[#D4D4D0] bg-white px-4 py-3 text-[13px] font-medium text-[#111111] shadow-2xs transition-colors hover:border-[#111111] hover:bg-[#F6F6F5] disabled:cursor-not-allowed disabled:opacity-55"
                  >
                    <AdminGoogleIcon />
                    <span>
                      {oauthRedirecting === 'google'
                        ? 'Đang chuyển tới Google...'
                        : 'Đăng nhập nhanh Quản trị bằng Google'}
                    </span>
                  </button>

                  <button
                    type="button"
                    data-testid="admin-oauth-github-btn"
                    disabled={
                      loginLoading ||
                      oauthExchanging ||
                      oauthRedirecting !== null
                    }
                    onClick={() => handleAdminOAuthStart('github')}
                    className={`flex w-full items-center justify-center gap-2.5 rounded-xl border px-4 py-2.5 text-[12.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${
                      oauthProvidersLoaded && !oauthProviders?.github?.enabled
                        ? 'border-[#E5E5E3] bg-[#F6F6F5] text-[#666660] hover:border-[#D4D4D0] hover:text-[#111111]'
                        : 'border-[#111214] bg-[#111214] text-white hover:bg-zinc-800'
                    }`}
                  >
                    <AdminGitHubIcon />
                    <span>
                      {oauthRedirecting === 'github'
                        ? 'Đang chuyển tới GitHub...'
                        : 'GitHub'}
                    </span>
                    {oauthProvidersLoaded &&
                    !oauthProviders?.github?.enabled ? (
                      <span className="rounded-md border border-[#E5E5E3] bg-white px-2 py-0.5 text-[10px] font-normal text-[#666660]">
                        Chưa cấu hình khóa GitHub
                      </span>
                    ) : null}
                  </button>
                </div>

                {oauthConfigHint ? (
                  <p
                    role="status"
                    data-testid="admin-oauth-config-hint"
                    className="mt-3 rounded-xl border border-[#B45309]/35 bg-amber-50 px-3.5 py-2.5 text-[11px] leading-relaxed text-[#B45309]"
                  >
                    {oauthConfigHint}
                  </p>
                ) : null}

                <p
                  data-testid="admin-oauth-policy-caption"
                  className="mt-3.5 rounded-xl border border-[#E5E5E3] bg-[#F6F6F5] px-3.5 py-2.5 text-[11px] leading-relaxed text-[#666660]"
                >
                  Đăng nhập nhanh Google dành cho nhân sự nội bộ cửa hàng đang
                  hoạt động. Các vai trò{' '}
                  <strong
                    title={`${getRoleDescriptionVi(Role.SUPER_ADMIN)} (${Role.SUPER_ADMIN})`}
                    className="rounded bg-white px-1.5 py-0.5 text-[10.5px] font-semibold text-[#111111]"
                  >
                    {formatRoleLabelVi(Role.SUPER_ADMIN)}
                  </strong>{' '}
                  và{' '}
                  <strong
                    title={`${getRoleDescriptionVi(Role.WAREHOUSE_MANAGER)} (${Role.WAREHOUSE_MANAGER})`}
                    className="rounded bg-white px-1.5 py-0.5 text-[10.5px] font-semibold text-[#111111]"
                  >
                    {formatRoleLabelVi(Role.WAREHOUSE_MANAGER)}
                  </strong>{' '}
                  vẫn bắt buộc xác thực mã OTP bảo mật 2 lớp.
                </p>
              </div>
                </>
              )}
            </div>
          </section>
        </main>

        <AdminForgotPasswordModal
          open={forgotPasswordOpen}
          initialEmail={email}
          onClose={() => setForgotPasswordOpen(false)}
          onPasswordResetSuccess={(resetEmail) => {
            setEmail(resetEmail);
            setPassword('');
          }}
        />

        <PortalToastBanner />
      </div>
    );
  }

  // Authenticated session: strictly wrap ENTIRE Dashboard Shell + McpCopilotDrawer inside AdminRoleGuard + TwoFactorGate!
  return (
    <div
      className={`${
        isAllowed && isTwoFactorSatisfied
          ? 'h-dvh max-h-dvh overflow-hidden overscroll-none'
          : 'min-h-dvh'
      } transition-colors duration-200 ${
        isDark
          ? 'atelier-admin-dark bg-[#0F1012] text-[#F4F4F5]'
          : 'bg-[#F6F6F7] text-[#111111]'
      }`}
    >
      {/* Keep pre-auth header ONLY when blocked by RoleGuard or pending 2FA */}
      {!isAllowed || !isTwoFactorSatisfied ? renderPreAuthHeader() : null}

      <AdminRoleGuard roles={roles} onSignOut={() => void handleLogout()}>
        {!isTwoFactorSatisfied ? (
          <TwoFactorGate
            roles={roles}
            email={session.user.email}
            mfaRequired={mustCompleteMfa}
            mfaVerified={session.mfaVerified}
            onMfaSuccess={handleMfaSuccess}
            onSignOut={() => void handleLogout()}
          >
            {null}
          </TwoFactorGate>
        ) : (
          /* Full Modern Retail Ops Command Dashboard Shell */
          <div className="flex h-full min-h-0 w-full overflow-hidden">
            {/* Desktop Hard Viewport-Locked 240px Retail Ops Sidebar */}
            <aside
              data-testid="admin-sidebar"
              aria-label="Thanh điều hướng trái"
              className={`hidden border-r border-white/10 bg-[#111214] transition-[width] duration-200 ease-out lg:flex lg:h-full lg:shrink-0 lg:flex-col overflow-hidden ${
                sidebarCollapsed ? 'w-[68px]' : 'w-[240px]'
              }`}
            >
              {renderSidebarNavigation(sidebarCollapsed)}
            </aside>

            {/* Mobile Slide-Over Sidebar */}
            {mobileNavOpen ? (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Menu điều hướng quản trị"
                className="fixed inset-0 z-50 flex lg:hidden"
              >
                <div
                  aria-hidden="true"
                  onClick={() => setMobileNavOpen(false)}
                  className="fixed inset-0 bg-black/60 backdrop-blur-[2px]"
                />
                <aside
                  aria-label="Thanh điều hướng di động"
                  className="relative z-10 flex h-full min-h-0 w-[248px] flex-col overflow-hidden border-r border-white/10 bg-[#111214] shadow-2xl"
                >
                  {renderSidebarNavigation(false)}
                </aside>
              </div>
            ) : null}

            {/* Right Main Column: Fixed-Height Top Command Bar + Independent Scroll Main Canvas */}
            <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {/* Flat Crisp Single-Row Top Command Bar (56px — Zero Overlap) */}
              <header
                data-testid="admin-topbar"
                className="relative z-30 flex h-[56px] shrink-0 items-center justify-between gap-3 border-b border-[var(--adm-border)] bg-[var(--adm-surface)] px-4 text-[var(--adm-text)] transition-colors lg:px-5"
              >
                {/* Left Cluster: Mobile Menu + Single-Line Workspace Title + Compact Live Dot */}
                <div className="flex min-w-0 flex-1 items-center gap-2.5 overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setMobileNavOpen(true)}
                    aria-label="Mở menu điều hướng"
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] lg:hidden"
                  >
                    <MenuIcon size={17} />
                  </button>

                  <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
                    <h1
                      title={currentNavItem.label}
                      className="min-w-0 truncate text-[14.5px] font-semibold tracking-tight sm:text-[15.5px]"
                    >
                      {currentNavItem.label}
                    </h1>

                    <span
                      title={
                        bffOnline
                          ? `Hệ thống trực tuyến (:4000) · ${servicesReadyDisplay}/${servicesTotalDisplay} trực tuyến`
                          : 'Hệ thống ngoại tuyến (:4000)'
                      }
                      className={`adm-tabular inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[10px] font-medium ${
                        bffOnline
                          ? isDark
                            ? 'border-emerald-400/30 bg-emerald-950/60 text-emerald-300'
                            : 'border-[#15803D]/25 bg-emerald-50 text-[#15803D]'
                          : isDark
                            ? 'border-amber-400/35 bg-amber-950/50 text-amber-300'
                            : 'border-[#B45309]/30 bg-amber-50 text-[#B45309]'
                      }`}
                    >
                      <span className="relative flex h-2 w-2 items-center justify-center">
                        {bffOnline ? (
                          <>
                            <span
                              aria-hidden="true"
                              className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-emerald-400/75"
                            />
                            <span
                              aria-hidden="true"
                              className="telemetry-anim telemetry-beacon-ring-delay absolute inset-0 rounded-full bg-emerald-400/60"
                            />
                          </>
                        ) : null}
                        <span
                          className={`relative h-1.5 w-1.5 rounded-full ${
                            bffOnline ? 'bg-emerald-500' : 'bg-amber-500'
                          }`}
                        />
                      </span>
                      <span className="hidden xl:inline">
                        {bffOnline
                          ? `Hệ thống trực tuyến · ${servicesReadyDisplay}/${servicesTotalDisplay}`
                          : 'Ngoại tuyến'}
                      </span>
                      <span className="xl:hidden">
                        {bffOnline ? 'Trực tuyến' : 'Ngoại tuyến'}
                      </span>
                    </span>
                  </div>
                </div>

                {/* Right Cluster: Cmd+K Palette + Warehouse + Refresh + Quick Jumps + Theme + Alerts + User Pill */}
                <div className="flex shrink-0 items-center gap-1.5">
                  {/* Quick Command Palette Trigger (Cmd/Ctrl+K) */}
                  <button
                    type="button"
                    data-testid="admin-command-palette-trigger"
                    onClick={handleOpenCommandPalette}
                    title="Tìm nhanh phân hệ (⌘K / Ctrl+K)"
                    className="inline-flex items-center gap-2 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--adm-text-muted)] transition-colors hover:border-[var(--adm-text)] hover:text-[var(--adm-text)]"
                  >
                    <SearchIcon size={13} className="shrink-0" />
                    <span className="hidden md:inline">Tìm nhanh phân hệ...</span>
                    <kbd className="rounded border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-1.5 py-0.5 font-mono text-[9.5px] font-semibold leading-none text-[var(--adm-text)]">
                      ⌘K
                    </kbd>
                  </button>

                  {/* Warehouse Context Chip */}
                  <span
                    title="Kho Trung Tâm · Hà Nội"
                    className="hidden items-center gap-1.5 rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-2.5 py-1.5 text-[10.5px] font-medium text-[var(--adm-text-muted)] xl:inline-flex"
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-[#15803D]" />
                    <span>
                      Kho Trung Tâm
                      <span className="hidden 2xl:inline"> · Hà Nội</span>
                    </span>
                  </span>

                  {/* Refresh Button */}
                  <button
                    type="button"
                    data-testid="admin-refresh-btn"
                    onClick={handleManualRefresh}
                    title="Làm mới dữ liệu sổ cái & tổng quan"
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1.5 text-[10.5px] font-medium text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)]"
                  >
                    <RefreshIcon
                      size={13}
                      className={
                        refreshing || bgSyncing
                          ? 'telemetry-anim telemetry-refresh-spin text-[var(--adm-text)]'
                          : ''
                      }
                    />
                    <span className="hidden sm:inline">Làm mới</span>
                  </button>

                  {/* Live GPU Telemetry Motion Toggle Pill */}
                  <LiveMotionTogglePill
                    compact
                    tone={isDark ? 'dark' : 'light'}
                  />

                  {/* Role-Permitted Quick Jump Buttons (shown at 2xl+ so 1440px topbar stays single-line) */}
                  {canSeeStyling ? (
                    <button
                      type="button"
                      onClick={() => handleNavigateTab('model-styling')}
                      className={`hidden items-center gap-1 rounded-lg border px-2 py-1.5 text-[10.5px] font-medium transition-colors 2xl:inline-flex ${
                        effectiveTab === 'model-styling'
                          ? isDark
                            ? 'border-white bg-white text-[#111111]'
                            : 'border-[#111111] bg-[#111111] text-white'
                          : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                      }`}
                    >
                      <SparklesIcon size={12} />
                      <span>Phối Đồ &amp; Lookbook</span>
                    </button>
                  ) : null}

                  {canSeeOrders ? (
                    <button
                      type="button"
                      onClick={() => handleNavigateTab('orders')}
                      className={`hidden items-center gap-1 rounded-lg border px-2 py-1.5 text-[10.5px] font-medium transition-colors 2xl:inline-flex ${
                        effectiveTab === 'orders'
                          ? isDark
                            ? 'border-white bg-white text-[#111111]'
                            : 'border-[#111111] bg-[#111111] text-white'
                          : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                      }`}
                    >
                      <BoxIcon size={12} />
                      <span>Đơn &amp; Đổi trả</span>
                    </button>
                  ) : null}

                  {/* Topbar AI Assistant Drawer Trigger (replaces bottom-right floating pill across all 21 pages) */}
                  {canUseCopilot ? (
                    <button
                      type="button"
                      data-testid="topbar-open-copilot-btn"
                      onClick={handleToggleCopilot}
                      title="Mở Trợ lý AI Điều hành"
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[10.5px] font-medium transition-colors ${
                        drawerOpen
                          ? isDark
                            ? 'border-white bg-white text-[#111111]'
                            : 'border-[#111111] bg-[#111111] text-white'
                          : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                      }`}
                    >
                      <BotIcon size={13} />
                      <span className="hidden sm:inline">Trợ lý AI</span>
                    </button>
                  ) : null}

                  {/* Theme Toggle: Light <-> Dark */}
                  <button
                    type="button"
                    data-testid="admin-theme-toggle"
                    onClick={handleToggleTheme}
                    title={
                      isDark
                        ? 'Chuyển sang giao diện Sáng'
                        : 'Chuyển sang giao diện Tối'
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1.5 text-[10.5px] font-medium text-[var(--adm-text)] transition-colors hover:bg-[var(--adm-surface-subtle)]"
                  >
                    {isDark ? <MoonIcon size={13} /> : <SunIcon size={13} />}
                    <span className="hidden md:inline">
                      {isDark ? 'Tối' : 'Sáng'}
                    </span>
                  </button>

                  {/* Notification Bell + Actionable Alerts Popover */}
                  <div ref={alertsContainerRef} className="relative">
                    <button
                      type="button"
                      data-testid="admin-alerts-btn"
                      onClick={() => setAlertsOpen((prev) => !prev)}
                      aria-label="Cảnh báo vận hành"
                      aria-expanded={alertsOpen}
                      className={`relative flex h-8 w-8 items-center justify-center rounded-lg border transition-colors ${
                        alertsOpen
                          ? isDark
                            ? 'border-white bg-white text-[#111111]'
                            : 'border-[#111111] bg-[#111111] text-white'
                          : 'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                      }`}
                    >
                      <BellIcon size={15} />
                      {totalAlertCount > 0 ? (
                        <span
                          className={`adm-tabular absolute -top-1 -right-1 flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#C81E1E] px-1 font-mono text-[9px] font-bold text-white ring-2 ${
                            isDark ? 'ring-[#17181C]' : 'ring-white'
                          }`}
                        >
                          {totalAlertCount > 99 ? '99+' : totalAlertCount}
                        </span>
                      ) : null}
                    </button>

                    {alertsOpen ? (
                      <div
                        data-testid="admin-alerts-popover"
                        role="dialog"
                        aria-label="Danh sách cảnh báo vận hành"
                        className="absolute right-0 mt-2 w-80 overflow-hidden rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] shadow-2xl"
                      >
                        <div className="flex items-center justify-between border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-3">
                          <div className="flex items-center gap-2">
                            <AlertTriangleIcon
                              size={15}
                              className="text-[#B45309]"
                            />
                            <span className="text-xs font-semibold">
                              Cảnh báo Vận hành
                            </span>
                          </div>
                          <span className="adm-tabular rounded-md border border-[var(--adm-border)] bg-[var(--adm-surface)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--adm-text)]">
                            {totalAlertCount} mục
                          </span>
                        </div>

                        <div className="divide-y divide-[var(--adm-border)] p-2">
                          <button
                            type="button"
                            disabled={!canSeeOrders}
                            onClick={() => {
                              recordAdminNavigateIntent({
                                tab: 'orders',
                                subTab: 'ORDERS',
                              });
                              handleNavigateTab('orders');
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-left text-xs transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                          >
                            <div>
                              <p className="font-medium">
                                Đơn hàng &amp; Đổi trả chờ duyệt
                              </p>
                              <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                                Kiểm tra đóng gói &amp; duyệt đổi size QC
                              </p>
                            </div>
                            <span
                              className={`adm-tabular shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                                liveBadges.pendingOrdersRma > 0
                                  ? 'bg-amber-500/15 text-[#B45309]'
                                  : 'bg-emerald-500/15 text-[#15803D]'
                              }`}
                            >
                              {liveBadges.pendingOrdersRma}
                            </span>
                          </button>

                          <button
                            type="button"
                            data-testid="alert-row-cskh"
                            disabled={!canSeeChatbot}
                            onClick={() => {
                              recordAdminNavigateIntent({
                                tab: 'chatbot-sessions',
                              });
                              handleNavigateTab('chatbot-sessions');
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-left text-xs transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                          >
                            <div>
                              <p className="font-medium">
                                Tin nhắn CSKH chờ hỗ trợ
                              </p>
                              <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                                Khách hàng đang chờ tư vấn viên phản hồi
                              </p>
                            </div>
                            <span
                              className={`adm-tabular shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                                pendingCskhCount > 0
                                  ? 'bg-rose-500/15 text-[#C81E1E]'
                                  : 'bg-emerald-500/15 text-[#15803D]'
                              }`}
                            >
                              {pendingCskhCount}
                            </span>
                          </button>

                          <button
                            type="button"
                            disabled={!canSeeInventory}
                            onClick={() => {
                              recordAdminNavigateIntent({
                                tab: 'inventory',
                                subTab: 'STOCK_LEVELS',
                                ...({ stockFilter: 'LOW_OUT' } as Partial<AdminNavigateIntentDetail>),
                              });
                              handleNavigateTab('inventory');
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-left text-xs transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                          >
                            <div>
                              <p className="font-medium">
                                SKU sắp hết / tồn kho thấp
                              </p>
                              <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                                Xem các SKU toàn hệ thống dưới ngưỡng an toàn
                              </p>
                            </div>
                            <span
                              className={`adm-tabular shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                                liveBadges.lowStockCount > 0
                                  ? 'bg-amber-500/15 text-[#B45309]'
                                  : 'bg-emerald-500/15 text-[#15803D]'
                              }`}
                            >
                              {liveBadges.lowStockCount}
                            </span>
                          </button>

                          <button
                            type="button"
                            disabled={!canSeeProcurement}
                            onClick={() => {
                              recordAdminNavigateIntent({
                                tab: 'procurement',
                                subTab: 'CREATE_PO',
                              });
                              handleNavigateTab('procurement');
                            }}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-left text-xs transition-colors hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                          >
                            <div>
                              <p className="font-medium">
                                Đơn thu mua B2B (PO / NHAP_AI)
                              </p>
                              <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                                Duyệt phát hành PO &amp; nghiệm thu GRN
                              </p>
                            </div>
                            <span
                              className={`adm-tabular shrink-0 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                                liveBadges.openPoCount > 0
                                  ? 'bg-amber-500/15 text-[#B45309]'
                                  : 'bg-emerald-500/15 text-[#15803D]'
                              }`}
                            >
                              {liveBadges.openPoCount}
                            </span>
                          </button>
                        </div>

                        <div className="flex items-center justify-between border-t border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-2.5 text-[10.5px] text-[var(--adm-text-muted)]">
                          <span>
                            Cụm dịch vụ: {servicesReadyDisplay}/
                            {servicesTotalDisplay} trực tuyến
                          </span>
                          {canSeeOps ? (
                            <button
                              type="button"
                              onClick={() => handleNavigateTab('system-health')}
                              className="font-medium text-[var(--adm-text)] hover:underline"
                            >
                              Mở Hạ tầng →
                            </button>
                          ) : null}
                        </div>
                      </div>
                    ) : null}
                  </div>

                  {/* Compact Account Pill + Sign Out */}
                  <div className="flex items-center gap-1.5 rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-1.5 py-1">
                    <span
                      title={`${session.user.email} (${roles.map(formatRoleLabelVi).join(', ')})`}
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md font-mono text-[10.5px] font-bold ${
                        isDark
                          ? 'bg-white text-[#111214]'
                          : 'bg-[#111214] text-white'
                      }`}
                    >
                      {getUserMonogram(session.user.email)}
                    </span>

                    <div className="hidden max-w-[140px] leading-tight lg:block">
                      <p
                        title={session.user.email}
                        className="truncate text-[10.5px] font-semibold"
                      >
                        {session.user.email.split('@')[0]}
                      </p>
                      <p
                        title={`${getRoleDescriptionVi(primaryRole)} (${primaryRole})`}
                        className="truncate text-[10px] font-medium text-[var(--adm-text-muted)]"
                      >
                        {formatRoleLabelVi(primaryRole)}
                      </p>
                    </div>

                    <button
                      type="button"
                      data-testid="open-my-account-modal-btn"
                      onClick={() => handleOpenMyAccount('profile')}
                      title="Quản lý thông tin cá nhân, đổi mật khẩu & mã khôi phục"
                      className="whitespace-nowrap rounded-md border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1 text-[10px] font-medium text-[var(--adm-text)] transition-colors hover:border-[var(--adm-text)]"
                    >
                      Tài khoản của tôi
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleLogout()}
                      className={`rounded-md border px-2 py-1 text-[10px] font-medium transition-colors ${
                        isDark
                          ? 'border-white/20 text-zinc-200 hover:bg-white hover:text-[#111111]'
                          : 'border-[#D4D4D0] bg-white text-[#111111] hover:bg-[#111111] hover:text-white'
                      }`}
                    >
                      Đăng xuất
                    </button>
                  </div>
                </div>
                {refreshing || bgSyncing ? (
                  <span
                    aria-hidden="true"
                    data-testid="admin-sync-sweep-bar"
                    className="telemetry-anim telemetry-sync-bar"
                  />
                ) : null}
              </header>

              {/* Main Content Canvas */}
              <main
                ref={mainScrollRef}
                className={
                  effectiveTab === 'chatbot-sessions'
                    ? 'relative adm-main-scroll flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overflow-x-hidden overscroll-contain px-3 py-2 sm:px-4 lg:overflow-hidden lg:px-5 lg:py-2.5'
                    : 'relative adm-main-scroll min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-5 sm:px-6 lg:px-7 lg:py-6'
                }
              >
                <div
                  key={effectiveTab}
                  className={
                    effectiveTab === 'chatbot-sessions'
                      ? 'telemetry-tab-enter mx-auto flex w-full max-w-[1600px] flex-col pb-2 lg:h-full lg:min-h-0 lg:flex-1 lg:pb-0'
                      : 'telemetry-tab-enter mx-auto max-w-[1440px] pb-16'
                  }
                >
                  {/* 1. Bàn Trực Hôm Nay */}
                  {effectiveTab === 'dashboard' ? (
                    <DashboardOverviewTab
                      roles={roles}
                      userEmail={session.user.email}
                      bffOnline={bffOnline}
                      liveOverview={liveOverview}
                      onNavigateTab={handleNavigateTab}
                      onOpenCopilot={canUseCopilot ? handleOpenCopilot : () => handleNavigateTab('orders')}
                      refreshNonce={refreshNonce}
                      syncTick={syncTick}
                      darkMode={isDark}
                      onLiveBadgesChange={handleLiveBadgesChange}
                      {...({ pendingCskhCount } as Record<string, unknown>)}
                    />
                  ) : null}

                  {/* Nhóm 3: Bán Hàng & Đơn Hàng (5 trang độc lập: Đơn Online, Vận đơn & COD, POS, Giữ đồ O2O, Đổi trả & Bảo hành) */}
                  {effectiveTab === 'orders' ||
                  effectiveTab === 'shipments-cod' ||
                  effectiveTab === 'pos-checkout' ||
                  effectiveTab === 'o2o-reservations' ||
                  effectiveTab === 'rma-warranty' ? (
                    <OrdersRmaTab
                      key={`${effectiveTab}-${refreshNonce}`}
                      roles={roles}
                      darkMode={isDark}
                      onRefreshOverview={handleTriggerRefreshOverview}
                      externalOrderFilter={pendingOrderRmaJump}
                      onConsumeExternalOrderFilter={
                        handleConsumeExternalOrderFilter
                      }
                      {...({
                        focusedPage:
                          effectiveTab === 'shipments-cod'
                            ? 'SHIPMENTS_COD'
                            : effectiveTab === 'pos-checkout'
                              ? 'POS_CHECKOUT'
                              : effectiveTab === 'o2o-reservations'
                                ? 'O2O_RESERVATIONS'
                                : effectiveTab === 'rma-warranty'
                                  ? 'RMA_WARRANTY'
                                  : 'ONLINE_ORDERS',
                      } as Record<string, unknown>)}
                    />
                  ) : null}

                  {/* Nhóm 4: Khách Hàng & CSKH (4 trang độc lập: Hộp thư CSKH, Hồ sơ Khách hàng VIP, Duyệt Đánh giá Sao, Câu hỏi & Dạy AI) */}
                  {effectiveTab === 'chatbot-sessions' && canSeeChatbot ? (
                    <ChatbotSessionsTab
                      key={`chatbot-sessions-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNavigateTab={handleNavigateTab}
                      onNavigateOrderRma={
                        canSeeOrders ? handleNavigateOrderRma : undefined
                      }
                      onPendingCountChange={setPendingCskhCount}
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {effectiveTab === 'customers' ||
                  effectiveTab === 'product-reviews' ? (
                    <CrmModerationTab
                      key={`${effectiveTab}-${refreshNonce}`}
                      roles={roles}
                      darkMode={isDark}
                      onRefreshOverview={handleTriggerRefreshOverview}
                      {...({
                        focusedPage:
                          effectiveTab === 'product-reviews'
                            ? 'REVIEWS'
                            : 'CUSTOMERS',
                      } as Record<string, unknown>)}
                    />
                  ) : null}

                  {effectiveTab === 'rag-kb' ? (
                    <RagKnowledgeBaseTab
                      key={`rag-kb-${refreshNonce}`}
                      roles={roles}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {/* Nhóm 5: Kho Hàng & Nhập Xưởng (5 trang độc lập: Tồn kho, Kiểm kệ & Thẻ kho, Điều chuyển, Nhập hàng, Danh bạ Xưởng) */}
                  {effectiveTab === 'inventory' ||
                  effectiveTab === 'stock-count-ledger' ? (
                    <InventoryLedgerTab
                      key={`${effectiveTab}-${refreshNonce}`}
                      roles={roles}
                      darkMode={isDark}
                      onRefreshOverview={handleTriggerRefreshOverview}
                      {...({
                        focusedPage:
                          effectiveTab === 'stock-count-ledger'
                            ? 'COUNT_AND_LEDGER'
                            : 'STOCK_LEVELS',
                      } as Record<string, unknown>)}
                    />
                  ) : null}

                  {effectiveTab === 'stock-transfers' ? (
                    <StockTransfersTab
                      key={`stock-transfers-${refreshNonce}`}
                      roles={roles}
                      darkMode={isDark}
                      onRefreshOverview={handleTriggerRefreshOverview}
                      onInTransitCountChange={handleInTransitCountChange}
                    />
                  ) : null}

                  {effectiveTab === 'procurement' ||
                  effectiveTab === 'suppliers-payables' ? (
                    <ProcurementTab
                      key={`${effectiveTab}-${refreshNonce}`}
                      roles={roles}
                      darkMode={isDark}
                      onRefreshOverview={handleTriggerRefreshOverview}
                      {...({
                        focusedPage:
                          effectiveTab === 'suppliers-payables'
                            ? 'SUPPLIERS_PAYABLES'
                            : 'INBOUND_ORDERS',
                      } as Record<string, unknown>)}
                    />
                  ) : null}

                  {/* Nhóm 6: Sản Phẩm & Trưng Bày (6 trang độc lập: Sản phẩm, Danh mục/Size, Banner Trang chủ, Phối đồ AI, Bài viết & SEO, Liên kết Đa kênh) */}
                  {effectiveTab === 'catalog' ||
                  effectiveTab === 'catalog-taxonomy' ||
                  effectiveTab === 'channel-listings' ? (
                    <CatalogMatrixTab
                      key={`${effectiveTab}-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      initialSubTab={
                        effectiveTab === 'catalog-taxonomy'
                          ? 'CATEGORIES'
                          : catalogInitialSubTab
                      }
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                      {...({
                        focusedPage:
                          effectiveTab === 'catalog-taxonomy'
                            ? 'TAXONOMY'
                            : effectiveTab === 'channel-listings'
                              ? 'CHANNEL_LISTINGS'
                              : 'PRODUCTS',
                      } as Record<string, unknown>)}
                    />
                  ) : null}

                  {effectiveTab === 'hero-stage' ? (
                    <HomepageCampaignTab
                      key={`hero-stage-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNavigateTab={handleNavigateTab}
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {effectiveTab === 'model-styling' ? (
                    <ModelStylingStudioTab
                      key={`model-styling-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {effectiveTab === 'editorial-seo' ? (
                    <EditorialCmsTab
                      key={`editorial-seo-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNavigateTab={handleNavigateTab}
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {/* Nhóm 7: Khuyến Mãi & Đối Tác KOL (3 trang độc lập: Flash Sale, Mã Giảm giá Voucher, Đối tác KOL) */}
                  {effectiveTab === 'campaigns-flash-sale' ? (
                    <CampaignsFlashSaleTab
                      key={`campaigns-flash-sale-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNavigateTab={handleNavigateTab}
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {effectiveTab === 'promotions' ? (
                    <PromotionsTab
                      key={`promotions-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {effectiveTab === 'affiliates' ? (
                    <AffiliateReferralTab
                      key={`affiliates-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {/* Nhóm 2: Doanh Thu & Thu Chi (5 trang độc lập: Doanh thu, Biểu đồ Nhập hàng, Báo cáo Thu Chi, Giao dịch & Hoàn tiền, Biên lai & Hóa đơn VAT) */}
                  {effectiveTab === 'analytics-bi' ? (
                    <AnalyticsBiTab
                      key={`analytics-bi-${refreshNonce}`}
                      roles={roles}
                      darkMode={isDark}
                      onOpenCopilotWithPrompt={
                        canUseCopilot
                          ? handleOpenCopilotWithPrompt
                          : undefined
                      }
                    />
                  ) : null}

                  {effectiveTab === 'inbound-analytics' ? (
                    <InboundAnalyticsTab
                      key={`inbound-analytics-${refreshNonce}`}
                      roles={roles}
                      darkMode={isDark}
                      onNavigateTab={(t) => handleNavigateTab(t)}
                    />
                  ) : null}

                  {effectiveTab === 'cashflow-ledger' ? (
                    <CashflowLedgerTab
                      key={`cashflow-ledger-${refreshNonce}`}
                      roles={roles}
                      darkMode={isDark}
                      onNavigateTab={(t) => handleNavigateTab(t)}
                    />
                  ) : null}

                  {effectiveTab === 'payments' ||
                  effectiveTab === 'einvoices' ? (
                    <PaymentLedgerTab
                      key={`${effectiveTab}-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNotify={emitPortalToast}
                      onRefreshOverview={handleTriggerRefreshOverview}
                      {...({
                        focusedPage:
                          effectiveTab === 'einvoices'
                            ? 'EINVOICES'
                            : 'TRANSACTIONS',
                      } as Record<string, unknown>)}
                    />
                  ) : null}

                  {/* Nhóm 8: Nhật Ký, Nhân Sự & Cài Đặt (4 trang độc lập: Nhật ký Hệ thống, Nhân sự & Phân quyền, Cài đặt Cửa hàng, Trạng thái Máy chủ) */}
                  {effectiveTab === 'audit-logs' ? (
                    <SystemAuditLogsTab
                      key={`audit-logs-${refreshNonce}`}
                      roles={roles}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                    />
                  ) : null}

                  {effectiveTab === 'staff-rbac' ? (
                    <IamAuditTab
                      key={`staff-rbac-${refreshNonce}`}
                      roles={roles}
                      mfaVerified={session.mfaVerified}
                      currentUserId={session.user.id}
                      darkMode={isDark}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {effectiveTab === 'agency-settings' ? (
                    <AgencySettingsHubTab
                      key={`agency-settings-${refreshNonce}`}
                      roles={roles}
                      session={session}
                      mfaVerified={session.mfaVerified}
                      darkMode={isDark}
                      onNavigateTab={handleNavigateTab}
                      onOpenMyAccount={handleOpenMyAccount}
                      onRefreshOverview={handleTriggerRefreshOverview}
                    />
                  ) : null}

                  {effectiveTab === 'system-health' ? (
                    <AiOpsHealthTab
                      key={`system-health-${refreshNonce}`}
                      roles={roles}
                      mfaVerified={session.mfaVerified}
                    />
                  ) : null}
                </div>
              </main>
            </div>

            {/* 2FA-Gated AI Assistant Slide-Over Drawer (Bottom-right floating TRYVIBE AI launcher pill auto-hidden across all 21 management pages so it never overlaps PaginationBar or table actions; openable via Sidebar footer & Topbar "Trợ lý AI") */}
            {isAllowed &&
            isTwoFactorSatisfied &&
            canUseCopilot &&
            (drawerOpen || copilotEverOpened) ? (
              <div className={!drawerOpen ? 'hidden' : undefined}>
                <McpCopilotDrawer
                  activeRole={primaryRole}
                  roles={roles}
                  twoFactorVerified={session.mfaVerified}
                  isOpen={drawerOpen}
                  onToggleOpen={handleToggleCopilot}
                  initialPrompt={pendingCopilotPrompt}
                  onConsumeInitialPrompt={handleConsumeInitialPrompt}
                  onPromotionApproved={() => handleTriggerRefreshOverview()}
                  onRefreshOverview={handleTriggerRefreshOverview}
                />
              </div>
            ) : null}

            {/* Cmd/Ctrl+K Quick Command Palette Modal */}
            {commandPaletteOpen ? (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="Tìm nhanh phân hệ quản trị"
                data-testid="admin-command-palette-modal"
                onClick={(e) => {
                  if (e.target === e.currentTarget) handleCloseCommandPalette();
                }}
                className="fixed inset-0 z-[1260] flex items-start justify-center bg-black/55 px-4 pt-[12vh] backdrop-blur-xs"
              >
                <div className="w-full max-w-xl overflow-hidden rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] shadow-2xl">
                  <div className="flex items-center gap-2.5 border-b border-[var(--adm-border)] px-4 py-3">
                    <SearchIcon
                      size={16}
                      className="shrink-0 text-[var(--adm-text-muted)]"
                    />
                    <input
                      ref={commandInputRef}
                      type="text"
                      data-testid="admin-command-palette-input"
                      value={commandQuery}
                      onChange={(e) => {
                        setCommandQuery(e.target.value);
                        setCommandActiveIdx(0);
                      }}
                      placeholder="Tìm trang quản trị theo tên hoặc mô tả nghiệp vụ..."
                      aria-label="Tìm phân hệ quản trị"
                      className="min-w-0 flex-1 bg-transparent text-sm text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleCloseCommandPalette}
                      aria-label="Đóng bảng tìm kiếm nhanh"
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--adm-border)] text-[var(--adm-text-muted)] transition-colors hover:bg-[var(--adm-surface-subtle)] hover:text-[var(--adm-text)]"
                    >
                      <CloseIcon size={14} />
                    </button>
                  </div>

                  <ul
                    role="listbox"
                    aria-label="Kết quả phân hệ quản trị"
                    className="adm-modal-scroll max-h-[52vh] space-y-1 overflow-y-auto p-2"
                  >
                    {filteredCommandTabs.length === 0 ? (
                      <li className="px-3 py-8 text-center text-xs text-[var(--adm-text-muted)]">
                        Không tìm thấy phân hệ phù hợp với &ldquo;{commandQuery}&rdquo;.
                      </li>
                    ) : (
                      filteredCommandTabs.map((item, idx) => {
                        const isSelected = idx === commandActiveIdx;
                        const isCurrent = item.key === effectiveTab;
                        return (
                          <li key={item.key} role="option" aria-selected={isSelected}>
                            <button
                              type="button"
                              data-testid={`command-palette-item-${item.key}`}
                              onMouseEnter={() => setCommandActiveIdx(idx)}
                              onClick={() => handleSelectCommandTab(item.key)}
                              className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                                isSelected
                                  ? isDark
                                    ? 'bg-white text-[#111111]'
                                    : 'bg-[#111111] text-white'
                                  : 'text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]'
                              }`}
                            >
                              <span className="flex min-w-0 items-center gap-2.5">
                                <AdminNavIcon
                                  tab={item.iconTab}
                                  size={16}
                                  className="shrink-0 opacity-85"
                                />
                                <span className="min-w-0">
                                  <span className="flex items-center gap-2">
                                    <span className="truncate text-xs font-semibold">
                                      {item.label}
                                    </span>
                                    {isCurrent ? (
                                      <span
                                        className={`shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-medium ${
                                          isSelected
                                            ? isDark
                                              ? 'bg-[#111111]/12 text-[#111111]'
                                              : 'bg-white/20 text-white'
                                            : 'bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]'
                                        }`}
                                      >
                                        Đang mở
                                      </span>
                                    ) : null}
                                  </span>
                                  <span
                                    className={`mt-0.5 block truncate text-[11px] ${
                                      isSelected
                                        ? 'opacity-75'
                                        : 'text-[var(--adm-text-muted)]'
                                    }`}
                                  >
                                    {item.subtitle}
                                  </span>
                                </span>
                              </span>
                              <span
                                className={`hidden shrink-0 text-[10.5px] font-medium sm:inline ${
                                  isSelected
                                    ? 'opacity-75'
                                    : 'text-[var(--adm-text-muted)]'
                                }`}
                              >
                                {item.shortLabel}
                              </span>
                            </button>
                          </li>
                        );
                      })
                    )}
                  </ul>

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-2 text-[10.5px] text-[var(--adm-text-muted)]">
                    <span>↑↓ di chuyển · Enter mở phân hệ · Esc đóng</span>
                    <span className="adm-tabular font-mono">
                      {filteredCommandTabs.length}/{allCommandTargets.length} phân hệ
                    </span>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Self-Service My Account & Forced Temporary Password Handover Modal */}
            <MyAccountSecurityModal
              open={myAccountOpen || mustForcePasswordChange}
              forcedMode={mustForcePasswordChange}
              initialTab={myAccountInitialTab}
              darkMode={isDark}
              session={session}
              onSessionUpdated={(nextSession) => setSession(nextSession)}
              onClose={() => setMyAccountOpen(false)}
              onLogout={() => void handleLogout()}
            />
          </div>
        )}
      </AdminRoleGuard>

      <PortalToastBanner />
    </div>
  );
}
