'use client';

import { useState } from 'react';
import type { HumanSkuDisplayMeta } from '../procurement/procurement-utils';
import { resolveOrderGarmentThumbUrl } from './order-utils';

export interface OrderGarmentThumbProps {
  skuId?: string | null;
  skuCode?: string | null;
  fallbackImageUrl?: string | null;
  alt?: string | null;
  skuLookupMap?: ReadonlyMap<string, HumanSkuDisplayMeta> | null;
}

export function OrderGarmentThumb({
  skuId,
  skuCode,
  fallbackImageUrl,
  alt,
  skuLookupMap,
}: OrderGarmentThumbProps) {
  const thumbUrl = resolveOrderGarmentThumbUrl(
    { skuId, skuCode, fallbackImageUrl },
    skuLookupMap,
  );
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = Boolean(thumbUrl) && failedUrl !== thumbUrl;

  return (
    <div className="flex h-12 w-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[var(--adm-border)] bg-[var(--adm-surface-subtle)]">
      {showImage ? (
        <img
          src={thumbUrl!}
          alt={alt || 'Ảnh sản phẩm'}
          loading="lazy"
          onError={() => setFailedUrl(thumbUrl)}
          className="h-12 w-9 rounded-lg object-cover"
        />
      ) : (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          className="h-4 w-4 text-[var(--adm-text-muted)]"
        >
          <path d="M9 4.5a3 3 0 0 0 6 0l4.5 2.5-2 3.5-2.5-1V19a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V9.5l-2.5 1-2-3.5L9 4.5Z" />
        </svg>
      )}
    </div>
  );
}
