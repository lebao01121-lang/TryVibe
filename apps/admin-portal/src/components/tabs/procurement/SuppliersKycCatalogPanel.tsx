'use client';

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  SupplierKycStatus,
  SupplierPaymentTermCode,
  SupplierSlaTier,
  SupplierStatus,
  SupplierTaxType,
  type StockLevelAdminDto,
  type SupplierKycProfileDTO,
  type SupplierSkuCatalogItemDTO,
  type SupplierSlaSnapshotDTO,
} from '@atelier/contracts';
import { adminFetch, extractList } from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  KYC_STATUS_STYLE,
  SLA_TIER_STYLE,
  SUPPLIER_TAX_TYPE_BADGES,
  VN_VIETQR_BANKS,
  formatDateTime,
  type ExtendedSupplier,
} from './procurement-utils';

export interface SuppliersKycCatalogPanelProps {
  suppliers: readonly ExtendedSupplier[];
  uniqueSkus: readonly StockLevelAdminDto[];
  showCostData: boolean;
  onRefresh: () => Promise<void>;
}

export function SuppliersKycCatalogPanel({
  suppliers,
  uniqueSkus,
  showCostData,
  onRefresh,
}: SuppliersKycCatalogPanelProps) {
  const [selectedSupplierId, setSelectedSupplierId] = useState(
    suppliers[0]?.id ?? '',
  );
  const [profile, setProfile] = useState<SupplierKycProfileDTO | null>(null);
  const [catalog, setCatalog] = useState<SupplierSkuCatalogItemDTO[]>([]);
  const [sla, setSla] = useState<SupplierSlaSnapshotDTO | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Create new supplier form
  const [showNewSupplier, setShowNewSupplier] = useState(false);
  const [newCode, setNewCode] = useState('');
  const [newName, setNewName] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newLeadDays, setNewLeadDays] = useState(7);

  // KYC & Bank edit fields
  const [supplierTaxType, setSupplierTaxType] = useState<SupplierTaxType>(
    SupplierTaxType.HOUSEHOLD_WORKSHOP,
  );
  const [zaloPhone, setZaloPhone] = useState('');
  const [bankBin, setBankBin] = useState('970436');
  const [legalName, setLegalName] = useState('');
  const [taxCode, setTaxCode] = useState('');
  const [kycStatus, setKycStatus] = useState<SupplierKycStatus>(
    SupplierKycStatus.VERIFIED,
  );
  const [bankName, setBankName] = useState('');
  const [bankBranch, setBankBranch] = useState('');
  const [bankAccountNo, setBankAccountNo] = useState('');
  const [bankAccountHolder, setBankAccountHolder] = useState('');
  const [contractNo, setContractNo] = useState('');
  const [paymentTermCode, setPaymentTermCode] =
    useState<SupplierPaymentTermCode>(SupplierPaymentTermCode.NET_30);
  const [otifTargetPct, setOtifTargetPct] = useState(95);

  // MOQ & Price Tier upsert form
  const [catSkuId, setCatSkuId] = useState('');
  const [catSupplierSkuCode, setCatSupplierSkuCode] = useState('');
  const [catMoq, setCatMoq] = useState(20);
  const [catBaseCost, setCatBaseCost] = useState(580_000);
  const [catLeadDays, setCatLeadDays] = useState(7);
  const [catTier1Min, setCatTier1Min] = useState(50);
  const [catTier1Cost, setCatTier1Cost] = useState(540_000);
  const [catTier2Min, setCatTier2Min] = useState(100);
  const [catTier2Cost, setCatTier2Cost] = useState(500_000);

  useEffect(() => {
    if (!selectedSupplierId && suppliers.length > 0) {
      setSelectedSupplierId(suppliers[0]!.id);
    }
  }, [suppliers, selectedSupplierId]);

  useEffect(() => {
    if (!catSkuId && uniqueSkus.length > 0) {
      setCatSkuId(uniqueSkus[0]!.skuId);
    }
  }, [uniqueSkus, catSkuId]);

  const loadSupplierDetail = useCallback(async (supId: string) => {
    if (!supId) return;
    setLoadingDetail(true);
    setFeedback(null);
    const [profRes, catRes, slaRes] = await Promise.all([
      adminFetch<SupplierKycProfileDTO>(
        `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supId)}/profile`,
      ),
      adminFetch<unknown>(
        `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supId)}/catalog`,
      ),
      adminFetch<SupplierSlaSnapshotDTO>(
        `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supId)}/sla-scorecard`,
      ),
    ]);

    if (profRes.ok && profRes.data) {
      const p = profRes.data;
      setProfile(p);
      setSupplierTaxType(p.supplierTaxType || SupplierTaxType.HOUSEHOLD_WORKSHOP);
      setZaloPhone(p.zaloPhone || p.contactPhone || '');
      setBankBin(p.bankBin || '970436');
      setLegalName(p.legalName || p.supplierName || '');
      setTaxCode(p.taxCode || '');
      setKycStatus(p.kycStatus || SupplierKycStatus.PENDING);
      setBankName(p.bankName || '');
      setBankBranch(p.bankBranch || '');
      setBankAccountNo(p.bankAccountNo || '');
      setBankAccountHolder(p.bankAccountHolder || '');
      setContractNo(p.contractNo || '');
      setPaymentTermCode(p.paymentTermCode || SupplierPaymentTermCode.NET_30);
      setOtifTargetPct(p.otifTargetPct ?? 95);
    } else {
      setProfile(null);
    }

    if (catRes.ok) {
      setCatalog(
        extractList<SupplierSkuCatalogItemDTO>(catRes.data, [
          'items',
          'catalog',
          'list',
        ]),
      );
    } else {
      setCatalog([]);
    }

    if (slaRes.ok && slaRes.data) {
      setSla(slaRes.data);
    } else {
      setSla(null);
    }
    setLoadingDetail(false);
  }, []);

  useEffect(() => {
    if (selectedSupplierId) {
      void loadSupplierDetail(selectedSupplierId);
    }
  }, [selectedSupplierId, loadSupplierDetail]);

  const handleCreateSupplier = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusyKey('create-supplier');
    setFeedback(null);
    const res = await adminFetch<ExtendedSupplier>(
      '/api/v1/admin/procurement/suppliers',
      {
        method: 'POST',
        body: JSON.stringify({
          code: newCode.trim().toUpperCase(),
          name: newName.trim(),
          contactEmail: newEmail.trim(),
          contactPhone: newPhone.trim() || undefined,
          leadTimeDays: Math.max(1, Number(newLeadDays) || 7),
          paymentTermsDays: 30,
          isActive: true,
          status: SupplierStatus.ACTIVE,
        }),
      },
    );
    if (res.ok && res.data) {
      emitPortalToast({
        kind: 'success',
        title: 'THÊM NHÀ CUNG CẤP',
        message: `Đã tạo nhà cung cấp ${res.data.code} (${res.data.name}).`,
      });
      setShowNewSupplier(false);
      setNewCode('');
      setNewName('');
      setNewEmail('');
      setNewPhone('');
      setSelectedSupplierId(res.data.id);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Tạo nhà cung cấp thất bại.',
      });
    }
    setBusyKey(null);
  };

  const handleSaveKyc = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedSupplierId) return;
    setBusyKey('save-kyc');
    setFeedback(null);
    const res = await adminFetch<SupplierKycProfileDTO>(
      `/api/v1/admin/procurement/suppliers/${encodeURIComponent(selectedSupplierId)}/profile`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          supplierTaxType,
          zaloPhone: zaloPhone.trim() || null,
          bankBin: bankBin.trim() || null,
          legalName: legalName.trim() || undefined,
          taxCode: taxCode.trim() || undefined,
          kycStatus,
          bankName: bankName.trim() || null,
          bankBranch: bankBranch.trim() || null,
          bankAccountNo: bankAccountNo.trim() || null,
          bankAccountHolder: bankAccountHolder.trim() || null,
          contractNo: contractNo.trim() || null,
          paymentTermCode,
          otifTargetPct: Number(otifTargetPct) || 95,
        }),
      },
    );
    if (res.ok) {
      const msg = 'Đã cập nhật hồ sơ KYC, ngân hàng & điều khoản thanh toán NCC.';
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({ kind: 'success', title: 'CẬP NHẬT KYC NCC', message: msg });
      await loadSupplierDetail(selectedSupplierId);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Cập nhật hồ sơ KYC thất bại.',
      });
    }
    setBusyKey(null);
  };

  const handleUpsertCatalog = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedSupplierId || !catSkuId) return;
    setBusyKey('upsert-catalog');
    setFeedback(null);
    const matchedSku = uniqueSkus.find((s) => s.skuId === catSkuId);
    const tiers = [
      ...(catTier1Min > 0 && catTier1Cost > 0
        ? [{ minQty: catTier1Min, maxQty: catTier2Min > catTier1Min ? catTier2Min - 1 : null, unitCostVnd: catTier1Cost }]
        : []),
      ...(catTier2Min > catTier1Min && catTier2Cost > 0
        ? [{ minQty: catTier2Min, maxQty: null, unitCostVnd: catTier2Cost }]
        : []),
    ];
    const res = await adminFetch<SupplierSkuCatalogItemDTO>(
      `/api/v1/admin/procurement/suppliers/${encodeURIComponent(selectedSupplierId)}/catalog`,
      {
        method: 'POST',
        body: JSON.stringify({
          skuId: catSkuId,
          skuCode: matchedSku?.skuCode || undefined,
          supplierSkuCode: catSupplierSkuCode.trim() || null,
          moq: Math.max(1, Number(catMoq) || 1),
          baseUnitCostVnd: Math.max(0, Number(catBaseCost) || 0),
          leadTimeDays: Math.max(1, Number(catLeadDays) || 7),
          isPreferred: true,
          isActive: true,
          priceTiers: tiers,
        }),
      },
    );
    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'BẢNG GIÁ MOQ NCC',
        message: `Đã lưu bảng giá MOQ & bậc chiết khấu cho SKU ${matchedSku?.skuCode || catSkuId}.`,
      });
      await loadSupplierDetail(selectedSupplierId);
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Không thể lưu bảng giá MOQ.',
      });
    }
    setBusyKey(null);
  };

  const handleRecomputeSla = async () => {
    if (!selectedSupplierId) return;
    setBusyKey('recompute-sla');
    const res = await adminFetch<SupplierSlaSnapshotDTO>(
      `/api/v1/admin/procurement/suppliers/${encodeURIComponent(selectedSupplierId)}/sla-scorecard/recompute`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    if (res.ok && res.data) {
      setSla(res.data);
      emitPortalToast({
        kind: 'success',
        title: 'CẬP NHẬT SLA SCORECARD',
        message: `Đã tính lại SLA: Tier ${res.data.computedTier} · OTIF ${res.data.onTimeInFullPct}%.`,
      });
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Tính lại SLA Scorecard thất bại.',
      });
    }
    setBusyKey(null);
  };

  const selectedSupplier = suppliers.find((s) => s.id === selectedSupplierId);
  const suppliersPag = usePagination(suppliers, {
    defaultPageSize: 10,
  });
  const catalogPag = usePagination(catalog, {
    defaultPageSize: 10,
    resetDeps: [selectedSupplierId],
  });

  return (
    <div data-testid="procurement-subtab-suppliers" className="space-y-6">
      {/* Directory Strip */}
      <section className="rounded-3xl border border-[#B08A4A]/30 bg-white p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="ledger-eyebrow text-[#8A672C]">
              Supplier Directory · KYC · Bank · MOQ Price Tiers &amp; SLA Tier A–D
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl text-[#1C1410]">
              Danh bạ Nhà cung cấp ({suppliers.length})
            </h3>
          </div>
          <button
            type="button"
            data-testid="btn-open-supplier-crud"
            onClick={() => setShowNewSupplier((prev) => !prev)}
            className="rounded-full bg-[#1C1410] px-4 py-2 text-xs font-medium text-[#EBCF8F]"
          >
            {showNewSupplier ? 'Đóng form tạo NCC' : '+ Thêm Nhà cung cấp'}
          </button>
        </div>

        {showNewSupplier ? (
          <form
            onSubmit={handleCreateSupplier}
            className="mt-4 grid gap-3 rounded-2xl border border-[#B08A4A]/35 bg-[#FBF7EF] p-4 text-xs sm:grid-cols-3"
          >
            <input
              type="text"
              required
              value={newCode}
              onChange={(e) => setNewCode(e.target.value)}
              placeholder="Mã NCC (VD: SUP-LINEN-04)"
              className="rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
            />
            <input
              type="text"
              required
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Tên xưởng / Công ty"
              className="rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
            />
            <input
              type="email"
              required
              value={newEmail}
              onChange={(e) => setNewEmail(e.target.value)}
              placeholder="Email liên hệ"
              className="rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2"
            />
            <input
              type="text"
              value={newPhone}
              onChange={(e) => setNewPhone(e.target.value)}
              placeholder="SĐT liên hệ"
              className="rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
            />
            <input
              type="number"
              min={1}
              max={120}
              value={newLeadDays}
              onChange={(e) => setNewLeadDays(Number(e.target.value))}
              placeholder="Lead time (ngày)"
              className="rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-2 font-mono"
            />
            <button
              type="submit"
              disabled={busyKey === 'create-supplier'}
              className="rounded-full bg-[#1C1410] px-4 py-2 font-medium uppercase tracking-[0.14em] text-[#EBCF8F]"
            >
              {busyKey === 'create-supplier' ? 'Đang tạo...' : 'Lưu NCC mới'}
            </button>
          </form>
        ) : null}

        <div className="mt-4 grid gap-3 md:grid-cols-3">
          {suppliersPag.paginatedItems.map((sup) => {
            const tier = (sup.slaTier || SupplierSlaTier.B) as SupplierSlaTier;
            const tierMeta = SLA_TIER_STYLE[tier];
            const kyc = (sup.kycStatus || SupplierKycStatus.PENDING) as SupplierKycStatus;
            const active = sup.id === selectedSupplierId;
            return (
              <button
                key={sup.id}
                type="button"
                onClick={() => setSelectedSupplierId(sup.id)}
                className={`rounded-2xl border p-4 text-left text-xs transition-colors ${
                  active
                    ? 'border-[#1C1410] bg-[#1C1410] text-[#FBF7EF]'
                    : 'border-[#B08A4A]/30 bg-[#FBF7EF] text-[#1C1410] hover:border-[#8A672C]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="whitespace-nowrap font-mono font-bold tabular-nums text-[#B08A4A]">
                    {sup.code}
                  </span>
                  <span
                    className={`whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold tabular-nums ${tierMeta.cls}`}
                  >
                    Tier {tier}
                  </span>
                </div>
                <p title={sup.name} className="mt-1 truncate text-sm font-semibold">
                  {sup.name}
                </p>
                <p className="mt-0.5 font-mono text-[10.5px] tabular-nums opacity-80">
                  {sup.paymentTermCode || `NET_${sup.paymentTermsDays ?? 30}`} ·
                  Lead {sup.leadTimeDays}d · Lỗi {sup.defectRatePct}%
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span
                    className={`whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[9.5px] ${KYC_STATUS_STYLE[kyc]}`}
                  >
                    KYC: {kyc}
                  </span>
                  {sup.taxCode ? (
                    <span className="whitespace-nowrap font-mono text-[10px] tabular-nums opacity-75">
                      MST: {sup.taxCode}
                    </span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
        <PaginationBar
          page={suppliersPag.page}
          pageSize={suppliersPag.pageSize}
          totalItems={suppliersPag.totalItems}
          onPageChange={suppliersPag.setPage}
          onPageSizeChange={suppliersPag.setPageSize}
          pageSizeOptions={suppliersPag.pageSizeOptions}
          itemLabel="nhà cung cấp"
          compact
          className="mt-4 rounded-2xl border border-[#B08A4A]/20"
        />
      </section>

      {feedback ? (
        <div
          role="status"
          className={`rounded-2xl border px-4 py-3 text-xs ${
            feedback.kind === 'success'
              ? 'border-[#2E6B47]/35 bg-[#F2FBF6] text-[#1E4B32]'
              : 'border-[#8B2E2E]/35 bg-[#FFF5F4] text-[#8B2E2E]'
          }`}
        >
          {feedback.message}
        </div>
      ) : null}

      {selectedSupplier ? (
        <div className="grid gap-6 xl:grid-cols-2">
          {/* KYC, Tax, Bank & SLA Card */}
          <section className="space-y-5 rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs">
            <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[#B08A4A]/20 pb-3">
              <div>
                <p className="ledger-eyebrow text-[#8A672C]">
                  Hồ sơ pháp lý KYC · {selectedSupplier.code}
                </p>
                <h4 className="font-editorial mt-0.5 text-2xl text-[#1C1410]">
                  {selectedSupplier.name}
                </h4>
              </div>
              <button
                type="button"
                disabled={busyKey === 'recompute-sla' || loadingDetail}
                onClick={() => void handleRecomputeSla()}
                className="rounded-full border border-[#1C1410] px-3.5 py-1.5 text-[11px] font-medium text-[#1C1410] hover:bg-[#1C1410] hover:text-[#EBCF8F]"
              >
                {busyKey === 'recompute-sla'
                  ? 'Đang tính SLA...'
                  : 'Tính lại SLA Scorecard'}
              </button>
            </div>

            {sla ? (
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-2xl border border-[#2E6B47]/30 bg-[#F2FBF6] p-3">
                  <p className="text-[9.5px] uppercase text-[#1E4B32]">OTIF %</p>
                  <p className="mt-0.5 font-mono text-lg font-bold text-[#1E4B32]">
                    {sla.onTimeInFullPct}%
                  </p>
                </div>
                <div className="rounded-2xl border border-[#B08A4A]/30 bg-[#FBF7EF] p-3">
                  <p className="text-[9.5px] uppercase text-[#8A672C]">Fill Rate</p>
                  <p className="mt-0.5 font-mono text-lg font-bold text-[#1C1410]">
                    {sla.fillRatePct}%
                  </p>
                </div>
                <div className="rounded-2xl border border-[#8B2E2E]/30 bg-[#FFF5F4] p-3">
                  <p className="text-[9.5px] uppercase text-[#8B2E2E]">Tỷ lệ lỗi</p>
                  <p className="mt-0.5 font-mono text-lg font-bold text-[#8B2E2E]">
                    {sla.defectRatePct}%
                  </p>
                </div>
                <div className="rounded-2xl border border-[#1C1410]/30 bg-[#1C1410] p-3 text-[#EBCF8F]">
                  <p className="text-[9.5px] uppercase">Xếp hạng</p>
                  <p className="mt-0.5 font-mono text-lg font-bold">
                    Tier {sla.computedTier}
                  </p>
                </div>
              </div>
            ) : null}

            <form onSubmit={handleSaveKyc} className="space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Loại hình pháp lý (2 Chế độ đối soát)
                  </span>
                  <select
                    value={supplierTaxType}
                    onChange={(e) => setSupplierTaxType(e.target.value as SupplierTaxType)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs font-medium"
                  >
                    <option value={SupplierTaxType.HOUSEHOLD_WORKSHOP}>
                      {SUPPLIER_TAX_TYPE_BADGES.HOUSEHOLD_WORKSHOP.label}
                    </option>
                    <option value={SupplierTaxType.VAT_ENTERPRISE}>
                      {SUPPLIER_TAX_TYPE_BADGES.VAT_ENTERPRISE.label}
                    </option>
                  </select>
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    SĐT Zalo đặt hàng / chốt bảng kê
                  </span>
                  <input
                    type="text"
                    value={zaloPhone}
                    onChange={(e) => setZaloPhone(e.target.value)}
                    placeholder="0901234567"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono"
                  />
                </label>

                <label className="block sm:col-span-2">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Ngân hàng nhận VietQR (Tự điền Bank BIN Napas 247)
                  </span>
                  <select
                    value={bankBin}
                    onChange={(e) => {
                      const nextBin = e.target.value;
                      setBankBin(nextBin);
                      const found = VN_VIETQR_BANKS.find((b) => b.bin === nextBin);
                      if (found) setBankName(found.name);
                    }}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 text-xs"
                  >
                    {VN_VIETQR_BANKS.map((b) => (
                      <option key={b.bin} value={b.bin}>
                        {b.code} — {b.name} (BIN {b.bin})
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block sm:col-span-2">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Tên pháp nhân (Legal Name)
                  </span>
                  <input
                    type="text"
                    value={legalName}
                    onChange={(e) => setLegalName(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Mã số thuế (Tax Code)
                  </span>
                  <input
                    type="text"
                    value={taxCode}
                    onChange={(e) => setTaxCode(e.target.value)}
                    placeholder="0109876543"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Trạng thái KYC
                  </span>
                  <select
                    value={kycStatus}
                    onChange={(e) =>
                      setKycStatus(e.target.value as SupplierKycStatus)
                    }
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono"
                  >
                    {Object.values(SupplierKycStatus).map((st) => (
                      <option key={st} value={st}>
                        {st}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Ngân hàng
                  </span>
                  <input
                    type="text"
                    value={bankName}
                    onChange={(e) => setBankName(e.target.value)}
                    placeholder="Vietcombank"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Số tài khoản
                  </span>
                  <input
                    type="text"
                    value={bankAccountNo}
                    onChange={(e) => setBankAccountNo(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Chủ tài khoản
                  </span>
                  <input
                    type="text"
                    value={bankAccountHolder}
                    onChange={(e) => setBankAccountHolder(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Chi nhánh
                  </span>
                  <input
                    type="text"
                    value={bankBranch}
                    onChange={(e) => setBankBranch(e.target.value)}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Số hợp đồng khung
                  </span>
                  <input
                    type="text"
                    value={contractNo}
                    onChange={(e) => setContractNo(e.target.value)}
                    placeholder="HDK-2026-001"
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono"
                  />
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Điều khoản thanh toán
                  </span>
                  <select
                    value={paymentTermCode}
                    onChange={(e) =>
                      setPaymentTermCode(
                        e.target.value as SupplierPaymentTermCode,
                      )
                    }
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono"
                  >
                    {Object.values(SupplierPaymentTermCode).map((pt) => (
                      <option key={pt} value={pt}>
                        {pt}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="text-[10px] uppercase tracking-[0.12em] text-[#8A672C]">
                    Mục tiêu OTIF (%)
                  </span>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={otifTargetPct}
                    onChange={(e) => setOtifTargetPct(Number(e.target.value))}
                    className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-[#FBF7EF] px-3 py-2 font-mono"
                  />
                </label>
              </div>

              {profile?.updatedAt ? (
                <p className="font-mono text-[10px] text-[#7A6A5B]">
                  Cập nhật KYC lúc: {formatDateTime(profile.updatedAt)}
                </p>
              ) : null}

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={busyKey === 'save-kyc'}
                  className="rounded-full bg-[#1C1410] px-5 py-2 font-medium uppercase tracking-[0.14em] text-[#EBCF8F] disabled:opacity-50"
                >
                  {busyKey === 'save-kyc'
                    ? 'Đang lưu KYC...'
                    : 'Lưu Hồ sơ KYC & Ngân hàng'}
                </button>
              </div>
            </form>
          </section>

          {/* SKU MOQ & Tiered Bulk Pricing */}
          <section className="space-y-4 rounded-3xl border border-[#B08A4A]/30 bg-white p-6 text-xs">
            <div className="border-b border-[#B08A4A]/20 pb-3">
              <p className="ledger-eyebrow text-[#8A672C]">
                Supplier SKU Catalog &amp; MOQ Price Tiers
              </p>
              <h4 className="font-editorial mt-0.5 text-2xl text-[#1C1410]">
                Bảng giá MOQ theo bậc số lượng ({catalog.length} SKU)
              </h4>
            </div>

            {showCostData ? (
              <form
                onSubmit={handleUpsertCatalog}
                className="space-y-3 rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF] p-4"
              >
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <label className="block sm:col-span-2">
                    <span className="text-[10px] uppercase text-[#8A672C]">
                      SKU TryVibe
                    </span>
                    <select
                      value={catSkuId}
                      onChange={(e) => setCatSkuId(e.target.value)}
                      required
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-1.5 font-mono"
                    >
                      {uniqueSkus.map((s) => (
                        <option key={s.skuId} value={s.skuId}>
                          {s.skuCode || s.skuId}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[#8A672C]">
                      Mã SKU phía xưởng
                    </span>
                    <input
                      type="text"
                      value={catSupplierSkuCode}
                      onChange={(e) => setCatSupplierSkuCode(e.target.value)}
                      placeholder="BL-SILK-M"
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-1.5 font-mono"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[#8A672C]">
                      MOQ tối thiểu
                    </span>
                    <input
                      type="number"
                      min={1}
                      value={catMoq}
                      onChange={(e) => setCatMoq(Number(e.target.value))}
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-1.5 font-mono"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[#8A672C]">
                      Giá gốc nhập (₫)
                    </span>
                    <input
                      type="number"
                      min={0}
                      step={5000}
                      value={catBaseCost}
                      onChange={(e) => setCatBaseCost(Number(e.target.value))}
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-1.5 font-mono"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[#8A672C]">
                      Lead time (ngày)
                    </span>
                    <input
                      type="number"
                      min={1}
                      value={catLeadDays}
                      onChange={(e) => setCatLeadDays(Number(e.target.value))}
                      className="mt-1 w-full rounded-xl border border-[#B08A4A]/35 bg-white px-3 py-1.5 font-mono"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[#7A6A5B]">
                      Bậc 1: Từ SL / Giá (₫)
                    </span>
                    <div className="mt-1 flex gap-1.5">
                      <input
                        type="number"
                        min={1}
                        value={catTier1Min}
                        onChange={(e) => setCatTier1Min(Number(e.target.value))}
                        className="w-20 rounded-xl border border-[#B08A4A]/35 bg-white px-2 py-1.5 font-mono"
                      />
                      <input
                        type="number"
                        min={0}
                        step={5000}
                        value={catTier1Cost}
                        onChange={(e) => setCatTier1Cost(Number(e.target.value))}
                        className="flex-1 rounded-xl border border-[#B08A4A]/35 bg-white px-2 py-1.5 font-mono"
                      />
                    </div>
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[#7A6A5B]">
                      Bậc 2: Từ SL / Giá (₫)
                    </span>
                    <div className="mt-1 flex gap-1.5">
                      <input
                        type="number"
                        min={1}
                        value={catTier2Min}
                        onChange={(e) => setCatTier2Min(Number(e.target.value))}
                        className="w-20 rounded-xl border border-[#B08A4A]/35 bg-white px-2 py-1.5 font-mono"
                      />
                      <input
                        type="number"
                        min={0}
                        step={5000}
                        value={catTier2Cost}
                        onChange={(e) => setCatTier2Cost(Number(e.target.value))}
                        className="flex-1 rounded-xl border border-[#B08A4A]/35 bg-white px-2 py-1.5 font-mono"
                      />
                    </div>
                  </label>
                </div>
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={busyKey === 'upsert-catalog'}
                    className="rounded-full bg-[#1C1410] px-4 py-1.5 text-[11px] font-medium text-[#EBCF8F]"
                  >
                    {busyKey === 'upsert-catalog'
                      ? 'Đang lưu...'
                      : '+ Lưu bảng giá SKU'}
                  </button>
                </div>
              </form>
            ) : null}

            <div className="space-y-2.5">
              {catalog.length === 0 ? (
                <p className="rounded-2xl border border-[#B08A4A]/20 bg-[#FBF7EF] p-6 text-center text-[#7A6A5B]">
                  Chưa có dòng bảng giá MOQ nào cho nhà cung cấp này.
                </p>
              ) : (
                catalogPag.paginatedItems.map((item) => (
                  <div
                    key={item.id || `${item.supplierId}-${item.skuId}`}
                    className="rounded-2xl border border-[#B08A4A]/25 bg-[#FBF7EF]/75 p-3.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono tabular-nums">
                      <strong
                        title={item.skuCode || item.skuId}
                        className="max-w-[220px] truncate text-[#1C1410]"
                      >
                        {item.skuCode || item.skuId.slice(0, 14)}
                      </strong>
                      <span className="whitespace-nowrap text-[#8A672C]">
                        MOQ {item.moq} · Lead {item.leadTimeDays}d
                        {showCostData &&
                        typeof item.baseUnitCostVnd === 'number'
                          ? ` · Gốc ${FORMAT_VND(item.baseUnitCostVnd)}`
                          : ''}
                      </span>
                    </div>
                    {showCostData && item.priceTiers.length > 0 ? (
                      <div className="mt-2 flex flex-wrap gap-1.5 font-mono text-[10.5px] tabular-nums">
                        {item.priceTiers.map((tier, idx) => (
                          <span
                            key={tier.id || idx}
                            className="whitespace-nowrap rounded-full border border-[#B08A4A]/35 bg-white px-2.5 py-0.5 text-[#5C4B41]"
                          >
                            ≥ {tier.minQty}
                            {tier.maxQty ? `–${tier.maxQty}` : '+'} sp:{' '}
                            <strong className="text-[#1C1410]">
                              {FORMAT_VND(tier.unitCostVnd)}
                            </strong>
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ))
              )}
            </div>
            <PaginationBar
              page={catalogPag.page}
              pageSize={catalogPag.pageSize}
              totalItems={catalogPag.totalItems}
              onPageChange={catalogPag.setPage}
              onPageSizeChange={catalogPag.setPageSize}
              pageSizeOptions={catalogPag.pageSizeOptions}
              itemLabel="SKU"
              compact
              className="rounded-2xl border border-[#B08A4A]/20"
            />
          </section>
        </div>
      ) : null}
    </div>
  );
}
