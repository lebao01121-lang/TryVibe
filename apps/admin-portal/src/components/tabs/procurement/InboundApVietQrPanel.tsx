'use client';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import {
  MediaAssetType,
  parseSupplierEinvoiceXml,
  SupplierInvoiceDocType,
  SupplierInvoiceMatchStatus,
  SupplierPayableStatus,
  SupplierPaymentType,
  SupplierTaxType,
  validateVietnamTaxCode,
  type MediaAssetDto,
  type PayableVietQrDTO,
  type SupplierInvoiceDTO,
  type SupplierKycProfileDTO,
  type SupplierPaymentInstallmentDTO,
  type ThreeWayMatchResult,
  type ZaloDocumentFormat,
} from '@atelier/contracts';
import {
  adminFetch,
  adminFetchBlob,
  extractList,
  normalizeAdminMediaUrl,
  triggerBlobDownload,
} from '@/lib/api-client';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { AdminModalShell } from '../../AdminModalShell';
import { emitPortalToast } from '../../PortalToastBanner';
import {
  FORMAT_VND,
  PAYABLE_STATUS_LABELS_VI,
  PAYABLE_STATUS_STYLE,
  SUPPLIER_TAX_TYPE_BADGES,
  formatDateTime,
  uploadProcurementPhotoToMinio,
  type ExtendedPayable,
  type ExtendedPurchaseOrder,
  type ExtendedSupplier,
} from './procurement-utils';
import {
  buildInternalStatementExportUrl,
  buildInternalStatementFilename,
  buildSupplierPaymentPayload,
  resolveMinioUploadedProofAsset,
} from './procurement-wave2-utils';

/**
 * Encodes a raw VietQR SVG string into a safe `data:image/svg+xml` URI for
 * `<img src=...>` rendering without raw HTML injection.
 */
export function encodeSafeVietQrSvgDataUri(
  rawSvg: string | null | undefined,
): string | null {
  if (typeof rawSvg !== 'string') return null;
  const trimmed = rawSvg.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('<svg') || trimmed.startsWith('<?xml')) {
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`;
  }
  return null;
}

const PAYMENT_TYPE_LABELS_VI: Record<string, string> = {
  [SupplierPaymentType.DEPOSIT]: 'Đặt cọc đơn hàng',
  [SupplierPaymentType.INSTALLMENT]: 'Thanh toán theo đợt',
  [SupplierPaymentType.FINAL_SETTLEMENT]: 'Tất toán phần còn lại',
};

interface ThreeWayMatchBadgeMeta {
  matched: boolean;
  varianceVnd: number;
  poTotalVnd: number | null;
  grnAcceptedValueVnd: number | null;
  invoiceSubtotalVnd: number | null;
  label: string;
  cls: string;
}

function resolveThreeWayMatchBadge(
  inv?: SupplierInvoiceDTO | null,
  direct?: ThreeWayMatchResult | null,
): ThreeWayMatchBadgeMeta | null {
  const rawVar =
    direct ??
    (inv?.matchVariance && typeof inv.matchVariance === 'object'
      ? (inv.matchVariance as Record<string, unknown>)
      : null);
  const rawStatus = direct?.matchStatus ?? inv?.matchStatus ?? null;
  if (!rawVar && !rawStatus) return null;

  const varianceVnd =
    typeof rawVar?.varianceVnd === 'number' ? rawVar.varianceVnd : 0;
  const poTotalVnd =
    typeof rawVar?.poTotalVnd === 'number' ? rawVar.poTotalVnd : null;
  const grnAcceptedValueVnd =
    typeof rawVar?.grnAcceptedValueVnd === 'number'
      ? rawVar.grnAcceptedValueVnd
      : null;
  const invoiceSubtotalVnd =
    typeof rawVar?.invoiceSubtotalVnd === 'number'
      ? rawVar.invoiceSubtotalVnd
      : null;
  const matched =
    typeof rawVar?.matched === 'boolean'
      ? rawVar.matched
      : rawStatus === SupplierInvoiceMatchStatus.MATCHED && varianceVnd === 0;

  if (matched) {
    return {
      matched: true,
      varianceVnd,
      poTotalVnd,
      grnAcceptedValueVnd,
      invoiceSubtotalVnd,
      label: 'Đối chiếu 3 bên: Khớp đơn · Hàng nhận · Hóa đơn',
      cls: 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]',
    };
  }
  const signedVar =
    varianceVnd > 0 ? `+${FORMAT_VND(varianceVnd)}` : FORMAT_VND(varianceVnd);
  return {
    matched: false,
    varianceVnd,
    poTotalVnd,
    grnAcceptedValueVnd,
    invoiceSubtotalVnd,
    label: `Đối chiếu chứng từ: Lệch ${signedVar}`,
    cls: 'border-[#B45309]/40 bg-[#FFFBEB] text-[#B45309]',
  };
}

export interface InboundApVietQrPanelProps {
  suppliers: readonly ExtendedSupplier[];
  purchaseOrders: readonly ExtendedPurchaseOrder[];
  payables: readonly ExtendedPayable[];
  focusedPayableFilter?: {
    token: number;
    query: string;
    autoOpenVietQr?: boolean;
  } | null;
  showCostData: boolean;
  onRefresh: () => Promise<void>;
}

export function InboundApVietQrPanel({
  suppliers,
  purchaseOrders,
  payables,
  focusedPayableFilter,
  showCostData,
  onRefresh,
}: InboundApVietQrPanelProps) {
  const [invoices, setInvoices] = useState<SupplierInvoiceDTO[]>([]);
  const [lastMatchResult, setLastMatchResult] =
    useState<ThreeWayMatchResult | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);
  const [apSearchQuery, setApSearchQuery] = useState('');
  const [activeApView, setActiveApView] = useState<'PAYABLES' | 'INVOICES'>(
    'PAYABLES',
  );

  // Optional VAT Enterprise Invoice Form (+ TT 78 XML auto-parser + photo upload)
  const [showVatForm, setShowVatForm] = useState(false);
  const [vatPoId, setVatPoId] = useState('');
  const [vatInvoiceNo, setVatInvoiceNo] = useState('');
  const [vatSymbol, setVatSymbol] = useState('1C26TAA');
  const [vatDate, setVatDate] = useState(() =>
    new Date().toISOString().slice(0, 10),
  );
  const [vatTaxCode, setVatTaxCode] = useState('');
  const [vatSubtotal, setVatSubtotal] = useState(0);
  const [vatRatePct, setVatRatePct] = useState(8);
  const [vatPdfUrl, setVatPdfUrl] = useState('');
  const [uploadingVatPdf, setUploadingVatPdf] = useState(false);
  const [vatXmlUrl, setVatXmlUrl] = useState('');
  const [vatXmlContent, setVatXmlContent] = useState('');
  const [vatXmlCheck, setVatXmlCheck] = useState<{
    valid: boolean;
    summary: string;
    errors: string[];
  } | null>(null);

  // Dynamic VietQR + UNC Payment Advice Modal
  const [vietQrModal, setVietQrModal] = useState<{
    payable: ExtendedPayable;
    qr: PayableVietQrDTO | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [installments, setInstallments] = useState<
    SupplierPaymentInstallmentDTO[]
  >([]);
  const [payAmount, setPayAmount] = useState(0);
  const [payType, setPayType] = useState<SupplierPaymentType>(
    SupplierPaymentType.FINAL_SETTLEMENT,
  );
  const [payBankRef, setPayBankRef] = useState('');
  const [payProofImageUrl, setPayProofImageUrl] = useState('');
  const [payProofObjectKey, setPayProofObjectKey] = useState<string | null>(
    null,
  );
  const [uploadingProof, setUploadingProof] = useState(false);
  const [proofUploadError, setProofUploadError] = useState<string | null>(null);
  const [payNote, setPayNote] = useState('');

  const lastFocusedTokenRef = useRef<number | null>(null);

  const supplierMap = useMemo(() => {
    const map = new Map<string, ExtendedSupplier>();
    for (const s of suppliers) map.set(s.id, s);
    return map;
  }, [suppliers]);

  const invoiceLookup = useMemo(() => {
    const byId = new Map<string, SupplierInvoiceDTO>();
    const byPoId = new Map<string, SupplierInvoiceDTO>();
    for (const inv of invoices) {
      byId.set(inv.id, inv);
      if (inv.poId && !byPoId.has(inv.poId)) {
        byPoId.set(inv.poId, inv);
      }
    }
    return { byId, byPoId };
  }, [invoices]);

  const loadFinanceDocs = useCallback(async () => {
    const invRes = await adminFetch<unknown>(
      '/api/v1/admin/procurement/invoices',
    );
    if (invRes.ok) {
      setInvoices(
        extractList<SupplierInvoiceDTO>(invRes.data, ['items', 'invoices']),
      );
    }
  }, []);

  useEffect(() => {
    void loadFinanceDocs();
  }, [loadFinanceDocs]);

  useEffect(() => {
    if (!vietQrModal) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (busyKey === 'pay-submit' || uploadingProof) return;
      setVietQrModal(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [vietQrModal, busyKey, uploadingProof]);

  const openVietQrPayoutModal = useCallback(
    async (payable: ExtendedPayable) => {
      const balance =
        payable.balanceDueVnd ??
        Math.max(
          0,
          payable.amountPayableVnd -
            (payable.depositDeductedVnd ?? 0) -
            (payable.debitOffsetVnd ?? 0) -
            (payable.paidAmountVnd ?? 0),
        );
      setPayAmount(balance);
      setPayType(SupplierPaymentType.FINAL_SETTLEMENT);
      setPayBankRef(`VCB-${Date.now().toString().slice(-6)}`);
      setPayProofImageUrl('');
      setPayProofObjectKey(null);
      setUploadingProof(false);
      setProofUploadError(null);
      setPayNote(`Thanh toán ${payable.poNumber || payable.id}`);
      setVietQrModal({ payable, qr: null, loading: true, error: null });

      const [qrRes, instRes] = await Promise.all([
        adminFetch<PayableVietQrDTO>(
          `/api/v1/admin/procurement/payables/${encodeURIComponent(payable.id)}/vietqr`,
        ),
        adminFetch<unknown>(
          `/api/v1/admin/procurement/payables/${encodeURIComponent(payable.id)}/installments`,
        ),
      ]);

      if (instRes.ok) {
        setInstallments(
          extractList<SupplierPaymentInstallmentDTO>(instRes.data, [
            'items',
            'installments',
          ]),
        );
      } else {
        setInstallments([]);
      }

      if (qrRes.ok && qrRes.data) {
        setPayAmount(qrRes.data.amountVnd || balance);
        setVietQrModal({
          payable,
          qr: qrRes.data,
          loading: false,
          error: null,
        });
      } else {
        setVietQrModal({
          payable,
          qr: null,
          loading: false,
          error:
            qrRes.error?.message ||
            'Không thể tạo mã VietQR (vui lòng điền số tài khoản ngân hàng của xưởng tại Tab 5 Danh bạ Xưởng).',
        });
      }
    },
    [],
  );

  useEffect(() => {
    if (
      !focusedPayableFilter ||
      lastFocusedTokenRef.current === focusedPayableFilter.token
    ) {
      return;
    }
    lastFocusedTokenRef.current = focusedPayableFilter.token;
    const q = focusedPayableFilter.query.trim();
    setApSearchQuery(q);
    if (focusedPayableFilter.autoOpenVietQr && q) {
      const qLower = q.toLowerCase();
      const matched = payables.find((p) => {
        const isPaid =
          p.status === SupplierPayableStatus.PAID ||
          (p.balanceDueVnd ?? p.amountPayableVnd) <= 0;
        if (isPaid) return false;
        return (
          (p.grnNumber || '').toLowerCase() === qLower ||
          (p.poNumber || '').toLowerCase() === qLower
        );
      });
      if (matched) {
        void openVietQrPayoutModal(matched);
      }
    }
  }, [focusedPayableFilter, payables, openVietQrPayoutModal]);

  const handleVatPoSelected = async (nextPoId: string) => {
    setVatPoId(nextPoId);
    if (!nextPoId) return;
    const selectedPo = purchaseOrders.find((p) => p.id === nextPoId);
    if (!selectedPo) return;

    // Auto-fill vatSubtotal from GRN accepted payable amount or PO accepted/ordered cost
    const poPayables = payables.filter(
      (pay) =>
        pay.poId === nextPoId ||
        (pay.poNumber && pay.poNumber === selectedPo.poNumber),
    );
    const payableGross = poPayables.reduce(
      (sum, pay) => sum + (pay.amountPayableVnd ?? 0),
      0,
    );
    const itemAcceptedTotal = selectedPo.items.reduce((sum, it) => {
      const qty = it.acceptedQty > 0 ? it.acceptedQty : it.orderedQty;
      return sum + qty * (it.unitCostVnd ?? 0);
    }, 0);
    const computedSubtotal =
      payableGross > 0
        ? payableGross
        : (selectedPo.totalCostVnd ?? itemAcceptedTotal);
    if (computedSubtotal > 0) {
      setVatSubtotal(Math.round(computedSubtotal));
    }

    // Auto-fill vatTaxCode from supplier directory or supplier profile
    const sup = supplierMap.get(selectedPo.supplierId);
    if (sup?.taxCode?.trim()) {
      setVatTaxCode(sup.taxCode.trim());
      return;
    }
    const profRes = await adminFetch<SupplierKycProfileDTO>(
      `/api/v1/admin/procurement/suppliers/${encodeURIComponent(selectedPo.supplierId)}/profile`,
    );
    if (profRes.ok && profRes.data?.taxCode?.trim()) {
      setVatTaxCode(profRes.data.taxCode.trim());
    }
  };

  const handleXmlFilePicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setVatXmlContent(text);
      setVatXmlUrl(file.name);
      const parsed = parseSupplierEinvoiceXml(text);
      if (parsed.invoiceNumber) setVatInvoiceNo(parsed.invoiceNumber);
      if (parsed.invoiceSymbol) setVatSymbol(parsed.invoiceSymbol);
      if (parsed.invoiceDate) setVatDate(parsed.invoiceDate.slice(0, 10));
      if (parsed.sellerTaxCode) setVatTaxCode(parsed.sellerTaxCode);
      if (parsed.subtotalVnd !== null) {
        setVatSubtotal(Math.max(0, Math.round(parsed.subtotalVnd)));
      }
      if (
        parsed.vatRatePct !== null &&
        [0, 5, 8, 10].includes(parsed.vatRatePct)
      ) {
        setVatRatePct(parsed.vatRatePct);
      }
      setVatXmlCheck({
        valid: parsed.valid,
        summary: parsed.valid
          ? `Đã đọc XML hóa đơn điện tử hợp lệ · MST ${parsed.sellerTaxCode || '—'} · Số ${parsed.invoiceSymbol || ''}-${parsed.invoiceNumber || ''} · Tiền hàng ${FORMAT_VND(parsed.subtotalVnd ?? 0)} + VAT ${FORMAT_VND(parsed.vatAmountVnd ?? 0)}`
          : `Tệp XML chưa đúng định dạng (${parsed.errors.length} điểm cần kiểm tra)`,
        errors: parsed.errors,
      });
    } catch (error: unknown) {
      setVatXmlCheck({
        valid: false,
        summary: 'Không thể đọc tệp XML đã chọn.',
        errors: [error instanceof Error ? error.message : String(error)],
      });
    }
  };

  const handleVatPhotoFileSelected = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setUploadingVatPdf(true);
    const uploaded = await uploadProcurementPhotoToMinio(
      file,
      MediaAssetType.PAYMENT_ADVICE,
    );
    setUploadingVatPdf(false);
    if (!uploaded.ok) {
      setFeedback({ kind: 'error', message: uploaded.error });
      return;
    }
    setVatPdfUrl(uploaded.url);
    emitPortalToast({
      kind: 'success',
      message: `Đã đính kèm ảnh chụp hóa đơn "${file.name}".`,
    });
  };

  const handleSubmitVatInvoice = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!vatPoId || (!vatInvoiceNo.trim() && !vatXmlContent.trim())) return;
    if (vatTaxCode.trim()) {
      const mstCheck = validateVietnamTaxCode(vatTaxCode);
      if (!mstCheck.valid) {
        setFeedback({
          kind: 'error',
          message:
            mstCheck.error ||
            'Mã số thuế người bán (MST) không hợp lệ theo chuẩn Việt Nam.',
        });
        return;
      }
    }
    setBusyKey('submit-vat');
    setFeedback(null);
    const vatAmt = Math.round((vatSubtotal * vatRatePct) / 100);
    const res = await adminFetch<{
      invoice: SupplierInvoiceDTO;
      matchResult: ThreeWayMatchResult;
    }>('/api/v1/admin/procurement/invoices', {
      method: 'POST',
      body: JSON.stringify({
        poId: vatPoId,
        docType: SupplierInvoiceDocType.VAT_INVOICE,
        invoiceNumber: vatInvoiceNo.trim() || undefined,
        invoiceSymbol: vatSymbol.trim() || null,
        invoiceDate: vatDate || undefined,
        taxCode: vatTaxCode.trim() || null,
        subtotalVnd: Math.max(0, Number(vatSubtotal) || 0),
        vatRatePct: Math.max(0, Number(vatRatePct) || 0),
        vatAmountVnd: vatAmt,
        totalAmountVnd: Math.max(0, Number(vatSubtotal) || 0) + vatAmt,
        pdfFileUrl: vatPdfUrl.trim() || null,
        xmlFileUrl: vatXmlUrl.trim() || null,
        xmlContent: vatXmlContent.trim() || null,
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Lưu hóa đơn VAT đầu vào thất bại.',
      });
      return;
    }
    if (res.data?.matchResult) {
      setLastMatchResult(res.data.matchResult);
    }
    const matchBadge = resolveThreeWayMatchBadge(
      res.data?.invoice,
      res.data?.matchResult,
    );
    const msg = `Đã lưu hóa đơn VAT đầu vào ${res.data?.invoice.invoiceNumber || vatInvoiceNo}${matchBadge ? ` (${matchBadge.label})` : ''} — sẵn sàng quét VietQR thanh toán!`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    setShowVatForm(false);
    setVatXmlContent('');
    setVatXmlCheck(null);
    setVatPdfUrl('');
    await Promise.all([loadFinanceDocs(), onRefresh()]);
  };

  const handleGenerateHouseholdStatement = async (payable: ExtendedPayable) => {
    if (!payable.poId) return;
    setBusyKey(`stmt-hh-${payable.id}`);
    setFeedback(null);
    const res = await adminFetch<{
      invoice: SupplierInvoiceDTO;
      matchResult: ThreeWayMatchResult;
    }>('/api/v1/admin/procurement/invoices/internal-statement', {
      method: 'POST',
      body: JSON.stringify({
        poId: payable.poId,
        grnId: payable.grnId,
        autoApprove: true,
      }),
    });
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message || 'Không thể tạo Bảng kê tiền hàng cho xưởng.',
      });
      return;
    }
    if (res.data?.matchResult) {
      setLastMatchResult(res.data.matchResult);
    }
    const matchBadge = resolveThreeWayMatchBadge(
      res.data?.invoice,
      res.data?.matchResult,
    );
    const msg = `Đã lập Bảng kê tiền hàng ${res.data?.invoice.invoiceNumber} (0% VAT${matchBadge ? ` · ${matchBadge.label}` : ''}) — sẵn sàng gửi Zalo và quét VietQR!`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    await Promise.all([loadFinanceDocs(), onRefresh()]);
  };

  const handleDownloadStatement = async (
    inv: SupplierInvoiceDTO,
    format: ZaloDocumentFormat = 'pdf',
  ) => {
    const busyToken = format === 'png' ? `png-${inv.id}` : `pdf-${inv.id}`;
    setBusyKey(busyToken);
    const res = await adminFetchBlob(
      buildInternalStatementExportUrl(inv.id, format),
      format === 'png'
        ? { headers: { Accept: 'image/png, application/octet-stream, */*' } }
        : {},
    );
    setBusyKey(null);
    if (!res.ok || !res.data) {
      setFeedback({
        kind: 'error',
        message:
          res.error?.message ||
          (format === 'png'
            ? 'Không thể tải Ảnh PNG Bảng kê đối soát Zalo.'
            : 'Không thể tải PDF Bảng kê đối soát.'),
      });
      return;
    }
    triggerBlobDownload(
      res.data,
      buildInternalStatementFilename(inv.invoiceNumber, format),
    );
    if (format === 'png') {
      emitPortalToast({
        kind: 'success',
        message: `Đã tải Ảnh PNG Bảng kê ${inv.invoiceNumber} — sẵn sàng gửi thẳng nhóm Zalo xưởng.`,
      });
    }
  };

  const handlePaymentProofFileSelected = async (
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const allowedTypes = ['image/png', 'image/jpeg', 'image/webp'];
    if (!allowedTypes.includes(file.type)) {
      setProofUploadError(
        'Chỉ hỗ trợ ảnh chụp chuyển khoản định dạng PNG, JPEG hoặc WebP.',
      );
      event.target.value = '';
      return;
    }

    setUploadingProof(true);
    setProofUploadError(null);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('assetType', MediaAssetType.PAYMENT_ADVICE);

      const res = await adminFetch<
        MediaAssetDto & { url?: string; assetId?: string; objectKey?: string }
      >('/api/v1/admin/media/upload', {
        method: 'POST',
        timeoutMs: 60_000,
        body: fd,
      });

      if (!res.ok || !res.data) {
        setProofUploadError(
          res.error?.message || 'Đính kèm ảnh chụp chuyển khoản thất bại.',
        );
        return;
      }

      const resolved = resolveMinioUploadedProofAsset(res.data);
      if (!resolved.url) {
        setProofUploadError(
          'Hệ thống chưa nhận được đường dẫn ảnh chụp chuyển khoản.',
        );
        return;
      }

      setPayProofImageUrl(resolved.url);
      setPayProofObjectKey(resolved.objectKey);
      emitPortalToast({
        kind: 'success',
        message: `Đã đính kèm ảnh chụp chuyển khoản "${file.name}".`,
      });
    } catch (err) {
      setProofUploadError(
        err instanceof Error
          ? err.message
          : 'Lỗi kết nối khi tải ảnh chụp chuyển khoản.',
      );
    } finally {
      setUploadingProof(false);
      event.target.value = '';
    }
  };

  const handlePaySubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!vietQrModal?.payable || uploadingProof) return;
    setBusyKey('pay-submit');
    const payload = buildSupplierPaymentPayload({
      amountVnd: payAmount,
      paymentType: payType,
      bankReference: payBankRef,
      paymentProofImageUrl: payProofImageUrl,
      paymentAdviceUrl: payProofImageUrl,
      paymentProofObjectKey: payProofObjectKey,
      note: payNote,
    });
    const res = await adminFetch(
      `/api/v1/admin/procurement/payables/${encodeURIComponent(vietQrModal.payable.id)}/pay`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    );
    setBusyKey(null);
    if (!res.ok) {
      setFeedback({
        kind: 'error',
        message: res.error?.message || 'Ghi nhận thanh toán thất bại.',
      });
      return;
    }
    const msg = `Đã ghi nhận thanh toán cho xưởng (${payBankRef}) — công nợ và uy tín xưởng đã được cập nhật!`;
    setFeedback({ kind: 'success', message: msg });
    emitPortalToast({ kind: 'success', message: msg });
    setVietQrModal(null);
    await onRefresh();
  };

  const filteredPayables = useMemo(() => {
    const q = apSearchQuery.trim().toLowerCase();
    if (!q) return payables;
    return payables.filter((pay) => {
      const sup = supplierMap.get(pay.supplierId);
      return [
        pay.poNumber ?? '',
        pay.grnNumber ?? '',
        sup?.name ?? '',
        sup?.code ?? '',
      ]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [payables, apSearchQuery, supplierMap]);

  const payablesPag = usePagination(filteredPayables, {
    defaultPageSize: 15,
    pageSizeOptions: [10, 15, 20, 50, 100],
    resetDeps: [filteredPayables.length, apSearchQuery],
  });
  const invoicesPag = usePagination(invoices, {
    defaultPageSize: 10,
    pageSizeOptions: [10, 20, 50, 100],
    resetDeps: [invoices.length],
  });
  const installmentsPag = usePagination(installments, {
    defaultPageSize: 10,
    resetDeps: [vietQrModal?.payable.id],
  });

  return (
    <div data-testid="inbound-ap-vietqr-panel" className="space-y-6">
      {feedback ? (
        <p
          role="status"
          className={`rounded-2xl border px-4 py-2.5 text-xs ${
            feedback.kind === 'success'
              ? 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]'
              : 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]'
          }`}
        >
          {feedback.message}
        </p>
      ) : null}

      {lastMatchResult ? (
        (() => {
          const badge = resolveThreeWayMatchBadge(null, lastMatchResult);
          return badge ? (
            <div
              data-testid="ap-three-way-match-banner"
              className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3 text-xs ${badge.cls}`}
            >
              <div className="space-y-0.5">
                <p className="font-semibold">{badge.label}</p>
                {showCostData ? (
                  <p className="font-mono text-[11px] tabular-nums">
                    Đơn đặt: {FORMAT_VND(lastMatchResult.poTotalVnd)} · Hàng
                    nhận đạt:{' '}
                    {FORMAT_VND(lastMatchResult.grnAcceptedValueVnd)} · Chứng từ
                    (chưa VAT): {FORMAT_VND(lastMatchResult.invoiceSubtotalVnd)}{' '}
                    · Lệch SL: {lastMatchResult.qtyVariance} sp
                  </p>
                ) : null}
                {lastMatchResult.reasons.length > 0 ? (
                  <p className="text-[11px]">
                    {lastMatchResult.reasons.join(' · ')}
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setLastMatchResult(null)}
                className="rounded-full border border-current/35 px-2.5 py-0.5 text-[10.5px] font-semibold"
              >
                Ẩn
              </button>
            </div>
          ) : null;
        })()
      ) : null}

      {/* SECTION 1: SUPPLIER PAYABLES & 1-CLICK VIETQR (1 TABLE AT A TIME + VAT DRAWER) */}
      <section className="rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-medium text-[var(--adm-text-muted)]">
              Tự động tính số tiền cần trả = Tiền hàng đẹp đã nhận − Tiền cọc đã
              đưa − Tiền đồ lỗi trả xưởng
            </p>
            <h3 className="font-editorial mt-1 text-2xl text-[var(--adm-text)]">
              Thanh Toán Tiền Hàng Cho Xưởng · Quét Mã VietQR (
              {filteredPayables.length})
            </h3>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={apSearchQuery}
              onChange={(e) => setApSearchQuery(e.target.value)}
              placeholder="Tìm mã đơn, phiếu nhận, tên xưởng..."
              className="w-56 rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] px-3.5 py-1.5 text-xs text-[var(--adm-text)]"
            />
            <button
              type="button"
              data-testid="btn-open-vat-invoice-drawer"
              onClick={() => setShowVatForm(true)}
              className="rounded-full border border-[#1D4ED8]/35 bg-[#EFF6FF] px-4 py-2 text-xs font-semibold text-[#1D4ED8]"
            >
              + Lưu hóa đơn đầu vào
            </button>
          </div>
        </div>

        <div
          role="tablist"
          aria-label="Chế độ xem công nợ và chứng từ xưởng"
          className="mt-3.5 inline-flex flex-wrap gap-1.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-1 text-xs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeApView === 'PAYABLES'}
            onClick={() => setActiveApView('PAYABLES')}
            className={`rounded-lg px-3.5 py-1.5 font-semibold transition-colors ${
              activeApView === 'PAYABLES'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs'
                : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
            }`}
          >
            1. Công nợ chờ thanh toán VietQR ({filteredPayables.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeApView === 'INVOICES'}
            onClick={() => setActiveApView('INVOICES')}
            className={`rounded-lg px-3.5 py-1.5 font-semibold transition-colors ${
              activeApView === 'INVOICES'
                ? 'bg-[var(--adm-text)] text-[var(--adm-surface)] shadow-xs'
                : 'text-[var(--adm-text-muted)] hover:text-[var(--adm-text)]'
            }`}
          >
            2. Hóa đơn VAT &amp; Bảng kê đã lưu ({invoices.length})
          </button>
        </div>

        {/* Optional VAT Invoice Slide-Over Drawer */}
        <AdminModalShell
          open={showVatForm}
          layout="drawer"
          ariaLabel="Lưu hóa đơn đầu vào VAT"
          maxWidthClassName="max-w-2xl"
          eyebrow=""
          title="Lưu hóa đơn điện tử VAT đầu vào"
          onClose={() => setShowVatForm(false)}
        >
          <form
            onSubmit={(e) => void handleSubmitVatInvoice(e)}
            className="grid gap-3 text-xs sm:grid-cols-2"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-dashed border-[#1D4ED8]/35 bg-[var(--adm-surface-subtle)] px-3 py-2.5 sm:col-span-2">
              <div>
                <p className="font-semibold text-[#1D4ED8]">
                  Nhập nhanh Hóa đơn Điện tử Đầu vào (tự điền Mã số thuế &amp;
                  tiền hàng khi chọn đơn hoặc tải tệp .XML)
                </p>
                <p className="text-[11px] text-[var(--adm-text-muted)]">
                  Dành cho nhà cung cấp là doanh nghiệp có xuất hóa đơn đỏ VAT.
                  Xưởng gia công / hộ kinh doanh nhỏ không cần bước này.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="cursor-pointer rounded-full border border-[#1D4ED8]/35 bg-[#EFF6FF] px-3.5 py-1.5 font-semibold text-[#1D4ED8] hover:bg-[#DBEAFE]">
                  Chọn tệp .XML hóa đơn
                  <input
                    type="file"
                    accept=".xml,text/xml,application/xml"
                    data-testid="procurement-vat-xml-file-input"
                    onChange={(e) => void handleXmlFilePicked(e)}
                    className="hidden"
                  />
                </label>
                <label className="cursor-pointer rounded-full border border-[#15803D]/35 bg-[#ECFDF5] px-3.5 py-1.5 font-semibold text-[#15803D] hover:bg-[#D1FAE5]">
                  {uploadingVatPdf
                    ? 'Đang tải...'
                    : vatPdfUrl
                      ? '✓ Đã đính kèm ảnh HĐ'
                      : 'Đính kèm ảnh chụp HĐ'}
                  <input
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    disabled={uploadingVatPdf}
                    onChange={(e) => void handleVatPhotoFileSelected(e)}
                    className="hidden"
                  />
                </label>
              </div>
              {vatXmlCheck ? (
                <div
                  data-testid="procurement-vat-xml-status"
                  className={`w-full rounded-lg border px-2.5 py-1.5 text-[11px] ${
                    vatXmlCheck.valid
                      ? 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]'
                      : 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]'
                  }`}
                >
                  <p className="font-semibold">{vatXmlCheck.summary}</p>
                  {vatXmlCheck.errors.length > 0 ? (
                    <p className="mt-0.5">{vatXmlCheck.errors.join(' · ')}</p>
                  ) : null}
                </div>
              ) : null}
            </div>
            <select
              required
              value={vatPoId}
              onChange={(e) => void handleVatPoSelected(e.target.value)}
              className="rounded-xl border border-[#1D4ED8]/35 bg-[var(--adm-surface)] px-3 py-2"
            >
              <option value="">— Chọn đơn nhập hàng —</option>
              {purchaseOrders.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.poNumber} · {p.supplierName}
                </option>
              ))}
            </select>
            <input
              type="text"
              required
              value={vatInvoiceNo}
              onChange={(e) => setVatInvoiceNo(e.target.value)}
              placeholder="Số hóa đơn (VD: 00001234)"
              className="rounded-xl border border-[#1D4ED8]/35 bg-[var(--adm-surface)] px-3 py-2"
            />
            <input
              type="text"
              value={vatSymbol}
              onChange={(e) => setVatSymbol(e.target.value)}
              placeholder="Ký hiệu (1C26TAA)"
              className="rounded-xl border border-[#1D4ED8]/35 bg-[var(--adm-surface)] px-3 py-2"
            />
            <input
              type="date"
              value={vatDate}
              onChange={(e) => setVatDate(e.target.value)}
              className="rounded-xl border border-[#1D4ED8]/35 bg-[var(--adm-surface)] px-3 py-2"
            />
            <input
              type="text"
              value={vatTaxCode}
              onChange={(e) => setVatTaxCode(e.target.value)}
              placeholder="Mã số thuế người bán (tự điền)"
              className="rounded-xl border border-[#1D4ED8]/35 bg-[var(--adm-surface)] px-3 py-2 font-mono"
            />
            <input
              type="number"
              min={0}
              required
              value={vatSubtotal}
              onChange={(e) =>
                setVatSubtotal(Math.max(0, Number(e.target.value) || 0))
              }
              placeholder="Tiền hàng chưa VAT (VND)"
              className="rounded-xl border border-[#1D4ED8]/35 bg-[var(--adm-surface)] px-3 py-2 font-mono tabular-nums"
            />
            <input
              type="number"
              min={0}
              max={20}
              value={vatRatePct}
              onChange={(e) =>
                setVatRatePct(Math.max(0, Number(e.target.value) || 0))
              }
              placeholder="Thuế suất VAT (%)"
              className="rounded-xl border border-[#1D4ED8]/35 bg-[var(--adm-surface)] px-3 py-2 font-mono tabular-nums"
            />
            <div className="flex items-center justify-end sm:col-span-2">
              <button
                type="submit"
                disabled={busyKey === 'submit-vat'}
                className="rounded-full bg-[#1D4ED8] px-5 py-2 font-semibold text-white"
              >
                Lưu Hóa Đơn VAT
              </button>
            </div>
          </form>
        </AdminModalShell>

        {activeApView === 'PAYABLES' ? (
          <>
            <div className="mt-4 overflow-x-auto w-full">
          <table className="w-full min-w-[900px] text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--adm-border)] text-[11px] uppercase tracking-wider text-[var(--adm-text-muted)]">
                <th className="py-2 pr-3">Mã đơn / Phiếu nhận</th>
                <th className="py-2 pr-3">Xưởng / Loại hình</th>
                <th className="py-2 pr-3">Trạng thái</th>
                {showCostData ? (
                  <>
                    <th className="py-2 pr-3 text-right">Tiền hàng đạt</th>
                    <th className="py-2 pr-3 text-right">
                      − Đã cọc / − Đồ lỗi trả
                    </th>
                    <th className="py-2 pr-3 text-right">= Còn cần chuyển</th>
                  </>
                ) : null}
                <th className="py-2 text-right">Thanh toán</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {payablesPag.paginatedItems.length === 0 ? (
                <tr>
                  <td
                    colSpan={showCostData ? 7 : 4}
                    className="py-8 text-center text-xs text-[var(--adm-text-muted)]"
                  >
                    Chưa có khoản công nợ xưởng nào khớp bộ lọc.
                  </td>
                </tr>
              ) : (
                payablesPag.paginatedItems.map((pay) => {
                  const sup = supplierMap.get(pay.supplierId);
                  const supplierLabel = sup?.name || pay.supplierId.slice(0, 8);
                  const taxType =
                    pay.supplierTaxType ??
                    sup?.supplierTaxType ??
                    SupplierTaxType.HOUSEHOLD_WORKSHOP;
                  const deposit = pay.depositDeductedVnd ?? 0;
                  const debit = pay.debitOffsetVnd ?? 0;
                  const paid = pay.paidAmountVnd ?? 0;
                  const balance =
                    pay.balanceDueVnd ??
                    Math.max(
                      0,
                      pay.amountPayableVnd - deposit - debit - paid,
                    );
                  const isPaid =
                    pay.status === SupplierPayableStatus.PAID || balance <= 0;
                  const resolvedStatusKey = isPaid
                    ? SupplierPayableStatus.PAID
                    : paid > 0
                      ? SupplierPayableStatus.PARTIALLY_PAID
                      : pay.status || SupplierPayableStatus.UNPAID;
                  const displayStatus =
                    PAYABLE_STATUS_LABELS_VI[resolvedStatusKey] ??
                    PAYABLE_STATUS_LABELS_VI[SupplierPayableStatus.UNPAID];

                  return (
                    <tr
                      key={pay.id}
                      className="hover:bg-[var(--adm-surface-subtle)]"
                    >
                      <td className="whitespace-nowrap py-3 pr-3 font-mono tabular-nums">
                        <p className="font-semibold text-[var(--adm-text)]">
                          {pay.poNumber || pay.poId?.slice(0, 8)}
                        </p>
                        <p className="text-[10px] text-[var(--adm-text-muted)]">
                          {pay.grnNumber || pay.grnId.slice(0, 8)}
                        </p>
                      </td>
                      <td className="py-3 pr-3">
                        <p
                          title={sup?.name || pay.supplierId}
                          className="max-w-[200px] truncate font-medium text-[var(--adm-text)]"
                        >
                          {supplierLabel}
                        </p>
                        <span
                          className={`mt-1 inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] ${SUPPLIER_TAX_TYPE_BADGES[taxType].cls}`}
                        >
                          {SUPPLIER_TAX_TYPE_BADGES[taxType].shortLabel}
                        </span>
                      </td>
                      <td className="whitespace-nowrap py-3 pr-3">
                        <div className="space-y-1">
                          <span
                            className={`inline-block whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] ${
                              PAYABLE_STATUS_STYLE[resolvedStatusKey] ??
                              PAYABLE_STATUS_STYLE[SupplierPayableStatus.UNPAID]
                            }`}
                          >
                            {displayStatus}
                          </span>
                          {(() => {
                            const linkedInv =
                              (pay.invoiceId
                                ? invoiceLookup.byId.get(pay.invoiceId)
                                : undefined) ??
                              (pay.poId
                                ? invoiceLookup.byPoId.get(pay.poId)
                                : undefined);
                            const matchBadge =
                              resolveThreeWayMatchBadge(linkedInv);
                            return matchBadge ? (
                              <div>
                                <span
                                  data-testid={`payable-3way-badge-${pay.id}`}
                                  className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[9.5px] font-semibold ${matchBadge.cls}`}
                                >
                                  {matchBadge.label}
                                </span>
                              </div>
                            ) : null;
                          })()}
                        </div>
                      </td>
                      {showCostData ? (
                        <>
                          <td className="whitespace-nowrap py-3 pr-3 text-right font-mono tabular-nums">
                            {FORMAT_VND(pay.amountPayableVnd)}
                          </td>
                          <td className="whitespace-nowrap py-3 pr-3 text-right font-mono text-[11px] tabular-nums text-[#C81E1E]">
                            {deposit > 0 ? (
                              <div>Đã cọc: -{FORMAT_VND(deposit)}</div>
                            ) : null}
                            {debit > 0 ? (
                              <div>Đồ lỗi trả: -{FORMAT_VND(debit)}</div>
                            ) : null}
                            {paid > 0 ? (
                              <div className="text-[#15803D]">
                                Đã trả: -{FORMAT_VND(paid)}
                              </div>
                            ) : null}
                            {deposit === 0 && debit === 0 && paid === 0
                              ? '0 ₫'
                              : null}
                          </td>
                          <td className="whitespace-nowrap py-3 pr-3 text-right font-mono font-bold tabular-nums text-[var(--adm-text)]">
                            {FORMAT_VND(balance)}
                          </td>
                        </>
                      ) : null}
                      <td className="whitespace-nowrap py-3 text-right">
                        <div className="inline-flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                          {taxType === SupplierTaxType.HOUSEHOLD_WORKSHOP &&
                          !pay.invoiceId &&
                          !isPaid ? (
                            <button
                              type="button"
                              disabled={busyKey === `stmt-hh-${pay.id}`}
                              onClick={() =>
                                void handleGenerateHouseholdStatement(pay)
                              }
                              className="shrink-0 whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[#FFFBEB] px-2.5 py-1 text-[11px] font-medium text-[#B45309]"
                            >
                              Tạo bảng kê gửi Zalo
                            </button>
                          ) : null}
                          {!isPaid ? (
                            <button
                              type="button"
                              data-testid={`vietqr-btn-${pay.id}`}
                              onClick={() => void openVietQrPayoutModal(pay)}
                              className="shrink-0 whitespace-nowrap rounded-lg bg-[var(--adm-text)] px-3 py-1.5 text-[11px] font-semibold text-[var(--adm-surface)]"
                            >
                              Quét mã VietQR
                            </button>
                          ) : (
                            <span className="whitespace-nowrap text-[11px] font-medium text-[#15803D]">
                              ✓ Đã tất toán đủ
                            </span>
                          )}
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
          page={payablesPag.page}
          pageSize={payablesPag.pageSize}
          totalItems={payablesPag.totalItems}
          onPageChange={payablesPag.setPage}
          onPageSizeChange={payablesPag.setPageSize}
          pageSizeOptions={payablesPag.pageSizeOptions}
          itemLabel="khoản công nợ"
          className="mt-3 rounded-2xl border border-[var(--adm-border)]"
        />
          </>
        ) : (
        <div className="mt-4">
        <h4 className="text-sm font-semibold text-[var(--adm-text)]">
          Chứng Từ Đã Lưu: Hóa Đơn VAT &amp; Bảng Kê Tiền Hàng Gửi Zalo Xưởng (
          {invoices.length})
        </h4>
        <div className="mt-3 space-y-2">
          {invoicesPag.paginatedItems.length === 0 ? (
            <p className="rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-5 text-center text-xs text-[var(--adm-text-muted)]">
              Chưa có chứng từ hóa đơn hoặc bảng kê nào.
            </p>
          ) : (
            invoicesPag.paginatedItems.map((inv) => (
              <div
                key={inv.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] px-4 py-3 text-xs"
              >
                <div className="min-w-0">
                  <p className="flex flex-wrap items-center gap-1.5 font-mono font-semibold text-[var(--adm-text)]">
                    <span>{inv.invoiceNumber}</span>
                    <span className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2 py-0.5 text-[10px] font-normal">
                      {inv.docType ===
                      SupplierInvoiceDocType.INTERNAL_STATEMENT
                        ? 'Bảng kê xưởng / hộ KD (0% VAT)'
                        : `Hóa đơn VAT ${inv.vatRatePct}%`}
                    </span>
                    {(() => {
                      const matchBadge = resolveThreeWayMatchBadge(inv);
                      return matchBadge ? (
                        <span
                          data-testid={`invoice-3way-badge-${inv.id}`}
                          className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-[9.5px] font-semibold ${matchBadge.cls}`}
                        >
                          {matchBadge.label}
                        </span>
                      ) : null;
                    })()}
                  </p>
                  <p
                    title={`Đơn: ${inv.poNumber} · ${inv.supplierName ?? ''}`}
                    className="mt-0.5 max-w-[420px] truncate text-[11px] tabular-nums text-[var(--adm-text-muted)]"
                  >
                    Đơn: {inv.poNumber} · {inv.supplierName}
                    {showCostData
                      ? ` · Tổng: ${FORMAT_VND(inv.totalAmountVnd)}`
                      : ''}
                  </p>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    data-testid={`btn-statement-pdf-${inv.id}`}
                    disabled={busyKey === `pdf-${inv.id}`}
                    onClick={() => void handleDownloadStatement(inv, 'pdf')}
                    className="shrink-0 whitespace-nowrap rounded-lg border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-2.5 py-1 text-[11px] text-[var(--adm-text)] hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                  >
                    Tải PDF Bảng Kê
                  </button>
                  <button
                    type="button"
                    data-testid={`btn-statement-zalo-png-${inv.id}`}
                    disabled={busyKey === `png-${inv.id}`}
                    onClick={() => void handleDownloadStatement(inv, 'png')}
                    className="shrink-0 whitespace-nowrap rounded-lg border border-[#15803D]/35 bg-[#ECFDF5] px-2.5 py-1 text-[11px] font-medium text-[#15803D] hover:bg-[#D1FAE5] disabled:opacity-50"
                  >
                    Tải Ảnh PNG Bảng kê Zalo
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
        <PaginationBar
          page={invoicesPag.page}
          pageSize={invoicesPag.pageSize}
          totalItems={invoicesPag.totalItems}
          onPageChange={invoicesPag.setPage}
          onPageSizeChange={invoicesPag.setPageSize}
          pageSizeOptions={invoicesPag.pageSizeOptions}
          itemLabel="chứng từ"
          compact
          className="mt-3 rounded-2xl border border-[var(--adm-border)]"
        />
        </div>
        )}
      </section>

      {/* DYNAMIC VIETQR & UNC PAYMENT ADVICE MODAL */}
      {vietQrModal ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Thanh toán công nợ xưởng bằng mã VietQR"
          onClick={(e) => {
            if (
              e.target === e.currentTarget &&
              busyKey !== 'pay-submit' &&
              !uploadingProof
            ) {
              setVietQrModal(null);
            }
          }}
          className="fixed inset-0 z-50 flex items-center justify-center overscroll-contain bg-black/50 p-4"
        >
          <div className="adm-modal-scroll max-h-[92vh] w-full max-w-2xl overflow-y-auto overscroll-contain rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] p-6 shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--adm-border)] pb-3">
              <div>
                <p className="text-xs font-medium text-[var(--adm-text-muted)]">
                  Mở ứng dụng ngân hàng quét mã VietQR — điền sẵn đúng số tài
                  khoản &amp; số tiền
                </p>
                <h4 className="font-editorial text-2xl text-[var(--adm-text)]">
                  Thanh toán{' '}
                  {vietQrModal.payable.poNumber || vietQrModal.payable.grnNumber}
                </h4>
              </div>
              <button
                type="button"
                onClick={() => setVietQrModal(null)}
                className="rounded-full border border-[var(--adm-border-strong)] px-3 py-1 text-xs text-[var(--adm-text)]"
              >
                Đóng
              </button>
            </div>

            {vietQrModal.loading ? (
              <p className="py-8 text-center text-xs text-[var(--adm-text-muted)]">
                Đang tạo mã quét VietQR...
              </p>
            ) : vietQrModal.error ? (
              <p className="mt-4 rounded-2xl border border-[#C81E1E]/35 bg-[#FEF2F2] p-3 text-xs text-[#C81E1E]">
                {vietQrModal.error}
              </p>
            ) : vietQrModal.qr ? (
              <div className="mt-4 grid gap-5 md:grid-cols-2">
                {/* Left: Scannable ISO QR SVG + Bank Details */}
                <div className="flex flex-col items-center rounded-2xl border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] p-4 text-center">
                  <div
                    data-testid="vietqr-svg-container"
                    className="rounded-xl border border-[var(--adm-border)] bg-white p-2 shadow-sm"
                  >
                    {encodeSafeVietQrSvgDataUri(vietQrModal.qr.qrSvg) ? (
                      <img
                        src={
                          encodeSafeVietQrSvgDataUri(vietQrModal.qr.qrSvg) ??
                          undefined
                        }
                        alt={`Mã VietQR thanh toán ${vietQrModal.payable.poNumber}`}
                        data-testid="vietqr-svg-img"
                        className="h-auto w-[210px] max-w-full object-contain"
                      />
                    ) : (
                      <p className="px-3 py-6 text-xs text-[var(--adm-text-muted)]">
                        Không hiển thị được mã VietQR.
                      </p>
                    )}
                  </div>
                  <p className="mt-3 text-xs font-semibold text-[var(--adm-text)]">
                    {vietQrModal.qr.bankName}
                  </p>
                  <p className="font-mono text-sm font-bold text-[var(--adm-text)]">
                    {vietQrModal.qr.bankAccountNo}
                  </p>
                  <p className="text-[11px] text-[var(--adm-text-muted)]">
                    {vietQrModal.qr.bankAccountHolder}
                  </p>
                  <p className="mt-2 rounded-lg bg-[var(--adm-surface)] px-3 py-1 font-mono text-xs text-[var(--adm-text)]">
                    Nội dung CK: <strong>{vietQrModal.qr.transferContent}</strong>
                  </p>
                  {(() => {
                    const linkedInv =
                      (vietQrModal.payable.invoiceId
                        ? invoiceLookup.byId.get(vietQrModal.payable.invoiceId)
                        : undefined) ??
                      (vietQrModal.payable.poId
                        ? invoiceLookup.byPoId.get(vietQrModal.payable.poId)
                        : undefined);
                    const matchBadge = resolveThreeWayMatchBadge(
                      linkedInv,
                      lastMatchResult &&
                        lastMatchResult.poId === vietQrModal.payable.poId
                        ? lastMatchResult
                        : null,
                    );
                    return matchBadge ? (
                      <div
                        data-testid="vietqr-three-way-match-badge"
                        className={`mt-2.5 w-full rounded-xl border px-3 py-1.5 text-left text-[10.5px] ${matchBadge.cls}`}
                      >
                        <p className="font-semibold">{matchBadge.label}</p>
                        {showCostData &&
                        matchBadge.poTotalVnd !== null &&
                        matchBadge.grnAcceptedValueVnd !== null &&
                        matchBadge.invoiceSubtotalVnd !== null ? (
                          <p className="font-mono text-[10px] tabular-nums">
                            Đơn {FORMAT_VND(matchBadge.poTotalVnd)} · Nhận{' '}
                            {FORMAT_VND(matchBadge.grnAcceptedValueVnd)} · HĐ{' '}
                            {FORMAT_VND(matchBadge.invoiceSubtotalVnd)}
                          </p>
                        ) : null}
                      </div>
                    ) : null;
                  })()}
                  <div className="mt-3 w-full space-y-0.5 border-t border-[var(--adm-border)] pt-2 text-left font-mono text-[11px] tabular-nums text-[var(--adm-text-muted)]">
                    <div>
                      Tiền hàng đạt:{' '}
                      {FORMAT_VND(vietQrModal.qr.balanceFormula.grossAmountVnd)}
                    </div>
                    {vietQrModal.qr.balanceFormula.vatAmountVnd > 0 ? (
                      <div>
                        + Thuế VAT:{' '}
                        {FORMAT_VND(vietQrModal.qr.balanceFormula.vatAmountVnd)}
                      </div>
                    ) : null}
                    <div>
                      − Đã đặt cọc:{' '}
                      {FORMAT_VND(
                        vietQrModal.qr.balanceFormula.depositDeductedVnd,
                      )}
                    </div>
                    <div>
                      − Trừ đồ lỗi trả xưởng:{' '}
                      {FORMAT_VND(vietQrModal.qr.balanceFormula.debitOffsetVnd)}
                    </div>
                    <div>
                      − Đã chuyển trước:{' '}
                      {FORMAT_VND(vietQrModal.qr.balanceFormula.paidAmountVnd)}
                    </div>
                    <div className="font-bold text-[var(--adm-text)]">
                      = Cần chuyển:{' '}
                      {FORMAT_VND(vietQrModal.qr.balanceFormula.balanceDueVnd)}
                    </div>
                  </div>
                </div>

                {/* Right: Record Payment + UNC Payment Proof Photo */}
                <form
                  onSubmit={(e) => void handlePaySubmit(e)}
                  className="space-y-3 text-xs"
                >
                  <h5 className="font-semibold text-[var(--adm-text)]">
                    Xác nhận đã chuyển khoản &amp; Đính kèm ảnh biên lai
                  </h5>
                  <label className="block text-[var(--adm-text-muted)]">
                    Hình thức thanh toán
                    <select
                      value={payType}
                      onChange={(e) =>
                        setPayType(e.target.value as SupplierPaymentType)
                      }
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-[var(--adm-text)]"
                    >
                      <option value={SupplierPaymentType.DEPOSIT}>
                        {PAYMENT_TYPE_LABELS_VI[SupplierPaymentType.DEPOSIT]}
                      </option>
                      <option value={SupplierPaymentType.INSTALLMENT}>
                        {PAYMENT_TYPE_LABELS_VI[SupplierPaymentType.INSTALLMENT]}
                      </option>
                      <option value={SupplierPaymentType.FINAL_SETTLEMENT}>
                        {
                          PAYMENT_TYPE_LABELS_VI[
                            SupplierPaymentType.FINAL_SETTLEMENT
                          ]
                        }
                      </option>
                    </select>
                  </label>
                  <label className="block text-[var(--adm-text-muted)]">
                    Số tiền đã chuyển (VND)
                    <input
                      type="number"
                      min={1}
                      required
                      value={payAmount}
                      onChange={(e) =>
                        setPayAmount(Math.max(1, Number(e.target.value) || 0))
                      }
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono tabular-nums text-[var(--adm-text)]"
                    />
                  </label>
                  <label className="block text-[var(--adm-text-muted)]">
                    Mã giao dịch trên biên lai ngân hàng
                    <input
                      type="text"
                      required
                      value={payBankRef}
                      onChange={(e) => setPayBankRef(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 font-mono text-[var(--adm-text)]"
                    />
                  </label>
                  <div className="space-y-2 rounded-2xl border border-dashed border-[var(--adm-border-strong)] bg-[var(--adm-surface-subtle)] p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-[var(--adm-text)]">
                        Ảnh chụp màn hình chuyển khoản
                      </span>
                      <label className="cursor-pointer whitespace-nowrap rounded-full border border-[#15803D]/35 bg-[#ECFDF5] px-3 py-1 text-[11px] font-semibold text-[#15803D] hover:bg-[#D1FAE5]">
                        {uploadingProof
                          ? 'Đang tải ảnh...'
                          : 'Đính kèm ảnh biên lai'}
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          data-testid="vietqr-payment-proof-file-input"
                          disabled={uploadingProof}
                          onChange={(e) =>
                            void handlePaymentProofFileSelected(e)
                          }
                          className="hidden"
                        />
                      </label>
                    </div>

                    {proofUploadError ? (
                      <p
                        role="alert"
                        className="rounded-lg border border-[#C81E1E]/35 bg-[#FEF2F2] px-2.5 py-1.5 text-[11px] text-[#C81E1E]"
                      >
                        {proofUploadError}
                      </p>
                    ) : null}

                    {payProofImageUrl.trim() ? (
                      <div
                        data-testid="vietqr-payment-proof-preview"
                        className="space-y-1.5 rounded-xl border border-[var(--adm-border)] bg-[var(--adm-surface)] p-2"
                      >
                        {normalizeAdminMediaUrl(payProofImageUrl.trim()) ? (
                          <img
                            src={normalizeAdminMediaUrl(
                              payProofImageUrl.trim(),
                            )}
                            alt="Xem trước ảnh biên lai chuyển khoản"
                            className="max-h-32 w-full rounded-lg bg-[var(--adm-surface-subtle)] object-contain"
                          />
                        ) : null}
                        <div className="flex items-center justify-between gap-2 text-[10px] text-[var(--adm-text-muted)]">
                          <span className="font-semibold text-[#15803D]">
                            ✓ Đã đính kèm ảnh biên lai chuyển khoản
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setPayProofImageUrl('');
                              setPayProofObjectKey(null);
                            }}
                            className="shrink-0 whitespace-nowrap font-semibold text-[#C81E1E] hover:underline"
                          >
                            Xóa ảnh
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <label className="block text-[var(--adm-text-muted)]">
                    Ghi chú thanh toán
                    <input
                      type="text"
                      value={payNote}
                      onChange={(e) => setPayNote(e.target.value)}
                      className="mt-1 w-full rounded-xl border border-[var(--adm-border-strong)] bg-[var(--adm-surface)] px-3 py-2 text-[var(--adm-text)]"
                    />
                  </label>
                  <button
                    type="submit"
                    disabled={busyKey === 'pay-submit' || uploadingProof}
                    className="w-full rounded-full bg-[#15803D] px-4 py-2.5 font-semibold text-white hover:bg-[#166534] disabled:opacity-50"
                  >
                    {busyKey === 'pay-submit'
                      ? 'Đang lưu thanh toán...'
                      : '✓ Xác nhận Đã Chuyển Khoản'}
                  </button>

                  {installments.length > 0 ? (
                    <div className="pt-2">
                      <p className="text-[11px] font-semibold text-[var(--adm-text-muted)]">
                        Lịch sử các lần đã chuyển ({installments.length}):
                      </p>
                      <ul className="mt-1 space-y-1 text-[11px] text-[var(--adm-text-muted)]">
                        {installmentsPag.paginatedItems.map((ins) => {
                          const proofHref =
                            ins.paymentProofImageUrl ||
                            ins.paymentAdviceUrl ||
                            ins.paymentProofUrl ||
                            null;
                          const safeProofHref = proofHref
                            ? normalizeAdminMediaUrl(proofHref)
                            : '';
                          const payTypeVi =
                            (ins.paymentType &&
                              PAYMENT_TYPE_LABELS_VI[ins.paymentType]) ||
                            'Thanh toán theo đợt';
                          return (
                            <li
                              key={ins.id}
                              className="font-mono tabular-nums"
                            >
                              Lần #{ins.installmentNo} ({payTypeVi}):{' '}
                              {FORMAT_VND(ins.amountVnd)} · Mã GD{' '}
                              {ins.bankReference} ({formatDateTime(ins.paidAt)})
                              {safeProofHref ? (
                                <>
                                  {' · '}
                                  <a
                                    href={safeProofHref}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="font-sans font-semibold text-[#15803D] underline"
                                  >
                                    Xem biên lai
                                  </a>
                                </>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                      <PaginationBar
                        page={installmentsPag.page}
                        pageSize={installmentsPag.pageSize}
                        totalItems={installmentsPag.totalItems}
                        onPageChange={installmentsPag.setPage}
                        onPageSizeChange={installmentsPag.setPageSize}
                        pageSizeOptions={installmentsPag.pageSizeOptions}
                        itemLabel="lần chuyển"
                        compact
                        className="mt-2 rounded-xl border border-[var(--adm-border)]"
                      />
                    </div>
                  ) : null}
                </form>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}
