'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from 'react';
import {
  KolVideoPayoutStatus,
  KolVideoPlatform,
  type PublicKolPortalSnapshotDto,
} from '@atelier/contracts';
import {
  AlertTriangleIcon,
  CheckCircleIcon,
  MoonIcon,
  RefreshIcon,
  ShieldLockIcon,
  SunIcon,
} from '@/components/AdminIcons';
import { PaginationBar } from '@/components/PaginationBar';
import {
  KOL_KPI_SCOPE_LABEL_VI,
  KOL_VIDEO_PAYOUT_STATUS_LABEL_VI,
  KOL_VIDEO_PLATFORM_LABEL_VI,
  computeKpiContractProgress,
  extractHashtagsFromCaption,
  formatKolCommissionPct,
  validateOfficialHttpsVideoUrl,
} from '@/components/tabs/affiliates/kol-affiliate-helpers';
import { usePagination } from '@/hooks/usePagination';
import {
  asNullableStr,
  asRecord,
  formatDateTimeVi,
  formatVnd,
} from '@/lib/admin-format';

export interface PublicKolPortalViewProps {
  token: string;
}

type PortalLoadState = 'loading' | 'ready' | 'invalid_token' | 'network_error';

const TOKEN_FORMAT_RE = /^[a-f0-9]{32,128}$/i;

function unwrapPublicEnvelope(json: unknown): Record<string, unknown> | null {
  const root = asRecord(json);
  if (!root) return null;
  const inner = asRecord(root.data);
  return inner ?? root;
}

function extractPublicErrorMessage(json: unknown, fallback: string): string {
  const root = asRecord(json);
  const errObj = asRecord(root?.error);
  return (
    asNullableStr(errObj?.message) ||
    asNullableStr(root?.message) ||
    fallback
  );
}

function isSafeHttpsLink(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function PublicKolPortalView({ token }: PublicKolPortalViewProps) {
  const cleanToken = token.trim();
  const [darkMode, setDarkMode] = useState(false);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const html = document.documentElement;
    const body = document.body;
    html.classList.toggle('atelier-admin-dark', darkMode);
    body.classList.toggle('atelier-admin-dark', darkMode);
    const scheme = darkMode ? 'dark' : 'light';
    html.style.colorScheme = scheme;
    body.style.colorScheme = scheme;
    return () => {
      html.classList.remove('atelier-admin-dark');
      body.classList.remove('atelier-admin-dark');
      html.style.colorScheme = '';
      body.style.colorScheme = '';
    };
  }, [darkMode]);

  const [loadState, setLoadState] = useState<PortalLoadState>('loading');
  const [loadErrorMessage, setLoadErrorMessage] = useState('');
  const [snapshot, setSnapshot] = useState<PublicKolPortalSnapshotDto | null>(null);
  const [feedbackBanner, setFeedbackBanner] = useState<{
    kind: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  // Creator OAuth state
  const [oauthBusyPlatform, setOauthBusyPlatform] = useState<string | null>(null);

  // Video Submission Form state
  const [platform, setPlatform] = useState<KolVideoPlatform>(KolVideoPlatform.TIKTOK);
  const [videoUrl, setVideoUrl] = useState('');
  const [ruleId, setRuleId] = useState('');
  const [captionText, setCaptionText] = useState('');
  const [viewsInput, setViewsInput] = useState('');
  const [likesInput, setLikesInput] = useState('');
  const [commentsInput, setCommentsInput] = useState('');
  const [sharesInput, setSharesInput] = useState('');
  const [submittingVideo, setSubmittingVideo] = useState(false);
  const [copiedField, setCopiedField] = useState<'voucher' | 'link' | null>(null);

  const loadPortalSnapshot = useCallback(async () => {
    if (!TOKEN_FORMAT_RE.test(cleanToken)) {
      setLoadState('invalid_token');
      setLoadErrorMessage(
        'Liên kết Cổng đối tác KOL không hợp lệ, đã hết hạn hoặc đã được thu hồi. Vui lòng liên hệ đội ngũ Marketing TryVibe để nhận liên kết mới.',
      );
      return;
    }

    setLoadState('loading');
    setLoadErrorMessage('');

    try {
      const response = await fetch(
        `/api/v1/public/kol-portal/${encodeURIComponent(cleanToken)}`,
        {
          method: 'GET',
          cache: 'no-store',
          credentials: 'omit',
          headers: {
            Accept: 'application/json',
          },
        },
      );
      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        if ([400, 401, 403, 404, 410].includes(response.status)) {
          setLoadState('invalid_token');
          setLoadErrorMessage(
            extractPublicErrorMessage(
              json,
              'Liên kết Cổng đối tác KOL không hợp lệ, đã hết hạn hoặc đã được thu hồi.',
            ),
          );
          return;
        }
        setLoadState('network_error');
        setLoadErrorMessage(
          extractPublicErrorMessage(
            json,
            `Hệ thống đang bận tạm thời (mã ${response.status}). Vui lòng thử lại sau ít phút.`,
          ),
        );
        return;
      }

      const data = unwrapPublicEnvelope(json);
      if (!data || !asRecord(data.profile)) {
        setLoadState('invalid_token');
        setLoadErrorMessage(
          'Liên kết Cổng đối tác KOL không hợp lệ, đã hết hạn hoặc đã được thu hồi.',
        );
        return;
      }

      const typed = data as unknown as PublicKolPortalSnapshotDto;
      setSnapshot(typed);
      if (typed.activeViewRules?.[0] && !ruleId) {
        setRuleId(typed.activeViewRules[0].id);
      }
      setLoadState('ready');
    } catch {
      setLoadState('network_error');
      setLoadErrorMessage(
        'Không thể kết nối máy chủ đối soát TryVibe lúc này. Vui lòng kiểm tra kết nối mạng và thử lại.',
      );
    }
  }, [cleanToken, ruleId]);

  useEffect(() => {
    void loadPortalSnapshot();
  }, [loadPortalSnapshot]);

  // Listen for Creator OAuth popup completion postMessage
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const payload = asRecord(event.data);
      if (payload?.type !== 'TRYVIBE_KOL_CREATOR_OAUTH_RESULT') return;
      const ok = Boolean(payload.ok);
      const msg =
        asNullableStr(payload.messageVi) ||
        (ok
          ? 'Đã liên kết bảo mật tài khoản nhà sáng tạo thành công.'
          : 'Không thể hoàn tất xác thực OAuth nhà sáng tạo.');
      setFeedbackBanner({
        kind: ok ? 'success' : 'error',
        message: msg,
      });
      if (ok) {
        void loadPortalSnapshot();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [loadPortalSnapshot]);

  const kpiContracts = useMemo(
    () => snapshot?.kpiContracts ?? [],
    [snapshot?.kpiContracts],
  );
  const videoSubmissions = useMemo(
    () => snapshot?.videoSubmissions ?? [],
    [snapshot?.videoSubmissions],
  );
  const activeViewRules = useMemo(
    () => snapshot?.activeViewRules ?? [],
    [snapshot?.activeViewRules],
  );

  const contractsPag = usePagination(kpiContracts, {
    defaultPageSize: 10,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [cleanToken],
  });
  const videosPag = usePagination(videoSubmissions, {
    defaultPageSize: 10,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [cleanToken],
  });

  const selectedRule = useMemo(
    () =>
      activeViewRules.find((r) => r.id === ruleId) ??
      activeViewRules[0] ??
      null,
    [activeViewRules, ruleId],
  );

  const previewHashtags = useMemo(
    () => extractHashtagsFromCaption(captionText),
    [captionText],
  );

  const missingRequiredHashtags = useMemo(() => {
    if (!selectedRule) return [];
    const have = new Set(previewHashtags.map((h) => h.toLowerCase()));
    return (selectedRule.requiredHashtags ?? []).filter(
      (req) => !have.has(req.toLowerCase()),
    );
  }, [previewHashtags, selectedRule]);

  const connectedPlatforms = useMemo(() => {
    const map = new Map<string, string>();
    for (const conn of snapshot?.oauthConnections ?? []) {
      if (conn.status === 'CONNECTED') {
        map.set(
          conn.platform,
          conn.creatorHandle || conn.creatorDisplayName || 'Đã kết nối',
        );
      }
    }
    return map;
  }, [snapshot?.oauthConnections]);

  const handleStartCreatorOAuth = async (targetPlatform: KolVideoPlatform) => {
    setFeedbackBanner(null);
    setOauthBusyPlatform(targetPlatform);
    try {
      const portalOrigin =
        typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3001';
      const response = await fetch(
        `/api/v1/public/kol-portal/${encodeURIComponent(cleanToken)}/oauth/${encodeURIComponent(targetPlatform)}/start`,
        {
          method: 'POST',
          cache: 'no-store',
          credentials: 'omit',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ portalOrigin }),
        },
      );
      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setFeedbackBanner({
          kind: 'error',
          message: extractPublicErrorMessage(
            json,
            'Không thể khởi tạo kết nối tài khoản nhà sáng tạo lúc này.',
          ),
        });
        return;
      }

      const data = unwrapPublicEnvelope(json);
      const authorizeUrl = asNullableStr(data?.authorizeUrl);
      const messageVi =
        asNullableStr(data?.messageVi) ||
        'Đã kiểm tra cấu hình kết nối nhà sáng tạo.';

      if (authorizeUrl && authorizeUrl.startsWith('https://')) {
        const popup = window.open(
          authorizeUrl,
          'tryvibe_kol_creator_oauth',
          'width=620,height=720,noopener=no',
        );
        if (!popup) {
          setFeedbackBanner({
            kind: 'info',
            message:
              'Trình duyệt đang chặn cửa sổ bật lên. Vui lòng cho phép mở cửa sổ xác thực cho trang này rồi bấm lại.',
          });
        } else {
          setFeedbackBanner({
            kind: 'info',
            message: messageVi,
          });
        }
      } else {
        setFeedbackBanner({
          kind: 'info',
          message: messageVi,
        });
      }
    } catch {
      setFeedbackBanner({
        kind: 'error',
        message: 'Mất kết nối mạng khi khởi tạo liên kết OAuth nhà sáng tạo.',
      });
    } finally {
      setOauthBusyPlatform(null);
    }
  };

  const handleSubmitVideo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFeedbackBanner(null);
    const check = validateOfficialHttpsVideoUrl(videoUrl);
    if (!check.valid) {
      setFeedbackBanner({
        kind: 'error',
        message:
          check.errorVi ||
          'Vui lòng dán đúng đường dẫn HTTPS chính thức của video.',
      });
      return;
    }

    setSubmittingVideo(true);
    try {
      const payload: Record<string, unknown> = {
        platform: check.detectedPlatform || platform,
        videoUrl: check.normalizedUrl,
        ruleId: selectedRule?.id || null,
        captionText: captionText.trim(),
      };
      if (viewsInput.trim() !== '') {
        payload.viewsCount = Math.max(0, Math.round(Number(viewsInput || 0)));
      }
      if (likesInput.trim() !== '') {
        payload.likesCount = Math.max(0, Math.round(Number(likesInput || 0)));
      }
      if (commentsInput.trim() !== '') {
        payload.commentsCount = Math.max(0, Math.round(Number(commentsInput || 0)));
      }
      if (sharesInput.trim() !== '') {
        payload.sharesCount = Math.max(0, Math.round(Number(sharesInput || 0)));
      }

      const response = await fetch(
        `/api/v1/public/kol-portal/${encodeURIComponent(cleanToken)}/videos`,
        {
          method: 'POST',
          cache: 'no-store',
          credentials: 'omit',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(payload),
        },
      );
      const json: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        setFeedbackBanner({
          kind: 'error',
          message: extractPublicErrorMessage(
            json,
            'Không thể ghi nhận video quảng bá lúc này. Vui lòng kiểm tra lại đường dẫn.',
          ),
        });
        return;
      }

      setVideoUrl('');
      setCaptionText('');
      setViewsInput('');
      setLikesInput('');
      setCommentsInput('');
      setSharesInput('');
      await loadPortalSnapshot();
      setFeedbackBanner({
        kind: 'success',
        message:
          'Đã nộp video quảng bá và hoàn tất kiểm tra #hashtag tự động. Trạng thái đối soát thưởng được cập nhật tại bảng lịch sử bên dưới.',
      });
    } catch {
      setFeedbackBanner({
        kind: 'error',
        message: 'Lỗi kết nối mạng khi gửi video đối soát. Vui lòng thử lại.',
      });
    } finally {
      setSubmittingVideo(false);
    }
  };

  const handleCopyText = async (text: string, which: 'voucher' | 'link') => {
    await navigator.clipboard.writeText(text).catch(() => undefined);
    setCopiedField(which);
    setTimeout(() => setCopiedField(null), 2000);
  };

  const shellCls = darkMode
    ? 'atelier-admin-dark min-h-dvh bg-[#0C0D10] text-[#F4F4F5]'
    : 'min-h-dvh bg-[#F6F6F7] text-[#111111]';
  const cardCls = darkMode
    ? 'border-white/10 bg-[#17181C] text-[#F4F4F5]'
    : 'border-[#E5E5E3] bg-white text-[#111111]';
  const subCardCls = darkMode
    ? 'border-white/10 bg-[#202227] text-[#F4F4F5]'
    : 'border-[#E5E5E3] bg-[#F6F6F5] text-[#111111]';
  const mutedCls = darkMode ? 'text-[#A1A1AA]' : 'text-[#666660]';
  const inputCls = darkMode
    ? 'w-full rounded-xl border border-white/15 bg-[#0F1012] px-3.5 py-2.5 text-sm text-[#F4F4F5] placeholder:text-[#71717A] outline-none transition focus:border-white'
    : 'w-full rounded-xl border border-[#D4D4D0] bg-white px-3.5 py-2.5 text-sm text-[#111111] placeholder:text-[#8A8A84] outline-none transition focus:border-[#111111]';
  const primaryBtnCls = darkMode
    ? 'inline-flex items-center justify-center gap-2 rounded-xl bg-white px-4 py-2.5 text-sm font-semibold text-[#111111] transition hover:bg-[#E4E4E7] disabled:cursor-not-allowed disabled:opacity-50'
    : 'inline-flex items-center justify-center gap-2 rounded-xl bg-[#111111] px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-[#27272A] disabled:cursor-not-allowed disabled:opacity-50';
  const secondaryBtnCls = darkMode
    ? 'inline-flex items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-[#202227] px-3.5 py-2 text-xs font-semibold text-[#F4F4F5] transition hover:border-white/35 disabled:opacity-50'
    : 'inline-flex items-center justify-center gap-1.5 rounded-xl border border-[#D4D4D0] bg-white px-3.5 py-2 text-xs font-semibold text-[#111111] transition hover:border-[#111111] disabled:opacity-50';

  const renderVideoPayoutBadge = (
    status: KolVideoPayoutStatus,
    minPublicDays: number,
  ) => {
    if (status === KolVideoPayoutStatus.APPROVED_FOR_PAYOUT) {
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
          <CheckCircleIcon size={13} />
          Đủ điều kiện nhận thưởng
        </span>
      );
    }
    if (status === KolVideoPayoutStatus.SETTLED) {
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-blue-500/15 px-2.5 py-0.5 text-xs font-semibold text-blue-700 dark:text-blue-300">
          <CheckCircleIcon size={13} />
          Đã quyết toán
        </span>
      );
    }
    if (status === KolVideoPayoutStatus.ANOMALY_REVIEW) {
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
          Đang chờ shop kiểm duyệt
        </span>
      );
    }
    if (status === KolVideoPayoutStatus.REJECTED) {
      return (
        <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-rose-500/15 px-2.5 py-0.5 text-xs font-semibold text-rose-700 dark:text-rose-300">
          Chưa đạt điều kiện chiến dịch
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-amber-500/15 px-2.5 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-300">
        {minPublicDays > 0
          ? `Đang chờ đủ ${minPublicDays} ngày công khai`
          : KOL_VIDEO_PAYOUT_STATUS_LABEL_VI[status]}
      </span>
    );
  };

  return (
    <div data-testid="public-kol-portal" className={shellCls}>
      {/* Standalone Partner Top Strip (Zero internal Admin sidebar/topbar/links) */}
      <header
        className={`sticky top-0 z-20 border-b backdrop-blur-md ${
          darkMode
            ? 'border-white/10 bg-[#0C0D10]/92'
            : 'border-[#E5E5E3] bg-white/92'
        }`}
      >
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-xs font-bold tracking-wider ${
                darkMode
                  ? 'bg-white text-[#111111]'
                  : 'bg-[#111111] text-white'
              }`}
            >
              TV
            </div>
            <div className="min-w-0">
              <p className="truncate text-sm font-bold tracking-tight">
                TryVibe Fashion Store
              </p>
              <p className={`flex items-center gap-1 truncate text-xs ${mutedCls}`}>
                <ShieldLockIcon size={12} />
                <span>Cổng đối tác nhà sáng tạo KOL · Đối soát minh bạch</span>
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {loadState === 'ready' ? (
              <button
                type="button"
                onClick={() => void loadPortalSnapshot()}
                className={secondaryBtnCls}
                aria-label="Làm mới dữ liệu cổng đối tác KOL"
              >
                <RefreshIcon size={14} />
                <span className="hidden sm:inline">Làm mới</span>
              </button>
            ) : null}

            <button
              type="button"
              data-testid="kol-portal-theme-toggle"
              onClick={() => setDarkMode((prev) => !prev)}
              className={secondaryBtnCls}
              aria-label={
                darkMode
                  ? 'Chuyển sang giao diện Sáng'
                  : 'Chuyển sang giao diện Tối'
              }
            >
              {darkMode ? <SunIcon size={14} /> : <MoonIcon size={14} />}
              <span>{darkMode ? 'Sáng' : 'Tối'}</span>
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6 sm:px-6">
        {loadState === 'loading' ? (
          <section className={`rounded-2xl border p-8 text-center ${cardCls}`}>
            <p className="text-sm font-semibold">
              Đang tải bảng đối soát KPI sản lượng và thưởng lượt xem của bạn...
            </p>
          </section>
        ) : null}

        {loadState === 'invalid_token' || loadState === 'network_error' ? (
          <section
            role="alert"
            data-testid="kol-portal-invalid-card"
            className={`mx-auto max-w-xl rounded-2xl border p-6 ${cardCls}`}
          >
            <div className="flex items-start gap-3">
              <div className="rounded-xl bg-rose-500/15 p-2.5 text-rose-600 dark:text-rose-300">
                <AlertTriangleIcon size={20} />
              </div>
              <div className="space-y-2">
                <h1 className="text-base font-bold">
                  {loadState === 'invalid_token'
                    ? 'Liên kết Cổng đối tác KOL không hợp lệ hoặc đã được thu hồi'
                    : 'Tạm thời chưa thể tải dữ liệu Cổng đối tác KOL'}
                </h1>
                <p className={`text-sm leading-relaxed ${mutedCls}`}>
                  {loadErrorMessage}
                </p>
                <p className={`text-xs leading-relaxed ${mutedCls}`}>
                  Nếu bạn vừa được cấp liên kết mới, liên kết cũ đã tự động ngừng hiệu lực để bảo vệ quyền riêng tư doanh số của bạn. Vui lòng nhắn bộ phận Marketing TryVibe để nhận liên kết đang hoạt động.
                </p>
                {loadState === 'network_error' ? (
                  <button
                    type="button"
                    onClick={() => void loadPortalSnapshot()}
                    className={primaryBtnCls}
                  >
                    Thử kết nối lại
                  </button>
                ) : null}
              </div>
            </div>
          </section>
        ) : null}

        {loadState === 'ready' && snapshot ? (
          <>
            {feedbackBanner ? (
              <div
                role="status"
                data-testid="kol-portal-feedback-banner"
                className={`rounded-2xl border px-4 py-3 text-sm ${
                  feedbackBanner.kind === 'success'
                    ? 'border-emerald-500/45 bg-emerald-500/12 text-emerald-800 dark:text-emerald-200'
                    : feedbackBanner.kind === 'error'
                      ? 'border-rose-500/45 bg-rose-500/12 text-rose-800 dark:text-rose-200'
                      : 'border-amber-500/45 bg-amber-500/12 text-amber-900 dark:text-amber-200'
                }`}
              >
                {feedbackBanner.message}
              </div>
            ) : null}

            {/* 1. Tổng quan Đối tác KOL, Mã Voucher / Link giới thiệu & Tiến độ KPI Sản lượng */}
            <section className={`rounded-2xl border p-5 ${cardCls}`}>
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <span className="inline-block rounded-full border border-emerald-500/40 bg-emerald-500/12 px-3 py-0.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                    Đối tác chính thức · Mã {snapshot.profile.code}
                  </span>
                  <h1 className="mt-2 text-xl font-bold tracking-tight">
                    Xin chào, {snapshot.profile.displayName}
                  </h1>
                  <p className={`mt-0.5 text-xs ${mutedCls}`}>
                    {formatKolCommissionPct(snapshot.profile.commissionRateBps) ? (
                      <>
                        Tỷ lệ hoa hồng đơn hàng cơ sở:{' '}
                        <strong className="font-mono tabular-nums">
                          {formatKolCommissionPct(snapshot.profile.commissionRateBps)}
                        </strong>{' '}
                        ·{' '}
                      </>
                    ) : null}
                    Liên kết cổng có hiệu lực tới{' '}
                    <span className="font-mono tabular-nums">
                      {formatDateTimeVi(snapshot.tokenExpiresAt)}
                    </span>
                  </p>
                </div>

                {/* Assigned Voucher Code & Tracking Shortlink (1-click Copy) */}
                <div className="flex flex-wrap gap-2.5">
                  {snapshot.profile.linkedVoucherCode ? (
                    <div className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs ${subCardCls}`}>
                      <div>
                        <span className={`block text-[10px] ${mutedCls}`}>
                          Mã giảm giá riêng của bạn
                        </span>
                        <strong className="font-mono text-sm">
                          {snapshot.profile.linkedVoucherCode}
                        </strong>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopyText(
                            snapshot.profile.linkedVoucherCode!,
                            'voucher',
                          )
                        }
                        className={secondaryBtnCls}
                      >
                        {copiedField === 'voucher' ? 'Đã sao chép' : 'Sao chép mã'}
                      </button>
                    </div>
                  ) : null}

                  {snapshot.profile.trackingShortUrl ? (
                    <div className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-xs ${subCardCls}`}>
                      <div className="max-w-[230px]">
                        <span className={`block text-[10px] ${mutedCls}`}>
                          Đường dẫn giới thiệu gắn mã tự động
                        </span>
                        <code
                          title={snapshot.profile.trackingShortUrl}
                          className="block truncate font-mono text-xs"
                        >
                          {snapshot.profile.trackingShortUrl}
                        </code>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopyText(
                            snapshot.profile.trackingShortUrl!,
                            'link',
                          )
                        }
                        className={secondaryBtnCls}
                      >
                        {copiedField === 'link' ? 'Đã sao chép' : 'Sao chép link'}
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>

              {/* 4 KPI Summary Cards */}
              <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                  <p className={`text-xs ${mutedCls}`}>Sản lượng thực đạt</p>
                  <p className="mt-1 font-mono text-lg font-bold tabular-nums">
                    {Number(snapshot.summary?.qualifiedSoldUnits ?? 0).toLocaleString('vi-VN')} chiếc
                  </p>
                  <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                    Đã giao &amp; qua hạn đổi trả
                  </p>
                </div>

                <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                  <p className={`text-xs ${mutedCls}`}>
                    Đang chờ qua hạn đổi trả (14 ngày)
                  </p>
                  <p className="mt-1 font-mono text-lg font-bold text-amber-700 tabular-nums dark:text-amber-300">
                    {Number(snapshot.summary?.pendingEscrowUnits ?? 0).toLocaleString('vi-VN')} chiếc
                  </p>
                  <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                    Hoa hồng chờ mở: {formatVnd(snapshot.summary?.pendingCommissionVnd ?? 0)}
                  </p>
                </div>

                <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                  <p className={`text-xs ${mutedCls}`}>Thưởng KPI đã mở khóa</p>
                  <p className="mt-1 font-mono text-lg font-bold text-emerald-700 tabular-nums dark:text-emerald-300">
                    {formatVnd(snapshot.summary?.unlockedKpiBonusVnd ?? 0)}
                  </p>
                  <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                    Hoa hồng đơn đã duyệt: {formatVnd(snapshot.summary?.approvedCommissionVnd ?? 0)}
                  </p>
                </div>

                <div className={`rounded-2xl border p-3.5 ${subCardCls}`}>
                  <p className={`text-xs ${mutedCls}`}>
                    Thưởng lượt xem video đã duyệt
                  </p>
                  <p className="mt-1 font-mono text-lg font-bold text-emerald-700 tabular-nums dark:text-emerald-300">
                    {formatVnd(snapshot.summary?.approvedViewBonusVnd ?? 0)}
                  </p>
                  <p className={`mt-0.5 text-[11px] ${mutedCls}`}>
                    Tổng đã chi trả: {formatVnd(snapshot.summary?.paidTotalVnd ?? 0)}
                  </p>
                </div>
              </div>

              {/* KPI Contracts Progress Table */}
              <div className="mt-5 overflow-hidden rounded-2xl border border-[#E5E5E3] dark:border-white/10">
                <div className={`border-b border-[#E5E5E3] px-4 py-3 dark:border-white/10 ${subCardCls}`}>
                  <h2 className="text-sm font-bold">
                    Tiến độ Hợp đồng KPI Sản lượng ({kpiContracts.length})
                  </h2>
                </div>
                <div className="overflow-x-auto w-full">
                  <table className="w-full text-left text-xs">
                    <thead className={`border-b border-[#E5E5E3] text-[10.5px] uppercase tracking-wider dark:border-white/10 ${mutedCls}`}>
                      <tr>
                        <th className="px-4 py-2.5">Hợp đồng &amp; Phạm vi</th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right">
                          Sản lượng thực đạt / Mục tiêu
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right">
                          Đang chờ qua hạn đổi trả
                        </th>
                        <th className="whitespace-nowrap px-4 py-2.5 text-right">
                          Thưởng KPI đã mở khóa
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E5E3] dark:divide-white/10">
                      {kpiContracts.length === 0 ? (
                        <tr>
                          <td colSpan={4} className={`px-4 py-6 text-center text-xs ${mutedCls}`}>
                            Hiện chưa có hợp đồng KPI sản lượng riêng nào được gán cho tài khoản của bạn.
                          </td>
                        </tr>
                      ) : (
                        contractsPag.paginatedItems.map((c) => {
                          const prog = computeKpiContractProgress(c);
                          return (
                            <tr key={c.id}>
                              <td className="px-4 py-3">
                                <p className="max-w-[260px] truncate font-semibold" title={c.titleVi}>
                                  {c.titleVi}
                                </p>
                                <p className={`mt-0.5 max-w-[260px] truncate text-[11px] ${mutedCls}`}>
                                  {KOL_KPI_SCOPE_LABEL_VI[c.scopeType] ?? c.scopeType}
                                  {c.targetProductNames?.length
                                    ? ` · ${c.targetProductNames.join(', ')}`
                                    : ''}
                                </p>
                              </td>
                              <td className="whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                                <strong>
                                  {prog.qualifiedQty.toLocaleString('vi-VN')} /{' '}
                                  {prog.activeTargetQty.toLocaleString('vi-VN')} chiếc
                                </strong>
                                <span className={`ml-1.5 text-[10.5px] ${mutedCls}`}>
                                  ({prog.percent}%)
                                </span>
                              </td>
                              <td className="whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                                {c.pendingEscrowQty.toLocaleString('vi-VN')} chiếc ({c.returnEscrowDays} ngày)
                              </td>
                              <td className="whitespace-nowrap px-4 py-3 text-right font-mono font-bold text-emerald-700 tabular-nums dark:text-emerald-300">
                                {formatVnd(c.unlockedBonusVnd)}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
                {contractsPag.totalItems > 0 ? (
                  <PaginationBar
                    page={contractsPag.page}
                    pageSize={contractsPag.pageSize}
                    totalItems={contractsPag.totalItems}
                    onPageChange={contractsPag.setPage}
                    onPageSizeChange={contractsPag.setPageSize}
                    pageSizeOptions={contractsPag.pageSizeOptions}
                    itemLabel="hợp đồng KPI"
                    compact
                  />
                ) : null}
              </div>
            </section>

            {/* 2. Liên kết Kênh Creator Hợp Pháp (OAuth) */}
            <section className={`rounded-2xl border p-5 ${cardCls}`}>
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="max-w-2xl">
                  <h2 className="text-base font-bold">
                    Liên kết kênh nhà sáng tạo hợp pháp (OAuth chính thức)
                  </h2>
                  <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
                    Kết nối quyền đọc chỉ số video công khai qua cổng chính thức của nền tảng để tự động đồng bộ lượt xem, lượt thích và mô tả hashtag mà không bao giờ cần cung cấp mật khẩu tài khoản mạng xã hội của bạn.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    data-testid="kol-portal-oauth-tiktok-btn"
                    disabled={oauthBusyPlatform !== null}
                    onClick={() =>
                      void handleStartCreatorOAuth(KolVideoPlatform.TIKTOK)
                    }
                    className={secondaryBtnCls}
                  >
                    {oauthBusyPlatform === KolVideoPlatform.TIKTOK
                      ? 'Đang mở kết nối...'
                      : connectedPlatforms.has(KolVideoPlatform.TIKTOK)
                        ? `TikTok Display API (${connectedPlatforms.get(KolVideoPlatform.TIKTOK)})`
                        : 'Kết nối TikTok Display API'}
                  </button>

                  <button
                    type="button"
                    data-testid="kol-portal-oauth-reels-btn"
                    disabled={oauthBusyPlatform !== null}
                    onClick={() =>
                      void handleStartCreatorOAuth(KolVideoPlatform.FACEBOOK_REELS)
                    }
                    className={secondaryBtnCls}
                  >
                    {oauthBusyPlatform === KolVideoPlatform.FACEBOOK_REELS
                      ? 'Đang mở kết nối...'
                      : connectedPlatforms.has(KolVideoPlatform.FACEBOOK_REELS) ||
                          connectedPlatforms.has(KolVideoPlatform.INSTAGRAM_REELS)
                        ? 'Đã kết nối Facebook / Instagram Reels'
                        : 'Kết nối Facebook / Instagram Reels'}
                  </button>
                </div>
              </div>
            </section>

            {/* 3. Nộp Đường Dẫn Video Quảng Bá & Kiểm Tra #Hashtag Tự Động */}
            <section className={`rounded-2xl border p-5 ${cardCls}`}>
              <h2 className="text-base font-bold">
                Nộp đường dẫn video quảng bá &amp; Kiểm tra #Hashtag tự động
              </h2>

              {selectedRule ? (
                <div className={`mt-3 rounded-2xl border p-3.5 text-xs ${subCardCls}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold">
                      Quy tắc đang áp dụng: {selectedRule.titleVi}
                    </span>
                    <span className="whitespace-nowrap font-mono font-semibold tabular-nums">
                      Trần thưởng tối đa: {formatVnd(selectedRule.maxRewardCapPerVideoVnd)}/video
                    </span>
                  </div>
                  <p className={`mt-1 ${mutedCls}`}>
                    Hashtag bắt buộc:{' '}
                    <strong className="font-mono">
                      {(selectedRule.requiredHashtags ?? ['#tryvibe']).join(' ')}
                    </strong>{' '}
                    · Công khai tối thiểu{' '}
                    <strong className="tabular-nums">{selectedRule.minPublicDays} ngày</strong>
                  </p>
                  {(selectedRule.viewTiers ?? []).length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {selectedRule.viewTiers.map((tier, idx) => (
                        <span
                          key={idx}
                          className="whitespace-nowrap rounded-full border border-[#D4D4D0] px-2.5 py-0.5 font-mono text-[11px] tabular-nums dark:border-white/15"
                        >
                          Từ {tier.minViews.toLocaleString('vi-VN')} lượt xem →{' '}
                          {formatVnd(tier.rewardVnd)}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              <form onSubmit={handleSubmitVideo} className="mt-4 grid gap-3 sm:grid-cols-2">
                <label className="block text-xs">
                  <span className="mb-1 block font-semibold">Nền tảng đăng video *</span>
                  <select
                    data-testid="kol-portal-video-platform"
                    value={platform}
                    onChange={(e) => setPlatform(e.target.value as KolVideoPlatform)}
                    className={inputCls}
                  >
                    <option value={KolVideoPlatform.TIKTOK}>TikTok</option>
                    <option value={KolVideoPlatform.FACEBOOK_REELS}>Facebook Reels</option>
                    <option value={KolVideoPlatform.INSTAGRAM_REELS}>Instagram Reels</option>
                    <option value={KolVideoPlatform.YOUTUBE_SHORTS}>YouTube Shorts</option>
                  </select>
                </label>

                {activeViewRules.length > 1 ? (
                  <label className="block text-xs">
                    <span className="mb-1 block font-semibold">Chương trình thưởng lượt xem</span>
                    <select
                      value={ruleId}
                      onChange={(e) => setRuleId(e.target.value)}
                      className={inputCls}
                    >
                      {activeViewRules.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.titleVi}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : (
                  <div className="hidden sm:block" />
                )}

                <label className="block text-xs sm:col-span-2">
                  <span className="mb-1 block font-semibold">
                    Đường dẫn video công khai (bắt buộc https://) *
                  </span>
                  <input
                    type="url"
                    required
                    data-testid="kol-portal-video-url-input"
                    value={videoUrl}
                    onChange={(e) => setVideoUrl(e.target.value)}
                    placeholder="https://www.tiktok.com/@tai_khoan/video/..."
                    className={inputCls}
                  />
                </label>

                <label className="block text-xs sm:col-span-2">
                  <span className="mb-1 block font-semibold">
                    Nội dung mô tả video kèm #Hashtag thương hiệu *
                  </span>
                  <textarea
                    rows={2}
                    data-testid="kol-portal-video-caption-input"
                    value={captionText}
                    onChange={(e) => setCaptionText(e.target.value)}
                    placeholder="Dán nội dung mô tả bài đăng có chứa #tryvibe để kiểm tra trước khi gửi..."
                    className={inputCls}
                  />
                  {captionText.trim() ? (
                    <span
                      className={`mt-1 block text-[11px] ${
                        missingRequiredHashtags.length === 0
                          ? 'text-emerald-700 dark:text-emerald-300'
                          : 'text-amber-700 dark:text-amber-300'
                      }`}
                    >
                      {missingRequiredHashtags.length === 0
                        ? `Đã nhận diện đầy đủ hashtag hợp lệ: ${previewHashtags.join(' ') || '#tryvibe'}`
                        : `Còn thiếu hashtag bắt buộc: ${missingRequiredHashtags.join(' ')}`}
                    </span>
                  ) : null}
                </label>

                <div className="grid grid-cols-2 gap-2.5 sm:col-span-2 sm:grid-cols-4">
                  <label className="block text-xs">
                    <span className={`mb-1 block font-medium ${mutedCls}`}>
                      Lượt xem hiện tại (tùy chọn)
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={viewsInput}
                      onChange={(e) => setViewsInput(e.target.value)}
                      placeholder="0"
                      className={inputCls}
                    />
                  </label>
                  <label className="block text-xs">
                    <span className={`mb-1 block font-medium ${mutedCls}`}>
                      Lượt thích (tùy chọn)
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={likesInput}
                      onChange={(e) => setLikesInput(e.target.value)}
                      placeholder="0"
                      className={inputCls}
                    />
                  </label>
                  <label className="block text-xs">
                    <span className={`mb-1 block font-medium ${mutedCls}`}>
                      Bình luận (tùy chọn)
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={commentsInput}
                      onChange={(e) => setCommentsInput(e.target.value)}
                      placeholder="0"
                      className={inputCls}
                    />
                  </label>
                  <label className="block text-xs">
                    <span className={`mb-1 block font-medium ${mutedCls}`}>
                      Chia sẻ (tùy chọn)
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={sharesInput}
                      onChange={(e) => setSharesInput(e.target.value)}
                      placeholder="0"
                      className={inputCls}
                    />
                  </label>
                </div>

                <div className="sm:col-span-2">
                  <button
                    type="submit"
                    data-testid="kol-portal-submit-video-btn"
                    disabled={submittingVideo}
                    className={primaryBtnCls}
                  >
                    {submittingVideo
                      ? 'Đang kiểm tra #hashtag & gửi đối soát...'
                      : 'Nộp video & đối soát thưởng lượt xem'}
                  </button>
                </div>
              </form>

              {/* Paginated Submitted Videos History */}
              <div className="mt-6 overflow-hidden rounded-2xl border border-[#E5E5E3] dark:border-white/10">
                <div className={`border-b border-[#E5E5E3] px-4 py-3 dark:border-white/10 ${subCardCls}`}>
                  <h3 className="text-sm font-bold">
                    Lịch sử video đã nộp &amp; trạng thái thưởng ({videoSubmissions.length})
                  </h3>
                </div>
                <div className="overflow-x-auto w-full">
                  <table className="w-full text-left text-xs">
                    <thead className={`border-b border-[#E5E5E3] text-[10.5px] uppercase tracking-wider dark:border-white/10 ${mutedCls}`}>
                      <tr>
                        <th className="px-4 py-2.5">Nền tảng &amp; Đường dẫn</th>
                        <th className="px-3 py-2.5">Kiểm tra #Hashtag</th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right">
                          Lượt xem &amp; Ngày công khai
                        </th>
                        <th className="whitespace-nowrap px-3 py-2.5 text-right">
                          Mức thưởng tạm tính
                        </th>
                        <th className="whitespace-nowrap px-4 py-2.5 text-right">
                          Trạng thái đối soát
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E5E5E3] dark:divide-white/10">
                      {videoSubmissions.length === 0 ? (
                        <tr>
                          <td colSpan={5} className={`px-4 py-6 text-center text-xs ${mutedCls}`}>
                            Bạn chưa nộp video quảng bá nào qua cổng đối tác này.
                          </td>
                        </tr>
                      ) : (
                        videosPag.paginatedItems.map((v) => (
                          <tr key={v.id}>
                            <td className="px-4 py-3">
                              <span className="inline-block whitespace-nowrap rounded-full border border-[#D4D4D0] px-2 py-0.5 text-[10.5px] font-semibold dark:border-white/15">
                                {KOL_VIDEO_PLATFORM_LABEL_VI[v.platform] ?? v.platform}
                              </span>
                              {isSafeHttpsLink(v.videoUrl) ? (
                                <a
                                  href={v.videoUrl.trim()}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  title={v.videoUrl}
                                  className="mt-1 block max-w-[230px] truncate font-mono text-[11px] text-blue-600 underline dark:text-blue-300"
                                >
                                  {v.videoUrl}
                                </a>
                              ) : (
                                <span className={`mt-1 block max-w-[230px] truncate font-mono text-[11px] ${mutedCls}`}>
                                  {v.externalVideoId}
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-3">
                              <span
                                className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${
                                  v.hashtagMatched
                                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                    : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                                }`}
                              >
                                {v.hashtagMatched
                                  ? 'Đạt chuẩn #hashtag'
                                  : 'Thiếu #hashtag bắt buộc'}
                              </span>
                              <p
                                className={`mt-0.5 max-w-[180px] truncate font-mono text-[10.5px] ${mutedCls}`}
                                title={(v.detectedHashtags ?? []).join(' ')}
                              >
                                {(v.detectedHashtags ?? []).join(' ') || '—'}
                              </p>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 text-right font-mono tabular-nums">
                              <p className="font-semibold">
                                {v.viewsCount.toLocaleString('vi-VN')} lượt xem
                              </p>
                              <p className={`text-[10.5px] ${mutedCls}`}>
                                {v.publicDaysCount} ngày công khai
                              </p>
                            </td>
                            <td className="whitespace-nowrap px-3 py-3 text-right font-mono font-bold text-emerald-700 tabular-nums dark:text-emerald-300">
                              {formatVnd(v.cappedViewRewardVnd)}
                            </td>
                            <td className="whitespace-nowrap px-4 py-3 text-right">
                              {renderVideoPayoutBadge(
                                v.payoutStatus,
                                selectedRule?.minPublicDays ?? 7,
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                {videosPag.totalItems > 0 ? (
                  <PaginationBar
                    page={videosPag.page}
                    pageSize={videosPag.pageSize}
                    totalItems={videosPag.totalItems}
                    onPageChange={videosPag.setPage}
                    onPageSizeChange={videosPag.setPageSize}
                    pageSizeOptions={videosPag.pageSizeOptions}
                    itemLabel="video đã nộp"
                    compact
                  />
                ) : null}
              </div>
            </section>
          </>
        ) : null}
      </main>
    </div>
  );
}
