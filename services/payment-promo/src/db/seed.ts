import type { AtelierDbClient } from '@atelier/db-client';

interface PromotionSeedEntry {
  id: string;
  code: string;
  name: string;
  description: string;
  promoType: string;
  discountValue: number;
  maxDiscountVnd: number;
  minOrderVnd: number;
  targetSizes: string[];
  bonusTryonCredits: number;
  usageLimit: number;
  perUserLimit: number;
  status: string;
  createdByActorType?: 'USER' | 'AI_COPILOT' | 'SYSTEM';
}

export const PROMOTION_SEEDS: readonly PromotionSeedEntry[] = [
  {
    id: '71000000-0000-4000-8000-000000000001',
    code: 'ATELIER10',
    name: 'Ưu đãi TryVibe 10% + Tặng 2 lượt Thử đồ AI',
    description: 'Giảm 10% (tối đa 500.000₫) cho đơn từ 1.000.000₫, tặng thêm 2 lượt Virtual Try-On.',
    promoType: 'PERCENT',
    discountValue: 10,
    maxDiscountVnd: 500_000,
    minOrderVnd: 1_000_000,
    targetSizes: [],
    bonusTryonCredits: 2,
    usageLimit: 1000,
    perUserLimit: 5,
    status: 'ACTIVE',
  },
  {
    id: '71000000-0000-4000-8000-000000000002',
    code: 'FREESHIP',
    name: 'Miễn phí vận chuyển Tiêu chuẩn',
    description: 'Miễn phí giao hàng (tối đa 35.000₫) cho đơn hàng từ 500.000₫.',
    promoType: 'FREESHIP',
    discountValue: 35_000,
    maxDiscountVnd: 55_000,
    minOrderVnd: 500_000,
    targetSizes: [],
    bonusTryonCredits: 0,
    usageLimit: 2000,
    perUserLimit: 10,
    status: 'ACTIVE',
  },
  {
    id: '71000000-0000-4000-8000-000000000003',
    code: 'FLASH200K',
    name: 'Flash Sale TryVibe — Giảm trực tiếp 200.000₫',
    description: 'Giới hạn 50 suất toàn hệ thống cho đơn hàng từ 1.500.000₫.',
    promoType: 'FLASH_SALE',
    discountValue: 200_000,
    maxDiscountVnd: 200_000,
    minOrderVnd: 1_500_000,
    targetSizes: [],
    bonusTryonCredits: 0,
    usageLimit: 50,
    perUserLimit: 1,
    status: 'ACTIVE',
  },
  {
    id: '71000000-0000-4000-8000-000000000004',
    code: 'ODD_SIZE_XS_XL',
    name: 'Ưu đãi Lẻ Size XS / XL / XXL — Giảm 15%',
    description: 'Giảm 15% cho các thiết kế lẻ size XS, XL, XXL còn sẵn tại showroom.',
    promoType: 'CLEARANCE_ODD_SIZE',
    discountValue: 15,
    maxDiscountVnd: 1_000_000,
    minOrderVnd: 0,
    targetSizes: ['XS', 'XL', 'XXL'],
    bonusTryonCredits: 0,
    usageLimit: 500,
    perUserLimit: 5,
    status: 'ACTIVE',
  },
  {
    id: '71000000-0000-4000-8000-000000000005',
    code: 'AI_CLEARANCE_DRAFT_01',
    name: 'Đề xuất AI — Xả hàng Lẻ Size Cuối Mùa (20%)',
    description:
      'Chiến dịch nháp do AI Copilot đề xuất cho các mã lẻ size XS/XL/XXL tồn kho chậm quay vòng (chờ phê duyệt HITL).',
    promoType: 'CLEARANCE_ODD_SIZE',
    discountValue: 20,
    maxDiscountVnd: 1_200_000,
    minOrderVnd: 800_000,
    targetSizes: ['XS', 'XL', 'XXL'],
    bonusTryonCredits: 0,
    usageLimit: 150,
    perUserLimit: 3,
    status: 'NHAP_AI',
    createdByActorType: 'AI_COPILOT',
  },
] as const;

function assertTestOnlyPaymentSeed(callerName: string): void {
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
    throw new Error(
      `[${callerName}] Refusing to seed demo promotion/hero fixtures outside test environments (NODE_ENV=test / VITEST).`,
    );
  }
}

export async function seedDefaultFallbackHeroSlot(db: AtelierDbClient): Promise<void> {
  assertTestOnlyPaymentSeed('seedDefaultFallbackHeroSlot');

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
      'tryvibe-atelier',
      'TryVibe Atelier',
      '82000000-0000-4000-8000-000000000001'::uuid,
      'lua-to-tam-linen-huu-co',
      'Dòng Lụa Tơ Tằm & Linen Hữu Cơ',
      TRUE,
      TRUE,
      '[]'::jsonb,
      'TRYVIBE FASHION STORE · SẴN KHO XS–XL · THỬ ĐỒ AI · HÀ NỘI',
      'Mặc thử trước. Tự tin mọi khoảnh khắc.',
      'Tuyển chọn thiết kế lụa tơ tằm và linen hữu cơ may sẵn chuẩn phom dáng Việt — ướm thử dáng thật bằng AI trước khi đặt mua.',
      'Khám phá Dòng Lụa Tơ Tằm',
      '/thuong-hieu/tryvibe-atelier/lua-to-tam-linen-huu-co',
      'Phòng Thử Đồ AI',
      '/thu-do-ai',
      NULL,
      '{"tintColor":"#1C1410","tintOpacity":0.35,"gradientDirection":"to-t","textTone":"LIGHT","badgeColor":"#B08A4A"}'::jsonb,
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
  );

  await db.query(
    `
    UPDATE hero_stage_slots
    SET
      target_scope = 'BRAND_PRODUCT_LINE',
      target_brand_id = '81000000-0000-4000-8000-000000000001'::uuid,
      target_brand_slug = 'tryvibe-atelier',
      target_brand_name = 'TryVibe Atelier',
      target_product_line_id = '82000000-0000-4000-8000-000000000001'::uuid,
      target_product_line_slug = 'lua-to-tam-linen-huu-co',
      target_product_line_name = 'Dòng Lụa Tơ Tằm & Linen Hữu Cơ',
      enable_hero_filmstrip = TRUE,
      enable_tryon_line_cta = TRUE,
      primary_cta_url = '/thuong-hieu/tryvibe-atelier/lua-to-tam-linen-huu-co',
      primary_cta_label = 'Khám phá Dòng Lụa Tơ Tằm',
      updated_at = NOW()
    WHERE id = '83000000-0000-4000-8000-000000000001'::uuid
      AND target_product_line_id IS NULL
    `,
  );
}

export async function seedPromotionsIdempotently(db: AtelierDbClient): Promise<number> {
  assertTestOnlyPaymentSeed('seedPromotionsIdempotently');
  let inserted = 0;
  for (const promo of PROMOTION_SEEDS) {
    const res = await db.query<{ id: string }>(
      `
      INSERT INTO promotions (
        id, code, name, description, promo_type, discount_value,
        max_discount_vnd, min_order_vnd, target_sizes_jsonb,
        bonus_tryon_credits, usage_limit, used_count, per_user_limit,
        status, created_by_actor_type, start_at, end_at
      )
      VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9::jsonb,
        $10, $11, 0, $12,
        $13, $14, NOW() - INTERVAL '1 day', NOW() + INTERVAL '365 days'
      )
      ON CONFLICT (code) DO NOTHING
      RETURNING id
      `,
      [
        promo.id,
        promo.code,
        promo.name,
        promo.description,
        promo.promoType,
        promo.discountValue,
        promo.maxDiscountVnd,
        promo.minOrderVnd,
        JSON.stringify(promo.targetSizes),
        promo.bonusTryonCredits,
        promo.usageLimit,
        promo.perUserLimit,
        promo.status,
        promo.createdByActorType ?? 'SYSTEM',
      ],
    );
    if (res.rows.length > 0) {
      inserted += 1;
    } else if (promo.code === 'ATELIER10') {
      const legacyToken = 'T\u1EA7m Xu\u00E2n';
      await db.query(
        `UPDATE promotions SET name = $2 WHERE code = $1 AND name ILIKE $3`,
        [promo.code, promo.name, `%${legacyToken}%`],
      );
    }
  }

  // Stage 8 Idempotent Seeds: Default Seasonal Campaigns & Topbar Announcement Banner
  await db.query(
    `
    INSERT INTO marketing_campaigns (
      id, slug, name, description, campaign_type, status,
      banner_headline, cta_label, cta_url,
      target_category_slugs_jsonb, target_product_ids_jsonb,
      budget_vnd, spent_vnd, expected_demand_uplift_pct, demand_notes,
      starts_at, ends_at, created_by
    )
    VALUES
      (
        '81000000-0000-4000-8000-000000000001'::uuid,
        'atelier-mua-le-hoi-2026',
        'TryVibe Fashion Store — Bộ Sưu Tập Mùa Lễ Hội 2026',
        'Ưu đãi độc quyền cộng dồn mã Freeship + điểm thưởng Loyalty cho các thiết kế may sẵn và lụa cao cấp.',
        'SEASONAL_DROP',
        'ACTIVE',
        'Mùa Lễ Hội 2026 — Tặng thêm 2 lượt Thử đồ AI & Freeship đơn từ 500K',
        'Khám phá ngay',
        '/khuyen-mai/atelier-mua-le-hoi-2026',
        '["dam-da-hoi","ao-khoac-len","lua-to-tam"]'::jsonb,
        '[]'::jsonb,
        150000000,
        0,
        35,
        'Dự kiến tăng 35% nhu cầu dòng Đầm dạ hội & Áo khoác len mùa lễ hội; ưu tiên chuẩn bị vải lụa và len cashmere.',
        NOW() - INTERVAL '2 days',
        NOW() + INTERVAL '45 days',
        'SYSTEM'
      ),
      (
        '81000000-0000-4000-8000-000000000002'::uuid,
        'xuan-he-resort-drop-2027',
        'Chiến dịch Mở bán Xuân Hè Resort Drop',
        'Đợt ra mắt bộ sưu tập Linen & Lụa tơ tằm tối giản dành cho khách hàng thành viên.',
        'SEASONAL_DROP',
        'SCHEDULED',
        'Sắp mở bán Bộ sưu tập Xuân Hè Resort',
        'Xem trước bộ sưu tập',
        '/bo-suu-tap',
        '["linen-cao-cap","ao-so-mi","vay-midi"]'::jsonb,
        '[]'::jsonb,
        120000000,
        0,
        45,
        'Tăng cường nguồn vải Linen tự nhiên và phụ liệu cúc xà cừ trước đợt mở bán 21 ngày.',
        NOW() + INTERVAL '14 days',
        NOW() + INTERVAL '60 days',
        'SYSTEM'
      )
    ON CONFLICT (slug) DO NOTHING
    `,
  );

  await db.query(
    `
    INSERT INTO promo_banners (
      id, campaign_id, placement, title, subtitle, badge_text,
      cta_label, cta_url, theme_variant, priority, is_active, starts_at, ends_at
    )
    VALUES (
      '82000000-0000-4000-8000-000000000001'::uuid,
      '81000000-0000-4000-8000-000000000001'::uuid,
      'TOPBAR_ANNOUNCEMENT',
      'Ưu đãi TryVibe: Nhập ATELIER10 giảm 10% + Cộng dồn FREESHIP',
      'Tích điểm VIP đến 5% và trải nghiệm Phòng Thử Đồ AI miễn phí.',
      'ƯU ĐÃI ĐỘC QUYỀN',
      'Xem khuyến mãi',
      '/khuyen-mai',
      'ATELIER_GOLD',
      1,
      TRUE,
      NOW() - INTERVAL '1 day',
      NOW() + INTERVAL '180 days'
    )
    ON CONFLICT (id) DO NOTHING
    `,
  );

  // Auto-heal stale bespoke copy on pre-existing seeded campaigns/banners
  await db.query(
    `UPDATE marketing_campaigns
     SET name = 'TryVibe Fashion Store — Bộ Sưu Tập Mùa Lễ Hội 2026',
         description = 'Ưu đãi độc quyền cộng dồn mã Freeship + điểm thưởng Loyalty cho các thiết kế may sẵn và lụa cao cấp.'
     WHERE slug = 'atelier-mua-le-hoi-2026'
       AND description ~* 'may\\s*đo'`,
  );

  await db.query(
    `UPDATE promo_banners
     SET title = 'Ưu đãi TryVibe: Nhập ATELIER10 giảm 10% + Cộng dồn FREESHIP'
     WHERE id = '82000000-0000-4000-8000-000000000001'::uuid
       AND title ILIKE '%Ưu đãi Atelier%'`,
  );

  // Ensure immutable DEFAULT_FALLBACK hero slot exists (test-only)
  await seedDefaultFallbackHeroSlot(db);

  return inserted;
}
