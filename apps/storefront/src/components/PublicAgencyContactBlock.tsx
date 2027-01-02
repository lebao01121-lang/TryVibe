'use client';

import { BRAND_IDENTITY } from '@atelier/contracts';
import {
  formatStorefrontAgencyContactLine,
  usePublicAgencyProfile,
} from '@/hooks/usePublicAgencyProfile';

export function PublicAgencyFooterContact({
  fallbackAddress,
}: {
  fallbackAddress: string;
}) {
  const profile = usePublicAgencyProfile();
  const contactLine = formatStorefrontAgencyContactLine(
    profile,
    fallbackAddress,
  );

  return (
    <p
      data-testid="storefront-public-agency-contact"
      className="mt-4 text-xs leading-relaxed text-white/65"
    >
      {contactLine}
    </p>
  );
}

export function PublicAgencyFooterCopyright({
  defaultBrandName = BRAND_IDENTITY.fullName,
}: {
  defaultBrandName?: string;
}) {
  const profile = usePublicAgencyProfile();
  const displayName =
    profile.agencyDisplayName?.trim() || defaultBrandName;
  const hasCustomLegal =
    profile.sellerLegalName?.trim() &&
    profile.sellerLegalName.trim().toUpperCase() !==
      'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE';

  return (
    <span data-testid="storefront-public-agency-copyright">
      © {new Date().getFullYear()} {displayName}
      {hasCustomLegal ? ` (${profile.sellerLegalName.trim()})` : ''}. Bảo lưu
      mọi quyền.
    </span>
  );
}
