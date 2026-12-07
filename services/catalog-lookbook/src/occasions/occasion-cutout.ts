/**
 * Test-only legacy slug registry retained for backward-compatible test fixture imports.
 * Runtime APIs MUST use persisted product media URLs from `catalog_db` / `media_db`.
 */
export const OCCASION_CUTOUT_SLUGS = [
  'dam-du-tiec-lua-satin-co-do',
  'ao-kieu-lua-organza-phoi-no',
  'dam-midi-co-vuong-chiet-eo',
  'ao-khoac-tweed-det-thu-cong',
  'ao-blazer-linen-dang-suong',
  'ao-so-mi-lua-to-tam-tam-xuan',
  'quan-tay-ong-suong-xep-ly-doi',
  'chan-vay-xep-ly-midi-cap-cao',
  'ao-cardigan-len-merino-khuy-sung',
  'quan-culottes-linen-huu-co',
  'ao-polo-det-kim-bong-ai-cap',
  'dam-midi-linen-phoi-dai',
  'ao-khoac-trench-gabardine-co-dien',
] as const;

export type OccasionCutoutSlug = (typeof OCCASION_CUTOUT_SLUGS)[number];

export function resolveOccasionCutoutUrl(_slug: string): string | null {
  return null;
}
