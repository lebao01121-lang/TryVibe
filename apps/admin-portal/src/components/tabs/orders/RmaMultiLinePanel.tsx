'use client';

import { useMemo, useState, type FormEvent } from 'react';
import {
  RmaExchangeMode,
  RmaStatus,
  RmaType,
  ShippingMethod,
  type RmaRequestDTO,
  type WarehouseDto,
} from '@atelier/contracts';
import { adminFetch } from '@/lib/api-client';
import { usePagination } from '@/hooks/usePagination';
import { PaginationBar } from '../../PaginationBar';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  RMA_REASON_LABELS,
  RMA_STATUS_STYLE,
  RMA_TYPE_LABELS,
  SHIPPING_METHOD_LABELS,
} from './order-utils';

export interface RmaMultiLinePanelProps {
  rmas: readonly RmaRequestDTO[];
  warehouses: readonly WarehouseDto[];
  onRefresh: () => Promise<void>;
  onJumpToOrderCode: (orderCode: string) => void;
}

export function RmaMultiLinePanel({
  rmas,
  warehouses,
  onRefresh,
  onJumpToOrderCode,
}: RmaMultiLinePanelProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | 'PENDING' | 'PROCESSING' | 'DONE' | 'REJECTED'
  >('ALL');
  const [detailRmaId, setDetailRmaId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Lightbox for evidence photos
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  // Reject RMA modal
  const [rejectingRma, setRejectingRma] = useState<RmaRequestDTO | null>(null);
  const [rejectRmaReason, setRejectRmaReason] = useState('');

  // 3-Criterion QC Modal with dynamic receiving warehouse selector
  const [qcRma, setQcRma] = useState<RmaRequestDTO | null>(null);
  const [tagsIntact, setTagsIntact] = useState(true);
  const [unwashed, setUnwashed] = useState(true);
  const [noStainsOrOdor, setNoStainsOrOdor] = useState(true);
  const [qcPassedOverride, setQcPassedOverride] = useState<boolean | null>(
    null,
  );
  const [qcWarehouseCode, setQcWarehouseCode] = useState('');
  const [inspectorNote, setInspectorNote] = useState('');

  // Replacement Order Modal
  const [replacingRma, setReplacingRma] = useState<RmaRequestDTO | null>(null);
  const [replaceWarehouseCode, setReplaceWarehouseCode] = useState('');
  const [replaceCarrier, setReplaceCarrier] = useState<ShippingMethod>(
    ShippingMethod.GHN,
  );
  const [replaceTargetSkuId, setReplaceTargetSkuId] = useState('');
  const [replaceNote, setReplaceNote] = useState('');

  const defaultWh = warehouses[0]?.code || 'CENTRAL_WH';

  const filteredRmas = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rmas.filter((rma) => {
      if (statusFilter === 'PENDING' && rma.status !== RmaStatus.RMA_REQUESTED) {
        return false;
      }
      if (
        statusFilter === 'PROCESSING' &&
        !(
          rma.status === RmaStatus.RMA_APPROVED ||
          rma.status === RmaStatus.EXCHANGE_RESERVED ||
          rma.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
          rma.status === RmaStatus.RETURN_IN_TRANSIT ||
          rma.status === RmaStatus.QC_INSPECTING ||
          rma.status === RmaStatus.REFUND_PROCESSING
        )
      ) {
        return false;
      }
      if (
        statusFilter === 'DONE' &&
        !(
          rma.status === RmaStatus.QC_PASSED ||
          rma.status === RmaStatus.EXCHANGE_SHIPPED ||
          rma.status === RmaStatus.RMA_COMPLETED
        )
      ) {
        return false;
      }
      if (
        statusFilter === 'REJECTED' &&
        !(
          rma.status === RmaStatus.RMA_REJECTED ||
          rma.status === RmaStatus.QC_FAILED
        )
      ) {
        return false;
      }
      if (q) {
        const hay = [
          rma.rmaCode,
          rma.orderCode ?? '',
          rma.replacementOrderCode ?? '',
          rma.customerNote ?? '',
          RMA_TYPE_LABELS[rma.type] ?? '',
          RMA_REASON_LABELS[rma.reasonCode] ?? '',
          ...(rma.items?.map((i) => `${i.productName ?? ''} ${i.skuCode ?? ''}`) ??
            []),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [rmas, search, statusFilter]);

  const rmasPag = usePagination(filteredRmas, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [search, statusFilter],
  });

  const detailRma = useMemo(
    () => (detailRmaId ? rmas.find((r) => r.id === detailRmaId) ?? null : null),
    [rmas, detailRmaId],
  );

  const handleApproveRma = async (rma: RmaRequestDTO) => {
    setBusyAction(`approve-${rma.id}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/rma/${encodeURIComponent(rma.id)}/approve`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok) {
      const msg = `Đã duyệt phiếu đổi trả ${rma.rmaCode} (${rma.exchangeMode === RmaExchangeMode.INSTANT_2WAY ? 'Đổi 2 chiều tức thì' : 'Kiểm tra tại kho'}).`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'DUYỆT ĐỔI TRẢ', message: msg });
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || `Không thể duyệt phiếu đổi trả ${rma.rmaCode}.`,
      });
    }
    setBusyAction(null);
  };

  const handleConfirmRejectRma = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!rejectingRma) return;
    if (rejectRmaReason.trim().length < 2) {
      setFeedback({
        kind: 'error',
        message: 'Vui lòng nhập lý do từ chối RMA để thông báo khách hàng.',
      });
      return;
    }

    setBusyAction(`reject-rma-${rejectingRma.id}`);
    setFeedback(null);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/rma/${encodeURIComponent(rejectingRma.id)}/reject`,
      {
        method: 'POST',
        body: JSON.stringify({ reason: rejectRmaReason.trim() }),
      },
    );

    if (res.ok) {
      const msg = `Đã từ chối phiếu đổi trả ${rejectingRma.rmaCode} và gửi thông báo lý do tới khách hàng.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'info', title: 'TỪ CHỐI ĐỔI TRẢ', message: msg });
      setRejectingRma(null);
      setRejectRmaReason('');
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể từ chối phiếu đổi trả ${rejectingRma.rmaCode}.`,
      });
    }
    setBusyAction(null);
  };

  const openQcDialog = (rma: RmaRequestDTO) => {
    setQcRma(rma);
    setTagsIntact(true);
    setUnwashed(true);
    setNoStainsOrOdor(true);
    setQcPassedOverride(null);
    setQcWarehouseCode(defaultWh);
    setInspectorNote('');
  };

  const computedQcPassed =
    qcPassedOverride !== null
      ? qcPassedOverride
      : tagsIntact && unwashed && noStainsOrOdor;

  const handleSubmitQc = async () => {
    if (!qcRma) return;
    setBusyAction(`qc-${qcRma.id}`);
    setFeedback(null);

    const selectedWh = warehouses.find((w) => w.code === qcWarehouseCode);
    const res = await adminFetch<unknown>(
      `/api/v1/admin/rma/${encodeURIComponent(qcRma.id)}/qc-complete`,
      {
        method: 'POST',
        body: JSON.stringify({
          tagsIntact,
          unwashed,
          noStainsOrOdor,
          passed: computedQcPassed,
          warehouseCode: qcWarehouseCode || undefined,
          warehouseId: selectedWh?.id,
          inspectorNote: inspectorNote.trim() || undefined,
        }),
      },
    );

    if (res.ok) {
      const msg = computedQcPassed
        ? `QC ĐẠT cho ${qcRma.rmaCode} tại kho ${qcWarehouseCode || defaultWh} — đã hoàn tồn kho / kích hoạt hoàn tiền hoặc chốt đơn đổi.`
        : `QC KHÔNG ĐẠT cho ${qcRma.rmaCode} — đã ghi nhận trạng thái QC_FAILED.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'KIỂM ĐỊNH QC', message: msg });
      setQcRma(null);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể hoàn tất kiểm định QC cho ${qcRma.rmaCode}.`,
      });
    }
    setBusyAction(null);
  };

  const openReplacementDialog = (rma: RmaRequestDTO) => {
    setReplacingRma(rma);
    setReplaceWarehouseCode(defaultWh);
    setReplaceCarrier(ShippingMethod.GHN);
    setReplaceTargetSkuId(rma.targetSkuId || '');
    setReplaceNote(`Đơn đổi thay thế cho phiếu ${rma.rmaCode}`);
  };

  const handleCreateReplacement = async (
    event: FormEvent<HTMLFormElement>,
  ) => {
    event.preventDefault();
    if (!replacingRma) return;

    setBusyAction(`replace-${replacingRma.id}`);
    setFeedback(null);

    const res = await adminFetch<{
      orderCode?: string;
      replacementOrderCode?: string;
    }>(
      `/api/v1/admin/rma/${encodeURIComponent(replacingRma.id)}/create-replacement-order`,
      {
        method: 'POST',
        body: JSON.stringify({
          targetSkuId: replaceTargetSkuId.trim() || undefined,
          warehouseCode: replaceWarehouseCode || undefined,
          carrier: replaceCarrier,
          note: replaceNote.trim() || undefined,
        }),
      },
    );

    if (res.ok) {
      const code =
        res.data?.orderCode || res.data?.replacementOrderCode || 'ORD-EX-...';
      const msg = `Đã khởi tạo đơn đổi thay thế ${code} liên kết với ${replacingRma.rmaCode}.`;
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'ĐƠN ĐỔI THAY THẾ',
        message: msg,
      });
      setReplacingRma(null);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          `Không thể tạo đơn đổi thay thế cho ${replacingRma.rmaCode}.`,
      });
    }
    setBusyAction(null);
  };

  return (
    <section
      data-testid="rma-multiline-panel"
      className="overflow-hidden rounded-3xl border border-[#B08A4A]/30 bg-white"
    >
      <div className="border-b border-[#B08A4A]/20 p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Đổi size · Đổi màu · Trả hàng hoàn tiền · Kiểm định hàng hoàn tại kho
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[#1C1410]">
              Yêu cầu Đổi / Trả hàng ({filteredRmas.length})
            </h3>
          </div>

          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm mã phiếu, mã đơn gốc, sản phẩm..."
            className="w-72 rounded-full border border-[#B08A4A]/40 bg-[#FBF7EF] px-4 py-1.5 text-xs text-[#1C1410] outline-none focus:border-[#1C1410]"
          />
        </div>

        <div className="mt-4 flex flex-wrap gap-1.5">
          {(
            [
              ['ALL', 'Tất cả'],
              ['PENDING', 'Chờ duyệt'],
              ['PROCESSING', 'Đang xử lý'],
              ['DONE', 'Hoàn tất'],
              ['REJECTED', 'Từ chối / Không đạt'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setStatusFilter(key)}
              className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                statusFilter === key
                  ? 'bg-[#1C1410] text-[#EBCF8F]'
                  : 'border border-[#B08A4A]/35 bg-[#FBF7EF] text-[#5C4B41] hover:border-[#1C1410]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {feedback ? (
          <div
            role="status"
            className={`mt-4 rounded-2xl border px-4 py-3 text-xs ${
              feedback.kind === 'success'
                ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
                : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
            }`}
          >
            {feedback.message}
          </div>
        ) : null}
      </div>

      {/* Top compact pagination summary */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#B08A4A]/15 bg-[#FBF7EF]/60 px-6 py-2 text-[11px] text-[#5C4B41]">
        <span className="tabular-nums">
          {filteredRmas.length === 0
            ? 'Không có yêu cầu đổi / trả hàng nào khớp bộ lọc'
            : `Hiển thị ${rmasPag.startIndex + 1}–${rmasPag.endIndex} / tổng ${rmasPag.totalItems} phiếu đổi trả · Bấm vào dòng để xem ảnh chứng cứ & chi tiết`}
        </span>
        {rmasPag.totalPages > 1 ? (
          <div className="flex items-center gap-1.5 tabular-nums">
            <button
              type="button"
              aria-label="Trang trước"
              disabled={rmasPag.page <= 1}
              onClick={() => rmasPag.setPage(rmasPag.page - 1)}
              className="rounded-full border border-[#B08A4A]/40 bg-white px-2.5 py-0.5 text-[11px] disabled:opacity-40"
            >
              ← Trước
            </button>
            <span className="font-mono font-semibold text-[#1C1410]">
              Trang {rmasPag.page}/{rmasPag.totalPages}
            </span>
            <button
              type="button"
              aria-label="Trang sau"
              disabled={rmasPag.page >= rmasPag.totalPages}
              onClick={() => rmasPag.setPage(rmasPag.page + 1)}
              className="rounded-full border border-[#B08A4A]/40 bg-white px-2.5 py-0.5 text-[11px] disabled:opacity-40"
            >
              Sau →
            </button>
          </div>
        ) : null}
      </div>

      {/* Compact Returns/Exchange Table */}
      <div className="w-full overflow-x-auto">
        <table className="w-full min-w-[900px] text-left text-xs">
          <thead className="border-b border-[#B08A4A]/20 bg-[#F4EBDA]/65 text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
            <tr>
              <th className="whitespace-nowrap px-5 py-3">Mã phiếu &amp; Đơn gốc</th>
              <th className="px-4 py-3">Nhu cầu &amp; Lý do</th>
              <th className="whitespace-nowrap px-4 py-3">Hình thức</th>
              <th className="whitespace-nowrap px-4 py-3 text-right">
                Hoàn tiền / Lệch giá
              </th>
              <th className="whitespace-nowrap px-4 py-3">Trạng thái</th>
              <th className="whitespace-nowrap px-5 py-3 text-right">Thao tác</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#B08A4A]/15">
            {filteredRmas.length === 0 ? (
              <tr>
                <td
                  colSpan={6}
                  className="px-6 py-10 text-center text-xs text-[#7A6A5B]"
                >
                  Chưa có yêu cầu đổi / trả hàng nào khớp bộ lọc.
                </td>
              </tr>
            ) : (
              rmasPag.paginatedItems.map((rma) => {
                const isInstant =
                  rma.exchangeMode === RmaExchangeMode.INSTANT_2WAY;
                const statusMeta = RMA_STATUS_STYLE[rma.status] ?? {
                  label: rma.status,
                  cls: 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#1C1410]',
                };
                const canApprove = rma.status === RmaStatus.RMA_REQUESTED;
                const canRunQc =
                  rma.status === RmaStatus.EXCHANGE_RESERVED ||
                  rma.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
                  rma.status === RmaStatus.RETURN_IN_TRANSIT ||
                  rma.status === RmaStatus.QC_INSPECTING ||
                  rma.status === RmaStatus.RMA_APPROVED;
                const isExchange =
                  rma.type === RmaType.SIZE_EXCHANGE ||
                  rma.type === RmaType.COLOR_EXCHANGE;
                const canCreateReplacement =
                  isExchange &&
                  !rma.replacementOrderId &&
                  !rma.replacementOrderCode &&
                  rma.status !== RmaStatus.RMA_REJECTED &&
                  rma.status !== RmaStatus.QC_FAILED;

                const photoCount = Array.from(
                  new Set([
                    ...(rma.evidencePhotoUrls ?? []),
                    ...(rma.items?.flatMap((it) => it.evidencePhotoUrls ?? []) ??
                      []),
                  ]),
                ).length;

                return (
                  <tr
                    key={rma.id}
                    onClick={() => setDetailRmaId(rma.id)}
                    className={`cursor-pointer transition-colors hover:bg-[#FBF7EF] ${
                      detailRmaId === rma.id ? 'bg-[#F4EBDA]/45' : ''
                    }`}
                  >
                    <td className="whitespace-nowrap px-5 py-3.5 align-top">
                      <p className="font-mono text-xs font-bold text-[#1C1410]">
                        {rma.rmaCode}
                      </p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10.5px]">
                        {rma.orderCode ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onJumpToOrderCode(rma.orderCode!);
                            }}
                            className="font-mono text-[#8A672C] underline hover:text-[#1C1410]"
                          >
                            Đơn: {rma.orderCode}
                          </button>
                        ) : null}
                        {rma.replacementOrderCode ? (
                          <button
                            type="button"
                            data-testid={`badge-replacement-order-${rma.id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onJumpToOrderCode(rma.replacementOrderCode!);
                            }}
                            className="rounded bg-[#EBF9F1] px-1.5 py-0 font-mono text-[10px] font-semibold text-[#1E4B32]"
                          >
                            → {rma.replacementOrderCode}
                          </button>
                        ) : null}
                      </div>
                    </td>

                    <td className="px-4 py-3.5 align-top">
                      <p className="font-medium text-[#1C1410]">
                        {RMA_TYPE_LABELS[rma.type]} ·{' '}
                        <span className="text-[#5C4B41]">
                          {RMA_REASON_LABELS[rma.reasonCode]}
                        </span>
                      </p>
                      <p className="mt-0.5 text-[11px] text-[#7A6A5B] tabular-nums">
                        SL: {rma.qty} món
                        {photoCount > 0 ? ` · ${photoCount} ảnh chứng cứ` : ''}
                      </p>
                    </td>

                    <td className="whitespace-nowrap px-4 py-3.5 align-top">
                      <span
                        className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10px] font-medium ${
                          isInstant
                            ? 'border-[#2E6B47]/40 bg-[#F2FBF6] text-[#1E4B32]'
                            : 'border-[#B08A4A]/40 bg-[#FFF8EB] text-[#8A5A12]'
                        }`}
                      >
                        {isInstant ? 'Đổi 2 chiều tức thì' : 'Kiểm tra tại kho'}
                      </span>
                    </td>

                    <td className="whitespace-nowrap px-4 py-3.5 text-right align-top font-mono tabular-nums">
                      {rma.refundAmountVnd != null ? (
                        <p className="font-semibold text-[#1C1410]">
                          {FORMAT_VND(rma.refundAmountVnd)}
                        </p>
                      ) : typeof rma.priceDifferenceVnd === 'number' &&
                        rma.priceDifferenceVnd !== 0 ? (
                        <p className="font-semibold text-[#8A672C]">
                          {FORMAT_VND(rma.priceDifferenceVnd)}
                        </p>
                      ) : (
                        <span className="text-[#7A6A5B]">Đổi ngang giá</span>
                      )}
                    </td>

                    <td className="whitespace-nowrap px-4 py-3.5 align-top">
                      <span
                        className={`inline-flex rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium ${statusMeta.cls}`}
                      >
                        {statusMeta.label}
                      </span>
                    </td>

                    <td
                      className="whitespace-nowrap px-5 py-3.5 text-right align-top"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <div className="inline-flex shrink-0 items-center justify-end gap-1.5">
                        {canApprove ? (
                          <button
                            type="button"
                            disabled={busyAction === `approve-${rma.id}`}
                            onClick={() => void handleApproveRma(rma)}
                            className="whitespace-nowrap rounded-full bg-[#1C1410] px-3 py-1 text-[10.5px] font-semibold text-[#EBCF8F] disabled:opacity-50"
                          >
                            {busyAction === `approve-${rma.id}`
                              ? '...'
                              : 'Duyệt'}
                          </button>
                        ) : canRunQc ? (
                          <button
                            type="button"
                            onClick={() => openQcDialog(rma)}
                            className="whitespace-nowrap rounded-full border border-[#8A672C] bg-[#F4EBDA] px-3 py-1 text-[10.5px] font-semibold text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                          >
                            Kiểm định
                          </button>
                        ) : canCreateReplacement ? (
                          <button
                            type="button"
                            data-testid={`btn-create-replacement-${rma.id}`}
                            onClick={() => openReplacementDialog(rma)}
                            className="whitespace-nowrap rounded-full bg-[#1E4B32] px-3 py-1 text-[10.5px] font-semibold text-white"
                          >
                            + Tạo đơn đổi
                          </button>
                        ) : null}

                        <button
                          type="button"
                          onClick={() => setDetailRmaId(rma.id)}
                          className="whitespace-nowrap rounded-full border border-[#B08A4A]/45 bg-[#FBF7EF] px-3 py-1 text-[10.5px] font-medium text-[#1C1410] hover:border-[#1C1410]"
                        >
                          Chi tiết
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <PaginationBar
        page={rmasPag.page}
        pageSize={rmasPag.pageSize}
        totalItems={rmasPag.totalItems}
        onPageChange={rmasPag.setPage}
        onPageSizeChange={rmasPag.setPageSize}
        pageSizeOptions={rmasPag.pageSizeOptions}
        itemLabel="phiếu đổi trả"
      />

      {/* SLIDE-OVER RETURN / EXCHANGE DETAIL DRAWER */}
      {detailRma ? (() => {
        const isInstant =
          detailRma.exchangeMode === RmaExchangeMode.INSTANT_2WAY;
        const statusMeta = RMA_STATUS_STYLE[detailRma.status] ?? {
          label: detailRma.status,
          cls: 'border-[#B08A4A]/35 bg-[#FBF7EF] text-[#1C1410]',
        };
        const canApprove = detailRma.status === RmaStatus.RMA_REQUESTED;
        const canReject =
          detailRma.status === RmaStatus.RMA_REQUESTED ||
          detailRma.status === RmaStatus.RMA_APPROVED ||
          detailRma.status === RmaStatus.EXCHANGE_RESERVED ||
          detailRma.status === RmaStatus.QC_INSPECTING;
        const canRunQc =
          detailRma.status === RmaStatus.EXCHANGE_RESERVED ||
          detailRma.status === RmaStatus.INSTANT_2WAY_DISPATCHED ||
          detailRma.status === RmaStatus.RETURN_IN_TRANSIT ||
          detailRma.status === RmaStatus.QC_INSPECTING ||
          detailRma.status === RmaStatus.RMA_APPROVED;
        const isExchange =
          detailRma.type === RmaType.SIZE_EXCHANGE ||
          detailRma.type === RmaType.COLOR_EXCHANGE;
        const canCreateReplacement =
          isExchange &&
          !detailRma.replacementOrderId &&
          !detailRma.replacementOrderCode &&
          detailRma.status !== RmaStatus.RMA_REJECTED &&
          detailRma.status !== RmaStatus.QC_FAILED;
        const allPhotos = Array.from(
          new Set([
            ...(detailRma.evidencePhotoUrls ?? []),
            ...(detailRma.items?.flatMap((it) => it.evidencePhotoUrls ?? []) ??
              []),
          ]),
        );

        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Chi tiết phiếu đổi trả ${detailRma.rmaCode}`}
            className="fixed inset-0 z-50 flex justify-end bg-[#1C1410]/60 backdrop-blur-xs"
            onClick={(e) => {
              if (e.target === e.currentTarget) setDetailRmaId(null);
            }}
          >
            <div className="flex h-full w-full max-w-xl flex-col bg-[#FFFDF9] text-[#1C1410] shadow-2xl">
              <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/25 bg-[#FBF7EF] px-6 py-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="font-mono text-lg font-bold">
                      {detailRma.rmaCode}
                    </h4>
                    <span
                      className={`rounded-full border px-2.5 py-0.5 text-[10.5px] font-medium ${statusMeta.cls}`}
                    >
                      {statusMeta.label}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-[#7A6A5B]">
                    {RMA_TYPE_LABELS[detailRma.type]} · Lý do:{' '}
                    <strong>{RMA_REASON_LABELS[detailRma.reasonCode]}</strong> ·{' '}
                    {isInstant ? 'Đổi 2 chiều tức thì' : 'Kiểm tra tại kho'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setDetailRmaId(null)}
                  className="rounded-full border border-[#B08A4A]/40 bg-white px-3 py-1 text-xs"
                >
                  Đóng ✕
                </button>
              </div>

              <div className="flex-1 space-y-4 overflow-y-auto p-6 text-xs">
                <div className="flex flex-wrap gap-2">
                  {detailRma.orderCode ? (
                    <button
                      type="button"
                      onClick={() => {
                        setDetailRmaId(null);
                        onJumpToOrderCode(detailRma.orderCode!);
                      }}
                      className="rounded-full border border-[#B08A4A]/40 bg-[#FBF7EF] px-3 py-1 font-mono text-[11px] text-[#8A672C] hover:border-[#1C1410]"
                    >
                      Xem đơn gốc: {detailRma.orderCode} →
                    </button>
                  ) : null}
                  {detailRma.replacementOrderCode ? (
                    <button
                      type="button"
                      onClick={() => {
                        setDetailRmaId(null);
                        onJumpToOrderCode(detailRma.replacementOrderCode!);
                      }}
                      className="rounded-full border border-[#2E6B47]/45 bg-[#EBF9F1] px-3 py-1 font-mono text-[11px] font-semibold text-[#1E4B32]"
                    >
                      Xem đơn đổi mới: {detailRma.replacementOrderCode} →
                    </button>
                  ) : null}
                </div>

                {/* Amounts summary */}
                <div className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/70 p-4">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                    Thông tin đổi / trả
                  </p>
                  <dl className="mt-2 grid gap-2 sm:grid-cols-2">
                    <div>
                      <dt className="text-[#7A6A5B]">Số lượng</dt>
                      <dd className="font-semibold">{detailRma.qty} sản phẩm</dd>
                    </div>
                    <div>
                      <dt className="text-[#7A6A5B]">Hoàn dự kiến / Lệch giá</dt>
                      <dd className="font-mono font-semibold tabular-nums">
                        {detailRma.refundAmountVnd != null
                          ? FORMAT_VND(detailRma.refundAmountVnd)
                          : typeof detailRma.priceDifferenceVnd === 'number' &&
                              detailRma.priceDifferenceVnd !== 0
                            ? FORMAT_VND(detailRma.priceDifferenceVnd)
                            : 'Đổi ngang giá (0₫)'}
                      </dd>
                    </div>
                  </dl>
                </div>

                {/* Multi-line items */}
                {detailRma.items && detailRma.items.length > 0 ? (
                  <div className="rounded-2xl border border-[#B08A4A]/25 bg-white p-4">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                      Sản phẩm yêu cầu đổi / trả ({detailRma.items.length})
                    </p>
                    <div className="mt-2.5 space-y-2">
                      {detailRma.items.map((item) => (
                        <div
                          key={item.id}
                          className="rounded-xl border border-[#B08A4A]/20 bg-[#FBF7EF]/50 px-3 py-2 text-[11px]"
                        >
                          <span className="font-semibold text-[#1C1410]">
                            {item.productName ||
                              item.skuCode ||
                              item.skuId.slice(0, 14)}
                          </span>{' '}
                          × <strong>{item.qty}</strong>
                          {item.reason ? ` (${item.reason})` : ''}
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}

                {/* Evidence photos */}
                {allPhotos.length > 0 ? (
                  <div className="rounded-2xl border border-[#B08A4A]/25 bg-white p-4">
                    <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8A672C]">
                      Ảnh chứng cứ khách gửi ({allPhotos.length}) — bấm để phóng to
                    </p>
                    <div className="mt-2.5 flex flex-wrap gap-2">
                      {allPhotos.map((url, idx) => (
                        <button
                          key={`${detailRma.id}-photo-${idx}`}
                          type="button"
                          onClick={() => setLightboxUrl(url)}
                          className="group h-20 w-20 overflow-hidden rounded-xl border border-[#B08A4A]/40 bg-white"
                        >
                          <img
                            src={url}
                            alt={`Ảnh chứng cứ ${detailRma.rmaCode} #${idx + 1}`}
                            className="h-full w-full object-cover transition-transform group-hover:scale-105"
                          />
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}

                {detailRma.customerNote ? (
                  <div className="rounded-2xl border border-[#B08A4A]/25 bg-white p-3.5 text-xs text-[#5C4B41]">
                    <strong>Ghi chú của khách:</strong> &ldquo;
                    {detailRma.customerNote}&rdquo;
                  </div>
                ) : null}

                {detailRma.rejectionReason ? (
                  <div className="rounded-2xl border border-[#8B2E2E]/35 bg-[#FFF5F4] p-3.5 text-xs text-[#8B2E2E]">
                    <strong>Lý do từ chối đã gửi khách:</strong> &ldquo;
                    {detailRma.rejectionReason}&rdquo;
                  </div>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[#B08A4A]/25 bg-[#FBF7EF] px-6 py-4">
                {canReject ? (
                  <button
                    type="button"
                    data-testid={`btn-reject-rma-${detailRma.id}`}
                    onClick={() => {
                      setRejectingRma(detailRma);
                      setRejectRmaReason('');
                    }}
                    className="rounded-full border border-[#8B2E2E]/45 bg-white px-4 py-1.5 text-[11px] font-semibold text-[#8B2E2E] hover:bg-[#8B2E2E] hover:text-white"
                  >
                    Từ chối đổi trả
                  </button>
                ) : null}
                {canApprove ? (
                  <button
                    type="button"
                    disabled={busyAction === `approve-${detailRma.id}`}
                    onClick={() => void handleApproveRma(detailRma)}
                    className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[11px] font-semibold text-[#EBCF8F] disabled:opacity-50"
                  >
                    {busyAction === `approve-${detailRma.id}`
                      ? 'Đang duyệt...'
                      : 'Duyệt đổi trả'}
                  </button>
                ) : null}
                {canCreateReplacement ? (
                  <button
                    type="button"
                    data-testid={`btn-create-replacement-${detailRma.id}`}
                    onClick={() => openReplacementDialog(detailRma)}
                    className="rounded-full bg-[#1E4B32] px-4 py-1.5 text-[11px] font-semibold text-white hover:opacity-90"
                  >
                    + Tạo đơn đổi mới
                  </button>
                ) : null}
                {canRunQc ? (
                  <button
                    type="button"
                    onClick={() => openQcDialog(detailRma)}
                    className="rounded-full border border-[#8A672C] bg-[#F4EBDA] px-4 py-1.5 text-[11px] font-semibold text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
                  >
                    Kiểm định hàng hoàn (3 tiêu chí)
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        );
      })() : null}

      {/* LIGHTBOX FOR EVIDENCE PHOTOS */}
      {lightboxUrl ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Xem ảnh chứng cứ RMA"
          onClick={() => setLightboxUrl(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/85 p-6 backdrop-blur-sm"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[90vh] max-w-3xl overflow-hidden rounded-3xl border border-[#B08A4A]/50 bg-white p-3 shadow-2xl"
          >
            <img
              src={lightboxUrl}
              alt="Ảnh chứng cứ RMA phóng lớn"
              className="max-h-[80vh] w-auto rounded-2xl object-contain"
            />
            <div className="mt-2 flex justify-end">
              <button
                type="button"
                onClick={() => setLightboxUrl(null)}
                className="rounded-full bg-[#1C1410] px-4 py-1.5 text-xs text-[#EBCF8F]"
              >
                Đóng ảnh
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* MODAL: TẠO ĐƠN ĐỔI THAY THẾ (ORD-EX) */}
      {replacingRma ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Tạo đơn đổi thay thế ORD-EX"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleCreateReplacement}
            className="w-full max-w-md rounded-3xl border border-[#2E6B47]/40 bg-[#FBF7EF] p-6 shadow-2xl text-xs"
          >
            <p className="ledger-eyebrow text-[#1E4B32]">
              Create Linked Replacement Order · {replacingRma.rmaCode}
            </p>
            <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Tạo Đơn Đổi Thay Thế (ORD-EX)
            </h3>
            <p className="mt-1 text-[#5C4B41]">
              Hệ thống sẽ giữ tồn SKU đổi mới, tạo đơn liên kết{' '}
              <code>parent_order_id</code> và gắn <code>replacementOrderId</code>{' '}
              lên phiếu RMA.
            </p>

            <div className="mt-4 space-y-3">
              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                  Kho xuất hàng đổi
                </span>
                <select
                  value={replaceWarehouseCode}
                  onChange={(e) => setReplaceWarehouseCode(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono text-xs"
                >
                  {warehouses.map((wh) => (
                    <option key={wh.code} value={wh.code}>
                      {wh.code} · {wh.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                  Hãng vận chuyển
                </span>
                <select
                  value={replaceCarrier}
                  onChange={(e) =>
                    setReplaceCarrier(e.target.value as ShippingMethod)
                  }
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
                >
                  {Object.values(ShippingMethod).map((sm) => (
                    <option key={sm} value={sm}>
                      {SHIPPING_METHOD_LABELS[sm]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                  SKU mục tiêu (targetSkuId — giữ nguyên từ RMA nếu có)
                </span>
                <input
                  type="text"
                  value={replaceTargetSkuId}
                  onChange={(e) => setReplaceTargetSkuId(e.target.value)}
                  placeholder="UUID SKU đổi size/màu"
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono text-xs"
                />
              </label>

              <label className="block">
                <span className="uppercase tracking-[0.12em] text-[#8A672C]">
                  Ghi chú điều phối
                </span>
                <input
                  type="text"
                  value={replaceNote}
                  onChange={(e) => setReplaceNote(e.target.value)}
                  className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 text-xs"
                />
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setReplacingRma(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-[#5C4B41]"
              >
                Hủy
              </button>
              <button
                type="submit"
                disabled={busyAction === `replace-${replacingRma.id}`}
                className="rounded-full bg-[#1E4B32] px-5 py-2 font-medium uppercase tracking-[0.14em] text-white disabled:opacity-50"
              >
                {busyAction === `replace-${replacingRma.id}`
                  ? 'Đang tạo đơn...'
                  : 'Tạo đơn ORD-EX'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: Từ chối RMA */}
      {rejectingRma ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Từ chối yêu cầu RMA"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
        >
          <form
            onSubmit={handleConfirmRejectRma}
            className="w-full max-w-md rounded-3xl border border-[#8B2E2E]/40 bg-[#FBF7EF] p-6 shadow-2xl"
          >
            <p className="ledger-eyebrow text-[#8B2E2E]">
              Reject RMA · {rejectingRma.rmaCode}
            </p>
            <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
              Từ chối yêu cầu Đổi / Trả hàng
            </h3>
            <label className="mt-4 block text-xs">
              <span className="uppercase tracking-[0.14em] text-[#8A672C]">
                Lý do từ chối gửi khách hàng (Bắt buộc)
              </span>
              <textarea
                rows={3}
                required
                minLength={2}
                value={rejectRmaReason}
                onChange={(e) => setRejectRmaReason(e.target.value)}
                placeholder="VD: Sản phẩm vượt quá thời hạn đổi size 14 ngày hoặc đã tháo tem niêm phong..."
                className="mt-1 w-full rounded-2xl border border-[#B08A4A]/35 bg-white p-3 text-xs"
              />
            </label>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRejectingRma(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs text-[#5C4B41]"
              >
                Đóng
              </button>
              <button
                type="submit"
                disabled={busyAction === `reject-rma-${rejectingRma.id}`}
                className="rounded-full bg-[#8B2E2E] px-5 py-2 text-xs font-medium uppercase tracking-[0.14em] text-white disabled:opacity-50"
              >
                {busyAction === `reject-rma-${rejectingRma.id}`
                  ? 'Đang xử lý...'
                  : 'Xác nhận từ chối RMA'}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {/* MODAL: 3-Criterion QC Checklist WITH DYNAMIC RECEIVING WAREHOUSE */}
      {qcRma ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Biểu mẫu Kiểm định QC 3 Tiêu chí"
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1410]/75 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-lg rounded-3xl border border-[#B08A4A]/40 bg-[#FBF7EF] p-6 shadow-2xl">
            <div className="flex items-start justify-between gap-3 border-b border-[#B08A4A]/20 pb-4">
              <div>
                <p className="ledger-eyebrow text-[#8A672C]">
                  QC Inspection · {qcRma.rmaCode}
                </p>
                <h3 className="font-editorial mt-1 text-3xl text-[#1C1410]">
                  Bảng kiểm QC 3 tiêu chí &amp; Kho nhập hoàn
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setQcRma(null)}
                className="rounded-full border border-[#B08A4A]/40 px-3 py-1 text-xs text-[#5C4B41]"
              >
                Đóng
              </button>
            </div>

            <div className="mt-5 space-y-3 text-xs">
              <label className="block">
                <span className="text-[11px] uppercase tracking-[0.14em] text-[#8A672C]">
                  Kho tiếp nhận hàng hoàn (Động từ danh sách kho) *
                </span>
                <select
                  value={qcWarehouseCode}
                  onChange={(e) => setQcWarehouseCode(e.target.value)}
                  data-testid="rma-qc-warehouse-select"
                  className="mt-1 w-full rounded-2xl border border-[#B08A4A]/35 bg-white px-3.5 py-2.5 font-mono text-xs"
                >
                  {warehouses.map((wh) => (
                    <option key={wh.code} value={wh.code}>
                      {wh.code} · {wh.name} ({wh.city})
                    </option>
                  ))}
                </select>
              </label>

              <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-[#B08A4A]/25 bg-white p-3">
                <input
                  type="checkbox"
                  checked={tagsIntact}
                  onChange={(e) => {
                    setTagsIntact(e.target.checked);
                    setQcPassedOverride(null);
                  }}
                  className="h-4 w-4 accent-[#1C1410]"
                />
                <span>
                  <strong className="text-[#1C1410]">
                    1. Còn nguyên tem mác / seal xưởng
                  </strong>{' '}
                  (<code>tagsIntact</code>)
                </span>
              </label>

              <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-[#B08A4A]/25 bg-white p-3">
                <input
                  type="checkbox"
                  checked={unwashed}
                  onChange={(e) => {
                    setUnwashed(e.target.checked);
                    setQcPassedOverride(null);
                  }}
                  className="h-4 w-4 accent-[#1C1410]"
                />
                <span>
                  <strong className="text-[#1C1410]">
                    2. Chưa giặt / chưa chỉnh sửa phom
                  </strong>{' '}
                  (<code>unwashed</code>)
                </span>
              </label>

              <label className="flex cursor-pointer items-center gap-3 rounded-2xl border border-[#B08A4A]/25 bg-white p-3">
                <input
                  type="checkbox"
                  checked={noStainsOrOdor}
                  onChange={(e) => {
                    setNoStainsOrOdor(e.target.checked);
                    setQcPassedOverride(null);
                  }}
                  className="h-4 w-4 accent-[#1C1410]"
                />
                <span>
                  <strong className="text-[#1C1410]">
                    3. Không vết bẩn / không mùi lạ
                  </strong>{' '}
                  (<code>noStainsOrOdor</code>)
                </span>
              </label>

              <div className="flex items-center justify-between rounded-2xl border border-[#B08A4A]/30 bg-[#F4EBDA]/65 px-4 py-3">
                <span className="font-medium text-[#1C1410]">
                  Kết luận kiểm định QC:
                </span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setQcPassedOverride(true)}
                    className={`rounded-full px-3.5 py-1 font-medium ${
                      computedQcPassed
                        ? 'bg-[#1E4B32] text-white'
                        : 'border border-[#2E6B47]/35 bg-white text-[#1E4B32]'
                    }`}
                  >
                    ĐẠT (QC_PASSED)
                  </button>
                  <button
                    type="button"
                    onClick={() => setQcPassedOverride(false)}
                    className={`rounded-full px-3.5 py-1 font-medium ${
                      !computedQcPassed
                        ? 'bg-[#8B2E2E] text-white'
                        : 'border border-[#8B2E2E]/35 bg-white text-[#8B2E2E]'
                    }`}
                  >
                    KHÔNG ĐẠT (QC_FAILED)
                  </button>
                </div>
              </div>

              <label className="block">
                <span className="text-[11px] uppercase tracking-[0.14em] text-[#8A672C]">
                  Ghi chú kiểm định viên
                </span>
                <textarea
                  rows={2}
                  value={inspectorNote}
                  onChange={(e) => setInspectorNote(e.target.value)}
                  placeholder="Ghi nhận tình trạng sợi vải, tem mác hoặc lỗi sản xuất..."
                  className="mt-1 w-full rounded-2xl border border-[#B08A4A]/35 bg-white p-3 text-xs"
                />
              </label>
            </div>

            <div className="mt-5 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setQcRma(null)}
                className="rounded-full border border-[#B08A4A]/40 px-4 py-2 text-xs text-[#5C4B41]"
              >
                Hủy
              </button>
              <button
                type="button"
                disabled={busyAction === `qc-${qcRma.id}`}
                onClick={() => void handleSubmitQc()}
                className="rounded-full bg-[#1C1410] px-6 py-2 text-xs font-medium uppercase tracking-[0.16em] text-[#EBCF8F] disabled:opacity-50"
              >
                {busyAction === `qc-${qcRma.id}`
                  ? 'Đang xử lý...'
                  : 'Xác nhận hoàn tất QC'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}
