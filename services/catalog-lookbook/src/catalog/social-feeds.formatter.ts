import type {
  SocialFeedProductItem,
  SocialFeedProductsResponse,
} from './catalog.service';

export function escapeXml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

const CSV_FORMULA_INJECTION_REGEX = /^(?:[\t\r]|[\s\t\r]*[=+\-@])/;

export function escapeCsvField(raw: unknown): string {
  let str = String(raw ?? '');
  if (CSV_FORMULA_INJECTION_REGEX.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toAbsoluteUrl(rawUrl: string, baseUrl: string): string {
  const clean = rawUrl.trim();
  if (!clean) return baseUrl;
  if (/^https?:\/\//i.test(clean)) return clean;
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const cleanPath = clean.startsWith('/') ? clean : `/${clean}`;
  return `${cleanBase}${cleanPath}`;
}

function formatPriceVnd(amount: number): string {
  return `${Math.max(0, Math.round(amount))} VND`;
}

function mapAvailabilityMeta(avail: SocialFeedProductItem['availability']): string {
  return avail === 'in_stock' ? 'in stock' : 'out of stock';
}

export function formatGoogleShoppingXml(
  feed: SocialFeedProductsResponse,
  storefrontBaseUrl: string,
): string {
  const baseUrl = storefrontBaseUrl.replace(/\/+$/, '');

  const itemNodes = feed.items
    .map((item) => {
      const link = toAbsoluteUrl(item.canonicalPath, baseUrl);
      const imageLink = toAbsoluteUrl(item.imageUrl, baseUrl);
      const lines: string[] = [
        '    <item>',
        `      <g:id>${escapeXml(item.id)}</g:id>`,
        `      <g:item_group_id>${escapeXml(item.itemGroupId)}</g:item_group_id>`,
        `      <g:title>${escapeXml(item.title)}</g:title>`,
        `      <g:description>${escapeXml(item.description)}</g:description>`,
        `      <g:link>${escapeXml(link)}</g:link>`,
        `      <g:image_link>${escapeXml(imageLink)}</g:image_link>`,
        `      <g:availability>${escapeXml(item.availability)}</g:availability>`,
        `      <g:price>${escapeXml(formatPriceVnd(item.priceVnd))}</g:price>`,
      ];
      if (item.salePriceVnd !== null && item.salePriceVnd > 0 && item.salePriceVnd < item.priceVnd) {
        lines.push(`      <g:sale_price>${escapeXml(formatPriceVnd(item.salePriceVnd))}</g:sale_price>`);
      }
      lines.push(
        `      <g:brand>${escapeXml(item.brand)}</g:brand>`,
        `      <g:mpn>${escapeXml(item.mpn)}</g:mpn>`,
        `      <g:condition>${escapeXml(item.condition)}</g:condition>`,
      );
      if (item.gtin) {
        lines.push(`      <g:gtin>${escapeXml(item.gtin)}</g:gtin>`);
      }
      if (item.color) {
        lines.push(`      <g:color>${escapeXml(item.color)}</g:color>`);
      }
      if (item.size) {
        lines.push(`      <g:size>${escapeXml(item.size)}</g:size>`);
      }
      lines.push('    </item>');
      return lines.join('\n');
    })
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">',
    '  <channel>',
    '    <title>YaMe.vn — Thời Trang Nam Thiết Yếu Google Shopping Feed</title>',
    `    <link>${escapeXml(baseUrl)}</link>`,
    '    <description>Thời trang nam thiết yếu YaMe.vn: Áo thun Coolmax, Sơ mi chống nhăn, Quần Jeans 29–36, Giày 39–45, Nước hoa EDP & Phụ kiện nam.</description>',
    ...(itemNodes ? [itemNodes] : []),
    '  </channel>',
    '</rss>',
  ].join('\n');
}

export function formatMetaCatalogCsv(
  feed: SocialFeedProductsResponse,
  storefrontBaseUrl: string,
): string {
  const baseUrl = storefrontBaseUrl.replace(/\/+$/, '');
  const header =
    'id,title,description,availability,condition,price,link,image_link,brand,sale_price,item_group_id';

  const rows = feed.items.map((item) => {
    const link = toAbsoluteUrl(item.canonicalPath, baseUrl);
    const imageLink = toAbsoluteUrl(item.imageUrl, baseUrl);
    const saleFormatted =
      item.salePriceVnd !== null && item.salePriceVnd > 0 && item.salePriceVnd < item.priceVnd
        ? formatPriceVnd(item.salePriceVnd)
        : '';

    return [
      item.id,
      item.title,
      item.description,
      mapAvailabilityMeta(item.availability),
      item.condition,
      formatPriceVnd(item.priceVnd),
      link,
      imageLink,
      item.brand,
      saleFormatted,
      item.itemGroupId,
    ]
      .map(escapeCsvField)
      .join(',');
  });

  return [header, ...rows].join('\r\n');
}

export interface TikTokCatalogFeedItem {
  id: string;
  skuId: string;
  productId: string;
  itemGroupId: string;
  title: string;
  description: string;
  link: string;
  imageLink: string;
  additionalImageLinks: string[];
  availability: 'in_stock' | 'out_of_stock';
  condition: 'new';
  priceVnd: number;
  salePriceVnd: number | null;
  effectivePriceVnd: number;
  priceFormatted: string;
  salePriceFormatted: string | null;
  currency: 'VND';
  brand: string;
  mpn: string;
  category: string;
  color: string;
  colorFamily: string;
  size: string;
}

export interface TikTokCatalogFeedPayload {
  generatedAt: string;
  totalActiveProducts: number;
  totalFeedItems: number;
  currency: 'VND';
  items: TikTokCatalogFeedItem[];
}

export function formatTikTokCatalogJson(
  feed: SocialFeedProductsResponse,
  storefrontBaseUrl: string,
): TikTokCatalogFeedPayload {
  const baseUrl = storefrontBaseUrl.replace(/\/+$/, '');

  const items: TikTokCatalogFeedItem[] = feed.items.map((item) => {
    const hasSale =
      item.salePriceVnd !== null && item.salePriceVnd > 0 && item.salePriceVnd < item.priceVnd;
    return {
      id: item.id,
      skuId: item.skuId,
      productId: item.productId,
      itemGroupId: item.itemGroupId,
      title: item.title,
      description: item.description,
      link: toAbsoluteUrl(item.canonicalPath, baseUrl),
      imageLink: toAbsoluteUrl(item.imageUrl, baseUrl),
      additionalImageLinks: item.additionalImageUrls.map((u) => toAbsoluteUrl(u, baseUrl)),
      availability: item.availability,
      condition: item.condition,
      priceVnd: item.priceVnd,
      salePriceVnd: hasSale ? item.salePriceVnd : null,
      effectivePriceVnd: item.effectivePriceVnd,
      priceFormatted: formatPriceVnd(item.priceVnd),
      salePriceFormatted: hasSale && item.salePriceVnd ? formatPriceVnd(item.salePriceVnd) : null,
      currency: 'VND',
      brand: item.brand,
      mpn: item.mpn,
      category: item.category,
      color: item.color,
      colorFamily: item.colorFamily,
      size: item.size,
    };
  });

  return {
    generatedAt: feed.generatedAt,
    totalActiveProducts: feed.totalActiveProducts,
    totalFeedItems: items.length,
    currency: 'VND',
    items,
  };
}
