/**
 * Single Source of Truth for TryVibe Fashion Store public brand identity.
 *
 * IMPORTANT:
 * - Used for all UI lockups (:3000 Storefront & :3001 Admin Portal),
 *   AI Assistant naming & output guardrails, catalog brand display,
 *   RAG documents, SEO metadata, social feeds, receipts/e-invoices,
 *   Zalo PO/reconciliation exports, and Email/ZNS templates.
 * - Do NOT use this to rename internal npm package scopes (`@atelier/*`),
 *   SQL table/column names, MinIO bucket names, or Redis internal keys.
 */
export const BRAND_IDENTITY = {
  fullName: 'TryVibe Fashion Store',
  fullNameUpper: 'TRYVIBE FASHION STORE',
  logoPrimary: 'TryVibe',
  logoSubtitle: 'FASHION STORE',
  defaultBrandSlug: 'tryvibe-fashion-store',
  legacyBrandSlugs: ['tryvibe-atelier'] as readonly string[],
  aiAssistantName: 'TryVibe Fashion Store AI',
  storefrontAiRoleVi: 'Trợ lý Thời trang & Phối đồ',
  adminAiRoleVi: 'Trợ lý Điều hành Hệ thống',
  copyrightNoticeVi: '© 2026 TryVibe Fashion Store. Bảo lưu mọi quyền.',
} as const;

export type BrandIdentityConfig = typeof BRAND_IDENTITY;

/**
 * Resolves legacy brand slugs (e.g. `tryvibe-atelier`) to the canonical
 * brand slug (`tryvibe-fashion-store`) while preserving all other slugs as-is.
 */
export function resolveCanonicalBrandSlug(rawSlug: string): string {
  const normalized = rawSlug.trim().toLowerCase();
  if (
    BRAND_IDENTITY.legacyBrandSlugs.includes(normalized) ||
    normalized === BRAND_IDENTITY.defaultBrandSlug
  ) {
    return BRAND_IDENTITY.defaultBrandSlug;
  }
  return normalized;
}

/**
 * Returns true if the provided slug matches either the canonical brand slug
 * or any registered legacy alias slug (for zero-404 backward compatibility).
 */
export function isPrimaryStoreBrandSlug(rawSlug: string | null | undefined): boolean {
  if (!rawSlug) return false;
  const normalized = rawSlug.trim().toLowerCase();
  return (
    normalized === BRAND_IDENTITY.defaultBrandSlug ||
    BRAND_IDENTITY.legacyBrandSlugs.includes(normalized)
  );
}
