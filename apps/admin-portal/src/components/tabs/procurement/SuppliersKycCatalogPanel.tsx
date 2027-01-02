'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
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
import { ExternalLinkIcon, PlusIcon } from '../../AdminIcons';
import { AdminModalShell } from '../../AdminModalShell';
import { emitPortalToast } from '../../PortalToastBanner';
import { SkuVisualCell } from './SkuVisualCell';
import {
  FORMAT_VND,
  KYC_STATUS_LABELS_VI,
  KYC_STATUS_STYLE,
  SLA_TIER_STYLE,
  SUPPLIER_TAX_TYPE_BADGES,
  VN_VIETQR_BANKS,
  formatDateTime,
  formatHumanSkuDisplay,
  formatPaymentTermVi,
  type ExtendedSupplier,
  type HumanSkuDisplayMeta,
  type MergedCatalogSkuOption,
} from './procurement-utils';

export interface SupplierPortalTokenStatusDto {
  hasActiveToken: boolean;
  tokenId?: string | null;
  rawToken?: string | null;
  tokenPrefix?: string | null;
  supplierId?: string;
  supplierCode?: string;
  supplierName?: string;
  expiresAt?: string | null;
  lastUsedAt?: string | null;
  createdAt?: string | null;
}

export interface SuppliersKycCatalogPanelProps {
  suppliers: readonly ExtendedSupplier[];
  uniqueSkus: readonly (StockLevelAdminDto | MergedCatalogSkuOption)[];
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta>;
  showCostData: boolean;
  pendingProposalsCount?: number;
  onOpenProposalsInbox?: () => void;
  onRefresh: () => Promise<void>;
}

function unwrapSlaSnapshot(raw: unknown): SupplierSlaSnapshotDTO | null {
  if (!raw || typeof raw !== 'object') return null;
  const envelope = raw as { currentSnapshot?: SupplierSlaSnapshotDTO | null };
  const snap = envelope.currentSnapshot ?? (raw as SupplierSlaSnapshotDTO);
  if (!snap || typeof snap !== 'object') return null;
  if (
    snap.computedTier === undefined &&
    snap.onTimeInFullPct === undefined &&
    snap.fillRatePct === undefined
  ) {
    return null;
  }
  return snap;
}

export function SuppliersKycCatalogPanel({
  suppliers,
  uniqueSkus,
  skuLookupMap,
  showCostData,
  pendingProposalsCount = 0,
  onOpenProposalsInbox,
  onRefresh,
}: SuppliersKycCatalogPanelProps) {
  const [selectedSupplierId, setSelectedSupplierId] = useState(
    suppliers[0]?.id ?? '',
  );
  const [profile, setProfile] = useState<SupplierKycProfileDTO | null>(null);
  const [catalog, setCatalog] = useState<SupplierSkuCatalogItemDTO[]>([]);
  const [sla, setSla] = useState<SupplierSlaSnapshotDTO | null>(null);
  const [portalTokenStatus, setPortalTokenStatus] =
    useState<SupplierPortalTokenStatusDto | null>(null);
  const [issuedPortalLink, setIssuedPortalLink] = useState<string>('');
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Quick add workshop form (Email optional + Zalo phone + immediate VietQR bank setup)
  const [showNewSupplier, setShowNewSupplier] = useState(false);
  const [newCode, setNewCode] = useState('');
  const [newName, setNewName] = useState('');
  const [newZaloPhone, setNewZaloPhone] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newBankBin, setNewBankBin] = useState('970436');
  const [newBankAccountNo, setNewBankAccountNo] = useState('');
  const [newBankAccountHolder, setNewBankAccountHolder] = useState('');
  const [newLeadDays, setNewLeadDays] = useState(7);

  // Collapsible edit panels so the directory & SKU pricing table stay above the fold
  const [showAdvancedProfileForm, setShowAdvancedProfileForm] = useState(false);
  const [showPriceTierForm, setShowPriceTierForm] = useState(false);

  // Workshop profile & VietQR bank fields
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
  const [onTimeTargetPct, setOnTimeTargetPct] = useState(95);

  // Bulk quantity pricing form
  const [catSkuId, setCatSkuId] = useState('');
  const [catSupplierSkuCode, setCatSupplierSkuCode] = useState('');
  const [catMinQty, setCatMinQty] = useState(20);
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
    setIssuedPortalLink('');
    const [profRes, catRes, slaRes, tokRes] = await Promise.all([
      adminFetch<SupplierKycProfileDTO>(
        `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supId)}/profile`,
      ),
      adminFetch<unknown>(
        `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supId)}/catalog`,
      ),
      adminFetch<unknown>(
        `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supId)}/sla-scorecard`,
      ),
      adminFetch<SupplierPortalTokenStatusDto>(
        `/api/v1/admin/procurement/suppliers/${encodeURIComponent(supId)}/portal-token`,
      ),
    ]);

    if (profRes.ok && profRes.data) {
      const p = profRes.data;
      setProfile(p);
      setSupplierTaxType(
        p.supplierTaxType || SupplierTaxType.HOUSEHOLD_WORKSHOP,
      );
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
      setOnTimeTargetPct(p.otifTargetPct ?? 95);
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

    setSla(slaRes.ok ? unwrapSlaSnapshot(slaRes.data) : null);
    setPortalTokenStatus(tokRes.ok && tokRes.data ? tokRes.data : null);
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

    const chosenBank = VN_VIETQR_BANKS.find((b) => b.bin === newBankBin);
    const cleanEmail = newEmail.trim();
    const cleanPhone = newZaloPhone.trim();
    const cleanAccNo = newBankAccountNo.trim();
    const cleanHolder = newBankAccountHolder.trim();

    const res = await adminFetch<ExtendedSupplier>(
      '/api/v1/admin/procurement/suppliers',
      {
        method: 'POST',
        body: JSON.stringify({
          code: newCode.trim().toUpperCase(),
          name: newName.trim(),
          contactEmail: cleanEmail || undefined,
          contactPhone: cleanPhone || undefined,
          zaloPhone: cleanPhone || undefined,
          bankBin: cleanAccNo ? newBankBin : undefined,
          bankName: cleanAccNo ? chosenBank?.name : undefined,
          bankAccountNumber: cleanAccNo || undefined,
          bankAccountNo: cleanAccNo || undefined,
          bankAccountHolder: cleanHolder || undefined,
          leadTimeDays: Math.max(1, Number(newLeadDays) || 7),
          paymentTermsDays: 30,
          isActive: true,
          status: SupplierStatus.ACTIVE,
        }),
      },
    );

    if (res.ok && res.data) {
      if (cleanPhone || cleanAccNo || cleanHolder) {
        await adminFetch<SupplierKycProfileDTO>(
          `/api/v1/admin/procurement/suppliers/${encodeURIComponent(res.data.id)}/profile`,
          {
            method: 'PATCH',
            body: JSON.stringify({
              supplierTaxType: SupplierTaxType.HOUSEHOLD_WORKSHOP,
              zaloPhone: cleanPhone || null,
              bankBin: cleanAccNo ? newBankBin : null,
              bankName: cleanAccNo ? (chosenBank?.name ?? null) : null,
              bankAccountNo: cleanAccNo || null,
              bankAccountHolder: cleanHolder || null,
            }),
          },
        );
      }
      emitPortalToast({
        kind: 'success',
        title: 'THÊM XƯỞNG / NHÀ CUNG CẤP',
        message: `Đã thêm ${res.data.name} (${res.data.code}) — sẵn sàng đặt hàng Zalo & quét VietQR ngay.`,
      });
      setShowNewSupplier(false);
      setNewCode('');
      setNewName('');
      setNewZaloPhone('');
      setNewEmail('');
      setNewBankAccountNo('');
      setNewBankAccountHolder('');
      setSelectedSupplierId(res.data.id);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Thêm xưởng / nhà cung cấp thất bại.',
      });
    }
    setBusyKey(null);
  };

  const handleSaveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedSupplierId) return;
    setBusyKey('save-profile');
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
          otifTargetPct: Number(onTimeTargetPct) || 95,
        }),
      },
    );
    if (res.ok) {
      const msg =
        'Đã lưu thông tin liên hệ Zalo, tài khoản VietQR và điều khoản thanh toán của xưởng.';
      setFeedback({ kind: 'success', message: msg });
      emitPortalToast({
        kind: 'success',
        title: 'LƯU HỒ SƠ XƯỞNG',
        message: msg,
      });
      setShowAdvancedProfileForm(false);
      await loadSupplierDetail(selectedSupplierId);
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Cập nhật hồ sơ xưởng thất bại.',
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
        ? [
            {
              minQty: catTier1Min,
              maxQty: catTier2Min > catTier1Min ? catTier2Min - 1 : null,
              unitCostVnd: catTier1Cost,
            },
          ]
        : []),
      ...(catTier2Min > catTier1Min && catTier2Cost > 0
        ? [{ minQty: catTier2Min, maxQty: null, unitCostVnd: catTier2Cost }]
        : []),
    ];
    const isUuidProductId =
      typeof matchedSku?.productId === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        matchedSku.productId,
      );
    const res = await adminFetch<SupplierSkuCatalogItemDTO>(
      `/api/v1/admin/procurement/suppliers/${encodeURIComponent(selectedSupplierId)}/catalog`,
      {
        method: 'POST',
        body: JSON.stringify({
          skuId: catSkuId,
          skuCode: matchedSku?.skuCode || undefined,
          ...(isUuidProductId ? { productId: matchedSku!.productId } : {}),
          supplierSkuCode: catSupplierSkuCode.trim() || null,
          moq: Math.max(1, Number(catMinQty) || 1),
          baseUnitCostVnd: Math.max(0, Number(catBaseCost) || 0),
          leadTimeDays: Math.max(1, Number(catLeadDays) || 7),
          isPreferred: true,
          isActive: true,
          priceTiers: tiers,
        }),
      },
    );
    if (res.ok) {
      const display = formatHumanSkuDisplay(
        catSkuId,
        skuLookupMap,
        matchedSku?.skuCode,
      );
      emitPortalToast({
        kind: 'success',
        title: 'LƯU BẢNG GIÁ SỈ XƯỞNG',
        message: `Đã lưu đơn giá nhập theo số lượng cho ${display.productName || display.title}.`,
      });
      setShowPriceTierForm(false);
      await loadSupplierDetail(selectedSupplierId);
    } else {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Không thể lưu bảng giá nhập của xưởng.',
      });
    }
    setBusyKey(null);
  };

  const handleRecomputeSla = async () => {
    if (!selectedSupplierId) return;
    setBusyKey('recompute-sla');
    const res = await adminFetch<unknown>(
      `/api/v1/admin/procurement/suppliers/${encodeURIComponent(selectedSupplierId)}/sla-scorecard/recompute`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    const snap = res.ok ? unwrapSlaSnapshot(res.data) : null;
    if (res.ok && snap) {
      setSla(snap);
      const tierKey = (snap.computedTier || SupplierSlaTier.B) as SupplierSlaTier;
      const tierLabel = SLA_TIER_STYLE[tierKey]?.label ?? `Hạng ${tierKey}`;
      emitPortalToast({
        kind: 'success',
        title: 'CẬP NHẬT ĐIỂM UY TÍN XƯỞNG',
        message: `Đã tính lại: ${tierLabel} · Giao đúng hẹn ${snap.onTimeInFullPct ?? 0}%.`,
      });
      await onRefresh();
    } else {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Chưa thể tính lại điểm uy tín giao hàng lúc này.',
      });
    }
    setBusyKey(null);
  };

  const handleIssuePortalLink = async () => {
    if (!selectedSupplierId) return;
    setBusyKey('issue-portal-token');
    setFeedback(null);
    const res = await adminFetch<SupplierPortalTokenStatusDto>(
      `/api/v1/admin/procurement/suppliers/${encodeURIComponent(selectedSupplierId)}/portal-token`,
      {
        method: 'POST',
        body: JSON.stringify({ expiresInDays: 30 }),
      },
    );
    setBusyKey(null);
    if (!res.ok || !res.data?.rawToken) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          'Không thể cấp liên kết chào mẫu bảo mật cho xưởng lúc này.',
      });
      return;
    }
    const origin =
      typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'http://localhost:3001';
    const fullUrl = `${origin}/chao-mau/${res.data.rawToken}`;
    setPortalTokenStatus(res.data);
    setIssuedPortalLink(fullUrl);
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(fullUrl).catch(() => undefined);
    }
    emitPortalToast({
      kind: 'success',
      title: 'ĐÃ CẤP LIÊN KẾT CHÀO MẪU ZALO',
      message:
        'Đã tạo và sao chép liên kết chào mẫu bảo mật — gửi ngay cho chủ xưởng qua Zalo.',
    });
  };

  const handleCopyPortalLink = async () => {
    if (!issuedPortalLink) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(issuedPortalLink).catch(() => undefined);
    }
    emitPortalToast({
      kind: 'success',
      message: 'Đã sao chép liên kết chào mẫu để dán vào Zalo gửi xưởng.',
    });
  };

  const handleRevokePortalLink = async () => {
    if (!selectedSupplierId) return;
    setBusyKey('revoke-portal-token');
    setFeedback(null);
    const res = await adminFetch(
      `/api/v1/admin/procurement/suppliers/${encodeURIComponent(selectedSupplierId)}/portal-token`,
      { method: 'DELETE' },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Không thể thu hồi liên kết chào mẫu lúc này.',
      });
      return;
    }
    setIssuedPortalLink('');
    setPortalTokenStatus({ hasActiveToken: false });
    emitPortalToast({
      kind: 'info',
      title: 'ĐÃ THU HỒI LIÊN KẾT CHÀO MẪU',
      message: 'Liên kết cũ đã hết hiệu lực truy cập ngay lập tức.',
    });
  };

  const selectedSupplier = suppliers.find((s) => s.id === selectedSupplierId);
  const { activeCatalog, activeCatalogProductCount } = useMemo(() => {
    const nonArchivedSkuToProduct = new Map<string, string>();
    for (const s of uniqueSkus) {
      const merged = s as MergedCatalogSkuOption;
      const st = (merged.productStatus || 'PUBLISHED').trim().toUpperCase();
      if (st === 'ARCHIVED' || merged.hasCatalogMeta === false) continue;
      const pid = (merged.productId || merged.skuId).trim();
      if (merged.skuId) {
        nonArchivedSkuToProduct.set(merged.skuId, pid);
        nonArchivedSkuToProduct.set(merged.skuId.toUpperCase(), pid);
      }
      if (merged.skuCode) {
        const code = merged.skuCode.trim();
        nonArchivedSkuToProduct.set(code, pid);
        nonArchivedSkuToProduct.set(code.toUpperCase(), pid);
      }
    }
    const hasCatalogFilter =
      nonArchivedSkuToProduct.size > 0 ||
      Boolean(skuLookupMap && skuLookupMap.size > 0);

    const productIds = new Set<string>();
    const filtered = catalog.filter((item) => {
      if (item.isActive === false) return false;
      if (!hasCatalogFilter) return true;

      const idKey = (item.skuId || '').trim();
      const codeKey = (item.skuCode || '').trim();
      const matchedPid =
        (idKey &&
          (nonArchivedSkuToProduct.get(idKey) ??
            nonArchivedSkuToProduct.get(idKey.toUpperCase()))) ||
        (codeKey &&
          (nonArchivedSkuToProduct.get(codeKey) ??
            nonArchivedSkuToProduct.get(codeKey.toUpperCase()))) ||
        '';
      if (matchedPid) {
        productIds.add(matchedPid);
        return true;
      }

      if (nonArchivedSkuToProduct.size === 0 && skuLookupMap) {
        const meta =
          (idKey
            ? (skuLookupMap.get(idKey) ??
              skuLookupMap.get(idKey.toUpperCase()))
            : undefined) ??
          (codeKey
            ? (skuLookupMap.get(codeKey) ??
              skuLookupMap.get(codeKey.toUpperCase()))
            : undefined);
        if (meta?.hasCatalogMeta) {
          if (meta.productId) productIds.add(meta.productId);
          return true;
        }
      }
      return false;
    });

    return {
      activeCatalog: filtered,
      activeCatalogProductCount: productIds.size,
    };
  }, [catalog, uniqueSkus, skuLookupMap]);

  const suppliersPag = usePagination(suppliers, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [suppliers.length],
  });
  const catalogPag = usePagination(activeCatalog, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [selectedSupplierId, activeCatalog.length],
  });

  const selectedBankLabel =
    bankName ||
    VN_VIETQR_BANKS.find((b) => b.bin === bankBin)?.name ||
    'Chưa cập nhật ngân hàng';

  return (
    <div data-testid="procurement-subtab-suppliers" className="space-y-6">
      {/* Directory Strip (Always visible above the fold) */}
      <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
              Liên hệ Zalo · Tài khoản nhận VietQR · Bảng giá sỉ &amp; Độ uy tín giao hàng
            </p>
            <h3 className="font-editorial mt-0.5 text-2xl text-[var(--adm-text)]">
              Danh bạ Xưởng may &amp; Nhà cung cấp ({suppliers.length})
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onOpenProposalsInbox ? (
              <button
                type="button"
                data-testid="btn-suppliers-open-proposals-inbox"
                onClick={onOpenProposalsInbox}
                className="inline-flex items-center gap-1.5 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-2 text-xs font-semibold text-[var(--adm-text)] hover:bg-[var(--adm-surface)]"
              >
                Hàng mới Xưởng chào ({pendingProposalsCount})
              </button>
            ) : null}
            <button
              type="button"
              data-testid="btn-open-supplier-crud"
              onClick={() => setShowNewSupplier(true)}
              className="inline-flex items-center gap-1.5 rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-medium text-[var(--adm-surface)]"
            >
              <PlusIcon size={13} />
              Thêm xưởng mới
            </button>
          </div>
        </div>

        <AdminModalShell
          open={showNewSupplier}
          layout="drawer"
          ariaLabel="Thêm xưởng may hoặc nhà cung cấp mới"
          maxWidthClassName="max-w-xl"
          eyebrow=""
          title="Thêm xưởng may / nhà cung cấp mới"
          onClose={() => setShowNewSupplier(false)}
        >
          <form
            onSubmit={handleCreateSupplier}
            data-testid="supplier-quick-create-form"
            className="grid gap-3 text-xs sm:grid-cols-2"
          >
            <label className="block">
              <span className="text-[10px] font-semibold uppercase text-[var(--adm-text-muted)]">
                Mã xưởng / NCC *
              </span>
              <input
                type="text"
                required
                value={newCode}
                onChange={(e) => setNewCode(e.target.value)}
                placeholder="VD: XUONG-LUA-01"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono"
              />
            </label>
            <label className="block">
              <span className="text-[10px] font-semibold uppercase text-[var(--adm-text-muted)]">
                Tên xưởng / Nhà cung cấp *
              </span>
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="VD: Xưởng May Lụa Hà Đông"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-[10px] font-semibold uppercase text-[var(--adm-text-muted)]">
                SĐT Zalo đặt hàng
              </span>
              <input
                type="text"
                value={newZaloPhone}
                onChange={(e) => setNewZaloPhone(e.target.value)}
                placeholder="VD: 0901234567"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono"
              />
            </label>
            <label className="block">
              <span className="text-[10px] font-semibold uppercase text-[var(--adm-text-muted)]">
                Email (không bắt buộc)
              </span>
              <input
                type="email"
                value={newEmail}
                onChange={(e) => setNewEmail(e.target.value)}
                placeholder="Bỏ trống nếu xưởng dùng Zalo"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2"
              />
            </label>
            <label className="block">
              <span className="text-[10px] font-semibold uppercase text-[var(--adm-text-muted)]">
                Ngân hàng nhận VietQR
              </span>
              <select
                value={newBankBin}
                onChange={(e) => setNewBankBin(e.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2"
              >
                {VN_VIETQR_BANKS.map((b) => (
                  <option key={b.bin} value={b.bin}>
                    {b.code} — {b.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[10px] font-semibold uppercase text-[var(--adm-text-muted)]">
                Số tài khoản ngân hàng
              </span>
              <input
                type="text"
                value={newBankAccountNo}
                onChange={(e) => setNewBankAccountNo(e.target.value)}
                placeholder="Nhập STK để quét VietQR ngay"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono"
              />
            </label>
            <label className="block">
              <span className="text-[10px] font-semibold uppercase text-[var(--adm-text-muted)]">
                Chủ tài khoản
              </span>
              <input
                type="text"
                value={newBankAccountHolder}
                onChange={(e) => setNewBankAccountHolder(e.target.value)}
                placeholder="VD: NGUYEN VAN AN"
                className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2"
              />
            </label>
            <div className="flex items-end gap-2">
              <label className="w-28 shrink-0">
                <span className="text-[10px] font-semibold uppercase text-[var(--adm-text-muted)]">
                  May / giao (ngày)
                </span>
                <input
                  type="number"
                  min={1}
                  max={120}
                  value={newLeadDays}
                  onChange={(e) => setNewLeadDays(Number(e.target.value))}
                  className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono tabular-nums"
                />
              </label>
              <button
                type="submit"
                disabled={busyKey === 'create-supplier'}
                className="flex-1 whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 font-semibold text-[var(--adm-surface)] disabled:opacity-50"
              >
                {busyKey === 'create-supplier' ? 'Đang lưu...' : 'Lưu xưởng mới'}
              </button>
            </div>
          </form>
        </AdminModalShell>

        <div className="mt-4 grid gap-3 md:grid-cols-3">
          {suppliersPag.paginatedItems.map((sup) => {
            const tier = (sup.slaTier || SupplierSlaTier.B) as SupplierSlaTier;
            const tierMeta = SLA_TIER_STYLE[tier] ?? SLA_TIER_STYLE.B;
            const kyc = (sup.kycStatus ||
              SupplierKycStatus.PENDING) as SupplierKycStatus;
            const termLabel = formatPaymentTermVi(
              sup.paymentTermCode,
              sup.paymentTermsDays ?? 30,
            );
            const active = sup.id === selectedSupplierId;
            return (
              <button
                key={sup.id}
                type="button"
                onClick={() => setSelectedSupplierId(sup.id)}
                className={`rounded-2xl border p-4 text-left text-xs transition-colors ${
                  active
                    ? 'border-[var(--adm-text)] bg-[var(--adm-text)] text-[var(--adm-surface)]'
                    : 'border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text)] hover:border-[var(--adm-text)]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span
                    className={`whitespace-nowrap font-mono font-bold tabular-nums ${
                      active
                        ? 'text-[var(--adm-surface)]'
                        : 'text-[var(--adm-text)]'
                    }`}
                  >
                    {sup.code}
                  </span>
                  <span
                    className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-semibold ${tierMeta.cls}`}
                  >
                    {tierMeta.label}
                  </span>
                </div>
                <p title={sup.name} className="mt-1 truncate text-sm font-semibold">
                  {sup.name}
                </p>
                <p className="mt-0.5 text-[11px] tabular-nums opacity-80">
                  {termLabel} · Giao ~{sup.leadTimeDays ?? 7} ngày · Lỗi{' '}
                  {sup.defectRatePct ?? 0}%
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span
                    className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] ${KYC_STATUS_STYLE[kyc]}`}
                  >
                    {KYC_STATUS_LABELS_VI[kyc] ?? 'Đã lưu thông tin'}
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
          itemLabel="xưởng / nhà cung cấp"
          compact
          className="mt-4 rounded-2xl border border-[var(--adm-border)]"
        />
      </section>

      {feedback ? (
        <div
          role="status"
          className={`rounded-2xl border px-4 py-3 text-xs ${
            feedback.kind === 'success'
              ? 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]'
              : 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]'
          }`}
        >
          {feedback.message}
        </div>
      ) : null}

      {selectedSupplier ? (
        <div className="grid gap-6 xl:grid-cols-2">
          {/* Left: Clean Workshop Summary, Reliability Metrics & Collapsible Edit Form */}
          <section className="space-y-4 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-6 text-xs">
            <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--adm-border)] pb-3">
              <div>
                <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
                  Thông tin liên hệ Zalo &amp; Thanh toán VietQR ·{' '}
                  {selectedSupplier.code}
                </p>
                <h4 className="font-editorial mt-0.5 text-2xl text-[var(--adm-text)]">
                  {selectedSupplier.name}
                </h4>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busyKey === 'recompute-sla' || loadingDetail}
                  onClick={() => void handleRecomputeSla()}
                  className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1.5 text-[11px] font-medium text-[var(--adm-text)] hover:border-[var(--adm-text)] disabled:opacity-50"
                >
                  {busyKey === 'recompute-sla'
                    ? 'Đang tính lại...'
                    : 'Cập nhật điểm uy tín'}
                </button>
                <button
                  type="button"
                  data-testid="btn-toggle-supplier-profile-edit"
                  onClick={() => setShowAdvancedProfileForm(true)}
                  className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--adm-surface)]"
                >
                  Sửa hồ sơ pháp lý &amp; ngân hàng
                </button>
              </div>
            </div>

            {/* Compact Read-Only Summary Card */}
            <div className="grid gap-2.5 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 sm:grid-cols-2">
              <div>
                <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                  Hình thức chứng từ
                </span>
                <p className="mt-0.5 font-semibold text-[var(--adm-text)]">
                  {SUPPLIER_TAX_TYPE_BADGES[supplierTaxType].label}
                </p>
              </div>
              <div>
                <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                  SĐT Zalo đặt hàng
                </span>
                <p className="mt-0.5 font-mono font-semibold text-[var(--adm-text)]">
                  {zaloPhone || selectedSupplier.contactPhone || 'Chưa cập nhật'}
                </p>
              </div>
              <div>
                <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                  Tài khoản nhận VietQR
                </span>
                <p className="mt-0.5 font-semibold text-[var(--adm-text)]">
                  {bankAccountNo
                    ? `${selectedBankLabel} · ${bankAccountNo}`
                    : 'Chưa gắn số tài khoản nhận VietQR'}
                </p>
                {bankAccountHolder ? (
                  <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                    Chủ TK: {bankAccountHolder}
                  </p>
                ) : null}
              </div>
              <div>
                <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                  Hạn thanh toán &amp; Mã số thuế
                </span>
                <p className="mt-0.5 font-medium text-[var(--adm-text)]">
                  {formatPaymentTermVi(
                    paymentTermCode,
                    selectedSupplier.paymentTermsDays,
                  )}
                  {taxCode ? ` · MST ${taxCode}` : ''}
                </p>
              </div>
            </div>

            {/* Magic Link Card for Partner Sample Portal (/chao-mau/[token]) */}
            <div
              data-testid="supplier-portal-magic-link-card"
              className="space-y-2.5 rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-bold text-[var(--adm-text)]">
                    Cổng đối tác chào mẫu mới qua Zalo
                  </p>
                  <p className="mt-0.5 text-[11px] text-[var(--adm-text-muted)]">
                    {portalTokenStatus?.hasActiveToken ? (
                      <>
                        Trạng thái:{' '}
                        <strong className="text-emerald-700 dark:text-emerald-300">
                          Đang hoạt động
                          {portalTokenStatus.tokenPrefix
                            ? ` · Mã đầu ${portalTokenStatus.tokenPrefix}...`
                            : ''}
                        </strong>
                        {portalTokenStatus.expiresAt
                          ? ` · Hết hạn ${formatDateTime(portalTokenStatus.expiresAt)}`
                          : ''}
                      </>
                    ) : (
                      'Trạng thái: Chưa cấp liên kết chào mẫu'
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="btn-issue-supplier-portal-token"
                    disabled={busyKey === 'issue-portal-token'}
                    onClick={() => void handleIssuePortalLink()}
                    className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)] hover:opacity-90 disabled:opacity-50"
                  >
                    {busyKey === 'issue-portal-token'
                      ? 'Đang tạo link...'
                      : portalTokenStatus?.hasActiveToken
                        ? 'Đổi link mới'
                        : 'Cấp link chào mẫu Zalo'}
                  </button>

                  {portalTokenStatus?.hasActiveToken ? (
                    <button
                      type="button"
                      data-testid="btn-revoke-supplier-portal-token"
                      disabled={busyKey === 'revoke-portal-token'}
                      onClick={() => void handleRevokePortalLink()}
                      className="rounded-full border border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-600 hover:text-white disabled:opacity-50 dark:text-rose-300"
                    >
                      Thu hồi link
                    </button>
                  ) : null}
                </div>
              </div>

              {issuedPortalLink ? (
                <div
                  data-testid="issued-supplier-portal-link-box"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/35 bg-[var(--adm-surface)] px-3 py-2"
                >
                  <input
                    type="text"
                    readOnly
                    aria-label="Liên kết chào mẫu gửi xưởng"
                    value={issuedPortalLink}
                    className="min-w-0 flex-1 bg-transparent font-mono text-[11px] text-[var(--adm-text)] outline-none"
                  />
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="btn-copy-supplier-portal-link"
                      onClick={() => void handleCopyPortalLink()}
                      className="rounded-full bg-emerald-700 px-3 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800"
                    >
                      Sao chép link gửi xưởng
                    </button>
                    <a
                      href={issuedPortalLink}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[11px] font-medium text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)]"
                    >
                      <ExternalLinkIcon size={12} />
                      Mở thử
                    </a>
                  </div>
                </div>
              ) : null}
            </div>

            {sla ? (
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-2xl border border-[#15803D]/35 bg-[#ECFDF5] p-3">
                  <p className="text-[9.5px] uppercase text-[#15803D]">
                    Giao đúng hẹn
                  </p>
                  <p className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[#15803D]">
                    {sla.onTimeInFullPct ?? 0}%
                  </p>
                </div>
                <div className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-3">
                  <p className="text-[9.5px] uppercase text-[var(--adm-text-muted)]">
                    Giao đủ hàng
                  </p>
                  <p className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[var(--adm-text)]">
                    {sla.fillRatePct ?? 0}%
                  </p>
                </div>
                <div className="rounded-2xl border border-[#C81E1E]/35 bg-[#FEF2F2] p-3">
                  <p className="text-[9.5px] uppercase text-[#C81E1E]">
                    Tỷ lệ hàng lỗi
                  </p>
                  <p className="mt-0.5 font-mono text-lg font-bold tabular-nums text-[#C81E1E]">
                    {sla.defectRatePct ?? 0}%
                  </p>
                </div>
                <div className="rounded-2xl border border-[var(--adm-border-strong)] bg-[var(--adm-text)] p-3 text-[var(--adm-surface)]">
                  <p className="text-[9.5px] uppercase">Đánh giá uy tín</p>
                  <p className="mt-0.5 text-sm font-bold">
                    {SLA_TIER_STYLE[
                      (sla.computedTier || SupplierSlaTier.B) as SupplierSlaTier
                    ]?.label ?? `Hạng ${sla.computedTier ?? 'B'}`}
                  </p>
                </div>
              </div>
            ) : null}

            <AdminModalShell
              open={showAdvancedProfileForm}
              layout="drawer"
              ariaLabel="Sửa hồ sơ pháp lý và ngân hàng xưởng"
              maxWidthClassName="max-w-2xl"
              eyebrow=""
              title={`Hồ sơ pháp lý & ngân hàng — ${selectedSupplier.name}`}
              onClose={() => setShowAdvancedProfileForm(false)}
            >
              <form
                onSubmit={handleSaveProfile}
                className="space-y-3 text-xs"
              >
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block">
                    <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      Loại hình đối soát
                    </span>
                    <select
                      value={supplierTaxType}
                      onChange={(e) =>
                        setSupplierTaxType(e.target.value as SupplierTaxType)
                      }
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs font-medium"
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
                    <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      SĐT Zalo đặt hàng / chốt bảng kê
                    </span>
                    <input
                      type="text"
                      value={zaloPhone}
                      onChange={(e) => setZaloPhone(e.target.value)}
                      placeholder="0901234567"
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono"
                    />
                  </label>

                  <label className="block sm:col-span-2">
                    <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      Ngân hàng nhận chuyển khoản VietQR
                    </span>
                    <select
                      value={bankBin}
                      onChange={(e) => {
                        const nextBin = e.target.value;
                        setBankBin(nextBin);
                        const found = VN_VIETQR_BANKS.find(
                          (b) => b.bin === nextBin,
                        );
                        if (found) setBankName(found.name);
                      }}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-xs"
                    >
                      {VN_VIETQR_BANKS.map((b) => (
                        <option key={b.bin} value={b.bin}>
                          {b.code} — {b.name}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="block">
                    <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      Số tài khoản
                    </span>
                    <input
                      type="text"
                      value={bankAccountNo}
                      onChange={(e) => setBankAccountNo(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono"
                    />
                  </label>

                  <label className="block">
                    <span className="text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                      Chủ tài khoản
                    </span>
                    <input
                      type="text"
                      value={bankAccountHolder}
                      onChange={(e) => setBankAccountHolder(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2"
                    />
                  </label>

                  <details className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-3 sm:col-span-2">
                    <summary className="cursor-pointer font-semibold text-[var(--adm-text)]">
                      Thông tin pháp lý &amp; hợp đồng nâng cao (tùy chọn)
                    </summary>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      <label className="block sm:col-span-2">
                        <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                          Tên đơn vị / Pháp nhân trên chứng từ
                        </span>
                        <input
                          type="text"
                          value={legalName}
                          onChange={(e) => setLegalName(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                          Mã số thuế
                        </span>
                        <input
                          type="text"
                          value={taxCode}
                          onChange={(e) => setTaxCode(e.target.value)}
                          placeholder="0109876543"
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                          Trạng thái xác minh hồ sơ
                        </span>
                        <select
                          value={kycStatus}
                          onChange={(e) =>
                            setKycStatus(e.target.value as SupplierKycStatus)
                          }
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2"
                        >
                          {Object.values(SupplierKycStatus).map((st) => (
                            <option key={st} value={st}>
                              {KYC_STATUS_LABELS_VI[st] ?? st}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block">
                        <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                          Chi nhánh ngân hàng
                        </span>
                        <input
                          type="text"
                          value={bankBranch}
                          onChange={(e) => setBankBranch(e.target.value)}
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                          Số hợp đồng nguyên tắc
                        </span>
                        <input
                          type="text"
                          value={contractNo}
                          onChange={(e) => setContractNo(e.target.value)}
                          placeholder="HD-2026-001"
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono"
                        />
                      </label>
                      <label className="block">
                        <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                          Hạn thanh toán thỏa thuận
                        </span>
                        <select
                          value={paymentTermCode}
                          onChange={(e) =>
                            setPaymentTermCode(
                              e.target.value as SupplierPaymentTermCode,
                            )
                          }
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2"
                        >
                          {Object.values(SupplierPaymentTermCode).map((pt) => (
                            <option key={pt} value={pt}>
                              {formatPaymentTermVi(pt)}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block">
                        <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                          Cam kết giao đúng hẹn (%)
                        </span>
                        <input
                          type="number"
                          min={0}
                          max={100}
                          value={onTimeTargetPct}
                          onChange={(e) =>
                            setOnTimeTargetPct(Number(e.target.value))
                          }
                          className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3 py-2 font-mono tabular-nums"
                        />
                      </label>
                    </div>
                  </details>
                </div>

                {profile?.updatedAt ? (
                  <p className="font-mono text-[10px] text-[var(--adm-text-muted)]">
                    Cập nhật lần cuối: {formatDateTime(profile.updatedAt)}
                  </p>
                ) : null}

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedProfileForm(false)}
                    className="rounded-full border border-[var(--adm-border-strong)] px-4 py-1.5 text-[var(--adm-text-muted)]"
                  >
                    Đóng
                  </button>
                  <button
                    type="submit"
                    disabled={busyKey === 'save-profile'}
                    className="rounded-full bg-[var(--adm-text)] px-5 py-1.5 font-semibold text-[var(--adm-surface)] disabled:opacity-50"
                  >
                    {busyKey === 'save-profile'
                      ? 'Đang lưu...'
                      : 'Lưu thông tin xưởng'}
                  </button>
                </div>
              </form>
            </AdminModalShell>
          </section>

          {/* Right: Visual Garment Pricing Table + Slide-Over Bulk Tier Drawer */}
          <section className="space-y-4 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-6 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--adm-border)] pb-3">
              <div>
                <p className="ledger-eyebrow text-[var(--adm-text-muted)]">
                  Đơn giá nhập sỉ tự động áp dụng khi lên đơn đặt xưởng
                </p>
                <h4 className="font-editorial mt-0.5 text-2xl text-[var(--adm-text)]">
                  Bảng giá nhập theo số lượng (
                  {activeCatalogProductCount > 0
                    ? `${activeCatalogProductCount} mẫu · ${activeCatalog.length} SKU`
                    : `${activeCatalog.length} SKU`}
                  )
                </h4>
              </div>
              {showCostData ? (
                <button
                  type="button"
                  data-testid="btn-toggle-supplier-price-form"
                  onClick={() => setShowPriceTierForm(true)}
                  className="rounded-full bg-[var(--adm-text)] px-3.5 py-1.5 text-[11px] font-medium text-[var(--adm-surface)]"
                >
                  + Cập nhật bậc giá sỉ
                </button>
              ) : null}
            </div>

            <AdminModalShell
              open={Boolean(showCostData && showPriceTierForm)}
              layout="drawer"
              ariaLabel="Cập nhật bậc giá sỉ theo số lượng"
              maxWidthClassName="max-w-xl"
              eyebrow=""
              title={`Cập nhật bậc giá sỉ — ${selectedSupplier.name}`}
              onClose={() => setShowPriceTierForm(false)}
            >
              <form
                onSubmit={handleUpsertCatalog}
                className="space-y-3 text-xs"
              >
                <div className="grid gap-2.5 sm:grid-cols-2">
                  <label className="block sm:col-span-2">
                    <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                      Chọn sản phẩm / biến thể
                    </span>
                    <select
                      value={catSkuId}
                      onChange={(e) => setCatSkuId(e.target.value)}
                      required
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 text-xs"
                    >
                      {uniqueSkus.map((s) => {
                        const display = formatHumanSkuDisplay(
                          s.skuId,
                          skuLookupMap,
                          s.skuCode,
                        );
                        return (
                          <option key={s.skuId} value={s.skuId}>
                            {display.fullLabel} · Tồn hiện tại: {s.availableQty}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                      Mã gọi riêng tại xưởng (nếu có)
                    </span>
                    <input
                      type="text"
                      value={catSupplierSkuCode}
                      onChange={(e) => setCatSupplierSkuCode(e.target.value)}
                      placeholder="VD: AO-LUA-M"
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                      Số lượng đặt tối thiểu (chiếc)
                    </span>
                    <input
                      type="number"
                      min={1}
                      value={catMinQty}
                      onChange={(e) => setCatMinQty(Number(e.target.value))}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono tabular-nums"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                      Đơn giá nhập cơ bản (₫)
                    </span>
                    <input
                      type="number"
                      min={0}
                      step={5000}
                      value={catBaseCost}
                      onChange={(e) => setCatBaseCost(Number(e.target.value))}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono tabular-nums"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                      Thời gian may / giao (ngày)
                    </span>
                    <input
                      type="number"
                      min={1}
                      value={catLeadDays}
                      onChange={(e) => setCatLeadDays(Number(e.target.value))}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-1.5 font-mono tabular-nums"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                      Mốc sỉ 1: Từ SL / Giá ưu đãi (₫)
                    </span>
                    <div className="mt-1 flex gap-1.5">
                      <input
                        type="number"
                        min={1}
                        value={catTier1Min}
                        onChange={(e) => setCatTier1Min(Number(e.target.value))}
                        className="w-20 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1.5 font-mono tabular-nums"
                      />
                      <input
                        type="number"
                        min={0}
                        step={5000}
                        value={catTier1Cost}
                        onChange={(e) =>
                          setCatTier1Cost(Number(e.target.value))
                        }
                        className="flex-1 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1.5 font-mono tabular-nums"
                      />
                    </div>
                  </label>
                  <label className="block">
                    <span className="text-[10px] uppercase text-[var(--adm-text-muted)]">
                      Mốc sỉ 2: Từ SL / Giá ưu đãi (₫)
                    </span>
                    <div className="mt-1 flex gap-1.5">
                      <input
                        type="number"
                        min={1}
                        value={catTier2Min}
                        onChange={(e) => setCatTier2Min(Number(e.target.value))}
                        className="w-20 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1.5 font-mono tabular-nums"
                      />
                      <input
                        type="number"
                        min={0}
                        step={5000}
                        value={catTier2Cost}
                        onChange={(e) =>
                          setCatTier2Cost(Number(e.target.value))
                        }
                        className="flex-1 rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-1.5 font-mono tabular-nums"
                      />
                    </div>
                  </label>
                </div>
                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowPriceTierForm(false)}
                    className="rounded-full border border-[var(--adm-border-strong)] px-3.5 py-1.5 text-[11px] text-[var(--adm-text-muted)]"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    disabled={busyKey === 'upsert-catalog'}
                    className="rounded-full bg-[var(--adm-text)] px-4 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)]"
                  >
                    {busyKey === 'upsert-catalog'
                      ? 'Đang lưu...'
                      : 'Lưu bảng giá mẫu'}
                  </button>
                </div>
              </form>
            </AdminModalShell>

            {activeCatalog.length === 0 ? (
              <p className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-6 text-center text-[var(--adm-text-muted)]">
                Chưa thiết lập giá nhập theo số lượng cho xưởng này.
              </p>
            ) : (
              <div className="overflow-x-auto w-full rounded-xl border border-[var(--adm-border)]">
                <table className="w-full min-w-[520px] text-left text-xs">
                  <thead className="border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[10px] uppercase tracking-[0.12em] text-[var(--adm-text-muted)]">
                    <tr>
                      <th className="px-3.5 py-2.5">Sản phẩm · Màu · Size</th>
                      <th className="whitespace-nowrap px-3 py-2.5 text-right">
                        Đặt tối thiểu
                      </th>
                      {showCostData ? (
                        <th className="whitespace-nowrap px-3.5 py-2.5 text-right">
                          Giá nhập &amp; Ưu đãi sỉ
                        </th>
                      ) : null}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--adm-border)]">
                    {catalogPag.paginatedItems.map((item) => (
                      <tr
                        key={item.id || `${item.supplierId}-${item.skuId}`}
                        className="hover:bg-[var(--adm-surface-subtle)]"
                      >
                        <td className="px-3.5 py-2.5 align-top">
                          <SkuVisualCell
                            skuId={item.skuId}
                            skuCode={item.skuCode}
                            skuLookupMap={skuLookupMap}
                            compact
                          />
                        </td>
                        <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-mono tabular-nums">
                          <p className="font-semibold text-[var(--adm-text)]">
                            ≥ {item.moq} chiếc
                          </p>
                          <p className="text-[10.5px] text-[var(--adm-text-muted)]">
                            ~{item.leadTimeDays} ngày
                          </p>
                        </td>
                        {showCostData ? (
                          <td className="whitespace-nowrap px-3.5 py-2.5 text-right align-top font-mono tabular-nums">
                            {typeof item.baseUnitCostVnd === 'number' ? (
                              <p className="font-bold text-[var(--adm-text)]">
                                {FORMAT_VND(item.baseUnitCostVnd)}
                              </p>
                            ) : null}
                            {item.priceTiers.length > 0 ? (
                              <div className="mt-1 flex flex-wrap justify-end gap-1 text-[10px]">
                                {item.priceTiers.map((tier, idx) => (
                                  <span
                                    key={tier.id || idx}
                                    className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-0.5 text-[var(--adm-text-muted)]"
                                  >
                                    ≥{tier.minQty}:{' '}
                                    <strong className="text-[#15803D]">
                                      {FORMAT_VND(tier.unitCostVnd)}
                                    </strong>
                                  </span>
                                ))}
                              </div>
                            ) : null}
                          </td>
                        ) : null}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <PaginationBar
              page={catalogPag.page}
              pageSize={catalogPag.pageSize}
              totalItems={catalogPag.totalItems}
              onPageChange={catalogPag.setPage}
              onPageSizeChange={catalogPag.setPageSize}
              pageSizeOptions={catalogPag.pageSizeOptions}
              itemLabel="mẫu sản phẩm"
              compact
              className="rounded-2xl border border-[var(--adm-border)]"
            />
          </section>
        </div>
      ) : null}
    </div>
  );
}
