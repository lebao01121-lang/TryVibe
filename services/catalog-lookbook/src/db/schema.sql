CREATE TABLE IF NOT EXISTS categories (
  id UUID PRIMARY KEY,
  parent_id UUID NULL REFERENCES categories(id) ON DELETE SET NULL,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE
);

ALTER TABLE categories ADD COLUMN IF NOT EXISTS seo_title VARCHAR(180) NULL;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS seo_description TEXT NULL;
ALTER TABLE categories ADD COLUMN IF NOT EXISTS og_image_url TEXT NULL;

CREATE TABLE IF NOT EXISTS size_charts (
  id UUID PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  gender TEXT NOT NULL DEFAULT 'WOMEN',
  garment_group TEXT NOT NULL,
  fit_note TEXT NULL,
  measurements_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb
);

ALTER TABLE size_charts ADD COLUMN IF NOT EXISTS category_id UUID NULL REFERENCES categories(id) ON DELETE SET NULL;
ALTER TABLE size_charts ADD COLUMN IF NOT EXISTS stretch_level TEXT NOT NULL DEFAULT 'NONE';
ALTER TABLE size_charts ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS brands (
  id UUID PRIMARY KEY,
  slug VARCHAR(120) UNIQUE NOT NULL,
  name VARCHAR(160) NOT NULL,
  logo_url TEXT NULL,
  cover_image_url TEXT NULL,
  origin_country VARCHAR(80) NOT NULL DEFAULT 'Việt Nam',
  brand_type VARCHAR(32) NOT NULL DEFAULT 'IN_HOUSE_ATELIER' CHECK (
    brand_type IN ('IN_HOUSE_ATELIER', 'PARTNER_BRAND', 'LIMITED_COLLAB')
  ),
  story_vi TEXT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE brands ADD COLUMN IF NOT EXISTS slug VARCHAR(120);
ALTER TABLE brands ADD COLUMN IF NOT EXISTS name VARCHAR(160);
ALTER TABLE brands ADD COLUMN IF NOT EXISTS logo_url TEXT NULL;
ALTER TABLE brands ADD COLUMN IF NOT EXISTS cover_image_url TEXT NULL;
ALTER TABLE brands ADD COLUMN IF NOT EXISTS origin_country VARCHAR(80) NOT NULL DEFAULT 'Việt Nam';
ALTER TABLE brands ADD COLUMN IF NOT EXISTS brand_type VARCHAR(32) NOT NULL DEFAULT 'IN_HOUSE_ATELIER';
ALTER TABLE brands ADD COLUMN IF NOT EXISTS story_vi TEXT NULL;
ALTER TABLE brands ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE brands ADD COLUMN IF NOT EXISTS sort_order INT NOT NULL DEFAULT 0;
ALTER TABLE brands ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE brands ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_brands_active_sort ON brands(is_active, sort_order ASC, name ASC);

CREATE TABLE IF NOT EXISTS copyrights (
  id UUID PRIMARY KEY,
  code VARCHAR(80) UNIQUE NOT NULL,
  brand_id UUID NULL REFERENCES brands(id) ON DELETE SET NULL,
  title_vi VARCHAR(240) NOT NULL,
  licensor_name VARCHAR(180) NOT NULL,
  contract_ref VARCHAR(120) NULL,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ngay_het_han TIMESTAMPTZ NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (
    status IN ('ACTIVE', 'EXPIRED', 'REVOKED')
  ),
  notes TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE copyrights ADD COLUMN IF NOT EXISTS brand_id UUID NULL REFERENCES brands(id) ON DELETE SET NULL;
ALTER TABLE copyrights ADD COLUMN IF NOT EXISTS contract_ref VARCHAR(120) NULL;
ALTER TABLE copyrights ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE copyrights ADD COLUMN IF NOT EXISTS ngay_het_han TIMESTAMPTZ;
ALTER TABLE copyrights ADD COLUMN IF NOT EXISTS status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE copyrights ADD COLUMN IF NOT EXISTS notes TEXT NULL;
ALTER TABLE copyrights ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE copyrights ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_copyrights_brand_id ON copyrights(brand_id);
CREATE INDEX IF NOT EXISTS idx_copyrights_status_expiry ON copyrights(status, ngay_het_han);

CREATE TABLE IF NOT EXISTS brand_product_lines (
  id UUID PRIMARY KEY,
  brand_id UUID NOT NULL REFERENCES brands(id) ON DELETE RESTRICT,
  license_id UUID NULL REFERENCES copyrights(id) ON DELETE SET NULL,
  code VARCHAR(64) UNIQUE NOT NULL,
  slug VARCHAR(140) NOT NULL,
  name_vi VARCHAR(180) NOT NULL,
  tagline_vi VARCHAR(240) NULL,
  story_vi TEXT NULL,
  signature_material VARCHAR(140) NULL,
  hero_banner_url TEXT NULL,
  hero_video_url TEXT NULL,
  lookbook_mood_preset VARCHAR(32) NOT NULL DEFAULT 'ATELIER_GOLD',
  enable_3d_rack BOOLEAN NOT NULL DEFAULT TRUE,
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (
    status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')
  ),
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(brand_id, slug)
);

ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS license_id UUID NULL REFERENCES copyrights(id) ON DELETE SET NULL;
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS tagline_vi VARCHAR(240) NULL;
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS story_vi TEXT NULL;
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS signature_material VARCHAR(140) NULL;
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS hero_banner_url TEXT NULL;
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS hero_video_url TEXT NULL;
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS lookbook_mood_preset VARCHAR(32) NOT NULL DEFAULT 'ATELIER_GOLD';
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS enable_3d_rack BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS sort_order INT NOT NULL DEFAULT 0;
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE brand_product_lines ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_brand_product_lines_brand_status ON brand_product_lines(brand_id, status, sort_order ASC);
CREATE INDEX IF NOT EXISTS idx_brand_product_lines_license_id ON brand_product_lines(license_id);

CREATE TABLE IF NOT EXISTS products (
  id UUID PRIMARY KEY,
  category_id UUID NOT NULL REFERENCES categories(id),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  subtitle TEXT NULL,
  brand_name TEXT NOT NULL DEFAULT 'TryVibe Atelier',
  description TEXT NOT NULL,
  fabric_composition TEXT NOT NULL,
  fit_type TEXT NOT NULL DEFAULT 'REGULAR',
  stretch_level TEXT NOT NULL DEFAULT 'NONE',
  fabric_weight DOUBLE PRECISION NOT NULL DEFAULT 180,
  gender TEXT NOT NULL DEFAULT 'WOMEN',
  is_tryon_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  tryon_garment_category TEXT NOT NULL DEFAULT 'NONE',
  tryon_flat_asset_url TEXT NULL,
  fit_calibration_note TEXT NULL,
  min_price_vnd INTEGER NOT NULL DEFAULT 0,
  stock_status_summary TEXT NOT NULL DEFAULT 'IN_STOCK',
  status TEXT NOT NULL DEFAULT 'PUBLISHED',
  size_chart_id UUID NULL REFERENCES size_charts(id),
  occasion_slugs JSONB NOT NULL DEFAULT '[]'::jsonb,
  season_slugs JSONB NOT NULL DEFAULT '[]'::jsonb,
  fit_stats_jsonb JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE products ADD COLUMN IF NOT EXISTS brand_id UUID NULL REFERENCES brands(id) ON DELETE SET NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS product_line_id UUID NULL REFERENCES brand_product_lines(id) ON DELETE SET NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS fit_stats_jsonb JSONB;
ALTER TABLE products ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE products ADD COLUMN IF NOT EXISTS seo_title VARCHAR(180) NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS seo_description TEXT NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS og_image_url TEXT NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS license_id VARCHAR(128) NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS license_expires_at TIMESTAMPTZ NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS tryon_flat_aspect_ratio VARCHAR(16) NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS tryon_flat_verified BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_products_category_status ON products(category_id, status);
CREATE INDEX IF NOT EXISTS idx_products_min_price ON products(min_price_vnd);
CREATE INDEX IF NOT EXISTS idx_products_tryon ON products(is_tryon_enabled);
CREATE INDEX IF NOT EXISTS idx_products_brand_id ON products(brand_id);
CREATE INDEX IF NOT EXISTS idx_products_product_line_id ON products(product_line_id);

CREATE TABLE IF NOT EXISTS product_variants (
  id UUID PRIMARY KEY,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  color_name TEXT NOT NULL,
  color_hex TEXT NOT NULL,
  lookbook_main_url TEXT NULL,
  rack_front_asset_id TEXT NULL,
  rack_back_asset_id TEXT NULL,
  studio_layer_asset_id TEXT NULL,
  tryon_flat_preview_url TEXT NULL,
  rack_front_url TEXT NULL,
  rack_back_url TEXT NULL,
  studio_layer_url TEXT NULL,
  layer_spec_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_product_variants_product ON product_variants(product_id);

ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS color_family VARCHAR(48) NULL;
CREATE INDEX IF NOT EXISTS idx_product_variants_color_family ON product_variants(color_family);

CREATE TABLE IF NOT EXISTS skus (
  id UUID PRIMARY KEY,
  variant_id UUID NOT NULL REFERENCES product_variants(id) ON DELETE CASCADE,
  sku_code TEXT NOT NULL UNIQUE,
  size_code TEXT NOT NULL,
  base_price_vnd INTEGER NOT NULL,
  sale_price_vnd INTEGER NULL,
  cost_price_vnd INTEGER NOT NULL DEFAULT 0,
  supplier_id UUID NULL,
  weight_grams INTEGER NOT NULL DEFAULT 300,
  in_stock BOOLEAN NOT NULL DEFAULT TRUE,
  is_returnable BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE INDEX IF NOT EXISTS idx_skus_variant ON skus(variant_id);
CREATE INDEX IF NOT EXISTS idx_skus_size_stock ON skus(size_code, in_stock);

ALTER TABLE skus ADD COLUMN IF NOT EXISTS barcode TEXT NULL;
ALTER TABLE skus ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE skus ADD COLUMN IF NOT EXISTS color_family VARCHAR(48) NULL;
ALTER TABLE skus ADD COLUMN IF NOT EXISTS color_hex VARCHAR(16) NULL;

CREATE TABLE IF NOT EXISTS occasion_lookbooks (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL,
  palette_bg TEXT NOT NULL DEFAULT '#FBF7EF',
  palette_ink TEXT NOT NULL DEFAULT '#1C1410',
  palette_accent TEXT NOT NULL DEFAULT '#B08A4A',
  is_dark BOOLEAN NOT NULL DEFAULT FALSE,
  badge_tag TEXT NULL,
  hero_image_url TEXT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE occasion_lookbooks ADD COLUMN IF NOT EXISTS description TEXT NULL;
ALTER TABLE occasion_lookbooks ADD COLUMN IF NOT EXISTS cover_image_url TEXT NULL;
ALTER TABLE occasion_lookbooks ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE occasion_lookbooks ADD COLUMN IF NOT EXISTS seo_title VARCHAR(180) NULL;
ALTER TABLE occasion_lookbooks ADD COLUMN IF NOT EXISTS seo_description TEXT NULL;
ALTER TABLE occasion_lookbooks ADD COLUMN IF NOT EXISTS og_image_url TEXT NULL;
ALTER TABLE occasion_lookbooks ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS occasion_lookbook_items (
  id UUID PRIMARY KEY,
  occasion_id UUID NOT NULL REFERENCES occasion_lookbooks(id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  slot_label TEXT NOT NULL DEFAULT 'FEATURED',
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE(occasion_id, product_id)
);

CREATE TABLE IF NOT EXISTS seasonal_collections (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  months TEXT NOT NULL DEFAULT 'T1–T12',
  title TEXT NOT NULL,
  season_tag TEXT NOT NULL,
  subtitle TEXT NOT NULL,
  palette_hex TEXT NOT NULL DEFAULT '#B08A4A',
  hero_image_url TEXT NULL,
  is_current BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS code TEXT NULL;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS short_name TEXT NULL;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS material_headline TEXT NULL;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS swatches_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS palette_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS lookbook_meta_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS spu_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS product_slugs_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS seo_title VARCHAR(180) NULL;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS seo_description TEXT NULL;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS og_image_url TEXT NULL;
ALTER TABLE seasonal_collections ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- ==============================================================================
-- Stage 8 (P1): Shoppable Lookbook Hotspots (idempotent PostgreSQL 16 DDL)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS lookbook_hotspots (
  id UUID PRIMARY KEY,
  collection_type VARCHAR(24) NOT NULL CHECK (collection_type IN ('OCCASION', 'SEASONAL', 'EDITORIAL')),
  collection_id UUID NOT NULL,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id UUID NULL REFERENCES product_variants(id) ON DELETE SET NULL,
  sku_id UUID NULL REFERENCES skus(id) ON DELETE SET NULL,
  pin_x_pct NUMERIC(5,2) NOT NULL CHECK (pin_x_pct >= 0 AND pin_x_pct <= 100),
  pin_y_pct NUMERIC(5,2) NOT NULL CHECK (pin_y_pct >= 0 AND pin_y_pct <= 100),
  label VARCHAR(160) NULL,
  slot_label VARCHAR(64) NULL,
  slot_key VARCHAR(32) NULL,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE lookbook_hotspots ADD COLUMN IF NOT EXISTS sku_id UUID NULL REFERENCES skus(id) ON DELETE SET NULL;
ALTER TABLE lookbook_hotspots ADD COLUMN IF NOT EXISTS slot_label VARCHAR(64) NULL;
ALTER TABLE lookbook_hotspots ADD COLUMN IF NOT EXISTS label_vi VARCHAR(160) NULL;

CREATE INDEX IF NOT EXISTS idx_lookbook_hotspots_collection
  ON lookbook_hotspots (collection_type, collection_id, sort_order ASC);

-- ==============================================================================
-- Stage 8 (P2): Shoppable Editorial CMS (idempotent PostgreSQL 16 DDL)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS editorial_articles (
  id UUID PRIMARY KEY,
  slug VARCHAR(180) NOT NULL UNIQUE,
  campaign_id UUID NULL,
  title VARCHAR(240) NOT NULL,
  summary TEXT NULL,
  cover_image_url TEXT NULL,
  cover_video_url TEXT NULL,
  blocks_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  embedded_product_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  auto_expire_with_campaign BOOLEAN NOT NULL DEFAULT FALSE,
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'SCHEDULED', 'PUBLISHED', 'ARCHIVED', 'EXPIRED')
  ),
  publish_at TIMESTAMPTZ NULL,
  unpublish_at TIMESTAMPTZ NULL,
  seo_title VARCHAR(200) NULL,
  seo_description TEXT NULL,
  created_by VARCHAR(128) NULL,
  published_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS campaign_id UUID NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS summary TEXT NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS cover_image_url TEXT NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS cover_video_url TEXT NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS blocks_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS embedded_product_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS auto_expire_with_campaign BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS status VARCHAR(24) NOT NULL DEFAULT 'DRAFT';
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS publish_at TIMESTAMPTZ NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS unpublish_at TIMESTAMPTZ NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS seo_title VARCHAR(200) NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS seo_description TEXT NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS created_by VARCHAR(128) NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ NULL;
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE editorial_articles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_editorial_articles_status_schedule
  ON editorial_articles (status, publish_at, unpublish_at);

CREATE INDEX IF NOT EXISTS idx_editorial_articles_campaign_expire
  ON editorial_articles (campaign_id, auto_expire_with_campaign);

CREATE TABLE IF NOT EXISTS packaging_options (
  id UUID PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  swatch_hex TEXT NOT NULL DEFAULT '#EFE7DA',
  price_vnd INTEGER NOT NULL DEFAULT 0,
  image_url TEXT NULL,
  back_image_url TEXT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE packaging_options ADD COLUMN IF NOT EXISTS back_image_url TEXT NULL;

CREATE TABLE IF NOT EXISTS homepage_campaigns (
  id UUID PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  eyebrow TEXT NOT NULL DEFAULT 'TRYVIBE FASHION STORE · SẴN KHO XS–XL · THỬ ĐỒ AI · HÀ NỘI',
  hero_title TEXT NOT NULL,
  hero_subtitle TEXT NOT NULL,
  atelier_manifesto TEXT NOT NULL,
  cta_label TEXT NOT NULL DEFAULT 'Mua sắm ngay',
  service_note TEXT NOT NULL DEFAULT 'Sẵn size XS–XL · Đổi size miễn phí 7–14 ngày · Xóa ảnh AI sau 15 phút',
  privacy_guarantee_minutes INTEGER NOT NULL DEFAULT 15,
  hero_image_url TEXT NULL,
  intro_jsonb JSONB NULL,
  hero_jsonb JSONB NULL,
  atelier_steps_jsonb JSONB NULL,
  finale_jsonb JSONB NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE homepage_campaigns ADD COLUMN IF NOT EXISTS intro_jsonb JSONB;
ALTER TABLE homepage_campaigns ADD COLUMN IF NOT EXISTS hero_jsonb JSONB;
ALTER TABLE homepage_campaigns ADD COLUMN IF NOT EXISTS atelier_steps_jsonb JSONB;
ALTER TABLE homepage_campaigns ADD COLUMN IF NOT EXISTS finale_jsonb JSONB;
ALTER TABLE homepage_campaigns ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS supplier_product_submissions (
  id UUID PRIMARY KEY,
  supplier_id UUID NOT NULL,
  proposed_name TEXT NOT NULL,
  category_slug TEXT NOT NULL,
  wholesale_price_vnd INTEGER NOT NULL,
  suggested_retail_vnd INTEGER NOT NULL,
  fabric_composition TEXT NOT NULL,
  available_sizes_jsonb JSONB NOT NULL DEFAULT '["S","M","L"]'::jsonb,
  color_name TEXT NOT NULL DEFAULT 'Trắng Ngà',
  color_hex TEXT NOT NULL DEFAULT '#EFE7DA',
  asset_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  raw_size_spec_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  flat_asset_url TEXT NULL,
  rack_asset_url TEXT NULL,
  notes TEXT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_REVIEW',
  reviewer_id UUID NULL,
  review_note TEXT NULL,
  reviewed_at TIMESTAMPTZ NULL,
  created_product_id UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_supplier_submissions_supplier ON supplier_product_submissions(supplier_id, status);

CREATE TABLE IF NOT EXISTS lookbook_studio_sessions (
  id UUID PRIMARY KEY,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id UUID NULL REFERENCES product_variants(id) ON DELETE SET NULL,
  virtual_model_code VARCHAR(64) NOT NULL,
  scene_prompt TEXT NOT NULL,
  source_garment_url TEXT NULL,
  result_url TEXT NOT NULL,
  object_key TEXT NOT NULL,
  provider_used VARCHAR(32) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'GENERATED',
  attached_at TIMESTAMPTZ NULL,
  created_by VARCHAR(64) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_lookbook_studio_sessions_product
  ON lookbook_studio_sessions(product_id, created_at DESC);

CREATE TABLE IF NOT EXISTS product_media (
  id UUID PRIMARY KEY,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id UUID NULL REFERENCES product_variants(id) ON DELETE SET NULL,
  media_type VARCHAR(32) NOT NULL DEFAULT 'LOOKBOOK',
  url TEXT NOT NULL,
  object_key TEXT NULL,
  source_session_id UUID NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_product_media_product
  ON product_media(product_id, sort_order ASC, created_at DESC);

-- ==============================================================================
-- Stage 5: Transactional Outbox & Idempotent Consumer Registry (catalog_db)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS outbox_events (
  id UUID PRIMARY KEY,
  event_id VARCHAR(128) NULL,
  event_name VARCHAR(128) NOT NULL,
  event_type VARCHAR(128) NULL,
  routing_key VARCHAR(128) NULL,
  aggregate_type VARCHAR(64) NOT NULL DEFAULT 'domain',
  aggregate_id VARCHAR(128) NOT NULL DEFAULT '',
  correlation_id VARCHAR(128) NOT NULL DEFAULT '',
  payload_jsonb JSONB NOT NULL,
  published BOOLEAN NOT NULL DEFAULT FALSE,
  published_at TIMESTAMPTZ NULL,
  retry_count INT NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT NULL,
  traceparent VARCHAR(128) NULL,
  dead_lettered_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS event_id VARCHAR(128) NULL;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS event_type VARCHAR(128) NULL;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS routing_key VARCHAR(128) NULL;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS aggregate_type VARCHAR(64) NOT NULL DEFAULT 'domain';
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS aggregate_id VARCHAR(128) NOT NULL DEFAULT '';
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS correlation_id VARCHAR(128) NOT NULL DEFAULT '';
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS published BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ NULL;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS last_error TEXT NULL;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS traceparent VARCHAR(128) NULL;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS dead_lettered_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_outbox_events_pending_relay
  ON outbox_events (next_retry_at ASC, created_at ASC)
  WHERE published_at IS NULL AND dead_lettered_at IS NULL;

CREATE TABLE IF NOT EXISTS processed_events (
  consumer_group VARCHAR(128) NOT NULL DEFAULT 'default',
  event_id VARCHAR(128) NOT NULL,
  event_name VARCHAR(128) NOT NULL DEFAULT 'unknown',
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (consumer_group, event_id)
);

ALTER TABLE processed_events ADD COLUMN IF NOT EXISTS consumer_group VARCHAR(128) NOT NULL DEFAULT 'default';
ALTER TABLE processed_events ADD COLUMN IF NOT EXISTS event_name VARCHAR(128) NOT NULL DEFAULT 'unknown';

DO $$
DECLARE
  pk_name TEXT;
  pk_cols TEXT[];
BEGIN
  SELECT c.conname,
         ARRAY(
           SELECT a.attname::text
           FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
           ORDER BY k.ord
         )
  INTO pk_name, pk_cols
  FROM pg_constraint c
  WHERE c.conrelid = 'processed_events'::regclass
    AND c.contype = 'p'
  LIMIT 1;

  IF pk_name IS NULL THEN
    ALTER TABLE processed_events ADD PRIMARY KEY (consumer_group, event_id);
  ELSIF pk_cols <> ARRAY['consumer_group', 'event_id'] THEN
    EXECUTE format('ALTER TABLE processed_events DROP CONSTRAINT %I', pk_name);
    ALTER TABLE processed_events ADD PRIMARY KEY (consumer_group, event_id);
  END IF;
END $$;
