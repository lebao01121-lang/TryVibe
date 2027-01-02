'use client';

import { useEffect, useState } from 'react';
import {
  BRAND_IDENTITY,
  type PublicAgencyProfileResponse,
} from '@atelier/contracts';

const DEFAULT_SHOWROOM_ADDRESS =
  '28 Tràng Tiền, Hoàn Kiếm, Hà Nội & 14 Xuân Thủy, Thảo Điền, TP.HCM · 09:00 – 21:00 hằng ngày';
const BUILTIN_VAULT_DEFAULT_ADDRESS_PREFIX = 'Số 88 Phố Tràng Tiền';
const BUILTIN_VAULT_DEFAULT_EMAIL = 'billing@tryvibe.local';

export const DEFAULT_STOREFRONT_AGENCY_PROFILE: PublicAgencyProfileResponse = {
  agencyDisplayName: BRAND_IDENTITY.fullName,
  sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
  sellerTaxCode: '0109998888',
  sellerAddress: DEFAULT_SHOWROOM_ADDRESS,
  hotlinePhone: '',
  billingEmail: '',
  updatedAt: null,
};

export const PUBLIC_AGENCY_PROFILE_TTL_MS = 60_000;

let cachedAgencyProfile: PublicAgencyProfileResponse | null = null;
let cachedAgencyProfileAtMs = 0;
let inFlightAgencyProfilePromise: Promise<PublicAgencyProfileResponse> | null =
  null;

export function isCachedAgencyProfileFresh(nowMs = Date.now()): boolean {
  return (
    cachedAgencyProfile !== null &&
    nowMs - cachedAgencyProfileAtMs < PUBLIC_AGENCY_PROFILE_TTL_MS
  );
}

export function resetPublicAgencyProfileCacheForTest(): void {
  cachedAgencyProfile = null;
  cachedAgencyProfileAtMs = 0;
  inFlightAgencyProfilePromise = null;
}

export function normalizePublicAgencyProfile(
  raw: unknown,
): PublicAgencyProfileResponse | null {
  if (!raw || typeof raw !== 'object') return null;
  const envelope = raw as Record<string, unknown>;
  const payload =
    envelope.data &&
    typeof envelope.data === 'object' &&
    !Array.isArray(envelope.data)
      ? (envelope.data as Record<string, unknown>)
      : envelope;

  const agencyDisplayName =
    typeof payload.agencyDisplayName === 'string' &&
    payload.agencyDisplayName.trim().length > 0
      ? payload.agencyDisplayName.trim()
      : null;
  if (!agencyDisplayName) return null;

  const sellerLegalName =
    typeof payload.sellerLegalName === 'string' &&
    payload.sellerLegalName.trim().length > 0
      ? payload.sellerLegalName.trim()
      : agencyDisplayName;

  const rawAddress =
    typeof payload.sellerAddress === 'string'
      ? payload.sellerAddress.trim()
      : '';
  const sellerAddress =
    rawAddress.length > 0 &&
    !rawAddress.startsWith(BUILTIN_VAULT_DEFAULT_ADDRESS_PREFIX)
      ? rawAddress
      : rawAddress || DEFAULT_SHOWROOM_ADDRESS;

  const rawEmail =
    typeof payload.billingEmail === 'string' ? payload.billingEmail.trim() : '';
  const billingEmail =
    rawEmail && rawEmail !== BUILTIN_VAULT_DEFAULT_EMAIL ? rawEmail : '';

  return {
    agencyDisplayName,
    sellerLegalName,
    sellerTaxCode:
      typeof payload.sellerTaxCode === 'string'
        ? payload.sellerTaxCode.trim()
        : '',
    sellerAddress,
    hotlinePhone:
      typeof payload.hotlinePhone === 'string'
        ? payload.hotlinePhone.trim()
        : '',
    billingEmail,
    updatedAt:
      typeof payload.updatedAt === 'string' ? payload.updatedAt : null,
  };
}

export function formatStorefrontAgencyContactLine(
  profile: PublicAgencyProfileResponse,
  fallbackAddress = DEFAULT_SHOWROOM_ADDRESS,
): string {
  const parts: string[] = [];
  const addr = profile.sellerAddress?.trim() || fallbackAddress;
  if (addr) {
    parts.push(addr);
  }
  if (profile.hotlinePhone?.trim()) {
    parts.push(`Hotline: ${profile.hotlinePhone.trim()}`);
  }
  if (profile.billingEmail?.trim()) {
    parts.push(profile.billingEmail.trim());
  }
  return parts.join(' · ');
}

export async function fetchPublicAgencyProfileOnce(options?: {
  force?: boolean;
}): Promise<PublicAgencyProfileResponse> {
  if (!options?.force && isCachedAgencyProfileFresh()) {
    return cachedAgencyProfile!;
  }
  if (inFlightAgencyProfilePromise) {
    return inFlightAgencyProfilePromise;
  }

  inFlightAgencyProfilePromise = (async () => {
    try {
      const res = await fetch('/api/v1/public/agency-profile', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(3500),
      });
      if (!res.ok) {
        return cachedAgencyProfile ?? DEFAULT_STOREFRONT_AGENCY_PROFILE;
      }
      const json = (await res.json()) as unknown;
      const normalized = normalizePublicAgencyProfile(json);
      if (normalized) {
        cachedAgencyProfile = normalized;
        cachedAgencyProfileAtMs = Date.now();
        return normalized;
      }
    } catch {
      // Non-blocking fallback when offline or in isolated UI environments
    }
    return cachedAgencyProfile ?? DEFAULT_STOREFRONT_AGENCY_PROFILE;
  })().finally(() => {
    inFlightAgencyProfilePromise = null;
  });

  return inFlightAgencyProfilePromise;
}

export function usePublicAgencyProfile(): PublicAgencyProfileResponse {
  const [profile, setProfile] = useState<PublicAgencyProfileResponse>(
    () => cachedAgencyProfile ?? DEFAULT_STOREFRONT_AGENCY_PROFILE,
  );

  useEffect(() => {
    if (typeof window === 'undefined' || process.env.NODE_ENV === 'test') {
      return undefined;
    }
    let active = true;
    const syncProfile = () => {
      void fetchPublicAgencyProfileOnce().then((loaded) => {
        if (active) {
          setProfile(loaded);
        }
      });
    };
    syncProfile();

    const onVisibilityChange = () => {
      if (
        document.visibilityState === 'visible' &&
        !isCachedAgencyProfileFresh()
      ) {
        syncProfile();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  return profile;
}
