'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type {
  IssueKolPortalTokenResponseDto,
  KolAffiliateDto,
  KolPortalTokenSummaryDto,
} from '@atelier/contracts';
import { AdminModalShell } from '@/components/AdminModalShell';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { formatDateTimeVi } from '@/lib/admin-format';
import { adminFetch, extractList } from '@/lib/api-client';
import type { AffiliateReferralNotifyPayload } from '../AffiliateReferralTab';

export interface KolPortalTokenDrawerProps {
  affiliate: KolAffiliateDto | null;
  darkMode: boolean;
  canManage: boolean;
  onClose: () => void;
  onNotify: (payload: AffiliateReferralNotifyPayload) => void;
}

export function KolPortalTokenDrawer({
  affiliate,
  darkMode,
  canManage,
  onClose,
  onNotify,
}: KolPortalTokenDrawerProps) {
  const [tokens, setTokens] = useState<KolPortalTokenSummaryDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [labelVi, setLabelVi] = useState('');
  const [expiresInDays, setExpiresInDays] = useState('30');
  const [issuedLink, setIssuedLink] = useState<{
    url: string;
    expiresAt: string;
  } | null>(null);

  const loadTokens = useCallback(async (affId: string) => {
    setLoading(true);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/kols/${encodeURIComponent(affId)}/portal-tokens`,
    );
    if (res.ok) {
      setTokens(
        extractList<KolPortalTokenSummaryDto>(res.data, ['items', 'tokens', 'list']),
      );
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!affiliate) {
      setIssuedLink(null);
      setTokens([]);
      return;
    }
    setIssuedLink(null);
    setLabelVi(`Cổng đối tác ${affiliate.displayName}`);
    setExpiresInDays('30');
    void loadTokens(affiliate.id);
  }, [affiliate, loadTokens]);

  const tokensPag = usePagination(tokens, {
    defaultPageSize: 5,
    pageSizeOptions: [5, 10, 20, 50],
    resetDeps: [affiliate?.id],
  });

  const handleIssueToken = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!affiliate || !canManage) return;
    setIssuing(true);
    const days = Math.min(365, Math.max(1, Math.round(Number(expiresInDays || 30))));
    const res = await adminFetch<IssueKolPortalTokenResponseDto>(
      `/api/v1/admin/kols/${encodeURIComponent(affiliate.id)}/portal-tokens`,
      {
        method: 'POST',
        body: JSON.stringify({
          labelVi: labelVi.trim() || `Cổng đối tác ${affiliate.displayName}`,
          expiresInDays: days,
        }),
      },
    );
    setIssuing(false);

    if (res.ok && res.data) {
      const origin =
        typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3001';
      const fullUrl =
        res.data.portalUrl ||
        `${origin}/kol-portal/${encodeURIComponent(res.data.rawToken)}`;
      setIssuedLink({
        url: fullUrl,
        expiresAt: res.data.expiresAt,
      });
      onNotify({
        kind: 'success',
        title: 'ĐÃ CẤP LIÊN KẾT CỔNG ĐỐI TÁC KOL',
        message: `Liên kết riêng cho ${affiliate.displayName} đã sẵn sàng sao chép. Liên kết cũ (nếu có) đã tự động thu hồi.`,
      });
      await loadTokens(affiliate.id);
    } else {
      onNotify({
        kind: 'error',
        title: 'CẤP LIÊN KẾT THẤT BẠI',
        message: res.error?.message || 'Không thể khởi tạo liên kết Cổng đối tác KOL.',
      });
    }
  };

  const handleRevokeToken = async (tokenId: string) => {
    if (!affiliate || !canManage) return;
    setRevokingId(tokenId);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/kols/${encodeURIComponent(affiliate.id)}/portal-tokens/${encodeURIComponent(tokenId)}`,
      { method: 'DELETE' },
    );
    setRevokingId(null);
    if (res.ok) {
      setIssuedLink(null);
      onNotify({
        kind: 'info',
        title: 'ĐÃ THU HỒI LIÊN KẾT CỔNG KOL',
        message: 'Liên kết đã bị vô hiệu hóa ngay lập tức.',
      });
      await loadTokens(affiliate.id);
    } else {
      onNotify({
        kind: 'error',
        title: 'THU HỒI THẤT BẠI',
        message: res.error?.message || 'Không thể thu hồi liên kết Cổng KOL.',
      });
    }
  };

  const inputCls =
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const subCardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';

  return (
    <AdminModalShell
      open={Boolean(affiliate)}
      darkMode={darkMode}
      layout="drawer"
      maxWidthClassName="max-w-xl"
      eyebrow=""
      ariaLabel="Cấp và quản lý liên kết Cổng đối tác KOL"
      title={
        affiliate
          ? `Cấp liên kết Cổng đối tác KOL · ${affiliate.displayName} (${affiliate.code})`
          : 'Cấp liên kết Cổng đối tác KOL'
      }
      headerExtra={
        <p className={`mt-0.5 text-xs ${mutedCls}`}>
          Đối tác mở trực tiếp đường dẫn này để tự theo dõi tiến độ KPI sản lượng, nộp video quảng bá và nhận đối soát minh bạch mà không cần tài khoản quản trị.
        </p>
      }
      onClose={onClose}
      onSubmit={canManage ? handleIssueToken : undefined}
      submitLabel="Cấp liên kết bảo mật mới"
      submittingLabel="Đang khởi tạo..."
      submitting={issuing}
      cancelLabel="Đóng"
    >
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block text-xs sm:col-span-2">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Nhãn ghi nhớ liên kết
            </span>
            <input
              type="text"
              data-testid="kol-portal-token-label-input"
              value={labelVi}
              onChange={(e) => setLabelVi(e.target.value)}
              placeholder="VD: Cổng nộp video chiến dịch Thu Đông"
              className={`w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
            />
          </label>
          <label className="block text-xs">
            <span className={`mb-1 block font-semibold ${mutedCls}`}>
              Hiệu lực (ngày)
            </span>
            <input
              type="number"
              min={1}
              max={365}
              data-testid="kol-portal-token-days-input"
              value={expiresInDays}
              onChange={(e) => setExpiresInDays(e.target.value)}
              className={`w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
            />
          </label>
        </div>

        {issuedLink ? (
          <div
            data-testid="kol-portal-issued-url-box"
            className="rounded-2xl border border-emerald-500/45 bg-emerald-500/10 p-3.5 text-xs"
          >
            <p className="font-semibold text-emerald-700 dark:text-emerald-300">
              Liên kết một lần hiển thị (chỉ hiện ngay lúc cấp — hệ thống chỉ lưu mã băm bảo mật):
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code
                data-testid="kol-portal-issued-url-text"
                title={issuedLink.url}
                className="min-w-0 flex-1 truncate rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-[11px]"
              >
                {issuedLink.url}
              </code>
              <button
                type="button"
                data-testid="kol-portal-copy-url-btn"
                onClick={async () => {
                  await navigator.clipboard.writeText(issuedLink.url).catch(() => undefined);
                  onNotify({
                    kind: 'success',
                    title: 'ĐÃ SAO CHÉP LIÊN KẾT CỔNG KOL',
                    message: issuedLink.url,
                  });
                }}
                className="shrink-0 whitespace-nowrap rounded-xl bg-[var(--adm-text)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-surface)]"
              >
                Sao chép liên kết
              </button>
            </div>
            <p className={`mt-1.5 text-[11px] tabular-nums ${mutedCls}`}>
              Hết hạn lúc: {formatDateTimeVi(issuedLink.expiresAt)}
            </p>
          </div>
        ) : null}

        <div className={`overflow-hidden rounded-2xl border ${subCardCls}`}>
          <div className="border-b border-[var(--adm-border)] px-3.5 py-2.5">
            <h4 className="text-xs font-semibold">
              Lịch sử liên kết Cổng KOL đã cấp ({tokens.length})
            </h4>
          </div>
          <div className="overflow-x-auto w-full">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[var(--adm-border)] text-[10px] uppercase tracking-wider text-[var(--adm-text-muted)]">
                <tr>
                  <th className="px-3.5 py-2.5">Nhãn &amp; Mã nhận diện</th>
                  <th className="whitespace-nowrap px-3 py-2.5">Hạn dùng</th>
                  <th className="whitespace-nowrap px-3 py-2.5">Trạng thái</th>
                  <th className="whitespace-nowrap px-3.5 py-2.5 text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--adm-border)]">
                {tokens.length === 0 ? (
                  <tr>
                    <td colSpan={4} className={`px-4 py-6 text-center text-xs ${mutedCls}`}>
                      {loading
                        ? 'Đang tải danh sách liên kết...'
                        : 'Chưa cấp liên kết Cổng đối tác nào cho KOL này.'}
                    </td>
                  </tr>
                ) : (
                  tokensPag.paginatedItems.map((tk) => {
                    const isRevoked = Boolean(tk.revokedAt);
                    const isExpired =
                      !isRevoked && new Date(tk.expiresAt).getTime() <= Date.now();
                    const isActive = !isRevoked && !isExpired;
                    return (
                      <tr key={tk.id}>
                        <td className="px-3.5 py-2.5">
                          <p
                            className="max-w-[180px] truncate font-semibold"
                            title={tk.labelVi || 'Liên kết cổng KOL'}
                          >
                            {tk.labelVi || 'Liên kết cổng KOL'}
                          </p>
                          <p className={`font-mono text-[10.5px] ${mutedCls}`}>
                            Mã đầu: {tk.tokenPrefix}...
                          </p>
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] tabular-nums">
                          {formatDateTimeVi(tk.expiresAt)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5">
                          <span
                            className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
                              isActive
                                ? 'border-emerald-500/40 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                : 'border-rose-500/35 bg-rose-500/12 text-rose-700 dark:text-rose-300'
                            }`}
                          >
                            {isRevoked
                              ? 'Đã thu hồi'
                              : isExpired
                                ? 'Đã hết hạn'
                                : 'Đang hoạt động'}
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-3.5 py-2.5 text-right">
                          {isActive && canManage ? (
                            <button
                              type="button"
                              disabled={revokingId === tk.id}
                              onClick={() => void handleRevokeToken(tk.id)}
                              className="whitespace-nowrap rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[10.5px] font-semibold text-rose-700 disabled:opacity-50 dark:text-rose-300"
                            >
                              {revokingId === tk.id ? 'Đang thu hồi...' : 'Thu hồi'}
                            </button>
                          ) : (
                            <span className={`text-[10.5px] ${mutedCls}`}>—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {tokensPag.totalItems > 0 ? (
            <PaginationBar
              page={tokensPag.page}
              pageSize={tokensPag.pageSize}
              totalItems={tokensPag.totalItems}
              onPageChange={tokensPag.setPage}
              onPageSizeChange={tokensPag.setPageSize}
              pageSizeOptions={tokensPag.pageSizeOptions}
              itemLabel="liên kết cổng"
              compact
            />
          ) : null}
        </div>
      </div>
    </AdminModalShell>
  );
}
