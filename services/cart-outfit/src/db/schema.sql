-- ============================================================================
-- @atelier/cart-outfit — Isolated PostgreSQL 16 Schema (cart_db ONLY)
-- Idempotent migration executed automatically on service boot.
-- ============================================================================

CREATE TABLE IF NOT EXISTS carts (
  id UUID PRIMARY KEY,
  owner_key VARCHAR(128) UNIQUE NOT NULL,
  user_id UUID,
  guest_session_id VARCHAR(128),
  packaging_option_id VARCHAR(64),
  gift_note VARCHAR(140) NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cart_items (
  id UUID PRIMARY KEY,
  cart_id UUID NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  sku_id UUID NOT NULL,
  product_id UUID NOT NULL,
  variant_id UUID NOT NULL,
  slot VARCHAR(24) NOT NULL DEFAULT 'TOP',
  qty INT NOT NULL CHECK (qty > 0),
  bundle_group_id VARCHAR(64),
  from_ai_tryon BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS saved_outfits (
  id UUID PRIMARY KEY,
  user_id UUID,
  guest_session_id VARCHAR(128),
  share_code VARCHAR(16) UNIQUE NOT NULL,
  title VARCHAR(160) NOT NULL,
  slots_jsonb JSONB NOT NULL,
  packaging_option_id VARCHAR(64),
  gift_note VARCHAR(140) NOT NULL DEFAULT '',
  preview_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_carts_user_id
  ON carts (user_id);

CREATE INDEX IF NOT EXISTS idx_carts_guest_session_id
  ON carts (guest_session_id);

CREATE INDEX IF NOT EXISTS idx_cart_items_cart_id
  ON cart_items (cart_id, created_at ASC);

DELETE FROM cart_items a
USING cart_items b
WHERE a.cart_id = b.cart_id
  AND a.sku_id = b.sku_id
  AND COALESCE(a.bundle_group_id, '') = COALESCE(b.bundle_group_id, '')
  AND (a.created_at > b.created_at OR (a.created_at = b.created_at AND a.id > b.id));

CREATE UNIQUE INDEX IF NOT EXISTS uq_cart_items_cart_sku_bundle
  ON cart_items (cart_id, sku_id, COALESCE(bundle_group_id, ''));

CREATE INDEX IF NOT EXISTS idx_saved_outfits_user_id
  ON saved_outfits (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_saved_outfits_guest_session_id
  ON saved_outfits (guest_session_id, created_at DESC);

-- ============================================================================
-- Chặng 1.3: Model Styling & Virtual Lookbook Studio — Cart Bundle Snapshots
-- & Customer Saved Outfits (100% Idempotent DDL on PostgreSQL 16 & PGlite)
-- ============================================================================

ALTER TABLE cart_items
  ADD COLUMN IF NOT EXISTS unit_price_vnd_snapshot INT NOT NULL DEFAULT 0;

ALTER TABLE cart_items
  ADD COLUMN IF NOT EXISTS title_snapshot VARCHAR(240) NULL;

ALTER TABLE cart_items
  ADD COLUMN IF NOT EXISTS size_code_snapshot VARCHAR(32) NULL;

ALTER TABLE cart_items
  ADD COLUMN IF NOT EXISTS color_name_snapshot VARCHAR(80) NULL;

ALTER TABLE cart_items
  ADD COLUMN IF NOT EXISTS image_url_snapshot TEXT NULL;

CREATE TABLE IF NOT EXISTS customer_saved_outfits (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  share_code VARCHAR(32) NOT NULL DEFAULT '',
  title_vi VARCHAR(160) NOT NULL,
  occasion VARCHAR(32) NULL,
  source_preset_id UUID NULL,
  studio_model_id UUID NOT NULL,
  model_gender VARCHAR(16) NOT NULL CHECK (model_gender IN ('FEMALE', 'MALE')),
  is_gender_pinned BOOLEAN NOT NULL DEFAULT FALSE,
  combo_hash VARCHAR(64) NOT NULL,
  preview_image_url TEXT NULL,
  slots_jsonb JSONB NOT NULL,
  hotspots_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  note_vi VARCHAR(300) NULL,
  is_public BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE customer_saved_outfits
  ADD COLUMN IF NOT EXISTS share_code VARCHAR(32) NOT NULL DEFAULT '';

ALTER TABLE customer_saved_outfits
  ADD COLUMN IF NOT EXISTS occasion VARCHAR(32) NULL;

ALTER TABLE customer_saved_outfits
  ADD COLUMN IF NOT EXISTS hotspots_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE customer_saved_outfits
  ADD COLUMN IF NOT EXISTS note_vi VARCHAR(300) NULL;

ALTER TABLE customer_saved_outfits
  ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_customer_saved_outfits_user_updated
  ON customer_saved_outfits (user_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_customer_saved_outfits_combo_hash
  ON customer_saved_outfits (combo_hash);

