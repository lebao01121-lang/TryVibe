export interface BreadcrumbItemInput {
  name: string;
  path: string;
}

export interface ItemListEntryInput {
  name: string;
  url: string;
  image?: string | null;
  priceVnd?: number;
}

export function serializeSafeJsonLd(
  payload: Record<string, unknown> | Array<Record<string, unknown>>,
): string {
  if (Array.isArray(payload)) {
    const firstContext = payload.find(
      (entry) =>
        Boolean(entry) &&
        typeof entry['@context'] === 'string' &&
        entry['@context'].trim().length > 0,
    )?.['@context'];
    const context =
      typeof firstContext === 'string' ? firstContext : 'https://schema.org';
    const graph = payload
      .filter((entry): entry is Record<string, unknown> =>
        Boolean(entry && typeof entry === 'object'),
      )
      .map((entry) => {
        const rest = { ...entry };
        delete rest['@context'];
        return rest;
      });
    return JSON.stringify({
      '@context': context,
      '@graph': graph,
    }).replace(/</g, '\\u003c');
  }
  const normalized =
    typeof payload['@context'] === 'string' &&
    payload['@context'].trim().length > 0
      ? payload
      : { '@context': 'https://schema.org', ...payload };
  return JSON.stringify(normalized).replace(/</g, '\\u003c');
}

export function buildOrganizationJsonLd(siteUrl: string): Record<string, unknown> {
  const base = siteUrl.replace(/\/+$/, '');
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: 'TryVibe Fashion Store',
    alternateName: 'TryVibe',
    url: base,
    logo: `${base}/icon.svg`,
    description:
      'Thương hiệu thời trang & phụ kiện Nam TryVibe: Áo thun, Sơ mi, Áo khoác, Quần Jeans 29–36, Giày Dép 39–45, Nước Hoa EDP No.01–No.10, phom chuẩn F1–F5, Thẻ VIP 5–15% và Freeship toàn quốc từ 50.000₫.',
    address: {
      '@type': 'PostalAddress',
      streetAddress:
        '28 Tràng Tiền, Hoàn Kiếm, Hà Nội & 14 Xuân Thủy, Thảo Điền, TP.HCM',
      addressLocality: 'Hà Nội & TP.HCM',
      addressCountry: 'VN',
    },
    contactPoint: {
      '@type': 'ContactPoint',
      contactType: 'customer service',
      areaServed: 'VN',
      availableLanguage: ['Vietnamese', 'English'],
    },
  };
}

export function buildWebSiteJsonLd(siteUrl: string): Record<string, unknown> {
  const base = siteUrl.replace(/\/+$/, '');
  return {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'TryVibe Fashion Store',
    url: base,
    inLanguage: 'vi-VN',
    potentialAction: {
      '@type': 'SearchAction',
      target: {
        '@type': 'EntryPoint',
        urlTemplate: `${base}/bo-suu-tap?q={search_term_string}`,
      },
      'query-input': 'required name=search_term_string',
    },
  };
}

export function buildBreadcrumbListJsonLd(
  siteUrl: string,
  items: BreadcrumbItemInput[],
): Record<string, unknown> {
  const base = siteUrl.replace(/\/+$/, '');
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: item.name,
      item: item.path.startsWith('http')
        ? item.path
        : `${base}${item.path.startsWith('/') ? item.path : `/${item.path}`}`,
    })),
  };
}

export function buildItemListJsonLd(
  siteUrl: string,
  listName: string,
  entries: ItemListEntryInput[],
): Record<string, unknown> {
  const base = siteUrl.replace(/\/+$/, '');
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: listName,
    numberOfItems: entries.length,
    itemListElement: entries.slice(0, 30).map((entry, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      url: entry.url.startsWith('http')
        ? entry.url
        : `${base}${entry.url.startsWith('/') ? entry.url : `/${entry.url}`}`,
      item: {
        '@type': 'Product',
        name: entry.name,
        url: entry.url.startsWith('http')
          ? entry.url
          : `${base}${entry.url.startsWith('/') ? entry.url : `/${entry.url}`}`,
        ...(entry.image ? { image: entry.image } : {}),
        ...(typeof entry.priceVnd === 'number' && entry.priceVnd > 0
          ? {
              offers: {
                '@type': 'Offer',
                priceCurrency: 'VND',
                price: entry.priceVnd,
              },
            }
          : {}),
      },
    })),
  };
}

export interface BrandJsonLdInput {
  name: string;
  slug: string;
  description?: string | null;
  logoUrl?: string | null;
  imageUrl?: string | null;
  originCountry?: string | null;
}

export function buildBrandJsonLd(
  siteUrl: string,
  brand: BrandJsonLdInput,
): Record<string, unknown> {
  const base = siteUrl.replace(/\/+$/, '');
  return {
    '@context': 'https://schema.org',
    '@type': 'Brand',
    name: brand.name,
    url: `${base}/thuong-hieu/${encodeURIComponent(brand.slug)}`,
    ...(brand.description ? { description: brand.description } : {}),
    ...(brand.logoUrl ? { logo: brand.logoUrl } : {}),
    ...(brand.imageUrl ? { image: brand.imageUrl } : {}),
    ...(brand.originCountry
      ? {
          additionalProperty: {
            '@type': 'PropertyValue',
            name: 'Xuất xứ',
            value: brand.originCountry,
          },
        }
      : {}),
  };
}

export interface CollectionPageJsonLdInput {
  name: string;
  description: string;
  path: string;
  imageUrl?: string | null;
  brandName?: string | null;
  numberOfItems?: number;
}

export function buildCollectionPageJsonLd(
  siteUrl: string,
  input: CollectionPageJsonLdInput,
): Record<string, unknown> {
  const base = siteUrl.replace(/\/+$/, '');
  const fullUrl = input.path.startsWith('http')
    ? input.path
    : `${base}${input.path.startsWith('/') ? input.path : `/${input.path}`}`;
  return {
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: input.name,
    description: input.description,
    url: fullUrl,
    inLanguage: 'vi-VN',
    ...(input.imageUrl ? { image: input.imageUrl } : {}),
    ...(input.brandName
      ? {
          about: {
            '@type': 'Brand',
            name: input.brandName,
          },
        }
      : {}),
    ...(typeof input.numberOfItems === 'number'
      ? { numberOfItems: input.numberOfItems }
      : {}),
  };
}
