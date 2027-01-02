import {
  DEFAULT_ATELIER_BRAND_SLUG,
  DEFAULT_YAME_NON_BRANDED_LINE_SLUG,
  DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID,
  DEFAULT_YAME_SEVENTY_SEVEN_LINE_SLUG,
} from '@atelier/contracts';
import type { AtelierDbClient } from '@atelier/db-client';

function assertTestOnlyPaymentSeed(callerName: string): void {
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
    throw new Error(
      `[${callerName}] Refusing to seed demo promotion/hero fixtures outside test environments (NODE_ENV=test / VITEST).`,
    );
  }
}

export async function seedDefaultFallbackHeroSlot(db: AtelierDbClient): Promise<void> {
  assertTestOnlyPaymentSeed('seedDefaultFallbackHeroSlot');
  const defaultPrimaryCtaUrl = `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_YAME_NON_BRANDED_LINE_SLUG}`;
  const minioBase = (process.env.MINIO_PUBLIC_URL?.trim() || 'http://127.0.0.1:9000').replace(/\/+$/, '');
  const pubBucket = process.env.MINIO_BUCKET_PUBLIC?.trim() || 'atelier-public';
  const defaultHeroPosterUrl = `${minioBase}/${pubBucket}/campaigns/hero-left-mo-ban.webp`;

  await db.query(
    `
    INSERT INTO hero_stage_slots (
      id, slot_kind, campaign_id, display_mode, priority,
      target_scope, target_brand_id, target_brand_slug, target_brand_name,
      target_product_line_id, target_product_line_slug, target_product_line_name,
      enable_hero_filmstrip, enable_tryon_line_cta, featured_line_items_jsonb,
      eyebrow_text, headline_vi, subheadline_vi,
      primary_cta_label, primary_cta_url, secondary_cta_label, secondary_cta_url,
      poster_image_url, mood_overlay_jsonb, hotspots_jsonb,
      show_countdown, on_video_missing_policy, starts_at, ends_at, status, updated_by
    )
    VALUES (
      '83000000-0000-4000-8000-000000000001'::uuid,
      'DEFAULT_FALLBACK',
      NULL,
      'EXCLUSIVE_TAKEOVER',
      0,
      'BRAND_PRODUCT_LINE',
      '81000000-0000-4000-8000-000000000001'::uuid,
      $1,
      'TryVibe Men',
      '82000000-0000-4000-8000-000000000001'::uuid,
      $2,
      'Non Branded · Gu Đơn Giản Nam',
      TRUE,
      TRUE,
      '[]'::jsonb,
      'TRYVIBE MEN · PHOM F1–F5 · FREESHIP ĐƠN TỪ 50K · BẢO HÀNH 365 NGÀY',
      'Bền. Mềm. Không lỗi mốt.',
      'Thời trang & Phụ kiện Nam chuẩn phom Việt F1–F5 — Mới mở bán giảm 20%, chiết khấu VIP trọn đời 5–15%.',
      'Khám phá Non Branded',
      $3,
      'Phòng Thử Đồ 3D Nam',
      '/thu-do-ai',
      $4,
      '{"tintColor":"#1C2024","tintOpacity":0.35,"gradientDirection":"to-t","textTone":"LIGHT","badgeColor":"#000000"}'::jsonb,
      '[]'::jsonb,
      FALSE,
      'FALLBACK_TO_POSTER',
      '2025-01-01T00:00:00Z'::timestamptz,
      '2099-12-31T23:59:59Z'::timestamptz,
      'ACTIVE',
      'SYSTEM'
    )
    ON CONFLICT (id) DO NOTHING
    `,
    [DEFAULT_ATELIER_BRAND_SLUG, DEFAULT_YAME_NON_BRANDED_LINE_SLUG, defaultPrimaryCtaUrl, defaultHeroPosterUrl],
  );

  await db.query(
    `
    UPDATE hero_stage_slots
    SET
      target_scope = 'BRAND_PRODUCT_LINE',
      target_brand_id = '81000000-0000-4000-8000-000000000001'::uuid,
      target_brand_slug = $1,
      target_brand_name = 'TryVibe Men',
      target_product_line_id = '82000000-0000-4000-8000-000000000001'::uuid,
      target_product_line_slug = $2,
      target_product_line_name = 'Non Branded · Gu Đơn Giản Nam',
      enable_hero_filmstrip = TRUE,
      enable_tryon_line_cta = TRUE,
      primary_cta_url = $3,
      primary_cta_label = 'Khám phá Non Branded',
      poster_image_url = COALESCE(poster_image_url, $4),
      updated_at = NOW()
    WHERE id = '83000000-0000-4000-8000-000000000001'::uuid
      AND (target_product_line_id IS NULL OR poster_image_url IS NULL)
    `,
    [DEFAULT_ATELIER_BRAND_SLUG, DEFAULT_YAME_NON_BRANDED_LINE_SLUG, defaultPrimaryCtaUrl, defaultHeroPosterUrl],
  );
}

export async function seedDefaultHeroCarouselSlides(db: AtelierDbClient): Promise<void> {
  assertTestOnlyPaymentSeed('seedDefaultHeroCarouselSlides');
  const slides: ReadonlyArray<{
    slotId: string;
    campaignId: string;
    campaignSlug: string;
    campaignName: string;
    campaignType: 'FLASH_SALE' | 'SEASONAL_DROP' | 'KOL_COLLAB' | 'VIP_PRIVATE';
    priority: number;
    categoryPillLabel: string;
    targetScope: 'FLASH_SALE_CAMPAIGN' | 'SEASONAL_COLLECTION' | 'BRAND_PRODUCT_LINE' | 'CUSTOM_URL';
    lineId: string | null;
    lineSlug: string | null;
    lineName: string | null;
    eyebrow: string;
    headlineVi: string;
    subheadlineVi: string;
    primaryCtaLabel: string;
    primaryCtaUrl: string;
    secondaryCtaLabel: string;
    secondaryCtaUrl: string;
    posterPath: string;
    showCountdown: boolean;
    promoCode: string | null;
  }> = [
    {
      slotId: '83000000-0000-4000-8000-000000000011',
      campaignId: '81000000-0000-4000-8000-000000000011',
      campaignSlug: 'yame-flash-sale-nam-2026',
      campaignName: 'Flash Sale Thiết Kế Nam Chuẩn Phom F1–F5',
      campaignType: 'FLASH_SALE',
      priority: 100,
      categoryPillLabel: '⚡ Flash Sale',
      targetScope: 'FLASH_SALE_CAMPAIGN',
      lineId: null,
      lineSlug: null,
      lineName: null,
      eyebrow: '⚡ FLASH SALE GIỜ VÀNG · FREESHIP TỪ 50K',
      headlineVi: 'Săn Deal Giờ Vàng — Giảm Sâu Đến 40%',
      subheadlineVi: 'Áo Polo Coolmax, Sơ Mi Oxford & Quần Jeans Co Giãn số lượng giới hạn theo khung giờ.',
      primaryCtaLabel: 'Săn Sale ngay',
      primaryCtaUrl: '/khuyen-mai',
      secondaryCtaLabel: 'Thử đồ AI',
      secondaryCtaUrl: '/thu-do-ai',
      posterPath: '/campaigns/promo-flash-sale.webp',
      showCountdown: true,
      promoCode: 'ATELIER10',
    },
    {
      slotId: '83000000-0000-4000-8000-000000000012',
      campaignId: '81000000-0000-4000-8000-000000000001',
      campaignSlug: 'atelier-mua-le-hoi-2026',
      campaignName: 'TryVibe Men — Mở Bán Đợt Mới Giảm 20% & Freeship 50K',
      campaignType: 'SEASONAL_DROP',
      priority: 90,
      categoryPillLabel: 'Bộ Sưu Tập Mới',
      targetScope: 'SEASONAL_COLLECTION',
      lineId: null,
      lineSlug: null,
      lineName: null,
      eyebrow: '✦ MỞ BÁN 7 NGÀY ĐẦU -20% · PHOM F1–F5',
      headlineVi: 'Bộ Sưu Tập Nam Mới — Dùng Thử -20%',
      subheadlineVi: 'Trải nghiệm Cotton Compact 240gsm, Linen Cuban & Quần Tây EasyCare vừa ra mắt.',
      primaryCtaLabel: 'Khám phá ngay',
      primaryCtaUrl: '/bo-suu-tap',
      secondaryCtaLabel: 'Phối đồ 3D',
      secondaryCtaUrl: '/phoi-do',
      posterPath: '/campaigns/hero-left-mo-ban.webp',
      showCountdown: true,
      promoCode: null,
    },
    {
      slotId: '83000000-0000-4000-8000-000000000013',
      campaignId: '81000000-0000-4000-8000-000000000013',
      campaignSlug: 'seventy-seven-cool-touch-2026',
      campaignName: 'Dòng Sản Phẩm Seventy Seven Cool Touch',
      campaignType: 'SEASONAL_DROP',
      priority: 80,
      categoryPillLabel: 'Dòng Sản Phẩm Thương Hiệu',
      targetScope: 'BRAND_PRODUCT_LINE',
      lineId: DEFAULT_YAME_SEVENTY_SEVEN_LINE_ID,
      lineSlug: DEFAULT_YAME_SEVENTY_SEVEN_LINE_SLUG,
      lineName: 'Seventy Seven · Năng Động Đa Năng',
      eyebrow: '✦ TRYVIBE MEN · SEVENTY SEVEN',
      headlineVi: 'Seventy Seven — Thoáng Mát Cả Ngày Dài',
      subheadlineVi: 'Polo Bông Ai Cập, Quần Short QuickDry & Phụ Kiện RFID thiết kế tối giản chuẩn chất lượng.',
      primaryCtaLabel: 'Khám phá ngay',
      primaryCtaUrl: `/thuong-hieu/${DEFAULT_ATELIER_BRAND_SLUG}/${DEFAULT_YAME_SEVENTY_SEVEN_LINE_SLUG}`,
      secondaryCtaLabel: 'Thử đồ AI',
      secondaryCtaUrl: '/thu-do-ai',
      posterPath: '/campaigns/line-seventy-seven.webp',
      showCountdown: false,
      promoCode: null,
    },
    {
      slotId: '83000000-0000-4000-8000-000000000014',
      campaignId: '81000000-0000-4000-8000-000000000014',
      campaignSlug: 'yame-vip-dual-axis-perks-2026',
      campaignName: 'Đặc Quyền Thành Viên VIP Trọn Đời 5%–15%',
      campaignType: 'VIP_PRIVATE',
      priority: 70,
      categoryPillLabel: 'Ưu Đãi VIP',
      targetScope: 'CUSTOM_URL',
      lineId: null,
      lineSlug: null,
      lineName: null,
      eyebrow: '✦ ĐẶC QUYỀN VIP DUAL-AXIS · VÍ ƯU ĐÃI CÁ NHÂN',
      headlineVi: 'Chiết Khấu VIP Trọn Đời 5%–15% & Quà Sinh Nhật',
      subheadlineVi: 'Tích lũy trọn đời không tụt mốc chiết khấu, nhận phiếu Sinh Nhật -15% & Hoàn Tiền 50K.',
      primaryCtaLabel: 'Mở Ví VIP ngay',
      primaryCtaUrl: '/vip',
      secondaryCtaLabel: 'Xem cửa hàng',
      secondaryCtaUrl: '/cua-hang',
      posterPath: '/campaigns/hero-right-phoi-do-vip.webp',
      showCountdown: false,
      promoCode: 'YAME_BDAY_15',
    },
  ];

  for (const s of slides) {
    await db.query(
      `
      INSERT INTO marketing_campaigns (
        id, slug, name, description, campaign_type, status,
        display_mode, auto_slide_interval_ms, category_pill_label,
        hero_image_url, banner_headline, cta_label, cta_url,
        target_category_slugs_jsonb, target_product_ids_jsonb,
        budget_vnd, spent_vnd, starts_at, ends_at, created_by
      )
      VALUES (
        $1::uuid, $2, $3, $4, $5, 'ACTIVE',
        'CAROUSEL_SLIDE', 5000, $6,
        $7, $8, $9, $10,
        '["ao-thun","ao-so-mi","quan-jeans","phu-kien"]'::jsonb, '[]'::jsonb,
        80000000, 0, NOW() - INTERVAL '2 days', NOW() + INTERVAL '45 days', 'SYSTEM'
      )
      ON CONFLICT (slug) DO UPDATE SET
        status = 'ACTIVE',
        display_mode = 'CAROUSEL_SLIDE',
        auto_slide_interval_ms = 5000,
        category_pill_label = EXCLUDED.category_pill_label,
        hero_image_url = EXCLUDED.hero_image_url
      `,
      [
        s.campaignId,
        s.campaignSlug,
        s.campaignName,
        s.subheadlineVi,
        s.campaignType,
        s.categoryPillLabel,
        s.posterPath,
        s.headlineVi,
        s.primaryCtaLabel,
        s.primaryCtaUrl,
      ],
    );

    if (s.promoCode) {
      await db.query(
        `UPDATE promotions SET campaign_id = $2::uuid WHERE code = $1 AND campaign_id IS NULL`,
        [s.promoCode, s.campaignId],
      );
    }

    await db.query(
      `
      INSERT INTO hero_stage_slots (
        id, slot_kind, campaign_id, display_mode, auto_slide_interval_ms,
        include_fallback_in_carousel, category_pill_label, priority,
        target_scope, target_brand_id, target_brand_slug, target_brand_name,
        target_product_line_id, target_product_line_slug, target_product_line_name,
        enable_hero_filmstrip, enable_tryon_line_cta, featured_line_items_jsonb,
        eyebrow_text, headline_vi, subheadline_vi,
        primary_cta_label, primary_cta_url, secondary_cta_label, secondary_cta_url,
        poster_image_url, mood_overlay_jsonb, hotspots_jsonb,
        show_countdown, on_video_missing_policy, starts_at, ends_at, status, updated_by
      )
      VALUES (
        $1::uuid, 'CAMPAIGN_TAKEOVER', $2::uuid, 'CAROUSEL_SLIDE', 5000,
        FALSE, $3, $4::int,
        $5, '81000000-0000-4000-8000-000000000001'::uuid, $6, 'TryVibe Men',
        $7::uuid, $8, $9,
        TRUE, TRUE, '[]'::jsonb,
        $10, $11, $12,
        $13, $14, $15, $16,
        $17, '{"tintColor":"#1C2024","tintOpacity":0.35,"gradientDirection":"to-t","textTone":"LIGHT","badgeColor":"#000000"}'::jsonb, '[]'::jsonb,
        $18, 'FALLBACK_TO_POSTER', NOW() - INTERVAL '2 days', NOW() + INTERVAL '45 days', 'ACTIVE', 'SYSTEM'
      )
      ON CONFLICT (id) DO UPDATE SET
        display_mode = 'CAROUSEL_SLIDE',
        auto_slide_interval_ms = 5000,
        category_pill_label = EXCLUDED.category_pill_label,
        target_product_line_id = EXCLUDED.target_product_line_id,
        target_product_line_slug = EXCLUDED.target_product_line_slug,
        primary_cta_url = EXCLUDED.primary_cta_url,
        poster_image_url = EXCLUDED.poster_image_url,
        status = 'ACTIVE'
      `,
      [
        s.slotId,
        s.campaignId,
        s.categoryPillLabel,
        s.priority,
        s.targetScope,
        DEFAULT_ATELIER_BRAND_SLUG,
        s.lineId,
        s.lineSlug,
        s.lineName,
        s.eyebrow,
        s.headlineVi,
        s.subheadlineVi,
        s.primaryCtaLabel,
        s.primaryCtaUrl,
        s.secondaryCtaLabel,
        s.secondaryCtaUrl,
        s.posterPath,
        s.showCountdown,
      ],
    );
  }
}
