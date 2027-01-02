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
  gender TEXT NOT NULL DEFAULT 'MEN',
  garment_group TEXT NOT NULL,
  fit_note TEXT NULL,
  measurements_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb
);

ALTER TABLE size_charts ALTER COLUMN gender SET DEFAULT 'MEN';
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
  brand_name TEXT NOT NULL DEFAULT 'TryVibe Fashion Store',
  description TEXT NOT NULL,
  fabric_composition TEXT NOT NULL,
  fit_type TEXT NOT NULL DEFAULT 'F3_REGULAR',
  stretch_level TEXT NOT NULL DEFAULT 'NONE',
  fabric_weight DOUBLE PRECISION NOT NULL DEFAULT 180,
  gender TEXT NOT NULL DEFAULT 'MEN',
  is_tryon_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  tryon_garment_category TEXT NOT NULL DEFAULT 'NONE',
  tryon_flat_asset_url TEXT NULL,
  model_3d_url TEXT NULL,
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

ALTER TABLE products ALTER COLUMN gender SET DEFAULT 'MEN';
ALTER TABLE products ALTER COLUMN fit_type SET DEFAULT 'F3_REGULAR';
ALTER TABLE products ADD COLUMN IF NOT EXISTS fit_code VARCHAR(32) NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS launched_at TIMESTAMPTZ NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS pack_qty INT NOT NULL DEFAULT 1;
ALTER TABLE products ADD COLUMN IF NOT EXISTS volume_ml INT NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_days INT NOT NULL DEFAULT 365;
ALTER TABLE products ADD COLUMN IF NOT EXISTS warranty_policy VARCHAR(32) NOT NULL DEFAULT 'WARRANTY_365D';
ALTER TABLE products ADD COLUMN IF NOT EXISTS exchange_policy VARCHAR(40) NOT NULL DEFAULT 'EXCHANGE_14D_FULL';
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
ALTER TABLE products ADD COLUMN IF NOT EXISTS model_3d_url TEXT NULL;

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
  eyebrow TEXT NOT NULL DEFAULT 'YAME.VN · THỜI TRANG NAM · FREESHIP ĐƠN TỪ 50K · BẢO HÀNH 365 NGÀY',
  hero_title TEXT NOT NULL,
  hero_subtitle TEXT NOT NULL,
  atelier_manifesto TEXT NOT NULL,
  cta_label TEXT NOT NULL DEFAULT 'Mua sắm ngay',
  service_note TEXT NOT NULL DEFAULT 'Sẵn size S–XXL · Quần 29–36 · Giày 39–45 · Đổi trả 14 ngày · Bảo hành 365 ngày',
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

-- ==============================================================================
-- Model Styling & Virtual Lookbook Studio (Chặng 1.2 — Idempotent PostgreSQL 16 DDL)
-- ==============================================================================

ALTER TABLE products ADD COLUMN IF NOT EXISTS outfit_slot VARCHAR(24);
ALTER TABLE products ADD COLUMN IF NOT EXISTS gender_affinity VARCHAR(16) NOT NULL DEFAULT 'MALE';
ALTER TABLE products ALTER COLUMN gender_affinity SET DEFAULT 'MALE';
ALTER TABLE products ADD COLUMN IF NOT EXISTS fabric_closeup_url TEXT NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS fabric_composition_vi VARCHAR(240) NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS accessory_cutout_url TEXT NULL;
ALTER TABLE products ADD COLUMN IF NOT EXISTS physical_width_cm NUMERIC(6,2) NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_products_outfit_slot'
      AND conrelid = 'products'::regclass
      AND (
        pg_get_constraintdef(oid) NOT LIKE '%FOOTWEAR%'
        OR pg_get_constraintdef(oid) NOT LIKE '%HEADWEAR%'
        OR pg_get_constraintdef(oid) NOT LIKE '%SOCKS%'
        OR pg_get_constraintdef(oid) NOT LIKE '%COMPANION%'
      )
  ) THEN
    ALTER TABLE products DROP CONSTRAINT chk_products_outfit_slot;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_products_outfit_slot'
      AND conrelid = 'products'::regclass
  ) THEN
    ALTER TABLE products
      ADD CONSTRAINT chk_products_outfit_slot
      CHECK (outfit_slot IN ('TOP', 'BOTTOM', 'ONE_PIECE', 'OUTERWEAR', 'FOOTWEAR', 'ACCESSORY', 'HEADWEAR', 'SOCKS', 'COMPANION'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_products_gender_affinity'
      AND conrelid = 'products'::regclass
  ) THEN
    ALTER TABLE products
      ADD CONSTRAINT chk_products_gender_affinity
      CHECK (gender_affinity IN ('FEMALE', 'MALE', 'UNISEX'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_products_outfit_slot_gender
  ON products (outfit_slot, gender_affinity, status);

-- Idempotent backfill: ONLY touches rows where outfit_slot IS NULL (never overwrites curated values)
UPDATE products AS p
SET
  outfit_slot = CASE
    WHEN LOWER(COALESCE(p.name, '') || ' ' || COALESCE(p.slug, '') || ' ' || COALESCE(c.slug, '') || ' ' || COALESCE(c.name, ''))
      ~ '(giày|giay|dép|dep|sneaker|loafer|sandal|oxford|derby|footwear)'
      THEN 'FOOTWEAR'
    WHEN LOWER(COALESCE(p.name, '') || ' ' || COALESCE(p.slug, '') || ' ' || COALESCE(c.slug, '') || ' ' || COALESCE(c.name, ''))
      ~ '(áo khoác|ao khoac|ao-khoac|blazer|trench|cardigan|jacket|bomber|hoodie|overcoat|vest khoác|vest khoac|áo vest|ao vest)'
      THEN 'OUTERWEAR'
    WHEN UPPER(COALESCE(p.tryon_garment_category, '')) = 'OVERALL'
      THEN 'ONE_PIECE'
    WHEN LOWER(COALESCE(c.slug, '') || ' ' || COALESCE(c.name, '')) ~ '(phu-kien|phu kien|phụ kiện|nuoc-hoa|nước hoa|accessor|perfume)'
      OR LOWER(COALESCE(p.name, '') || ' ' || COALESCE(p.slug, ''))
        ~ '(phụ kiện|phu kien|balo|túi|tui-|ví da|vi-da|thắt lưng|that lung|that-lung|nón|non-|tất|tat-|vớ|boxer|quần lót|nước hoa|nuoc-hoa|edp|belt|wallet|backpack)'
      THEN 'ACCESSORY'
    WHEN UPPER(COALESCE(p.tryon_garment_category, '')) = 'LOWER'
      OR LOWER(COALESCE(p.name, '') || ' ' || COALESCE(p.slug, '') || ' ' || COALESCE(c.slug, '') || ' ' || COALESCE(c.name, ''))
        ~ '(quần|quan-|quan |trouser|pants|jeans|short|kaki|jogger|cargo)'
      THEN 'BOTTOM'
    ELSE 'TOP'
  END,
  gender_affinity = CASE
    WHEN UPPER(COALESCE(p.gender, '')) IN ('FEMALE', 'WOMEN', 'WOMAN', 'NU') THEN 'FEMALE'
    WHEN UPPER(COALESCE(p.gender, '')) IN ('UNISEX', 'ALL', 'NEUTRAL') THEN 'UNISEX'
    WHEN LOWER(COALESCE(p.name, '') || ' ' || COALESCE(p.slug, '')) ~ '(unisex|nam nữ|nam nu)' THEN 'UNISEX'
    ELSE 'MALE'
  END,
  fabric_composition_vi = COALESCE(p.fabric_composition_vi, LEFT(p.fabric_composition, 240))
FROM categories AS c
WHERE p.category_id = c.id
  AND p.outfit_slot IS NULL;

CREATE TABLE IF NOT EXISTS studio_models (
  id UUID PRIMARY KEY,
  code VARCHAR(48) NOT NULL UNIQUE,
  display_name_vi VARCHAR(120) NOT NULL,
  gender VARCHAR(16) NOT NULL CHECK (gender IN ('FEMALE', 'MALE')),
  height_cm INT NOT NULL CHECK (height_cm > 100),
  weight_kg INT NOT NULL CHECK (weight_kg > 30),
  stats_label_vi VARCHAR(120) NOT NULL,
  base_front_image_url TEXT NOT NULL,
  base_back_image_url TEXT NULL,
  segformer_mask_url TEXT NULL,
  pose_keypoints_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  foreground_hand_mask_url TEXT NULL,
  accessory_anchors_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  default_companion_top_id UUID NULL,
  default_companion_bottom_id UUID NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_studio_models_gender_active_sort
  ON studio_models (gender, is_active, is_default DESC, sort_order ASC);

CREATE TABLE IF NOT EXISTS lookbook_presets (
  id UUID PRIMARY KEY,
  slug VARCHAR(120) NOT NULL UNIQUE,
  preset_code VARCHAR(48) NOT NULL UNIQUE,
  title_vi VARCHAR(160) NOT NULL,
  description_vi TEXT NULL,
  occasion_tag VARCHAR(32) NOT NULL,
  outfit_group_id VARCHAR(64) NULL,
  studio_model_id UUID NOT NULL REFERENCES studio_models(id),
  model_gender VARCHAR(16) NOT NULL CHECK (model_gender IN ('FEMALE', 'MALE')),
  front_image_url TEXT NOT NULL,
  back_image_url TEXT NULL,
  slots_jsonb JSONB NOT NULL,
  hotspots_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  suggested_swaps_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  combo_hash VARCHAR(64) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')),
  sort_order INT NOT NULL DEFAULT 0,
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_lookbook_presets_status_occasion_gender_sort
  ON lookbook_presets (status, occasion_tag, model_gender, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_lookbook_presets_combo_hash
  ON lookbook_presets (combo_hash);

CREATE TABLE IF NOT EXISTS model_outfit_combos (
  id UUID PRIMARY KEY,
  combo_hash VARCHAR(64) NOT NULL UNIQUE,
  studio_model_id UUID NOT NULL REFERENCES studio_models(id),
  top_product_id UUID NULL,
  bottom_product_id UUID NULL,
  one_piece_product_id UUID NULL,
  outerwear_product_id UUID NULL,
  front_image_url TEXT NOT NULL,
  back_image_url TEXT NULL,
  hotspots_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  render_source VARCHAR(24) NOT NULL DEFAULT 'STUDIO_PHOTO' CHECK (
    render_source IN ('STUDIO_PHOTO', 'ADMIN_PREBAKE', 'USER_ONDEMAND_CACHE')
  ),
  hit_count BIGINT NOT NULL DEFAULT 0,
  is_verified BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_model_outfit_combos_model_source
  ON model_outfit_combos (studio_model_id, render_source);

CREATE INDEX IF NOT EXISTS idx_model_outfit_combos_top
  ON model_outfit_combos (top_product_id);

CREATE INDEX IF NOT EXISTS idx_model_outfit_combos_bottom
  ON model_outfit_combos (bottom_product_id);

CREATE INDEX IF NOT EXISTS idx_model_outfit_combos_one_piece
  ON model_outfit_combos (one_piece_product_id);

-- ==============================================================================
-- TryVibe v10.0 (Phase 2A — UPG-01): Multi-Channel Listings & Shortlink Deep-Links
-- ==============================================================================

CREATE TABLE IF NOT EXISTS catalog_channel_listings (
  id UUID PRIMARY KEY,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  variant_id UUID NULL,
  sku_id UUID NULL,
  storefront_url TEXT NULL,
  shopee_url TEXT NULL,
  lazada_url TEXT NULL,
  tiktok_shop_product_id VARCHAR(128) NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by VARCHAR(120) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS variant_id UUID NULL;
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS sku_id UUID NULL;
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS storefront_url TEXT NULL;
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS shopee_url TEXT NULL;
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS lazada_url TEXT NULL;
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS tiktok_shop_product_id VARCHAR(128) NULL;
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS updated_by VARCHAR(120) NULL;
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS uq_catalog_channel_listings_product_sku
  ON catalog_channel_listings (
    product_id,
    COALESCE(sku_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

CREATE INDEX IF NOT EXISTS idx_catalog_channel_listings_product_active
  ON catalog_channel_listings (product_id, is_active, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_catalog_channel_listings_sku
  ON catalog_channel_listings (sku_id)
  WHERE sku_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS channel_shortlinks (
  code VARCHAR(24) PRIMARY KEY,
  product_id UUID NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  sku_id UUID NULL,
  target_channel VARCHAR(32) NOT NULL,
  target_url TEXT NOT NULL,
  source_channel VARCHAR(32) NOT NULL DEFAULT 'WEB_STOREFRONT',
  source_session_id VARCHAR(64) NULL,
  click_count INTEGER NOT NULL DEFAULT 0,
  last_clicked_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE channel_shortlinks ADD COLUMN IF NOT EXISTS sku_id UUID NULL;
ALTER TABLE channel_shortlinks ADD COLUMN IF NOT EXISTS target_channel VARCHAR(32) NOT NULL DEFAULT 'STOREFRONT';
ALTER TABLE channel_shortlinks ADD COLUMN IF NOT EXISTS target_url TEXT NOT NULL DEFAULT '';
ALTER TABLE channel_shortlinks ADD COLUMN IF NOT EXISTS source_channel VARCHAR(32) NOT NULL DEFAULT 'WEB_STOREFRONT';
ALTER TABLE channel_shortlinks ADD COLUMN IF NOT EXISTS source_session_id VARCHAR(64) NULL;
ALTER TABLE channel_shortlinks ADD COLUMN IF NOT EXISTS click_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE channel_shortlinks ADD COLUMN IF NOT EXISTS last_clicked_at TIMESTAMPTZ NULL;
ALTER TABLE channel_shortlinks ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_channel_shortlinks_lookup
  ON channel_shortlinks (product_id, target_channel, source_channel);

CREATE INDEX IF NOT EXISTS idx_channel_shortlinks_clicks
  ON channel_shortlinks (click_count DESC, created_at DESC);

-- ==============================================================================
-- Stage 1 Omnichannel Marketplace SKU Mapping (Shopee Item/Model & TikTok SKU)
-- ==============================================================================
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS shopee_item_id VARCHAR(128);
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS shopee_model_id VARCHAR(128);
ALTER TABLE catalog_channel_listings ADD COLUMN IF NOT EXISTS tiktok_shop_sku_id VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_channel_listings_shopee_item
  ON catalog_channel_listings (shopee_item_id)
  WHERE shopee_item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_channel_listings_tiktok_prod_sku
  ON catalog_channel_listings (tiktok_shop_product_id, tiktok_shop_sku_id)
  WHERE tiktok_shop_product_id IS NOT NULL OR tiktok_shop_sku_id IS NOT NULL;

-- ==============================================================================
-- Per-Product Size Measurements Override (F1-F5 Fit Calibration & Custom Rows)
-- ==============================================================================
ALTER TABLE products ADD COLUMN IF NOT EXISTS size_measurements_override_jsonb JSONB NULL;
