-- ============================================================================
-- @atelier/order-rma — Isolated order_db PostgreSQL 16 Schema (Idempotent DDL)
-- ============================================================================

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY,
  order_code VARCHAR(32) NOT NULL UNIQUE,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  user_id UUID NULL,
  guest_session_id VARCHAR(128) NULL,
  customer_email VARCHAR(255) NULL,
  customer_phone VARCHAR(32) NULL,
  status VARCHAR(40) NOT NULL,
  subtotal_vnd BIGINT NOT NULL DEFAULT 0,
  combo_discount_vnd BIGINT NOT NULL DEFAULT 0,
  voucher_discount_vnd BIGINT NOT NULL DEFAULT 0,
  voucher_code VARCHAR(64) NULL,
  packaging_fee_vnd BIGINT NOT NULL DEFAULT 0,
  shipping_fee_vnd BIGINT NOT NULL DEFAULT 0,
  deposit_required_vnd BIGINT NOT NULL DEFAULT 0,
  grand_total_vnd BIGINT NOT NULL DEFAULT 0,
  payment_method VARCHAR(24) NOT NULL,
  shipping_method VARCHAR(24) NOT NULL,
  delivery_date VARCHAR(32) NULL,
  delivery_slot VARCHAR(64) NULL,
  shipping_address_jsonb JSONB NOT NULL,
  packaging_option_jsonb JSONB NULL,
  gift_note VARCHAR(140) NULL,
  reservation_id VARCHAR(64) NULL,
  reservation_expires_at TIMESTAMPTZ NULL,
  late_payment_refunded BOOLEAN NOT NULL DEFAULT FALSE,
  paid_at TIMESTAMPTZ NULL,
  delivered_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  completed_by VARCHAR(180) NULL,
  cancelled_at TIMESTAMPTZ NULL,
  cancel_reason TEXT NULL,
  cancelled_by VARCHAR(180) NULL,
  payment_intent_jsonb JSONB NULL,
  vat_invoice_requested BOOLEAN NOT NULL DEFAULT FALSE,
  buyer_vat_info_jsonb JSONB NULL,
  vat_request_deadline_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS completed_by VARCHAR(180) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(180) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_intent_jsonb JSONB NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS late_payment_refunded BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS deposit_required_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_actual_fee_vnd BIGINT NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_provider_mode VARCHAR(32) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_tracking_events_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_channel VARCHAR(32) NOT NULL DEFAULT 'STOREFRONT';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS packaging_cost_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_by_staff_id UUID NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS parent_order_id UUID NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS source_rma_id UUID NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS edit_version INT NOT NULL DEFAULT 1;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS internal_note TEXT NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS vat_invoice_requested BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS buyer_vat_info_jsonb JSONB NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS vat_request_deadline_at TIMESTAMPTZ NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_source VARCHAR(80) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_medium VARCHAR(80) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_campaign VARCHAR(120) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS utm_content VARCHAR(120) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS affiliate_code VARCHAR(40) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS referral_code VARCHAR(40) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS landing_path TEXT NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_voucher_code VARCHAR(64) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS loyalty_points_used INT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS loyalty_discount_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_discount_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS flash_sale_reservation_jsonb JSONB NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS campaign_id UUID NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS seeding_affiliate_id UUID NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS seeding_cogs_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_order_sn VARCHAR(64) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_buyer_hash VARCHAR(64) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS vip_discount_pct INT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS vip_discount_vnd BIGINT NOT NULL DEFAULT 0;

DO $$
BEGIN
  ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_payment_method_check;
  ALTER TABLE orders
    ADD CONSTRAINT orders_payment_method_check
    CHECK (payment_method IN ('COD', 'VIETQR', 'VNPAY', 'MOMO', 'CASH', 'POS_CARD', 'RESERVE_IN_STORE'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_shipping_method_check;
  ALTER TABLE orders
    ADD CONSTRAINT orders_shipping_method_check
    CHECK (shipping_method IN ('GHN', 'GHTK', 'AHAMOVE_2H', 'PICKUP', 'VIETTEL_POST'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_order_channel_check;
  ALTER TABLE orders
    ADD CONSTRAINT orders_order_channel_check
    CHECK (
      order_channel IN (
        'STOREFRONT',
        'SHOWROOM_POS',
        'POS',
        'ADMIN',
        'TELESALE',
        'ZALO_OA',
        'TIKTOK_SHOP',
        'SHOPEE_SHOP',
        'FACEBOOK_MESSENGER',
        'FACEBOOK_COMMENT',
        'TIKTOK_BUSINESS_DM',
        'KOL_SEEDING',
        'DRAFT'
      )
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_channel_external_sn
  ON orders (order_channel, external_order_sn)
  WHERE external_order_sn IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_external_order_sn_lookup
  ON orders (external_order_sn)
  WHERE external_order_sn IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_upper_external_order_sn_lookup
  ON orders (UPPER(external_order_sn))
  WHERE external_order_sn IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_external_buyer_hash_created
  ON orders (external_buyer_hash, created_at DESC)
  WHERE external_buyer_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_items (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id UUID NOT NULL,
  variant_id UUID NOT NULL,
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL,
  product_name VARCHAR(255) NOT NULL,
  color_name VARCHAR(100) NOT NULL,
  size_code VARCHAR(16) NOT NULL,
  image_url TEXT NULL,
  unit_price_vnd BIGINT NOT NULL,
  allocated_discount_vnd BIGINT NOT NULL DEFAULT 0,
  net_refundable_unit_vnd BIGINT NOT NULL,
  qty INT NOT NULL CHECK (qty > 0),
  cancelled_qty INT NOT NULL DEFAULT 0 CHECK (cancelled_qty >= 0),
  bundle_group_id VARCHAR(64) NULL,
  is_returnable BOOLEAN NOT NULL DEFAULT TRUE,
  supplier_batch_code VARCHAR(64) NULL,
  assigned_warehouse_code VARCHAR(64) NULL,
  unit_cost_snapshot_vnd BIGINT NULL,
  cogs_total_vnd BIGINT NULL,
  category_id VARCHAR(64) NULL
);

ALTER TABLE order_items ADD COLUMN IF NOT EXISTS cancelled_qty INT NOT NULL DEFAULT 0;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS supplier_batch_code VARCHAR(64) NULL;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS assigned_warehouse_code VARCHAR(64) NULL;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_cost_snapshot_vnd BIGINT NULL;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS cogs_total_vnd BIGINT NULL;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS category_id VARCHAR(64) NULL;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS warranty_days INT NOT NULL DEFAULT 365;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS warranty_policy VARCHAR(32) NOT NULL DEFAULT 'WARRANTY_365D';
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS exchange_policy VARCHAR(40) NOT NULL DEFAULT 'EXCHANGE_14D_FULL';
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS applied_markdown_pct NUMERIC(5,2) NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS shipments (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  warehouse_code VARCHAR(64) NOT NULL,
  carrier VARCHAR(24) NOT NULL,
  tracking_code VARCHAR(64) NOT NULL UNIQUE,
  status VARCHAR(32) NOT NULL,
  pack_photo_url TEXT NULL,
  cod_collect_vnd BIGINT NOT NULL DEFAULT 0,
  label_pdf_url TEXT NULL,
  cod_reconciliation_status VARCHAR(32) NOT NULL DEFAULT 'UNRECONCILED',
  cod_remitted_vnd BIGINT NOT NULL DEFAULT 0,
  weight_grams INT NOT NULL DEFAULT 500,
  tracking_events_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  cancelled_at TIMESTAMPTZ NULL,
  cancel_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Stage 6 B8 Fix: Ensure 1:N shipments per order by dropping any legacy UNIQUE(order_id) constraint/index
DO $$
DECLARE
  c_name TEXT;
  idx_name TEXT;
BEGIN
  FOR c_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'shipments'
      AND con.contype = 'u'
      AND array_length(con.conkey, 1) = 1
      AND EXISTS (
        SELECT 1
        FROM pg_attribute att
        WHERE att.attrelid = rel.oid
          AND att.attnum = con.conkey[1]
          AND att.attname = 'order_id'
      )
  LOOP
    EXECUTE format('ALTER TABLE shipments DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;

  FOR idx_name IN
    SELECT idx.relname
    FROM pg_index i
    JOIN pg_class rel ON rel.oid = i.indrelid
    JOIN pg_class idx ON idx.oid = i.indexrelid
    JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY(i.indkey)
    WHERE rel.relname = 'shipments'
      AND i.indisunique = TRUE
      AND i.indisprimary = FALSE
      AND i.indnatts = 1
      AND att.attname = 'order_id'
  LOOP
    EXECUTE format('DROP INDEX IF EXISTS %I', idx_name);
  END LOOP;
END $$;

DO $$
BEGIN
  ALTER TABLE shipments ALTER COLUMN warehouse_code TYPE VARCHAR(64);
EXCEPTION
  WHEN others THEN NULL;
END $$;

ALTER TABLE shipments ADD COLUMN IF NOT EXISTS actual_fee_vnd BIGINT NULL;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS provider_mode VARCHAR(32) NULL;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS expected_delivery_time TIMESTAMPTZ NULL;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS provider_response_jsonb JSONB NULL;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS label_pdf_url TEXT NULL;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS cod_reconciliation_status VARCHAR(32) NOT NULL DEFAULT 'UNRECONCILED';
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS cod_remitted_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS weight_grams INT NOT NULL DEFAULT 500;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS tracking_events_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ NULL;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS cancel_reason TEXT NULL;
ALTER TABLE shipments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS shipment_items (
  id UUID PRIMARY KEY,
  shipment_id UUID NOT NULL REFERENCES shipments(id) ON DELETE CASCADE,
  order_item_id UUID NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NULL,
  product_name VARCHAR(255) NULL,
  size_code VARCHAR(16) NULL,
  qty INT NOT NULL CHECK (qty > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (shipment_id, order_item_id)
);

CREATE TABLE IF NOT EXISTS order_edit_history (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  version_no INT NOT NULL CHECK (version_no > 0),
  edited_by VARCHAR(180) NOT NULL,
  edited_by_staff_id UUID NULL,
  reason TEXT NOT NULL,
  before_jsonb JSONB NOT NULL,
  after_jsonb JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, version_no)
);

CREATE TABLE IF NOT EXISTS cod_settlement_batches (
  id UUID PRIMARY KEY,
  batch_code VARCHAR(48) NOT NULL UNIQUE,
  carrier VARCHAR(32) NOT NULL,
  source_format VARCHAR(16) NOT NULL DEFAULT 'JSON',
  file_name VARCHAR(255) NULL,
  imported_by VARCHAR(180) NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'COMPLETED',
  total_lines INT NOT NULL DEFAULT 0,
  matched_lines INT NOT NULL DEFAULT 0,
  mismatch_lines INT NOT NULL DEFAULT 0,
  not_found_lines INT NOT NULL DEFAULT 0,
  already_settled_lines INT NOT NULL DEFAULT 0,
  total_expected_cod_vnd BIGINT NOT NULL DEFAULT 0,
  total_actual_cod_vnd BIGINT NOT NULL DEFAULT 0,
  total_cod_variance_vnd BIGINT NOT NULL DEFAULT 0,
  total_expected_fee_vnd BIGINT NOT NULL DEFAULT 0,
  total_actual_fee_vnd BIGINT NOT NULL DEFAULT 0,
  total_carrier_fee_variance_vnd BIGINT NOT NULL DEFAULT 0,
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cod_settlement_lines (
  id UUID PRIMARY KEY,
  batch_id UUID NOT NULL REFERENCES cod_settlement_batches(id) ON DELETE CASCADE,
  shipment_id UUID NULL REFERENCES shipments(id) ON DELETE SET NULL,
  order_id UUID NULL REFERENCES orders(id) ON DELETE SET NULL,
  order_code VARCHAR(32) NULL,
  tracking_code VARCHAR(64) NOT NULL,
  carrier VARCHAR(32) NOT NULL,
  match_status VARCHAR(32) NOT NULL CHECK (
    match_status IN ('MATCHED', 'AMOUNT_MISMATCH', 'NOT_FOUND', 'ALREADY_SETTLED')
  ),
  expected_cod_vnd BIGINT NOT NULL DEFAULT 0,
  actual_cod_vnd BIGINT NOT NULL DEFAULT 0,
  cod_variance_vnd BIGINT NOT NULL DEFAULT 0,
  expected_fee_vnd BIGINT NOT NULL DEFAULT 0,
  actual_fee_vnd BIGINT NOT NULL DEFAULT 0,
  carrier_fee_variance_vnd BIGINT NOT NULL DEFAULT 0,
  remitted_at TIMESTAMPTZ NULL,
  raw_line_jsonb JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rma_requests (
  id UUID PRIMARY KEY,
  rma_code VARCHAR(32) NOT NULL UNIQUE,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id UUID NULL,
  rma_type VARCHAR(32) NOT NULL,
  exchange_mode VARCHAR(32) NOT NULL,
  status VARCHAR(40) NOT NULL,
  reason_code VARCHAR(32) NOT NULL,
  customer_note VARCHAR(300) NOT NULL DEFAULT '',
  evidence_photos_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  qc_checklist_jsonb JSONB NULL,
  replacement_sku_id UUID NULL,
  exchange_reservation_id VARCHAR(64) NULL,
  refund_amount_vnd BIGINT NOT NULL DEFAULT 0,
  refund_transaction_id VARCHAR(128) NULL,
  rejection_reason TEXT NULL,
  rejected_by VARCHAR(180) NULL,
  rejected_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS refund_transaction_id VARCHAR(128) NULL;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS rejection_reason TEXT NULL;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS rejected_by VARCHAR(180) NULL;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ NULL;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS return_tracking_code VARCHAR(64) NULL;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS exchange_tracking_code VARCHAR(64) NULL;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS shipping_tracking_events_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS restock_cogs_reversal_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS rma_shrinkage_loss_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS qc_warehouse_code VARCHAR(64) NULL;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS qc_inspector_id VARCHAR(180) NULL;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS replacement_order_id UUID NULL;
ALTER TABLE rma_requests ADD COLUMN IF NOT EXISTS price_difference_vnd BIGINT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS rma_items (
  id UUID PRIMARY KEY,
  rma_id UUID NOT NULL REFERENCES rma_requests(id) ON DELETE CASCADE,
  order_item_id UUID NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  sku_id UUID NOT NULL,
  product_id UUID NOT NULL,
  size_purchased VARCHAR(16) NOT NULL,
  qty INT NOT NULL CHECK (qty > 0),
  supplier_batch_code VARCHAR(64) NULL,
  reason TEXT NULL,
  evidence_photo_urls_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  replacement_sku_id UUID NULL
);

ALTER TABLE rma_items ADD COLUMN IF NOT EXISTS reason TEXT NULL;
ALTER TABLE rma_items ADD COLUMN IF NOT EXISTS evidence_photo_urls_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE rma_items ADD COLUMN IF NOT EXISTS replacement_sku_id UUID NULL;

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

CREATE TABLE IF NOT EXISTS processed_events (
  consumer_group VARCHAR(128) NOT NULL DEFAULT 'default',
  event_id VARCHAR(128) NOT NULL,
  event_name VARCHAR(128) NOT NULL DEFAULT 'unknown',
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (consumer_group, event_id)
);

CREATE TABLE IF NOT EXISTS processed_shipping_webhooks (
  event_id TEXT PRIMARY KEY,
  provider VARCHAR(32) NOT NULL,
  tracking_code VARCHAR(64) NULL,
  order_code VARCHAR(64) NULL,
  provider_status VARCHAR(64) NOT NULL,
  payload_jsonb JSONB NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_status_created
  ON orders(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_bi_watermark_updated_at
  ON orders (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_order_items_sku_id
  ON order_items(sku_id);

CREATE INDEX IF NOT EXISTS idx_rma_status_created
  ON rma_requests(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rma_requests_status
  ON rma_requests (status);

CREATE INDEX IF NOT EXISTS idx_outbox_events_pending_relay
  ON outbox_events (next_retry_at ASC, created_at ASC)
  WHERE published_at IS NULL AND dead_lettered_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_processed_shipping_webhooks_tracking
  ON processed_shipping_webhooks(tracking_code, processed_at DESC);

CREATE INDEX IF NOT EXISTS idx_rma_return_tracking
  ON rma_requests(return_tracking_code);

CREATE INDEX IF NOT EXISTS idx_rma_exchange_tracking
  ON rma_requests(exchange_tracking_code);

CREATE INDEX IF NOT EXISTS idx_orders_user_created
  ON orders(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_status_expires
  ON orders(status, reservation_expires_at);

CREATE INDEX IF NOT EXISTS idx_order_items_order_id
  ON order_items(order_id);

CREATE INDEX IF NOT EXISTS idx_order_items_product_id
  ON order_items(product_id);

CREATE INDEX IF NOT EXISTS idx_shipments_order_id
  ON shipments(order_id);

CREATE INDEX IF NOT EXISTS idx_rma_order_id
  ON rma_requests(order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rma_reason_created
  ON rma_requests(reason_code, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_rma_items_rma_id
  ON rma_items(rma_id);

CREATE INDEX IF NOT EXISTS idx_rma_items_product_id
  ON rma_items(product_id);

CREATE INDEX IF NOT EXISTS idx_rma_items_order_item_id
  ON rma_items(order_item_id);

CREATE INDEX IF NOT EXISTS idx_orders_parent_order_id
  ON orders(parent_order_id);

CREATE INDEX IF NOT EXISTS idx_orders_source_rma_id
  ON orders(source_rma_id);

CREATE INDEX IF NOT EXISTS idx_orders_channel_created
  ON orders(order_channel, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_shipment_items_shipment_id
  ON shipment_items(shipment_id);

CREATE INDEX IF NOT EXISTS idx_shipment_items_order_item_id
  ON shipment_items(order_item_id);

CREATE INDEX IF NOT EXISTS idx_order_edit_history_order_id
  ON order_edit_history(order_id, version_no DESC);

CREATE INDEX IF NOT EXISTS idx_cod_settlement_lines_batch_id
  ON cod_settlement_lines(batch_id);

CREATE INDEX IF NOT EXISTS idx_cod_settlement_lines_tracking
  ON cod_settlement_lines(tracking_code);

CREATE INDEX IF NOT EXISTS idx_shipments_cod_recon
  ON shipments(cod_reconciliation_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_vat_requested
  ON orders(vat_invoice_requested, created_at DESC)
  WHERE vat_invoice_requested = TRUE;

CREATE INDEX IF NOT EXISTS idx_orders_utm_campaign
  ON orders(utm_source, utm_campaign, created_at DESC)
  WHERE utm_source IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_affiliate_code
  ON orders(affiliate_code, created_at DESC)
  WHERE affiliate_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_campaign_id
  ON orders(campaign_id, created_at DESC)
  WHERE campaign_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_seeding_affiliate_id
  ON orders(seeding_affiliate_id, created_at DESC)
  WHERE seeding_affiliate_id IS NOT NULL;

-- ============================================================================
-- Stage 9B (P2): SQL Reporting Fact Tables & Materialized Views
-- Zero Truncation (> 10,000 Orders), 4-Layer P&L Waterfall, Pure PostgreSQL 16
-- ============================================================================

ALTER TABLE orders ADD COLUMN IF NOT EXISTS gateway_fee_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS affiliate_commission_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS seasonal_collection_id VARCHAR(64) NULL;
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS supplier_id UUID NULL;

CREATE INDEX IF NOT EXISTS idx_order_items_category_id
  ON order_items(category_id)
  WHERE category_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_items_season_id
  ON order_items(seasonal_collection_id)
  WHERE seasonal_collection_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_items_supplier_id
  ON order_items(supplier_id)
  WHERE supplier_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS bi_daily_order_counts (
  report_date DATE NOT NULL,
  order_channel VARCHAR(32) NOT NULL DEFAULT 'STOREFRONT',
  total_orders INT NOT NULL DEFAULT 0,
  valid_orders INT NOT NULL DEFAULT 0,
  completed_orders INT NOT NULL DEFAULT 0,
  cancelled_orders INT NOT NULL DEFAULT 0,
  excluded_non_revenue_orders INT NOT NULL DEFAULT 0,
  rma_orders INT NOT NULL DEFAULT 0,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (report_date, order_channel)
);

CREATE TABLE IF NOT EXISTS bi_daily_pnl_facts (
  report_date DATE NOT NULL,
  order_channel VARCHAR(32) NOT NULL DEFAULT 'STOREFRONT',
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL DEFAULT '',
  product_id UUID NOT NULL,
  product_name VARCHAR(255) NOT NULL DEFAULT '',
  category_id VARCHAR(64) NOT NULL DEFAULT 'UNASSIGNED',
  seasonal_collection_id VARCHAR(64) NOT NULL DEFAULT 'UNASSIGNED',
  supplier_id VARCHAR(64) NOT NULL DEFAULT 'UNASSIGNED',
  primary_order_count INT NOT NULL DEFAULT 0,
  order_line_count INT NOT NULL DEFAULT 0,
  units_sold INT NOT NULL DEFAULT 0,
  returned_units INT NOT NULL DEFAULT 0,
  net_units_sold INT NOT NULL DEFAULT 0,
  gmv_vnd BIGINT NOT NULL DEFAULT 0,
  voucher_discount_vnd BIGINT NOT NULL DEFAULT 0,
  combo_discount_vnd BIGINT NOT NULL DEFAULT 0,
  loyalty_discount_vnd BIGINT NOT NULL DEFAULT 0,
  rma_refund_vnd BIGINT NOT NULL DEFAULT 0,
  net_revenue_vnd BIGINT NOT NULL DEFAULT 0,
  gross_cogs_vnd BIGINT NOT NULL DEFAULT 0,
  rma_restock_cogs_reversal_vnd BIGINT NOT NULL DEFAULT 0,
  realized_cogs_vnd BIGINT NOT NULL DEFAULT 0,
  gross_profit_vnd BIGINT NOT NULL DEFAULT 0,
  shipping_subsidy_vnd BIGINT NOT NULL DEFAULT 0,
  gateway_fee_vnd BIGINT NOT NULL DEFAULT 0,
  packaging_cost_vnd BIGINT NOT NULL DEFAULT 0,
  affiliate_commission_vnd BIGINT NOT NULL DEFAULT 0,
  rma_shrinkage_loss_vnd BIGINT NOT NULL DEFAULT 0,
  contribution_margin_vnd BIGINT NOT NULL DEFAULT 0,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bi_daily_pnl_facts_grain
  ON bi_daily_pnl_facts (
    report_date,
    order_channel,
    sku_id,
    category_id,
    seasonal_collection_id,
    supplier_id
  );

CREATE INDEX IF NOT EXISTS idx_bi_daily_pnl_facts_date_channel
  ON bi_daily_pnl_facts (report_date, order_channel);

CREATE INDEX IF NOT EXISTS idx_bi_daily_pnl_facts_sku_date
  ON bi_daily_pnl_facts (sku_id, report_date DESC);

CREATE INDEX IF NOT EXISTS idx_bi_daily_pnl_facts_supplier_date
  ON bi_daily_pnl_facts (supplier_id, report_date DESC);

CREATE INDEX IF NOT EXISTS idx_bi_daily_pnl_facts_category_season
  ON bi_daily_pnl_facts (category_id, seasonal_collection_id, report_date DESC);

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_bi_daily_pnl_summary AS
SELECT
  report_date,
  order_channel,
  category_id,
  seasonal_collection_id,
  supplier_id,
  COALESCE(SUM(primary_order_count), 0)::int AS valid_orders,
  COALESCE(SUM(order_line_count), 0)::int AS order_line_count,
  COALESCE(SUM(units_sold), 0)::int AS units_sold,
  COALESCE(SUM(returned_units), 0)::int AS returned_units,
  COALESCE(SUM(net_units_sold), 0)::int AS net_units_sold,
  COALESCE(SUM(gmv_vnd), 0)::bigint AS gmv_vnd,
  COALESCE(SUM(voucher_discount_vnd), 0)::bigint AS voucher_discount_vnd,
  COALESCE(SUM(combo_discount_vnd), 0)::bigint AS combo_discount_vnd,
  COALESCE(SUM(loyalty_discount_vnd), 0)::bigint AS loyalty_discount_vnd,
  COALESCE(SUM(rma_refund_vnd), 0)::bigint AS rma_refund_vnd,
  COALESCE(SUM(net_revenue_vnd), 0)::bigint AS net_revenue_vnd,
  COALESCE(SUM(gross_cogs_vnd), 0)::bigint AS gross_cogs_vnd,
  COALESCE(SUM(rma_restock_cogs_reversal_vnd), 0)::bigint AS rma_restock_cogs_reversal_vnd,
  COALESCE(SUM(realized_cogs_vnd), 0)::bigint AS realized_cogs_vnd,
  COALESCE(SUM(gross_profit_vnd), 0)::bigint AS gross_profit_vnd,
  COALESCE(SUM(shipping_subsidy_vnd), 0)::bigint AS shipping_subsidy_vnd,
  COALESCE(SUM(gateway_fee_vnd), 0)::bigint AS gateway_fee_vnd,
  COALESCE(SUM(packaging_cost_vnd), 0)::bigint AS packaging_cost_vnd,
  COALESCE(SUM(affiliate_commission_vnd), 0)::bigint AS affiliate_commission_vnd,
  COALESCE(SUM(rma_shrinkage_loss_vnd), 0)::bigint AS rma_shrinkage_loss_vnd,
  COALESCE(SUM(contribution_margin_vnd), 0)::bigint AS contribution_margin_vnd,
  MAX(refreshed_at) AS refreshed_at
FROM bi_daily_pnl_facts
GROUP BY
  report_date,
  order_channel,
  category_id,
  seasonal_collection_id,
  supplier_id;

CREATE UNIQUE INDEX IF NOT EXISTS uq_mv_bi_daily_pnl_summary_grain
  ON mv_bi_daily_pnl_summary (
    report_date,
    order_channel,
    category_id,
    seasonal_collection_id,
    supplier_id
  );

-- ============================================================================
-- Compact Purchase Reference Functional Indexes & Active Size Exchange Index
-- Supports O(log N) hyphenless lookup (UPPER(REPLACE(order_code, '-', '')))
-- and alphanumeric normalization on both PostgreSQL 16 and PGlite.
-- ============================================================================
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_indexes
    WHERE schemaname = current_schema()
      AND indexname = 'idx_orders_compact_order_code'
      AND indexdef ILIKE '%regexp_replace%'
  ) THEN
    DROP INDEX IF EXISTS idx_orders_compact_order_code;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_orders_compact_order_code
  ON orders (UPPER(REPLACE(order_code, '-', '')));

CREATE INDEX IF NOT EXISTS idx_orders_compact_alnum_order_code
  ON orders (REGEXP_REPLACE(UPPER(order_code), '[^A-Z0-9]', '', 'g'));

CREATE INDEX IF NOT EXISTS idx_rma_active_size_exchange_order
  ON rma_requests (order_id, rma_type, status)
  WHERE rma_type = 'SIZE_EXCHANGE'
    AND status NOT IN ('RMA_REJECTED', 'QC_FAILED', 'RMA_COMPLETED');

-- ============================================================================
-- TryVibe v10.0 (Phase 3A — UPG-02): In-Store 0-VND Reservation
-- (`RESERVE_IN_STORE`) + Anti-Hoarding No-Show Strikes (Idempotent DDL)
-- ============================================================================
ALTER TABLE orders ADD COLUMN IF NOT EXISTS pickup_warehouse_id UUID NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reservation_channel VARCHAR(32) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reservation_status VARCHAR(24) NULL;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS reservation_phone_hash VARCHAR(64) NULL;

DO $$
BEGIN
  ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_reservation_status_check;
  ALTER TABLE orders
    ADD CONSTRAINT orders_reservation_status_check
    CHECK (
      reservation_status IS NULL
      OR reservation_status IN (
        'HOLDING',
        'CHECKED_IN',
        'EXPIRED_RELEASED',
        'CANCELLED_BY_CUSTOMER'
      )
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_orders_reservation_status_expires
  ON orders (reservation_status, reservation_expires_at)
  WHERE reservation_status IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_pickup_warehouse_reservation_status
  ON orders (pickup_warehouse_id, reservation_status)
  WHERE reservation_status IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orders_reservation_phone_hash
  ON orders (reservation_phone_hash, reservation_status)
  WHERE reservation_status IS NOT NULL;

CREATE TABLE IF NOT EXISTS in_store_reservation_strikes (
  phone_hash VARCHAR(64) PRIMARY KEY,
  user_id UUID NULL,
  no_show_timestamps_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  no_show_count_30d INT NOT NULL DEFAULT 0,
  blocked_until TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_in_store_reservation_strikes_blocked_until
  ON in_store_reservation_strikes (blocked_until)
  WHERE blocked_until IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_in_store_reservation_strikes_user_id
  ON in_store_reservation_strikes (user_id)
  WHERE user_id IS NOT NULL;

-- ==============================================================================
-- Stage 1 & 2 Omnichannel Marketplace Platform Fee & Creator Handle Attribution
-- ==============================================================================
ALTER TABLE orders ADD COLUMN IF NOT EXISTS platform_fee_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_creator_handle VARCHAR(120);

CREATE INDEX IF NOT EXISTS idx_orders_channel_created_at
  ON orders (order_channel, created_at DESC);
