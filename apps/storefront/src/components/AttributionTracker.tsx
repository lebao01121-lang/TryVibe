'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef } from 'react';
import { apiFetch } from '@/lib/api-client';
import {
  emitPixelEvent,
  extractAttributionFromSearch,
  getOrCreateVisitorHash,
  readAttributionCookie,
  writeAttributionCookie,
} from '@/lib/attribution';

function AttributionTrackerInner() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const lastTrackedAttribKeyRef = useRef<string>('');
  const lastPageViewUrlRef = useRef<string>('');

  const searchStr = searchParams.toString();

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const currentPath = pathname || window.location.pathname || '/';
    const fullUrl = `${window.location.origin}${currentPath}${searchStr ? `?${searchStr}` : ''}`;

    const captured = extractAttributionFromSearch(
      searchStr ? `?${searchStr}` : '',
      currentPath,
    );

    if (captured) {
      const existing = readAttributionCookie();
      const merged = {
        ...(existing ?? {}),
        ...captured,
        visitorHash: captured.visitorHash || existing?.visitorHash || getOrCreateVisitorHash(),
      };
      writeAttributionCookie(merged);

      const dedupeKey = JSON.stringify({
        utmSource: merged.utmSource ?? '',
        utmMedium: merged.utmMedium ?? '',
        utmCampaign: merged.utmCampaign ?? '',
        utmContent: merged.utmContent ?? '',
        affiliateCode: merged.affiliateCode ?? '',
        referralCode: merged.referralCode ?? '',
        landingPath: merged.landingPath ?? '',
      });

      if (dedupeKey !== lastTrackedAttribKeyRef.current) {
        lastTrackedAttribKeyRef.current = dedupeKey;
        void apiFetch<unknown>('/bff/v1/storefront/attribution/track', {
          method: 'POST',
          skipAuthRefresh: true,
          timeoutMs: 4000,
          body: JSON.stringify({
            ...(merged.utmSource ? { utmSource: merged.utmSource } : {}),
            ...(merged.utmMedium ? { utmMedium: merged.utmMedium } : {}),
            ...(merged.utmCampaign ? { utmCampaign: merged.utmCampaign } : {}),
            ...(merged.utmContent ? { utmContent: merged.utmContent } : {}),
            ...(merged.affiliateCode ? { affiliateCode: merged.affiliateCode } : {}),
            ...(merged.referralCode ? { referralCode: merged.referralCode } : {}),
            landingPath: merged.landingPath || currentPath,
            visitorHash: merged.visitorHash,
          }),
        });
      }
    }

    if (lastPageViewUrlRef.current !== fullUrl) {
      lastPageViewUrlRef.current = fullUrl;
      void emitPixelEvent({
        eventName: 'PageView',
        pageUrl: fullUrl,
      });
    }
  }, [pathname, searchStr]);

  return null;
}

export function AttributionTracker() {
  return (
    <Suspense fallback={null}>
      <AttributionTrackerInner />
    </Suspense>
  );
}
