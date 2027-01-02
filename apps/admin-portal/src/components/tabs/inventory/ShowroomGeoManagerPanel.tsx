'use client';

import {
  useCallback,
  useEffect,
  useState,
  type FormEvent,
} from 'react';
import {
  ALL_IN_STORE_RESERVATION_STATUSES,
  DEFAULT_SHOWROOM_OPENING_HOURS_VI,
  InStoreReservationStatus,
  type InStoreReservationResponse,
  type O2OInteractionChannel,
  type ShowroomGeo,
  type UpsertShowroomGeoRequest,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { AdminModalShell } from '@/components/AdminModalShell';
import {
  STANDARD_TABLE_PAGE_SIZE_OPTIONS,
  usePagination,
} from '@/hooks/usePagination';
import { dispatchAdminNavigate } from '@/lib/admin-cross-tab-intent';
import {
  adminFetch,
  buildQueryString,
  extractPaginatedList,
  isSafeExternalHttpUrl,
} from '@/lib/api-client';
import {
  asFiniteNumber as asNullableNumber,
  asNullableStr as asStringOrNull,
  asRecord,
} from '@/lib/admin-format';
import { emitPortalToast } from '../../PortalToastBanner';
import { formatFriendlyWarehouseName } from '../procurement/procurement-utils';

function resolveFriendlyShowroomName(
  warehouseCode: string,
  warehouseName?: string | null,
): string {
  const trimmed = warehouseName?.trim() || '';
  if (!trimmed || /^[A-Z0-9_]+$/.test(trimmed)) {
    return formatFriendlyWarehouseName(warehouseCode);
  }
  return trimmed;
}

export interface ShowroomGeoManagerPanelProps {
  canWriteInventory: boolean;
  darkMode?: boolean;
  onRefreshInventory?: () => Promise<void>;
}

export interface ShowroomGeoEditFormState {
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  isPublicShowroom: boolean;
  provinceCity: string;
  districtName: string;
  streetAddress: string;
  googleMapsUrl: string;
  latitude: string;
  longitude: string;
  openingHoursVi: string;
  hotline: string;
}

export const SHOWROOM_PROVINCE_PRESETS: readonly string[] = [
  'TP. Hồ Chí Minh',
  'Hà Nội',
  'Đà Nẵng',
  'Hải Phòng',
  'Cần Thơ',
  'Bình Dương',
  'Đồng Nai',
] as const;

export const IN_STORE_RESERVATION_STATUS_META: Readonly<
  Record<
    InStoreReservationStatus,
    { labelVi: string; badgeCls: string; darkBadgeCls: string }
  >
> = {
  [InStoreReservationStatus.HOLDING]: {
    labelVi: 'Đang giữ mẫu tại quầy',
    badgeCls: 'border-[var(--adm-border-strong)] bg-[#FFFBEB] text-[#B45309]',
    darkBadgeCls: 'border-amber-400/50 bg-amber-950/65 text-amber-200',
  },
  [InStoreReservationStatus.CHECKED_IN]: {
    labelVi: 'Khách đã ghé nhận',
    badgeCls: 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]',
    darkBadgeCls: 'border-emerald-400/45 bg-emerald-950/65 text-emerald-200',
  },
  [InStoreReservationStatus.EXPIRED_RELEASED]: {
    labelVi: 'Hết hạn · Hoàn kho',
    badgeCls: 'border-[#C81E1E]/35 bg-[#FEF2F2] text-[#C81E1E]',
    darkBadgeCls: 'border-rose-400/50 bg-rose-950/65 text-rose-200',
  },
  [InStoreReservationStatus.CANCELLED_BY_CUSTOMER]: {
    labelVi: 'Khách tự hủy',
    badgeCls: 'border-stone-400/50 bg-stone-100 text-stone-700',
    darkBadgeCls: 'border-stone-500/45 bg-stone-900/65 text-stone-300',
  },
};

export function normalizeShowroomGeoRow(raw: unknown): ShowroomGeo | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const warehouseId = String(
    rec.warehouseId ?? rec.warehouse_id ?? rec.id ?? '',
  ).trim();
  const warehouseCode = String(
    rec.warehouseCode ?? rec.warehouse_code ?? rec.code ?? '',
  ).trim();
  if (!warehouseId && !warehouseCode) return null;

  return {
    warehouseId: warehouseId || warehouseCode,
    warehouseCode: warehouseCode || warehouseId,
    warehouseName: String(
      rec.warehouseName ?? rec.warehouse_name ?? rec.name ?? warehouseCode,
    ),
    isPublicShowroom: Boolean(
      rec.isPublicShowroom ?? rec.is_public_showroom ?? false,
    ),
    isActive:
      typeof rec.isActive === 'boolean'
        ? rec.isActive
        : typeof rec.is_active === 'boolean'
          ? rec.is_active
          : true,
    provinceCity: String(
      rec.provinceCity ?? rec.province_city ?? rec.city ?? '',
    ).trim(),
    districtName: String(rec.districtName ?? rec.district_name ?? '').trim(),
    streetAddress: asStringOrNull(
      rec.streetAddress ?? rec.street_address ?? rec.address,
    ),
    googleMapsUrl: asStringOrNull(rec.googleMapsUrl ?? rec.google_maps_url),
    latitude: asNullableNumber(rec.latitude),
    longitude: asNullableNumber(rec.longitude),
    openingHoursVi:
      asStringOrNull(rec.openingHoursVi ?? rec.opening_hours_vi) ??
      DEFAULT_SHOWROOM_OPENING_HOURS_VI,
    hotline: asStringOrNull(rec.hotline),
    updatedAt: asStringOrNull(rec.updatedAt ?? rec.updated_at) ?? undefined,
  };
}

export function normalizeInStoreReservationRow(
  raw: unknown,
): InStoreReservationResponse | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const orderCode = String(rec.orderCode ?? rec.order_code ?? '').trim();
  if (!orderCode) return null;

  const rawStatus = String(
    rec.reservationStatus ??
      rec.reservation_status ??
      InStoreReservationStatus.HOLDING,
  ).toUpperCase();
  const reservationStatus = (
    ALL_IN_STORE_RESERVATION_STATUSES.includes(
      rawStatus as InStoreReservationStatus,
    )
      ? rawStatus
      : InStoreReservationStatus.HOLDING
  ) as InStoreReservationStatus;

  const rawItems = Array.isArray(rec.items) ? rec.items : [];
  const items = rawItems
    .map((entry) => {
      const r = asRecord(entry);
      if (!r) return null;
      return {
        skuId: String(r.skuId ?? r.sku_id ?? 'sku'),
        skuCode: String(r.skuCode ?? r.sku_code ?? 'SKU'),
        productId: String(r.productId ?? r.product_id ?? 'prod'),
        productName: String(r.productName ?? r.product_name ?? 'Sản phẩm'),
        colorName: String(r.colorName ?? r.color_name ?? 'Tiêu chuẩn'),
        sizeCode: String(r.sizeCode ?? r.size_code ?? 'FS'),
        imageUrl: asStringOrNull(r.imageUrl ?? r.image_url),
        qty: Math.max(1, Math.floor(Number(r.qty ?? r.quantity ?? 1) || 1)),
        unitPriceVnd: Math.max(
          0,
          Math.floor(Number(r.unitPriceVnd ?? r.unit_price_vnd ?? 0) || 0),
        ),
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));

  return {
    orderId: String(rec.orderId ?? rec.order_id ?? rec.id ?? orderCode),
    orderCode,
    reservationId: String(
      rec.reservationId ?? rec.reservation_id ?? rec.orderId ?? orderCode,
    ),
    paymentMethod: 'RESERVE_IN_STORE',
    depositRequiredVnd: 0,
    estimatedTotalVnd: Math.max(
      0,
      Math.floor(
        Number(
          rec.estimatedTotalVnd ??
            rec.estimated_total_vnd ??
            rec.grandTotalVnd ??
            0,
        ) || 0,
      ),
    ),
    reservationStatus,
    reservationChannel: String(
      rec.reservationChannel ?? rec.reservation_channel ?? 'WEB_STOREFRONT',
    ).toUpperCase() as O2OInteractionChannel,
    pickupWarehouseId: String(
      rec.pickupWarehouseId ?? rec.pickup_warehouse_id ?? '',
    ),
    pickupWarehouseCode: String(
      rec.pickupWarehouseCode ?? rec.pickup_warehouse_code ?? 'SR',
    ),
    pickupWarehouseName: String(
      rec.pickupWarehouseName ??
        rec.pickup_warehouse_name ??
        rec.pickupWarehouseCode ??
        'Showroom',
    ),
    pickupAddressVi: asStringOrNull(rec.pickupAddressVi ?? rec.pickup_address_vi),
    googleMapsUrl: asStringOrNull(rec.googleMapsUrl ?? rec.google_maps_url),
    maskedCustomerPhone: String(
      rec.maskedCustomerPhone ?? rec.masked_customer_phone ?? '***',
    ),
    customerName: String(rec.customerName ?? rec.customer_name ?? 'Khách lẻ'),
    items:
      items.length > 0
        ? items
        : [
            {
              skuId: 'sku',
              skuCode: 'SKU',
              productId: 'prod',
              productName: 'Sản phẩm giữ mẫu',
              colorName: '—',
              sizeCode: '—',
              imageUrl: null,
              qty: 1,
              unitPriceVnd: 0,
            },
          ],
    holdHours: Math.max(
      1,
      Math.floor(Number(rec.holdHours ?? rec.hold_hours ?? 24) || 24),
    ),
    reservationExpiresAt: String(
      rec.reservationExpiresAt ??
        rec.reservation_expires_at ??
        new Date().toISOString(),
    ),
    lookupUrl: asStringOrNull(rec.lookupUrl ?? rec.lookup_url),
    qrPayload: asStringOrNull(rec.qrPayload ?? rec.qr_payload),
    checkedInAt: asStringOrNull(rec.checkedInAt ?? rec.checked_in_at),
    releasedAt: asStringOrNull(rec.releasedAt ?? rec.released_at),
    createdAt: String(rec.createdAt ?? rec.created_at ?? new Date().toISOString()),
  };
}

export function buildUpsertShowroomGeoPayload(
  form: ShowroomGeoEditFormState,
): { ok: true; payload: UpsertShowroomGeoRequest } | { ok: false; errorVi: string } {
  const provinceCity = form.provinceCity.trim();
  const districtName = form.districtName.trim();
  if (!provinceCity) {
    return { ok: false, errorVi: 'Vui lòng nhập Tỉnh / Thành phố của Showroom.' };
  }
  if (!districtName) {
    return { ok: false, errorVi: 'Vui lòng nhập Quận / Huyện của Showroom.' };
  }

  const latText = form.latitude.trim();
  const lngText = form.longitude.trim();
  let latitude: number | null = null;
  let longitude: number | null = null;

  if (latText || lngText) {
    if (!latText || !lngText) {
      return {
        ok: false,
        errorVi:
          'Tọa độ Vĩ độ (latitude) và Kinh độ (longitude) phải nhập đủ cả hai hoặc cùng để trống.',
      };
    }
    const parsedLat = Number(latText);
    const parsedLng = Number(lngText);
    if (
      !Number.isFinite(parsedLat) ||
      parsedLat < -90 ||
      parsedLat > 90 ||
      !Number.isFinite(parsedLng) ||
      parsedLng < -180 ||
      parsedLng > 180
    ) {
      return {
        ok: false,
        errorVi:
          'Tọa độ WGS84 không hợp lệ (latitude trong [-90, 90], longitude trong [-180, 180]).',
      };
    }
    latitude = parsedLat;
    longitude = parsedLng;
  }

  const googleMapsUrl = form.googleMapsUrl.trim() || null;
  if (googleMapsUrl && !/^https?:\/\//i.test(googleMapsUrl)) {
    return {
      ok: false,
      errorVi: 'Liên kết Google Maps phải bắt đầu bằng http:// hoặc https://.',
    };
  }

  return {
    ok: true,
    payload: {
      isPublicShowroom: form.isPublicShowroom,
      provinceCity,
      districtName,
      streetAddress: form.streetAddress.trim() || null,
      googleMapsUrl,
      latitude,
      longitude,
      openingHoursVi:
        form.openingHoursVi.trim() || DEFAULT_SHOWROOM_OPENING_HOURS_VI,
      hotline: form.hotline.trim() || null,
    },
  };
}

export function ShowroomGeoManagerPanel({
  canWriteInventory,
  onRefreshInventory,
}: ShowroomGeoManagerPanelProps) {
  const [showrooms, setShowrooms] = useState<ShowroomGeo[]>([]);
  const [showroomsLoading, setShowroomsLoading] = useState(true);
  const [showroomsError, setShowroomsError] = useState<string | null>(null);
  const [showroomSearch, setShowroomSearch] = useState('');
  const [provinceFilter, setProvinceFilter] = useState('');
  const [publicOnlyFilter, setPublicOnlyFilter] = useState(false);
  const [showroomsPage, setShowroomsPage] = useState(1);
  const [showroomsPageSize, setShowroomsPageSize] = useState(10);
  const [showroomsServerTotal, setShowroomsServerTotal] = useState(0);

  const [editForm, setEditForm] = useState<ShowroomGeoEditFormState | null>(
    null,
  );
  const [editError, setEditError] = useState<string | null>(null);
  const [savingGeo, setSavingGeo] = useState(false);
  const [togglingWarehouseId, setTogglingWarehouseId] = useState<string | null>(
    null,
  );

  const loadShowrooms = useCallback(async () => {
    setShowroomsLoading(true);
    setShowroomsError(null);

    const qs = buildQueryString({
      page: showroomsPage,
      limit: showroomsPageSize,
      search: showroomSearch.trim() || undefined,
      provinceCity: provinceFilter.trim() || undefined,
      isPublicOnly: publicOnlyFilter ? 'true' : undefined,
    });

    const res = await adminFetch<unknown>(`/bff/v1/admin/o2o/showrooms${qs}`, {
      timeoutMs: 12_000,
    });

    if (res.ok && res.data !== null) {
      const paginated = extractPaginatedList<unknown>(
        res.data,
        ['items', 'showrooms', 'warehouses'],
        showroomsPageSize,
      );
      const normalized = paginated.items
        .map(normalizeShowroomGeoRow)
        .filter((row): row is ShowroomGeo => Boolean(row));
      setShowrooms(normalized);
      setShowroomsServerTotal(paginated.pagination.total);
    } else {
      setShowroomsError(
        res.error?.message || 'Không thể tải danh sách Showroom địa lý O2O.',
      );
    }
    setShowroomsLoading(false);
  }, [
    showroomsPage,
    showroomsPageSize,
    showroomSearch,
    provinceFilter,
    publicOnlyFilter,
  ]);

  useEffect(() => {
    void loadShowrooms();
  }, [loadShowrooms]);

  useEffect(() => {
    const maxPages = Math.max(
      1,
      Math.ceil(showroomsServerTotal / Math.max(1, showroomsPageSize)),
    );
    if (showroomsPage > maxPages) {
      setShowroomsPage(maxPages);
    }
  }, [showroomsPage, showroomsPageSize, showroomsServerTotal]);

  const showroomsPag = usePagination(showrooms, {
    defaultPageSize: 10,
    pageSizeOptions: STANDARD_TABLE_PAGE_SIZE_OPTIONS,
    resetDeps: [showroomSearch, provinceFilter, publicOnlyFilter],
  });

  const showroomsUseServerPaging = showroomsServerTotal > showrooms.length;
  const visibleShowrooms = showroomsUseServerPaging
    ? showrooms
    : showroomsPag.paginatedItems;
  const effectiveShowroomsPage = showroomsUseServerPaging
    ? Math.min(
        showroomsPage,
        Math.max(1, Math.ceil(showroomsServerTotal / showroomsPageSize)),
      )
    : showroomsPag.page;
  const effectiveShowroomsPageSize = showroomsUseServerPaging
    ? showroomsPageSize
    : showroomsPag.pageSize;
  const effectiveShowroomsTotal = showroomsUseServerPaging
    ? showroomsServerTotal
    : showroomsPag.totalItems;

  const openEditForm = (row: ShowroomGeo) => {
    setEditError(null);
    setEditForm({
      warehouseId: row.warehouseId,
      warehouseCode: row.warehouseCode,
      warehouseName: row.warehouseName,
      isPublicShowroom: row.isPublicShowroom,
      provinceCity: row.provinceCity || '',
      districtName: row.districtName || '',
      streetAddress: row.streetAddress ?? '',
      googleMapsUrl: row.googleMapsUrl ?? '',
      latitude:
        row.latitude !== null && row.latitude !== undefined
          ? String(row.latitude)
          : '',
      longitude:
        row.longitude !== null && row.longitude !== undefined
          ? String(row.longitude)
          : '',
      openingHoursVi: row.openingHoursVi ?? DEFAULT_SHOWROOM_OPENING_HOURS_VI,
      hotline: row.hotline ?? '',
    });
  };

  const handleQuickTogglePublicShowroom = async (row: ShowroomGeo) => {
    if (!canWriteInventory) return;
    if (!row.provinceCity.trim() || !row.districtName.trim()) {
      openEditForm({ ...row, isPublicShowroom: !row.isPublicShowroom });
      emitPortalToast({
        kind: 'info',
        title: 'BỔ SUNG TỈNH/QUẬN SHOWROOM',
        message: `Vui lòng nhập Tỉnh/Thành và Quận/Huyện cho ${row.warehouseCode} trước khi bật công khai O2O.`,
      });
      return;
    }

    setTogglingWarehouseId(row.warehouseId);
    const res = await adminFetch<unknown>(
      `/bff/v1/admin/o2o/showrooms/${encodeURIComponent(row.warehouseId)}/geo`,
      {
        method: 'PUT',
        body: JSON.stringify({
          isPublicShowroom: !row.isPublicShowroom,
          provinceCity: row.provinceCity,
          districtName: row.districtName,
          streetAddress: row.streetAddress ?? null,
          googleMapsUrl: row.googleMapsUrl ?? null,
          latitude: row.latitude ?? null,
          longitude: row.longitude ?? null,
          openingHoursVi:
            row.openingHoursVi ?? DEFAULT_SHOWROOM_OPENING_HOURS_VI,
          hotline: row.hotline ?? null,
        }),
        timeoutMs: 12_000,
      },
    );
    setTogglingWarehouseId(null);

    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'SHOWROOM ĐỊA LÝ O2O',
        message: !row.isPublicShowroom
          ? `Đã bật hiển thị Showroom công khai cho ${row.warehouseName} · Đồng bộ Storefront (< 1s).`
          : `Đã ẩn Showroom ${row.warehouseName} khỏi tra cứu công khai.`,
      });
      await loadShowrooms();
    } else {
      emitPortalToast({
        kind: 'error',
        title: 'LỖI CẬP NHẬT SHOWROOM',
        message:
          res.error?.message || 'Không thể đổi trạng thái Showroom công khai.',
      });
    }
  };

  const handleSaveShowroomGeo = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!editForm) return;
    setEditError(null);

    const built = buildUpsertShowroomGeoPayload(editForm);
    if (!built.ok) {
      setEditError(built.errorVi);
      return;
    }

    setSavingGeo(true);
    const res = await adminFetch<unknown>(
      `/bff/v1/admin/o2o/showrooms/${encodeURIComponent(editForm.warehouseId)}/geo`,
      {
        method: 'PUT',
        body: JSON.stringify(built.payload),
        timeoutMs: 12_000,
      },
    );
    setSavingGeo(false);

    if (res.ok) {
      emitPortalToast({
        kind: 'success',
        title: 'ĐÃ LƯU TỌA ĐỘ SHOWROOM',
        message: `Đã cập nhật thông tin địa lý O2O cho ${editForm.warehouseName} · Đồng bộ Storefront /cua-hang (< 1s).`,
      });
      setEditForm(null);
      await loadShowrooms();
      if (onRefreshInventory) {
        await onRefreshInventory();
      }
    } else {
      setEditError(
        res.error?.message || 'Không thể lưu thông tin địa lý Showroom.',
      );
    }
  };

  const handleJumpToOmsO2OReservations = () => {
    dispatchAdminNavigate({
      tab: 'o2o-reservations',
      subTab: 'O2O_RESERVATIONS',
    });
  };

  const cardCls =
    'border-[var(--adm-border)] bg-[var(--adm-surface)] text-[var(--adm-text)]';
  const inputCls =
    'border-[var(--adm-border-strong)] bg-[var(--adm-surface)] text-[var(--adm-text)] placeholder:text-[var(--adm-text-muted)] focus:border-[var(--adm-text)]';
  const tableHeadCls =
    'border-b border-[var(--adm-border)] bg-[var(--adm-surface-subtle)] text-[var(--adm-text-muted)]';
  const mutedCls = 'text-[var(--adm-text-muted)]';

  return (
    <section
      data-testid="showroom-geo-manager-panel"
      className={`space-y-5 rounded-xl border p-5 sm:p-6 ${cardCls}`}
    >
      {/* Header & Single-Source Link to OMS O2O Reservations */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-[10px] font-bold uppercase tracking-[0.16em] text-[var(--adm-text-muted)]">
            ĐỊA LÝ CỬA HÀNG TRƯNG BÀY · ĐỒNG BỘ TRANG HỆ THỐNG CỬA HÀNG
          </p>
          <h3 className="font-editorial mt-1 text-2xl font-normal tracking-tight">
            Cấu hình Địa lý Cửa hàng &amp; Giờ mở cửa ({effectiveShowroomsTotal})
          </h3>
          <p className={`mt-1 text-xs leading-relaxed ${mutedCls}`}>
            Cấu hình tọa độ bản đồ, địa chỉ, số điện thoại &amp; giờ mở cửa hiển
            thị trực tiếp trên trang bán hàng trực tuyến. Toàn bộ phiếu khách đặt
            giữ mẫu thử tại quầy 0₫ được xử lý tập trung tại trang{' '}
            <strong>Lịch giữ đồ Cửa hàng (O2O)</strong>.
          </p>
        </div>

        <button
          type="button"
          data-testid="jump-to-oms-o2o-reservations-btn"
          onClick={handleJumpToOmsO2OReservations}
          className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-4 py-2 text-xs font-semibold text-[var(--adm-surface)] transition-opacity hover:opacity-90"
        >
          ↗ Xem Phiếu Giữ Hàng Tại Shop (Chốt POS / Nhả kệ)
        </button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <input
            type="search"
            data-testid="showrooms-search-input"
            value={showroomSearch}
            onChange={(e) => {
              setShowroomSearch(e.target.value);
              setShowroomsPage(1);
            }}
            placeholder="Tìm mã kho, tên Showroom, quận/huyện, địa chỉ..."
            className={`min-w-[220px] flex-1 rounded-xl border px-3.5 py-2 text-xs outline-none ${inputCls}`}
          />

          <select
            aria-label="Lọc Tỉnh Thành Showroom"
            data-testid="showrooms-province-filter"
            value={provinceFilter}
            onChange={(e) => {
              setProvinceFilter(e.target.value);
              setShowroomsPage(1);
            }}
            className={`rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
          >
            <option value="">Tất cả Tỉnh / Thành phố</option>
            {SHOWROOM_PROVINCE_PRESETS.map((prov) => (
              <option key={prov} value={prov}>
                {prov}
              </option>
            ))}
          </select>

          <label className="inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--adm-border)] px-3 py-2 text-xs">
            <input
              type="checkbox"
              data-testid="showrooms-public-only-filter"
              checked={publicOnlyFilter}
              onChange={(e) => {
                setPublicOnlyFilter(e.target.checked);
                setShowroomsPage(1);
              }}
              className="accent-[var(--adm-text)]"
            />
            <span>Chỉ Showroom công khai</span>
          </label>
        </div>

        <button
          type="button"
          disabled={showroomsLoading}
          onClick={() => void loadShowrooms()}
          className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-3.5 py-2 text-xs font-medium disabled:opacity-50"
        >
          {showroomsLoading ? 'Đang tải...' : 'Làm mới'}
        </button>
      </div>

      {/* Slide-Over Drawer for Showroom Geo Configuration */}
      <AdminModalShell
        open={Boolean(canWriteInventory && editForm)}
        layout="drawer"
        ariaLabel="Cấu hình Địa lý Cửa hàng"
        testId="showroom-geo-edit-form"
        maxWidthClassName="max-w-xl"
        eyebrow=""
        title={
          editForm
            ? `Cấu hình cửa hàng — ${resolveFriendlyShowroomName(editForm.warehouseCode, editForm.warehouseName)}`
            : ''
        }
        onClose={() => {
          setEditForm(null);
          setEditError(null);
        }}
        onSubmit={handleSaveShowroomGeo}
        cancelLabel="Hủy bỏ"
        submitLabel="Lưu thông tin Cửa hàng"
        submittingLabel="Đang lưu..."
        submitting={savingGeo}
        submitTestId="showroom-geo-save-btn"
      >
        {editForm ? (
          <div className="flex-1 space-y-4 overflow-y-auto px-6 py-5">
            {editError ? (
              <div
                role="alert"
                className="rounded-xl border border-rose-500/35 bg-rose-500/12 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-200"
              >
                {editError}
              </div>
            ) : null}

            <div className="grid gap-3.5 sm:grid-cols-2">
              <label className="text-xs">
                <span className="font-medium">Tỉnh / Thành phố *</span>
                <input
                  type="text"
                  required
                  data-testid="showroom-input-province"
                  value={editForm.provinceCity}
                  onChange={(e) =>
                    setEditForm({ ...editForm, provinceCity: e.target.value })
                  }
                  placeholder="VD: TP. Hồ Chí Minh"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className="font-medium">Quận / Huyện *</span>
                <input
                  type="text"
                  required
                  data-testid="showroom-input-district"
                  value={editForm.districtName}
                  onChange={(e) =>
                    setEditForm({ ...editForm, districtName: e.target.value })
                  }
                  placeholder="VD: Quận 1, Thủ Đức, Hoàn Kiếm..."
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className="font-medium">Địa chỉ đường phố chi tiết</span>
                <input
                  type="text"
                  data-testid="showroom-input-address"
                  value={editForm.streetAddress}
                  onChange={(e) =>
                    setEditForm({
                      ...editForm,
                      streetAddress: e.target.value,
                    })
                  }
                  placeholder="68 Đồng Khởi, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className="font-medium">Giờ mở cửa phục vụ</span>
                <input
                  type="text"
                  data-testid="showroom-input-hours"
                  value={editForm.openingHoursVi}
                  onChange={(e) =>
                    setEditForm({
                      ...editForm,
                      openingHoursVi: e.target.value,
                    })
                  }
                  placeholder="09:00 – 21:30 hằng ngày"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 text-xs outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className="font-medium">Số điện thoại cửa hàng</span>
                <input
                  type="text"
                  value={editForm.hotline}
                  onChange={(e) =>
                    setEditForm({ ...editForm, hotline: e.target.value })
                  }
                  placeholder="028 3822 8899"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className="font-medium">Vĩ độ bản đồ</span>
                <input
                  type="number"
                  step="any"
                  data-testid="showroom-input-lat"
                  value={editForm.latitude}
                  onChange={(e) =>
                    setEditForm({ ...editForm, latitude: e.target.value })
                  }
                  placeholder="10.7769"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs">
                <span className="font-medium">Kinh độ bản đồ</span>
                <input
                  type="number"
                  step="any"
                  data-testid="showroom-input-lng"
                  value={editForm.longitude}
                  onChange={(e) =>
                    setEditForm({ ...editForm, longitude: e.target.value })
                  }
                  placeholder="106.7009"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs tabular-nums outline-none ${inputCls}`}
                />
              </label>

              <label className="text-xs sm:col-span-2">
                <span className="font-medium">Liên kết Google Maps</span>
                <input
                  type="url"
                  data-testid="showroom-input-maps-url"
                  value={editForm.googleMapsUrl}
                  onChange={(e) =>
                    setEditForm({
                      ...editForm,
                      googleMapsUrl: e.target.value,
                    })
                  }
                  placeholder="https://maps.google.com/?q=10.7769,106.7009"
                  className={`mt-1 w-full rounded-xl border px-3 py-2 font-mono text-xs outline-none ${inputCls}`}
                />
              </label>
            </div>

            <label className="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs">
              <input
                type="checkbox"
                data-testid="showroom-input-is-public"
                checked={editForm.isPublicShowroom}
                onChange={(e) =>
                  setEditForm({
                    ...editForm,
                    isPublicShowroom: e.target.checked,
                  })
                }
                className="accent-[var(--adm-text)]"
              />
              <span>
                Hiển thị công khai trên trang Hệ thống cửa hàng &amp; cho phép khách đặt giữ thử mẫu 0₫
              </span>
            </label>
          </div>
        ) : null}
      </AdminModalShell>

      {showroomsError ? (
        <div
          role="alert"
          className="rounded-2xl border border-[#C81E1E]/35 bg-[#FEF2F2] px-4 py-3 text-xs text-[#C81E1E]"
        >
          {showroomsError}
        </div>
      ) : null}

      {/* Showrooms Geo Table */}
      <div className="overflow-hidden rounded-2xl border border-[var(--adm-border)]">
        <div className="overflow-x-auto w-full">
          <table
            data-testid="showrooms-geo-table"
            className="w-full border-collapse text-left text-xs"
          >
            <thead>
              <tr
                className={`font-mono text-[10px] uppercase tracking-[0.1em] ${tableHeadCls}`}
              >
                <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">
                  Tên Cửa hàng / Điểm kho
                </th>
                <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">
                  Công khai O2O
                </th>
                <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">
                  Khu vực (Tỉnh · Quận)
                </th>
                <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">
                  Địa chỉ &amp; Bản đồ
                </th>
                  <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">
                  Tọa độ bản đồ
                </th>
                <th className="whitespace-nowrap px-3.5 py-2.5 font-semibold">
                  Giờ mở cửa
                </th>
                <th className="whitespace-nowrap px-3.5 py-2.5 text-right font-semibold">
                  Thao tác
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--adm-border)]">
              {showroomsLoading && visibleShowrooms.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                  >
                    Đang tải danh sách kho &amp; showroom địa lý...
                  </td>
                </tr>
              ) : visibleShowrooms.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className={`px-4 py-8 text-center text-xs ${mutedCls}`}
                  >
                    Chưa có showroom nào khớp bộ lọc hiện tại.
                  </td>
                </tr>
              ) : (
                visibleShowrooms.map((row) => {
                  const areaLabel = [row.districtName, row.provinceCity]
                    .filter(Boolean)
                    .join(', ');
                  const coordsLabel =
                    row.latitude !== null &&
                    row.latitude !== undefined &&
                    row.longitude !== null &&
                    row.longitude !== undefined
                      ? `${row.latitude.toFixed(4)}, ${row.longitude.toFixed(4)}`
                      : 'Chưa gắn tọa độ';

                  const friendlyTitle = resolveFriendlyShowroomName(
                    row.warehouseCode,
                    row.warehouseName,
                  );

                  return (
                    <tr
                      key={row.warehouseId}
                      className="hover:bg-[var(--adm-surface-subtle)]"
                    >
                      <td className="px-3.5 py-2.5">
                        <div
                          title={friendlyTitle}
                          className="max-w-[220px] truncate font-semibold text-[var(--adm-text)]"
                        >
                          {friendlyTitle}
                        </div>
                        <div className="mt-0.5 whitespace-nowrap font-mono text-[10.5px] tabular-nums text-[var(--adm-text-muted)]">
                          Mã kho: {row.warehouseCode}
                        </div>
                      </td>

                      <td className="whitespace-nowrap px-3.5 py-2.5 tabular-nums">
                        <span
                          className={`inline-flex whitespace-nowrap rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${
                            row.isPublicShowroom
                              ? 'border-[#15803D]/35 bg-[#ECFDF5] text-[#15803D]'
                              : 'border-stone-400/50 bg-stone-100 text-stone-700'
                          }`}
                        >
                          {row.isPublicShowroom
                            ? 'Showroom công khai'
                            : 'Kho nội bộ'}
                        </span>
                      </td>

                      <td className="px-3.5 py-2.5">
                        <div
                          title={areaLabel || 'Chưa cấu hình'}
                          className="max-w-[180px] truncate"
                        >
                          {areaLabel || '—'}
                        </div>
                      </td>

                      <td className="px-3.5 py-2.5">
                        <div
                          title={row.streetAddress ?? 'Chưa cập nhật địa chỉ'}
                          className="max-w-[240px] truncate"
                        >
                          {row.streetAddress || '—'}
                        </div>
                        {row.googleMapsUrl &&
                        /^https?:\/\//i.test(row.googleMapsUrl.trim()) &&
                        isSafeExternalHttpUrl(row.googleMapsUrl) ? (
                          <a
                            href={row.googleMapsUrl.trim()}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={row.googleMapsUrl.trim()}
                            className="mt-0.5 inline-block max-w-[200px] truncate font-mono text-[10px] text-[var(--adm-text)] underline"
                          >
                            Google Maps ↗
                          </a>
                        ) : null}
                      </td>

                      <td className="whitespace-nowrap tabular-nums px-3.5 py-2.5 font-mono text-[11px]">
                        {coordsLabel}
                      </td>

                      <td className="px-3.5 py-2.5">
                        <div
                          title={row.openingHoursVi ?? ''}
                          className="max-w-[160px] truncate text-[11px]"
                        >
                          {row.openingHoursVi || '—'}
                        </div>
                      </td>

                      <td className="px-3.5 py-2.5 text-right">
                        {canWriteInventory ? (
                          <div className="whitespace-nowrap shrink-0 flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              disabled={togglingWarehouseId === row.warehouseId}
                              onClick={() =>
                                void handleQuickTogglePublicShowroom(row)
                              }
                              className="whitespace-nowrap rounded-full border border-[var(--adm-border-strong)] px-2.5 py-1 text-[10.5px] font-medium hover:bg-[var(--adm-surface-subtle)] disabled:opacity-50"
                            >
                              {togglingWarehouseId === row.warehouseId
                                ? '...'
                                : row.isPublicShowroom
                                  ? 'Ẩn O2O'
                                  : 'Bật O2O'}
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditForm(row)}
                              className="whitespace-nowrap rounded-full bg-[var(--adm-text)] px-2.5 py-1 text-[10.5px] font-semibold text-[var(--adm-surface)]"
                            >
                              Sửa địa lý
                            </button>
                          </div>
                        ) : (
                          <span
                            className={`whitespace-nowrap font-mono text-[10px] ${mutedCls}`}
                          >
                            Chỉ đọc
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <PaginationBar
          page={effectiveShowroomsPage}
          pageSize={effectiveShowroomsPageSize}
          totalItems={effectiveShowroomsTotal}
          onPageChange={(nextPage) => {
            setShowroomsPage(nextPage);
            showroomsPag.setPage(nextPage);
          }}
          onPageSizeChange={(nextSize) => {
            setShowroomsPageSize(nextSize);
            setShowroomsPage(1);
            showroomsPag.setPageSize(nextSize);
          }}
          pageSizeOptions={STANDARD_TABLE_PAGE_SIZE_OPTIONS}
          itemLabel="showroom"
          loading={showroomsLoading}
          hideWhenEmpty={false}
        />
      </div>
    </section>
  );
}
