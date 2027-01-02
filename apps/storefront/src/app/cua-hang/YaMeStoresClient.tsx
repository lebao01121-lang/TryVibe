'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeHaversineDistanceKm,
  foldVietnamese,
  type ProductSpuDto,
  type ShowroomAvailabilityResult,
  type ShowroomStockBranch,
} from '@atelier/contracts';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { apiFetch } from '@/lib/api-client';
import { FORMAT_VND } from '@/lib/catalog-data';

interface DirectoryStoreItem {
  code: string;
  name: string;
  provinceCity: string;
  districtName: string;
  streetAddress: string;
  latitude: number;
  longitude: number;
  openingHoursVi: string;
  hotline: string;
  googleMapsUrl: string;
  highlightsVi: string;
  supports2hDelivery?: boolean;
  supportsInStorePickup?: boolean;
}

interface RawLiveShowroomDto {
  warehouseId?: string;
  warehouseCode?: string;
  code?: string;
  warehouseName?: string;
  name?: string;
  isPublicShowroom?: boolean;
  isActive?: boolean;
  provinceCity?: string;
  province?: string;
  districtName?: string;
  district?: string;
  streetAddress?: string | null;
  address?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  openingHoursVi?: string | null;
  openingHours?: string | null;
  hotline?: string | null;
  phone?: string | null;
  googleMapsUrl?: string | null;
  supports2hDelivery?: boolean;
  supportsInStorePickup?: boolean;
  eligibleForZeroVndHold?: boolean;
}

function extractLiveShowroomsArray(payload: unknown): RawLiveShowroomDto[] {
  if (Array.isArray(payload)) return payload as RawLiveShowroomDto[];
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    for (const key of ['showrooms', 'items', 'warehouses', 'branches']) {
      if (Array.isArray(rec[key])) return rec[key] as RawLiveShowroomDto[];
    }
  }
  return [];
}

export function sanitizeSafeExternalMapsUrl(
  candidate: string | null | undefined,
  fallback: string,
): string {
  const trimmed = candidate?.trim();
  if (!trimmed) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      !parsed.username &&
      !parsed.password
    ) {
      return parsed.toString();
    }
  } catch {
    // Reject malformed or non-http(s) URLs
  }
  return fallback;
}

export function mergeLiveShowroomsWithFallback(
  liveRows: readonly RawLiveShowroomDto[],
  fallback: readonly DirectoryStoreItem[],
): DirectoryStoreItem[] {
  if (liveRows.length === 0) return [...fallback];
  const fallbackByCode = new Map(
    fallback.map((item) => [item.code.toUpperCase(), item]),
  );
  const hiddenCodes = new Set<string>();
  const mergedByCode = new Map<string, DirectoryStoreItem>();

  for (const row of liveRows) {
    const code = (row.warehouseCode ?? row.code ?? '').trim().toUpperCase();
    if (!code) continue;
    if (row.isPublicShowroom === false || row.isActive === false) {
      hiddenCodes.add(code);
      continue;
    }
    const base = fallbackByCode.get(code);
    const lat =
      typeof row.latitude === 'number' && Number.isFinite(row.latitude)
        ? row.latitude
        : (base?.latitude ?? 10.7758);
    const lng =
      typeof row.longitude === 'number' && Number.isFinite(row.longitude)
        ? row.longitude
        : (base?.longitude ?? 106.6679);
    const supports2h =
      typeof row.supports2hDelivery === 'boolean'
        ? row.supports2hDelivery
        : base?.supports2hDelivery;
    const supportsO2O =
      typeof row.supportsInStorePickup === 'boolean'
        ? row.supportsInStorePickup
        : typeof row.eligibleForZeroVndHold === 'boolean'
          ? row.eligibleForZeroVndHold
          : (base?.supportsInStorePickup ?? true);
    const dynamicBadges = [
      supportsO2O !== false ? 'Giữ mẫu 0₫ tại quầy' : null,
      supports2h ? 'Giao hỏa tốc 2H' : null,
    ].filter(Boolean);

    mergedByCode.set(code, {
      code,
      name: (row.warehouseName ?? row.name ?? '').trim() || base?.name || code,
      provinceCity:
        (row.provinceCity ?? row.province ?? '').trim() ||
        base?.provinceCity ||
        'TP. Hồ Chí Minh',
      districtName:
        (row.districtName ?? row.district ?? '').trim() ||
        base?.districtName ||
        'Trung tâm',
      streetAddress:
        (row.streetAddress ?? row.address ?? '').trim() ||
        base?.streetAddress ||
        'Showroom TryVibe Fashion Store',
      latitude: lat,
      longitude: lng,
      openingHoursVi:
        (row.openingHoursVi ?? row.openingHours ?? '').trim() ||
        base?.openingHoursVi ||
        '08:30 – 22:00 hằng ngày',
      hotline:
        (row.hotline ?? row.phone ?? '').trim() ||
        base?.hotline ||
        '1900 636 800',
      googleMapsUrl: sanitizeSafeExternalMapsUrl(
        row.googleMapsUrl,
        base?.googleMapsUrl || `https://maps.google.com/?q=${lat},${lng}`,
      ),
      highlightsVi:
        base?.highlightsVi ||
        (dynamicBadges.length > 0
          ? `${dynamicBadges.join(' · ')} · Đổi size 14 ngày & Bảo hành 365 ngày`
          : 'Showroom Đồ Nam TryVibe · Đổi size 14 ngày & Bảo hành 365 ngày'),
      supports2hDelivery: supports2h,
      supportsInStorePickup: supportsO2O,
    });
  }

  // If backend returned an authoritative public showroom directory, prefer live entries + non-hidden fallback branches
  const result: DirectoryStoreItem[] = [...mergedByCode.values()];
  for (const fb of fallback) {
    const upper = fb.code.toUpperCase();
    if (!mergedByCode.has(upper) && !hiddenCodes.has(upper)) {
      result.push(fb);
    }
  }
  return result.length > 0 ? result : [...fallback];
}

const YAME_STYLE_STORE_DIRECTORY: readonly DirectoryStoreItem[] = [
  {
    code: 'SR-HCM-SVH',
    name: 'TryVibe Flagship Sư Vạn Hạnh',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'Quận 10',
    streetAddress: '770F Sư Vạn Hạnh (Nối dài), Phường 12, Quận 10',
    latitude: 10.7758,
    longitude: 106.6679,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '028 7307 1441',
    googleMapsUrl: 'https://maps.google.com/?q=10.7758,106.6679',
    highlightsVi: 'Flagship đủ 10 nhóm Đồ Nam · Quầy thử Nước hoa EDP No.01–10',
  },
  {
    code: 'SR-HCM-NTR',
    name: 'TryVibe Nguyễn Trãi Quận 1',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'Quận 1',
    streetAddress: '138 Nguyễn Trãi, Phường Bến Thành, Quận 1',
    latitude: 10.7702,
    longitude: 106.6914,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '028 7307 1442',
    googleMapsUrl: 'https://maps.google.com/?q=10.7702,106.6914',
    highlightsVi: 'Đầy đủ Sơ mi Non-Iron, Quần Tây The CEO & Giày Loafer 39–44',
  },
  {
    code: 'SR-HCM-LVS',
    name: 'TryVibe Lê Văn Sỹ Quận 3',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'Quận 3',
    streetAddress: '336 Lê Văn Sỹ, Phường 14, Quận 3',
    latitude: 10.7884,
    longitude: 106.6782,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '028 7307 1443',
    googleMapsUrl: 'https://maps.google.com/?q=10.7884,106.6782',
    highlightsVi: 'Khu thử Phom F1–F5 & Jeans Selvedge/Coolmax size 29–36',
  },
  {
    code: 'SR-HCM-NTT',
    name: 'TryVibe Nguyễn Thị Thập Quận 7',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'Quận 7',
    streetAddress: '323 Nguyễn Thị Thập, Phường Tân Phong, Quận 7',
    latitude: 10.7385,
    longitude: 106.7151,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '028 7307 1444',
    googleMapsUrl: 'https://maps.google.com/?q=10.7385,106.7151',
    highlightsVi: 'Trưng bày Balo chống sốc, Ví da RFID, Thắt lưng & Phụ kiện',
  },
  {
    code: 'SR-HCM-CHA',
    name: 'TryVibe Cộng Hòa Tân Bình',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'Quận Tân Bình',
    streetAddress: '286 Cộng Hòa, Phường 13, Quận Tân Bình',
    latitude: 10.8019,
    longitude: 106.6438,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '028 7307 1445',
    googleMapsUrl: 'https://maps.google.com/?q=10.8019,106.6438',
    highlightsVi: 'Kệ Mở Bán Mới -20% & Combo Boxer/Tất vớ tiện lợi',
  },
  {
    code: 'SR-HCM-QTR',
    name: 'TryVibe Quang Trung Gò Vấp',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'Quận Gò Vấp',
    streetAddress: '412 Quang Trung, Phường 10, Quận Gò Vấp',
    latitude: 10.8326,
    longitude: 106.6659,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '028 7307 1446',
    googleMapsUrl: 'https://maps.google.com/?q=10.8326,106.6659',
    highlightsVi: 'Không gian 2 tầng Đồ Nam Seventy Seven, Non Branded & Outlet',
  },
  {
    code: 'SR-HCM-VVN',
    name: 'TryVibe Võ Văn Ngân Thủ Đức',
    provinceCity: 'TP. Hồ Chí Minh',
    districtName: 'TP. Thủ Đức',
    streetAddress: '190 Võ Văn Ngân, Phường Bình Thọ, TP. Thủ Đức',
    latitude: 10.8501,
    longitude: 106.7628,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '028 7307 1447',
    googleMapsUrl: 'https://maps.google.com/?q=10.8501,106.7628',
    highlightsVi: 'Đầy đủ Áo Khoác Trượt Nước, Sneaker/Dép EVA & Nước hoa 8ml/50ml',
  },
  {
    code: 'SR-HN-CGY',
    name: 'TryVibe Cầu Giấy Hà Nội',
    provinceCity: 'Hà Nội',
    districtName: 'Quận Cầu Giấy',
    streetAddress: '245 Cầu Giấy, Phường Dịch Vọng, Quận Cầu Giấy',
    latitude: 21.0338,
    longitude: 105.7946,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '024 7307 1451',
    googleMapsUrl: 'https://maps.google.com/?q=21.0338,105.7946',
    highlightsVi: 'Flagship Miền Bắc · Đủ 10 nhóm Đồ Nam, Giày Dép & Nước hoa EDP',
  },
  {
    code: 'SR-HN-CBC',
    name: 'TryVibe Chùa Bộc Đống Đa',
    provinceCity: 'Hà Nội',
    districtName: 'Quận Đống Đa',
    streetAddress: '162 Chùa Bộc, Phường Quang Trung, Quận Đống Đa',
    latitude: 21.0085,
    longitude: 105.8258,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '024 7307 1452',
    googleMapsUrl: 'https://maps.google.com/?q=21.0085,105.8258',
    highlightsVi: 'Chuyên Áo Thun Compact 240gsm, Áo Khoác Nam & Quần Jeans 29–36',
  },
  {
    code: 'SR-HN-BTR',
    name: 'TryVibe Bà Triệu Hai Bà Trưng',
    provinceCity: 'Hà Nội',
    districtName: 'Quận Hai Bà Trưng',
    streetAddress: '214 Bà Triệu, Phường Lê Đại Hành, Quận Hai Bà Trưng',
    latitude: 21.0124,
    longitude: 105.8492,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '024 7307 1453',
    googleMapsUrl: 'https://maps.google.com/?q=21.0124,105.8492',
    highlightsVi: 'Dòng công sở The CEO, Ví da RFID, Thắt lưng da & Nước hoa EDP',
  },
  {
    code: 'SR-DN-LDN',
    name: 'TryVibe Lê Duẩn Đà Nẵng',
    provinceCity: 'Đà Nẵng',
    districtName: 'Quận Hải Châu',
    streetAddress: '268 Lê Duẩn, Phường Tân Chính, Quận Hải Châu',
    latitude: 16.0681,
    longitude: 108.2115,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '0236 7307 1461',
    googleMapsUrl: 'https://maps.google.com/?q=16.0681,108.2115',
    highlightsVi: 'Trung tâm Miền Trung · Giữ mẫu 0₫ 24h & Đổi size 14 ngày',
  },
  {
    code: 'SR-CT-NTR',
    name: 'TryVibe Nguyễn Trãi Cần Thơ',
    provinceCity: 'Cần Thơ',
    districtName: 'Quận Ninh Kiều',
    streetAddress: '88 Nguyễn Trãi, Phường An Hội, Quận Ninh Kiều',
    latitude: 10.0369,
    longitude: 105.7848,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '0292 7307 1471',
    googleMapsUrl: 'https://maps.google.com/?q=10.0369,105.7848',
    highlightsVi: 'Trung tâm Tây Đô · Quét mã VIP YMVIP-* giảm trực tiếp 5%–15%',
  },
  {
    code: 'SR-BD-YSN',
    name: 'TryVibe Yersin Thủ Dầu Một',
    provinceCity: 'Bình Dương',
    districtName: 'TP. Thủ Dầu Một',
    streetAddress: '175 Yersin, Phường Phú Cường, TP. Thủ Dầu Một',
    latitude: 10.9804,
    longitude: 106.6519,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '0274 7307 1481',
    googleMapsUrl: 'https://maps.google.com/?q=10.9804,106.6519',
    highlightsVi: 'Đầy đủ Áo Polo Pique, Quần Short Thể Thao & Giày Sneaker Nam',
  },
  {
    code: 'SR-DNA-PVT',
    name: 'TryVibe Phạm Văn Thuận Biên Hòa',
    provinceCity: 'Đồng Nai',
    districtName: 'TP. Biên Hòa',
    streetAddress: '1128 Phạm Văn Thuận, Phường Tân Tiến, TP. Biên Hòa',
    latitude: 10.9574,
    longitude: 106.8426,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '0251 7307 1482',
    googleMapsUrl: 'https://maps.google.com/?q=10.9574,106.8426',
    highlightsVi: 'Khu thử Jeans F2–F5, Balo Laptop & Combo Tất/Boxer Nam',
  },
  {
    code: 'SR-HP-TNH',
    name: 'TryVibe Trần Nguyên Hãn Hải Phòng',
    provinceCity: 'Hải Phòng',
    districtName: 'Quận Lê Chân',
    streetAddress: '142 Trần Nguyên Hãn, Phường Trần Nguyên Hãn, Quận Lê Chân',
    latitude: 20.8525,
    longitude: 106.6743,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '0225 7307 1491',
    googleMapsUrl: 'https://maps.google.com/?q=20.8525,106.6743',
    highlightsVi: 'Áo Khoác Nam Gió/Kaki, Sơ Mi Công Sở & Phụ Kiện Da Bền Bỉ',
  },
  {
    code: 'SR-KH-TNG',
    name: 'TryVibe Thái Nguyên Nha Trang',
    provinceCity: 'Khánh Hòa',
    districtName: 'TP. Nha Trang',
    streetAddress: '76 Thái Nguyên, Phường Phương Sài, TP. Nha Trang',
    latitude: 12.2489,
    longitude: 109.1862,
    openingHoursVi: '08:30 – 22:00 hằng ngày',
    hotline: '0258 7307 1492',
    googleMapsUrl: 'https://maps.google.com/?q=12.2489,109.1862',
    highlightsVi: 'Dòng The Weekend thoáng mát, Quần Short, Dép EVA & Nước hoa 8ml',
  },
];

export interface YaMeStoresClientProps {
  initialProducts: ProductSpuDto[];
}

export function YaMeStoresClient({ initialProducts }: YaMeStoresClientProps) {
  const [selectedCity, setSelectedCity] = useState<string>('ALL');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [userCoords, setUserCoords] = useState<{
    latitude: number;
    longitude: number;
  } | null>(null);
  const [geoStatus, setGeoStatus] = useState<string | null>(null);
  const [locating, setLocating] = useState<boolean>(false);

  const [selectedProductId, setSelectedProductId] = useState<string>('');
  const [selectedSize, setSelectedSize] = useState<string>('');
  const [checkingStock, setCheckingStock] = useState<boolean>(false);
  const [liveAvailability, setLiveAvailability] =
    useState<ShowroomAvailabilityResult | null>(null);
  const [storeDirectory, setStoreDirectory] = useState<DirectoryStoreItem[]>(
    () => [...YAME_STYLE_STORE_DIRECTORY],
  );

  const directoryTopRef = useRef<HTMLElement | null>(null);

  const fetchLiveShowroomDirectory = useCallback(async () => {
    const primaryRes = await apiFetch<unknown>(
      '/bff/v1/storefront/o2o/showrooms',
      { skipAuthRefresh: true, timeoutMs: 3500 },
    );
    let rows = primaryRes.ok ? extractLiveShowroomsArray(primaryRes.data) : [];
    if (!primaryRes.ok && primaryRes.status === 404) {
      const altRes = await apiFetch<unknown>('/bff/v1/o2o/showrooms', {
        skipAuthRefresh: true,
        timeoutMs: 3500,
      });
      if (altRes.ok) {
        rows = extractLiveShowroomsArray(altRes.data);
      }
    }
    if (rows.length > 0) {
      setStoreDirectory(
        mergeLiveShowroomsWithFallback(rows, YAME_STYLE_STORE_DIRECTORY),
      );
    }
  }, []);

  useEffect(() => {
    void fetchLiveShowroomDirectory();
    const onVisibilityChange = () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        void fetchLiveShowroomDirectory();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [fetchLiveShowroomDirectory]);

  const cities = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of storeDirectory) {
      map.set(s.provinceCity, (map.get(s.provinceCity) ?? 0) + 1);
    }
    return Array.from(map.entries());
  }, [storeDirectory]);

  const selectedProduct = useMemo(
    () => initialProducts.find((p) => p.id === selectedProductId) ?? null,
    [initialProducts, selectedProductId],
  );

  const productSizes = useMemo(() => {
    if (!selectedProduct) return [];
    const set = new Set<string>();
    for (const v of selectedProduct.variants ?? []) {
      for (const sku of v.skus ?? []) {
        if (sku.sizeCode) set.add(sku.sizeCode);
      }
    }
    return Array.from(set);
  }, [selectedProduct]);

  useEffect(() => {
    if (productSizes.length > 0 && !productSizes.includes(selectedSize)) {
      setSelectedSize(productSizes[0]!);
    } else if (productSizes.length === 0) {
      setSelectedSize('');
    }
  }, [productSizes, selectedSize]);

  useEffect(() => {
    if (!selectedProductId) {
      setLiveAvailability(null);
      return undefined;
    }
    let cancelled = false;
    const run = async () => {
      setCheckingStock(true);
      const qs = new URLSearchParams({ productId: selectedProductId });
      if (selectedSize) qs.set('sizeCode', selectedSize);
      if (selectedCity !== 'ALL') qs.set('provinceQuery', selectedCity);
      if (userCoords) {
        qs.set('latitude', String(userCoords.latitude));
        qs.set('longitude', String(userCoords.longitude));
      }
      const res = await apiFetch<ShowroomAvailabilityResult>(
        `/bff/v1/storefront/showrooms/availability?${qs.toString()}`,
        { skipAuthRefresh: true },
      );
      if (!cancelled) {
        setLiveAvailability(res.ok ? res.data : null);
        setCheckingStock(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [selectedCity, selectedProductId, selectedSize, userCoords]);

  const handleGeolocate = useCallback(() => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setGeoStatus('Trình duyệt hiện tại không hỗ trợ định vị GPS.');
      return;
    }
    setLocating(true);
    setGeoStatus(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setUserCoords({
          latitude: pos.coords.latitude,
          longitude: pos.coords.longitude,
        });
        setLocating(false);
        setGeoStatus('Đã sắp xếp danh sách cửa hàng theo khoảng cách gần bạn nhất.');
      },
      () => {
        setLocating(false);
        setGeoStatus(
          'Không thể truy cập vị trí (đã từ chối quyền định vị). Bạn vẫn có thể lọc theo Tỉnh/Thành.',
        );
      },
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 120_000 },
    );
  }, []);

  const liveBranchByCodeOrCity = useMemo(() => {
    const byCode = new Map<string, ShowroomStockBranch>();
    const byCity = new Map<string, ShowroomStockBranch>();
    if (!liveAvailability) return { byCode, byCity };
    const allBranches = [
      ...(liveAvailability.requestedAreaBranches ?? []),
      ...(liveAvailability.nearestFallbacks ?? []),
      ...(liveAvailability.requestedAreaMatch
        ? [liveAvailability.requestedAreaMatch]
        : []),
    ];
    for (const b of allBranches) {
      byCode.set(b.warehouseCode.toUpperCase(), b);
      if (!byCity.has(b.provinceCity)) {
        byCity.set(b.provinceCity, b);
      }
    }
    return { byCode, byCity };
  }, [liveAvailability]);

  const enrichedStores = useMemo(() => {
    const q = foldVietnamese(searchQuery);
    const list = storeDirectory.filter((store) => {
      if (selectedCity !== 'ALL' && store.provinceCity !== selectedCity) {
        return false;
      }
      if (!q) return true;
      const haystack = foldVietnamese(
        `${store.name} ${store.districtName} ${store.streetAddress} ${store.provinceCity} ${store.code}`,
      );
      return haystack.includes(q);
    }).map((store) => {
      const distanceKm = userCoords
        ? computeHaversineDistanceKm(
            userCoords.latitude,
            userCoords.longitude,
            store.latitude,
            store.longitude,
          )
        : null;
      const matchedLive =
        liveBranchByCodeOrCity.byCode.get(store.code.toUpperCase()) ??
        liveBranchByCodeOrCity.byCity.get(store.provinceCity) ??
        null;
      return { ...store, distanceKm, matchedLive };
    });

    if (userCoords) {
      list.sort(
        (a, b) =>
          (a.distanceKm ?? Number.POSITIVE_INFINITY) -
          (b.distanceKm ?? Number.POSITIVE_INFINITY),
      );
    }
    return list;
  }, [liveBranchByCodeOrCity, searchQuery, selectedCity, storeDirectory, userCoords]);

  const pagination = usePagination(enrichedStores, {
    initialPageSize: 10,
    resetDeps: [
      selectedCity,
      searchQuery,
      userCoords,
      selectedProductId,
      selectedSize,
    ],
  });

  return (
    <div className="min-h-[70vh] bg-[#FCFCFC] text-[#202020]">
      <div className="page-width mx-auto max-w-[1280px] px-4 py-8 lg:px-10">
        {/* Breadcrumb */}
        <nav
          aria-label="Breadcrumb"
          className="flex flex-wrap items-center gap-2 text-[13px] text-[#666666]"
        >
          <Link href="/" className="text-[#202020] hover:underline">
            Trang chủ
          </Link>
          <span aria-hidden="true">›</span>
          <span className="text-[#202020]">Hệ thống Cửa hàng</span>
        </nav>

        {/* Header & Geolocation Banner */}
        <section
          data-testid="stores-hero-section"
          className="mt-4 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-6 sm:p-8"
        >
          <div className="grid items-center gap-6 lg:grid-cols-12">
            <div className="lg:col-span-8">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-none bg-[#000000] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-[#FFFFFF]">
                  O2O SHOWROOM TOÀN QUỐC
                </span>
                <span className="rounded-none border border-[#DDDDDD] bg-[#FCFCFC] px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-[#202020] tabular-nums">
                  {storeDirectory.length} CHI NHÁNH · MỞ CỬA 08:30 – 22:00
                </span>
              </div>

              <h1 className="mt-3 font-[family-name:var(--yame-serif,Georgia,serif)] text-[30px] leading-tight font-normal text-[#000000] sm:text-[40px]">
                Hệ Thống Cửa Hàng Đồ Nam &amp; Giữ Đồ 0₫
              </h1>

              <p className="mt-2 max-w-2xl text-[14px] leading-relaxed text-[#666666]">
                Trải nghiệm trực tiếp phom áo quần <strong>F1–F5</strong>, Jeans{' '}
                <strong>29–36</strong>, Giày Dép <strong>39–45</strong> và thử mùi
                Nước hoa EDP <strong>No.01–No.10</strong>. Kiểm tra tồn kho thực tế
                theo size và đặt giữ mẫu <strong>0₫</strong> trước khi ghé shop.
              </p>
            </div>

            <div className="flex flex-col items-stretch gap-2.5 lg:col-span-4 lg:items-end">
              <button
                type="button"
                data-testid="stores-geolocate-btn"
                disabled={locating}
                onClick={handleGeolocate}
                className="inline-flex h-[46px] w-full cursor-pointer items-center justify-center gap-2 rounded-none bg-[#1C2024] px-5 text-[12px] font-semibold uppercase tracking-[0.08em] text-[#FFFFFF] transition-colors hover:bg-[#000000] disabled:opacity-50 lg:w-auto"
              >
                <span aria-hidden="true">◎</span>
                <span>
                  {locating
                    ? 'Đang xác định vị trí...'
                    : userCoords
                      ? 'Cập nhật vị trí gần tôi nhất'
                      : 'Tìm cửa hàng gần tôi nhất'}
                </span>
              </button>

              {geoStatus ? (
                <p className="text-[12px] text-[#666666] lg:text-right">
                  {geoStatus}
                </p>
              ) : null}
            </div>
          </div>

          {/* O2O 4-Pillar Service Strip */}
          <div className="mt-6 grid grid-cols-2 gap-3 border-t border-[#EEEEEE] pt-5 lg:grid-cols-4">
            <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#000000]">
                GIỮ ĐỒ 0Đ TRONG 24H
              </p>
              <p className="mt-1 text-[12px] text-[#666666]">
                Đặt giữ tối đa 3 mẫu không cần cọc trước, thử vừa mới thanh toán.
              </p>
            </div>
            <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#000000]">
                QUÉT BARCODE VIP 5%–15%
              </p>
              <p className="mt-1 text-[12px] text-[#666666]">
                Mở mã vạch YMVIP tại trang /vip để giảm trực tiếp tại quầy POS.
              </p>
            </div>
            <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#000000]">
                ĐỔI HÀNG LIÊN CHI NHÁNH 14 NGÀY
              </p>
              <p className="mt-1 text-[12px] text-[#666666]">
                Mua Online nhận tại nhà vẫn đổi size miễn phí tại mọi cửa hàng.
              </p>
            </div>
            <div className="rounded-none border border-[#EEEEEE] bg-[#FCFCFC] p-3.5">
              <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#000000]">
                MUA LẺ POS KHÔNG GIỚI HẠN 50K
              </p>
              <p className="mt-1 text-[12px] text-[#666666]">
                Mua lẻ tất vớ, phụ kiện trực tiếp tại quầy không áp mức tối thiểu.
              </p>
            </div>
          </div>
        </section>

        {/* Live Product & Size Branch Stock Checker */}
        {initialProducts.length > 0 ? (
          <section
            data-testid="stores-stock-checker"
            className="mt-6 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-5 sm:p-6"
          >
            <div className="grid items-end gap-4 md:grid-cols-12">
              <div className="md:col-span-6">
                <label
                  htmlFor="store-product-select"
                  className="block text-[11px] font-semibold uppercase tracking-[0.1em] text-[#666666]"
                >
                  Kiểm tra tồn kho tại cửa hàng theo sản phẩm Nam
                </label>
                <select
                  id="store-product-select"
                  value={selectedProductId}
                  onChange={(e) => setSelectedProductId(e.target.value)}
                  className="mt-1.5 h-[42px] w-full cursor-pointer rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 text-[13px] text-[#202020] outline-none focus:border-[#000000]"
                >
                  <option value="">
                    — Chọn sản phẩm để kiểm tra tồn kho &amp; giữ đồ 0₫ —
                  </option>
                  {initialProducts.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({FORMAT_VND(p.minPriceVnd)})
                    </option>
                  ))}
                </select>
              </div>

              <div className="md:col-span-3">
                <label
                  htmlFor="store-size-select"
                  className="block text-[11px] font-semibold uppercase tracking-[0.1em] text-[#666666]"
                >
                  Kích cỡ / Dung tích
                </label>
                <select
                  id="store-size-select"
                  disabled={!selectedProduct || productSizes.length === 0}
                  value={selectedSize}
                  onChange={(e) => setSelectedSize(e.target.value)}
                  className="mt-1.5 h-[42px] w-full cursor-pointer rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 text-[13px] text-[#202020] tabular-nums outline-none focus:border-[#000000] disabled:bg-[#F5F5F5] disabled:text-[#888888]"
                >
                  {productSizes.length === 0 ? (
                    <option value="">Chọn sản phẩm trước</option>
                  ) : (
                    productSizes.map((sz) => (
                      <option key={sz} value={sz}>
                        Size {sz}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="md:col-span-3">
                {selectedProduct ? (
                  <Link
                    href={`/san-pham/${encodeURIComponent(selectedProduct.slug)}`}
                    className="inline-flex h-[42px] w-full items-center justify-center rounded-none bg-[#1C2024] px-4 text-[12px] font-semibold uppercase tracking-[0.06em] text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                  >
                    Đặt giữ mẫu 0₫ trên PDP →
                  </Link>
                ) : (
                  <Link
                    href="/bo-suu-tap"
                    className="inline-flex h-[42px] w-full items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-4 text-[12px] font-medium uppercase tracking-[0.06em] text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                  >
                    Xem toàn bộ Bộ sưu tập
                  </Link>
                )}
              </div>
            </div>

            {selectedProduct ? (
              <p className="mt-3 text-[12px] text-[#666666] tabular-nums">
                {checkingStock
                  ? 'Đang kiểm tra tồn kho thời gian thực tại hệ thống Showroom...'
                  : liveAvailability
                    ? `Tổng tồn kho khả dụng tại Showroom cho "${selectedProduct.name}"${selectedSize ? ` (Size ${selectedSize})` : ''}: ${liveAvailability.totalAvailableAcrossShowrooms} sản phẩm.`
                    : 'Đang hiển thị danh bạ cửa hàng tiêu chuẩn — nhấn vào trang chi tiết sản phẩm để đặt giữ mẫu 0₫ tại chi nhánh gần bạn.'}
              </p>
            ) : null}
          </section>
        ) : null}

        {/* City Tabs & Search Bar */}
        <section ref={directoryTopRef} className="mt-8 scroll-mt-24">
          <div className="flex flex-col gap-4 border-y border-[#EEEEEE] py-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSelectedCity('ALL')}
                className={`h-8 cursor-pointer rounded-none px-3 text-[12px] font-medium transition-colors tabular-nums ${
                  selectedCity === 'ALL'
                    ? 'border border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                    : 'border border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                }`}
              >
                Tất cả ({storeDirectory.length})
              </button>
              {cities.map(([city, count]) => (
                <button
                  key={city}
                  type="button"
                  onClick={() => setSelectedCity(city)}
                  className={`h-8 cursor-pointer rounded-none px-3 text-[12px] font-medium transition-colors tabular-nums ${
                    selectedCity === city
                      ? 'border border-[#1C2024] bg-[#1C2024] text-[#FFFFFF]'
                      : 'border border-[#DDDDDD] bg-[#FFFFFF] text-[#202020] hover:border-[#000000]'
                  }`}
                >
                  {city} ({count})
                </button>
              ))}
            </div>

            <div className="w-full lg:w-[320px]">
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Tìm theo quận, tên đường, chi nhánh..."
                aria-label="Tìm kiếm cửa hàng TryVibe"
                data-testid="stores-search-input"
                className="h-9 w-full rounded-none border border-[#DDDDDD] bg-[#FFFFFF] px-3 text-[13px] text-[#202020] outline-none focus:border-[#000000]"
              />
            </div>
          </div>

          {enrichedStores.length === 0 ? (
            <div className="mt-6 rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-10 text-center">
              <p className="font-[family-name:var(--yame-serif,Georgia,serif)] text-2xl text-[#000000]">
                Không tìm thấy cửa hàng khớp từ khóa
              </p>
              <button
                type="button"
                onClick={() => {
                  setSelectedCity('ALL');
                  setSearchQuery('');
                }}
                className="mt-4 inline-flex h-[40px] cursor-pointer items-center justify-center rounded-none bg-[#1C2024] px-5 text-[12px] font-medium text-[#FFFFFF] hover:bg-[#000000]"
              >
                Xem lại tất cả {storeDirectory.length} cửa hàng
              </button>
            </div>
          ) : (
            <>
              <div
                data-testid="stores-directory-grid"
                className="mt-6 grid gap-4 md:grid-cols-2"
              >
                {pagination.pageItems.map((store) => (
                  <article
                    key={store.code}
                    data-testid={`store-card-${store.code}`}
                    className="flex flex-col justify-between rounded-none border border-[#E5E5E5] bg-[#FFFFFF] p-5"
                  >
                    <div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="whitespace-nowrap rounded-none bg-[#000000] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-[#FFFFFF] tabular-nums">
                            {store.code}
                          </span>
                          <span className="whitespace-nowrap text-[12px] font-medium text-[#666666]">
                            {store.provinceCity} · {store.districtName}
                          </span>
                        </div>

                        {store.distanceKm !== null ? (
                          <span className="whitespace-nowrap rounded-none border border-[#15803D]/30 bg-[#15803D]/10 px-2.5 py-0.5 text-[11px] font-semibold text-[#15803D] tabular-nums">
                            Cách bạn {store.distanceKm.toFixed(2)} km
                          </span>
                        ) : null}
                      </div>

                      <h2 className="mt-2.5 text-[17px] font-semibold text-[#000000]">
                        {store.name}
                      </h2>

                      <p
                        className="mt-1 truncate text-[13px] text-[#202020]"
                        title={store.streetAddress}
                      >
                        {store.streetAddress}
                      </p>

                      <p
                        className="mt-1.5 line-clamp-2 text-[12px] text-[#666666]"
                        title={store.highlightsVi}
                      >
                        {store.highlightsVi}
                      </p>

                      {selectedProduct && store.matchedLive ? (
                        <div className="mt-3 rounded-none border border-[#EEEEEE] bg-[#FCFCFC] px-3 py-2 text-[12px] tabular-nums">
                          {store.matchedLive.availableQty > 0 ? (
                            <span className="font-medium text-[#15803D]">
                              ✓ Còn {store.matchedLive.availableQty} sản phẩm tại khu
                              vực này
                              {store.matchedLive.eligibleForZeroVndHold
                                ? ' · Hỗ trợ Giữ mẫu 0₫'
                                : ''}
                            </span>
                          ) : (
                            <span className="text-[#888888]">
                              Tạm hết size đang chọn tại chi nhánh · Nhận điều chuyển /
                              Freeship từ 50.000₫
                            </span>
                          )}
                        </div>
                      ) : null}
                    </div>

                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#EEEEEE] pt-3.5 text-[12px]">
                      <div className="whitespace-nowrap text-[#666666] tabular-nums">
                        <span>{store.openingHoursVi}</span>
                        <span> · {store.hotline}</span>
                      </div>

                      <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
                        <a
                          href={store.googleMapsUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex h-8 items-center justify-center rounded-none border border-[#1C2024] bg-[#FFFFFF] px-3 text-[11px] font-medium text-[#1C2024] transition-colors hover:bg-[#1C2024] hover:text-[#FFFFFF]"
                        >
                          Chỉ đường Maps
                        </a>
                        <Link
                          href={
                            selectedProduct
                              ? `/san-pham/${encodeURIComponent(selectedProduct.slug)}`
                              : '/bo-suu-tap'
                          }
                          className="inline-flex h-8 items-center justify-center rounded-none bg-[#1C2024] px-3 text-[11px] font-medium text-[#FFFFFF] transition-colors hover:bg-[#000000]"
                        >
                          Giữ đồ 0₫
                        </Link>
                      </div>
                    </div>
                  </article>
                ))}
              </div>

              <PaginationBar
                page={pagination.page}
                totalPages={pagination.totalPages}
                totalItems={pagination.totalItems}
                pageSize={pagination.pageSize}
                pageSizeOptions={[10, 20, 50]}
                itemLabel="cửa hàng"
                scrollTargetRef={directoryTopRef}
                alwaysShow
                ariaLabel="Phân trang danh bạ cửa hàng TryVibe"
                testId="stores-directory-pagination"
                onPageChange={pagination.setPage}
                onPageSizeChange={pagination.setPageSize}
              />
            </>
          )}
        </section>
      </div>
    </div>
  );
}
