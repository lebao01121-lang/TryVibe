-- ============================================================================
-- @atelier/payment-promo — Isolated PostgreSQL 16 Schema (payment_db ONLY)
-- Idempotent migration executed automatically on service boot.
-- ============================================================================

CREATE TABLE IF NOT EXISTS payment_transactions (
  id UUID PRIMARY KEY,
  order_id UUID NOT NULL,
  order_code VARCHAR(32) NOT NULL,
  provider VARCHAR(24) NOT NULL,
  tx_type VARCHAR(16) NOT NULL CHECK (tx_type IN ('CHARGE', 'REFUND')),
  amount_vnd BIGINT NOT NULL CHECK (amount_vnd >= 0),
  gateway_fee_vnd BIGINT NOT NULL DEFAULT 0 CHECK (gateway_fee_vnd >= 0),
  net_settled_vnd BIGINT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'EXPIRED', 'LATE_SUCCEEDED', 'REFUNDED')
  ),
  provider_tx_id VARCHAR(128),
  idempotency_key VARCHAR(128) UNIQUE NOT NULL,
  qr_payload TEXT,
  payment_url TEXT,
  signature_verified BOOLEAN NOT NULL DEFAULT FALSE,
  raw_payload_jsonb JSONB,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at TIMESTAMPTZ
);

ALTER TABLE payment_transactions ADD COLUMN IF NOT EXISTS gateway_fee_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE payment_transactions ADD COLUMN IF NOT EXISTS net_settled_vnd BIGINT NULL;

UPDATE payment_transactions
SET net_settled_vnd = amount_vnd - COALESCE(gateway_fee_vnd, 0)
WHERE net_settled_vnd IS NULL
  AND tx_type = 'CHARGE'
  AND status IN ('SUCCEEDED', 'LATE_SUCCEEDED', 'REFUNDED');

CREATE TABLE IF NOT EXISTS processed_webhooks (
  provider VARCHAR(24) NOT NULL,
  provider_event_id VARCHAR(128) NOT NULL,
  order_code VARCHAR(32),
  signature_valid BOOLEAN NOT NULL DEFAULT TRUE,
  signature_header VARCHAR(256),
  status VARCHAR(32) NOT NULL DEFAULT 'PROCESSED',
  payload_summary TEXT,
  raw_payload_jsonb JSONB,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, provider_event_id)
);

ALTER TABLE processed_webhooks ADD COLUMN IF NOT EXISTS signature_valid BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE processed_webhooks ADD COLUMN IF NOT EXISTS signature_header VARCHAR(256);
ALTER TABLE processed_webhooks ADD COLUMN IF NOT EXISTS status VARCHAR(32) NOT NULL DEFAULT 'PROCESSED';
ALTER TABLE processed_webhooks ADD COLUMN IF NOT EXISTS payload_summary TEXT;
ALTER TABLE processed_webhooks ADD COLUMN IF NOT EXISTS raw_payload_jsonb JSONB;

CREATE TABLE IF NOT EXISTS promotions (
  id UUID PRIMARY KEY,
  code VARCHAR(64) UNIQUE NOT NULL,
  name VARCHAR(255) NOT NULL,
  description TEXT,
  promo_type VARCHAR(32) NOT NULL CHECK (
    promo_type IN ('PERCENT', 'FIXED', 'FREESHIP', 'OUTFIT_COMBO', 'FLASH_SALE', 'CLEARANCE_ODD_SIZE')
  ),
  discount_value INT NOT NULL CHECK (discount_value >= 0),
  max_discount_vnd BIGINT NOT NULL DEFAULT 0,
  min_order_vnd BIGINT NOT NULL DEFAULT 0,
  target_sizes_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  target_product_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  target_sku_codes_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  bonus_tryon_credits INT NOT NULL DEFAULT 0,
  usage_limit INT NOT NULL DEFAULT 1000,
  used_count INT NOT NULL DEFAULT 0,
  per_user_limit INT NOT NULL DEFAULT 1,
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (
    status IN ('NHAP_AI', 'ACTIVE', 'INACTIVE', 'PAUSED', 'EXPIRED', 'ARCHIVED')
  ),
  created_by_actor_type VARCHAR(24) NOT NULL DEFAULT 'SYSTEM',
  approved_by VARCHAR(180),
  approved_at TIMESTAMPTZ,
  start_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  end_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '365 days'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE promotions ADD COLUMN IF NOT EXISTS approved_by VARCHAR(180);
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS new_customer_only BOOLEAN NOT NULL DEFAULT FALSE;
DO $$
BEGIN
  ALTER TABLE promotions DROP CONSTRAINT IF EXISTS promotions_status_check;
  ALTER TABLE promotions
    ADD CONSTRAINT promotions_status_check
    CHECK (status IN ('NHAP_AI', 'ACTIVE', 'INACTIVE', 'PAUSED', 'EXPIRED', 'ARCHIVED'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS voucher_redemptions (
  id UUID PRIMARY KEY,
  promotion_id UUID NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  user_id VARCHAR(64),
  order_id UUID NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'LOCKED' CHECK (
    status IN ('LOCKED', 'REDEEMED', 'RELEASED')
  ),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE INDEX IF NOT EXISTS idx_outbox_events_pending_relay
  ON outbox_events (next_retry_at ASC, created_at ASC)
  WHERE published_at IS NULL AND dead_lettered_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_payment_tx_order_code
  ON payment_transactions (order_code, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_tx_order_id_type
  ON payment_transactions (order_id, tx_type);

CREATE INDEX IF NOT EXISTS idx_payment_tx_type_status_created
  ON payment_transactions (tx_type, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_voucher_redemptions_order
  ON voucher_redemptions (order_id, status);

CREATE INDEX IF NOT EXISTS idx_voucher_redemptions_promo_user
  ON voucher_redemptions (promotion_id, user_id, status);

CREATE UNIQUE INDEX IF NOT EXISTS uq_voucher_redemptions_active_promo_order
  ON voucher_redemptions (promotion_id, order_id)
  WHERE status IN ('LOCKED', 'REDEEMED');

CREATE INDEX IF NOT EXISTS idx_promotions_status_code
  ON promotions (status, code);

-- ============================================================================
-- Stage 7 (P0): Purchase Receipts (PDF + ISO/IEC 18004 QR + HMAC-SHA256)
-- & Vietnam E-Invoice (NĐ 123/2020/NĐ-CP & TT 78/2021/TT-BTC)
-- Hard System Invariant #3: Gap-Free Numbering & Tax Document Immutability
-- ============================================================================

CREATE TABLE IF NOT EXISTS receipt_sequences (
  year INT PRIMARY KEY,
  current_seq BIGINT NOT NULL DEFAULT 0 CHECK (current_seq >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payment_receipts (
  id UUID PRIMARY KEY,
  receipt_number VARCHAR(32) UNIQUE NOT NULL,
  receipt_year INT NULL,
  seq_no BIGINT NULL,
  parent_receipt_id UUID NULL REFERENCES payment_receipts(id),
  order_id UUID NOT NULL,
  order_code VARCHAR(32) NOT NULL,
  order_channel VARCHAR(24) NOT NULL DEFAULT 'STOREFRONT',
  cashier_display_name VARCHAR(160) NOT NULL DEFAULT 'Hệ thống TryVibe Online',
  verification_short_code VARCHAR(48) NULL,
  payment_tx_id UUID NULL,
  rma_id UUID NULL,
  receipt_type VARCHAR(24) NOT NULL CHECK (
    receipt_type IN ('PAYMENT', 'COD_COLLECTED', 'REFUND_VOUCHER')
  ),
  amount_vnd BIGINT NOT NULL CHECK (amount_vnd >= 0),
  payment_method VARCHAR(32) NOT NULL,
  paid_at TIMESTAMPTZ NOT NULL,
  buyer_name VARCHAR(255) NULL,
  buyer_email VARCHAR(255) NULL,
  buyer_phone VARCHAR(32) NULL,
  snapshot_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  pdf_object_key VARCHAR(512) NOT NULL,
  hmac_signature VARCHAR(128) NOT NULL,
  public_verify_token VARCHAR(160) UNIQUE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Stage 1/2 Idempotent DDL upgrades on existing payment_receipts (no UPDATE mutations due to trg_payment_receipts_immutable)
ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS receipt_year INT NULL;
ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS seq_no BIGINT NULL;
ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS parent_receipt_id UUID NULL REFERENCES payment_receipts(id);
ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS order_channel VARCHAR(24) NOT NULL DEFAULT 'STOREFRONT';
ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS cashier_display_name VARCHAR(160) NOT NULL DEFAULT 'Hệ thống TryVibe Online';
ALTER TABLE payment_receipts ADD COLUMN IF NOT EXISTS verification_short_code VARCHAR(48) NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_receipts_year_seq
  ON payment_receipts (receipt_year, seq_no)
  WHERE receipt_year IS NOT NULL AND seq_no IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_receipts_idempotent_scope
  ON payment_receipts (order_id, receipt_type, COALESCE(payment_tx_id, rma_id, order_id));

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_receipts_tx_type
  ON payment_receipts (payment_tx_id, receipt_type)
  WHERE payment_tx_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_receipts_order_type_notx
  ON payment_receipts (order_id, receipt_type)
  WHERE payment_tx_id IS NULL AND rma_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_receipts_order_rma_type
  ON payment_receipts (order_id, receipt_type, rma_id)
  WHERE rma_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_receipts_parent_id
  ON payment_receipts (parent_receipt_id)
  WHERE parent_receipt_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_receipts_short_code
  ON payment_receipts (verification_short_code)
  WHERE verification_short_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_receipts_order_code
  ON payment_receipts (order_code, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_receipts_order_id
  ON payment_receipts (order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_receipts_type_created
  ON payment_receipts (receipt_type, created_at DESC);

CREATE TABLE IF NOT EXISTS einvoice_series (
  id UUID PRIMARY KEY,
  form_code VARCHAR(8) NOT NULL DEFAULT '1',
  symbol VARCHAR(16) UNIQUE NOT NULL,
  invoice_year INT NOT NULL DEFAULT 2026,
  current_seq BIGINT NOT NULL DEFAULT 0 CHECK (current_seq >= 0 AND current_seq <= 99999999),
  max_seq BIGINT NOT NULL DEFAULT 99999999 CHECK (max_seq >= 1 AND max_seq <= 99999999),
  default_vat_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 8.00 CHECK (default_vat_rate_pct IN (0, 5, 8, 10)),
  provider VARCHAR(32) NOT NULL DEFAULT 'SANDBOX_LOCAL' CHECK (
    provider IN ('SANDBOX_LOCAL', 'MISA_MEINVOICE', 'VNPT_INVOICE', 'VIETTEL_SINVOICE')
  ),
  seller_tax_code VARCHAR(20) NOT NULL DEFAULT '0109998888',
  seller_legal_name VARCHAR(255) NOT NULL DEFAULT 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
  seller_address TEXT NOT NULL DEFAULT 'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội, Việt Nam',
  seller_bank_account VARCHAR(128) NULL DEFAULT '0000000000 (TRYVIBE FASHION STORE) - Ngân hàng TMCP Quân đội (MB Bank)',
  tax_authority_reg_no VARCHAR(64) NULL DEFAULT 'TB-0109998888-2026-TT78',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO einvoice_series (
  id,
  form_code,
  symbol,
  invoice_year,
  current_seq,
  max_seq,
  default_vat_rate_pct,
  provider,
  seller_tax_code,
  seller_legal_name,
  seller_address,
  seller_bank_account,
  tax_authority_reg_no,
  is_active
)
VALUES (
  '77000000-0000-4000-8000-000000000001',
  '1',
  '1C26TTR',
  2026,
  0,
  99999999,
  8.00,
  'SANDBOX_LOCAL',
  '0109998888',
  'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
  'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội, Việt Nam',
  '0000000000 (TRYVIBE FASHION STORE) - Ngân hàng TMCP Quân đội (MB Bank)',
  'TB-0109998888-2026-TT78',
  TRUE
)
ON CONFLICT (symbol) DO UPDATE SET
  seller_legal_name = CASE
    WHEN einvoice_series.seller_legal_name = 'CÔNG TY TNHH THỜI TRANG TRYVIBE ATELIER' THEN EXCLUDED.seller_legal_name
    ELSE einvoice_series.seller_legal_name
  END,
  seller_bank_account = CASE
    WHEN einvoice_series.seller_bank_account LIKE '%TRYVIBE ATELIER%' THEN EXCLUDED.seller_bank_account
    ELSE einvoice_series.seller_bank_account
  END,
  updated_at = NOW();

CREATE TABLE IF NOT EXISTS einvoices (
  id UUID PRIMARY KEY,
  series_id UUID NOT NULL REFERENCES einvoice_series(id),
  order_id UUID NOT NULL,
  order_code VARCHAR(32) NOT NULL,
  rma_id UUID NULL,
  parent_einvoice_id UUID NULL REFERENCES einvoices(id),
  invoice_kind VARCHAR(32) NOT NULL DEFAULT 'ORIGINAL' CHECK (
    invoice_kind IN ('ORIGINAL', 'ADJUSTMENT_DECREASE', 'ADJUSTMENT_INCREASE', 'REPLACEMENT')
  ),
  form_code VARCHAR(8) NOT NULL DEFAULT '1',
  symbol VARCHAR(16) NOT NULL,
  invoice_number VARCHAR(16) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'REQUESTED' CHECK (
    status IN ('REQUESTED', 'DRAFT', 'ISSUED_XML', 'CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED', 'REPLACED', 'CANCELLED')
  ),
  buyer_type VARCHAR(16) NOT NULL DEFAULT 'PERSONAL' CHECK (
    buyer_type IN ('PERSONAL', 'CORPORATE')
  ),
  buyer_tax_code VARCHAR(20) NULL,
  buyer_company_name VARCHAR(255) NULL,
  buyer_full_name VARCHAR(255) NOT NULL,
  buyer_address TEXT NOT NULL,
  buyer_email VARCHAR(255) NOT NULL,
  payment_method_label VARCHAR(64) NOT NULL DEFAULT 'TM/CK',
  currency VARCHAR(8) NOT NULL DEFAULT 'VND',
  subtotal_before_vat_vnd BIGINT NOT NULL DEFAULT 0,
  discount_total_vnd BIGINT NOT NULL DEFAULT 0,
  shipping_fee_before_vat_vnd BIGINT NOT NULL DEFAULT 0,
  vat_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 8.00,
  vat_amount_vnd BIGINT NOT NULL DEFAULT 0,
  grand_total_vnd BIGINT NOT NULL DEFAULT 0,
  amount_in_words_vi TEXT NOT NULL DEFAULT '',
  cqt_code VARCHAR(64) NULL,
  lookup_code VARCHAR(64) NULL,
  provider VARCHAR(32) NOT NULL DEFAULT 'SANDBOX_LOCAL' CHECK (
    provider IN ('SANDBOX_LOCAL', 'MISA_MEINVOICE', 'VNPT_INVOICE', 'VIETTEL_SINVOICE')
  ),
  provider_invoice_id VARCHAR(128) NULL,
  xml_object_key VARCHAR(512) NULL,
  pdf_object_key VARCHAR(512) NULL,
  xml_sha256 VARCHAR(64) NULL,
  form_04ss_ref VARCHAR(128) NULL,
  adjustment_reason TEXT NULL,
  issued_at TIMESTAMPTZ NULL,
  cqt_signed_at TIMESTAMPTZ NULL,
  sent_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_einvoices_symbol_number UNIQUE (symbol, invoice_number)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_einvoices_order_original_active
  ON einvoices (order_id)
  WHERE invoice_kind = 'ORIGINAL' AND status <> 'CANCELLED';

CREATE UNIQUE INDEX IF NOT EXISTS uq_einvoices_rma_adjustment
  ON einvoices (rma_id, invoice_kind)
  WHERE rma_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_einvoices_order_code
  ON einvoices (order_code, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_einvoices_order_id
  ON einvoices (order_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_einvoices_status_created
  ON einvoices (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_einvoices_buyer_tax_code
  ON einvoices (buyer_tax_code)
  WHERE buyer_tax_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_einvoices_parent_id
  ON einvoices (parent_einvoice_id)
  WHERE parent_einvoice_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS einvoice_items (
  id UUID PRIMARY KEY,
  einvoice_id UUID NOT NULL REFERENCES einvoices(id),
  line_no INT NOT NULL CHECK (line_no >= 1),
  order_item_id VARCHAR(64) NULL,
  sku_id UUID NULL,
  sku_code VARCHAR(64) NULL,
  item_name VARCHAR(255) NOT NULL,
  unit_name VARCHAR(32) NOT NULL DEFAULT 'Chiếc',
  uom VARCHAR(32) NOT NULL DEFAULT 'Chiếc',
  qty NUMERIC(12,2) NOT NULL,
  unit_price_before_vat_vnd BIGINT NOT NULL,
  discount_allocated_vnd BIGINT NOT NULL DEFAULT 0,
  voucher_discount_allocated_vnd BIGINT NOT NULL DEFAULT 0,
  combo_discount_allocated_vnd BIGINT NOT NULL DEFAULT 0,
  loyalty_discount_allocated_vnd BIGINT NOT NULL DEFAULT 0,
  line_subtotal_before_vat_vnd BIGINT NOT NULL,
  net_amount_before_vat_vnd BIGINT NOT NULL DEFAULT 0,
  vat_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 8.00,
  vat_amount_vnd BIGINT NOT NULL,
  line_total_vnd BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (einvoice_id, line_no)
);

-- Stage 7 v9.0 idempotent multi-tier discount & loyalty-ready columns on existing databases
ALTER TABLE einvoice_items ADD COLUMN IF NOT EXISTS sku_id UUID NULL;
ALTER TABLE einvoice_items ADD COLUMN IF NOT EXISTS uom VARCHAR(32) NOT NULL DEFAULT 'Chiếc';
ALTER TABLE einvoice_items ADD COLUMN IF NOT EXISTS voucher_discount_allocated_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE einvoice_items ADD COLUMN IF NOT EXISTS combo_discount_allocated_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE einvoice_items ADD COLUMN IF NOT EXISTS loyalty_discount_allocated_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE einvoice_items ADD COLUMN IF NOT EXISTS net_amount_before_vat_vnd BIGINT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_einvoice_items_einvoice_id
  ON einvoice_items (einvoice_id, line_no ASC);

CREATE TABLE IF NOT EXISTS einvoice_audit_logs (
  id UUID PRIMARY KEY,
  einvoice_id UUID NOT NULL REFERENCES einvoices(id),
  action VARCHAR(64) NOT NULL,
  from_status VARCHAR(24) NULL,
  to_status VARCHAR(24) NOT NULL,
  actor_id VARCHAR(128) NOT NULL DEFAULT 'SYSTEM',
  actor_role VARCHAR(64) NULL,
  xml_sha256 VARCHAR(64) NULL,
  provider_response_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  note TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_einvoice_audit_logs_einvoice
  ON einvoice_audit_logs (einvoice_id, created_at ASC);

-- PostgreSQL Hard Immutability Triggers (Hard System Invariant #3)

CREATE OR REPLACE FUNCTION fn_block_immutable_tax_table_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'TAX_DOCUMENT_IMMUTABLE: % is strictly prohibited on immutable tax table %',
    TG_OP, TG_TABLE_NAME
    USING ERRCODE = '55000';
END;
$$;

CREATE OR REPLACE FUNCTION fn_guard_einvoices_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'TAX_DOCUMENT_IMMUTABLE: DELETE is strictly prohibited on einvoices'
      USING ERRCODE = '55000';
  END IF;

  IF OLD.status IN ('CQT_SIGNED', 'SENT_TO_BUYER', 'ADJUSTED', 'REPLACED', 'CANCELLED') THEN
    IF OLD.form_code IS DISTINCT FROM NEW.form_code
       OR OLD.symbol IS DISTINCT FROM NEW.symbol
       OR OLD.invoice_number IS DISTINCT FROM NEW.invoice_number
       OR OLD.order_id IS DISTINCT FROM NEW.order_id
       OR OLD.order_code IS DISTINCT FROM NEW.order_code
       OR OLD.rma_id IS DISTINCT FROM NEW.rma_id
       OR OLD.invoice_kind IS DISTINCT FROM NEW.invoice_kind
       OR OLD.parent_einvoice_id IS DISTINCT FROM NEW.parent_einvoice_id
       OR OLD.buyer_type IS DISTINCT FROM NEW.buyer_type
       OR OLD.buyer_tax_code IS DISTINCT FROM NEW.buyer_tax_code
       OR OLD.buyer_company_name IS DISTINCT FROM NEW.buyer_company_name
       OR OLD.buyer_full_name IS DISTINCT FROM NEW.buyer_full_name
       OR OLD.buyer_address IS DISTINCT FROM NEW.buyer_address
       OR OLD.buyer_email IS DISTINCT FROM NEW.buyer_email
       OR OLD.subtotal_before_vat_vnd IS DISTINCT FROM NEW.subtotal_before_vat_vnd
       OR OLD.discount_total_vnd IS DISTINCT FROM NEW.discount_total_vnd
       OR OLD.shipping_fee_before_vat_vnd IS DISTINCT FROM NEW.shipping_fee_before_vat_vnd
       OR OLD.vat_rate_pct IS DISTINCT FROM NEW.vat_rate_pct
       OR OLD.vat_amount_vnd IS DISTINCT FROM NEW.vat_amount_vnd
       OR OLD.grand_total_vnd IS DISTINCT FROM NEW.grand_total_vnd
       OR OLD.cqt_code IS DISTINCT FROM NEW.cqt_code
       OR OLD.xml_object_key IS DISTINCT FROM NEW.xml_object_key
       OR OLD.xml_sha256 IS DISTINCT FROM NEW.xml_sha256
       OR OLD.issued_at IS DISTINCT FROM NEW.issued_at
       OR OLD.cqt_signed_at IS DISTINCT FROM NEW.cqt_signed_at
    THEN
      RAISE EXCEPTION 'TAX_DOCUMENT_IMMUTABLE: Cannot mutate finalized einvoice fields once status is %',
        OLD.status
        USING ERRCODE = '55000';
    END IF;

    IF OLD.status IN ('REPLACED', 'CANCELLED') THEN
      RAISE EXCEPTION 'TAX_DOCUMENT_IMMUTABLE: Terminal einvoice status % cannot be modified',
        OLD.status
        USING ERRCODE = '55000';
    END IF;

    IF OLD.status = 'CQT_SIGNED'
       AND NEW.status NOT IN ('SENT_TO_BUYER', 'ADJUSTED', 'REPLACED', 'CANCELLED')
    THEN
      RAISE EXCEPTION 'TAX_DOCUMENT_IMMUTABLE: Invalid einvoice status transition % -> %',
        OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;

    IF OLD.status = 'SENT_TO_BUYER'
       AND NEW.status NOT IN ('SENT_TO_BUYER', 'ADJUSTED', 'REPLACED', 'CANCELLED')
    THEN
      RAISE EXCEPTION 'TAX_DOCUMENT_IMMUTABLE: Invalid einvoice status transition % -> %',
        OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;

    IF OLD.status = 'ADJUSTED'
       AND NEW.status NOT IN ('ADJUSTED', 'REPLACED', 'CANCELLED')
    THEN
      RAISE EXCEPTION 'TAX_DOCUMENT_IMMUTABLE: Invalid einvoice status transition % -> %',
        OLD.status, NEW.status
        USING ERRCODE = '55000';
    END IF;

    IF NEW.status = 'CANCELLED' THEN
      IF NULLIF(BTRIM(COALESCE(NEW.form_04ss_ref, '')), '') IS NULL
         OR NULLIF(BTRIM(COALESCE(NEW.adjustment_reason, '')), '') IS NULL
      THEN
        RAISE EXCEPTION 'TAX_DOCUMENT_IMMUTABLE: Transition to CANCELLED requires form_04ss_ref and adjustment_reason'
          USING ERRCODE = '55000';
      END IF;
    END IF;

    IF NEW.status IN ('ADJUSTED', 'REPLACED') AND OLD.status IS DISTINCT FROM NEW.status THEN
      IF NULLIF(BTRIM(COALESCE(NEW.adjustment_reason, '')), '') IS NULL THEN
        RAISE EXCEPTION 'TAX_DOCUMENT_IMMUTABLE: Transition to % requires adjustment_reason',
          NEW.status
          USING ERRCODE = '55000';
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_payment_receipts_immutable ON payment_receipts;
CREATE TRIGGER trg_payment_receipts_immutable
  BEFORE UPDATE OR DELETE ON payment_receipts
  FOR EACH ROW
  EXECUTE FUNCTION fn_block_immutable_tax_table_mutation();

DROP TRIGGER IF EXISTS trg_einvoices_immutable ON einvoices;
CREATE TRIGGER trg_einvoices_immutable
  BEFORE UPDATE OR DELETE ON einvoices
  FOR EACH ROW
  EXECUTE FUNCTION fn_guard_einvoices_immutable();

DROP TRIGGER IF EXISTS trg_einvoice_items_immutable ON einvoice_items;
CREATE TRIGGER trg_einvoice_items_immutable
  BEFORE UPDATE OR DELETE ON einvoice_items
  FOR EACH ROW
  EXECUTE FUNCTION fn_block_immutable_tax_table_mutation();

DROP TRIGGER IF EXISTS trg_einvoice_audit_logs_immutable ON einvoice_audit_logs;
CREATE TRIGGER trg_einvoice_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON einvoice_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION fn_block_immutable_tax_table_mutation();

-- ============================================================================
-- Stage 8 (P1): Campaigns, Atomic Flash Sale, Voucher Rule Engine v2,
-- Margin Guard, Affiliate/KOL Commission Ledger & Attribution Tracking
-- 100% Idempotent DDL (IF NOT EXISTS) — ZERO Prisma ORM
-- ============================================================================

ALTER TABLE promotions ADD COLUMN IF NOT EXISTS rule_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS target_category_slugs_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS min_loyalty_tier VARCHAR(24) NULL;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS first_order_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS auto_apply BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS stacking_group VARCHAR(24) NOT NULL DEFAULT 'PRODUCT';
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS budget_cap_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS budget_spent_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS min_margin_guard_pct NUMERIC(5,2) NULL;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  ALTER TABLE promotions DROP CONSTRAINT IF EXISTS promotions_stacking_group_check;
  ALTER TABLE promotions
    ADD CONSTRAINT promotions_stacking_group_check
    CHECK (stacking_group IN ('PRODUCT', 'SHIPPING', 'EXCLUSIVE'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE promotions DROP CONSTRAINT IF EXISTS promotions_budget_nonneg_check;
  ALTER TABLE promotions
    ADD CONSTRAINT promotions_budget_nonneg_check
    CHECK (budget_cap_vnd >= 0 AND budget_spent_vnd >= 0);
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

UPDATE promotions
SET stacking_group = 'SHIPPING'
WHERE promo_type = 'FREESHIP' AND stacking_group = 'PRODUCT';

UPDATE promotions
SET first_order_only = TRUE
WHERE new_customer_only = TRUE AND first_order_only = FALSE;

ALTER TABLE voucher_redemptions ADD COLUMN IF NOT EXISTS discount_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE voucher_redemptions ADD COLUMN IF NOT EXISTS pool_code VARCHAR(64) NULL;

-- 1. Marketing Campaigns
CREATE TABLE IF NOT EXISTS marketing_campaigns (
  id UUID PRIMARY KEY,
  slug VARCHAR(120) UNIQUE NOT NULL,
  name VARCHAR(255) NOT NULL,
  description TEXT NULL,
  campaign_type VARCHAR(32) NOT NULL DEFAULT 'SEASONAL_DROP' CHECK (
    campaign_type IN ('SEASONAL_DROP', 'FLASH_SALE', 'CLEARANCE', 'KOL_COLLAB', 'VIP_PRIVATE')
  ),
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'SCHEDULED', 'ACTIVE', 'ENDED', 'PAUSED')
  ),
  hero_image_url TEXT NULL,
  banner_headline VARCHAR(255) NULL,
  cta_label VARCHAR(120) NULL,
  cta_url VARCHAR(500) NULL,
  target_category_slugs_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  target_product_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  budget_vnd BIGINT NOT NULL DEFAULT 0 CHECK (budget_vnd >= 0),
  spent_vnd BIGINT NOT NULL DEFAULT 0 CHECK (spent_vnd >= 0),
  expected_demand_uplift_pct INT NULL,
  demand_notes TEXT NULL,
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  created_by VARCHAR(180) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_at > starts_at)
);

CREATE INDEX IF NOT EXISTS idx_marketing_campaigns_status_window
  ON marketing_campaigns (status, starts_at, ends_at);

-- 2. Flash Sale Events
CREATE TABLE IF NOT EXISTS flash_sale_events (
  id UUID PRIMARY KEY,
  campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL,
  code VARCHAR(64) UNIQUE NOT NULL,
  name VARCHAR(255) NOT NULL,
  description TEXT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'SCHEDULED' CHECK (
    status IN ('SCHEDULED', 'ACTIVE', 'ENDED', 'CANCELLED')
  ),
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  activated_outbox_emitted BOOLEAN NOT NULL DEFAULT FALSE,
  created_by VARCHAR(180) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_at > starts_at)
);

CREATE INDEX IF NOT EXISTS idx_flash_sale_events_status_window
  ON flash_sale_events (status, starts_at, ends_at);

-- 3. Flash Sale Items (Strict Quota & Oversell Guard Constraints)
CREATE TABLE IF NOT EXISTS flash_sale_items (
  id UUID PRIMARY KEY,
  flash_sale_id UUID NOT NULL REFERENCES flash_sale_events(id) ON DELETE CASCADE,
  product_id VARCHAR(128) NOT NULL,
  sku_id VARCHAR(128) NOT NULL,
  sku_code VARCHAR(64) NULL,
  product_name VARCHAR(255) NULL,
  regular_price_vnd BIGINT NOT NULL DEFAULT 0 CHECK (regular_price_vnd >= 0),
  flash_price_vnd BIGINT NOT NULL CHECK (flash_price_vnd >= 0),
  flash_quota INT NOT NULL CHECK (flash_quota > 0),
  flash_sold INT NOT NULL DEFAULT 0 CHECK (flash_sold >= 0 AND flash_sold <= flash_quota),
  per_user_limit INT NOT NULL DEFAULT 1 CHECK (per_user_limit > 0),
  min_margin_guard_pct NUMERIC(5,2) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (flash_sale_id, sku_id)
);

CREATE INDEX IF NOT EXISTS idx_flash_sale_items_sku
  ON flash_sale_items (sku_id, flash_sale_id);

-- Helper reservation ledger for per-user limits & idempotent reserve/release
CREATE TABLE IF NOT EXISTS flash_sale_reservations (
  id UUID PRIMARY KEY,
  flash_sale_id UUID NOT NULL REFERENCES flash_sale_events(id) ON DELETE CASCADE,
  flash_sale_item_id UUID NOT NULL REFERENCES flash_sale_items(id) ON DELETE CASCADE,
  sku_id VARCHAR(128) NOT NULL,
  order_id VARCHAR(128) NOT NULL,
  user_id VARCHAR(128) NOT NULL,
  qty INT NOT NULL CHECK (qty > 0),
  flash_price_vnd BIGINT NOT NULL CHECK (flash_price_vnd >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'RESERVED' CHECK (
    status IN ('RESERVED', 'CONFIRMED', 'RELEASED')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (flash_sale_item_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_flash_sale_reservations_item_user
  ON flash_sale_reservations (flash_sale_item_id, user_id, status);

CREATE INDEX IF NOT EXISTS idx_flash_sale_reservations_order
  ON flash_sale_reservations (order_id, status);

-- 4. Promo Banners
CREATE TABLE IF NOT EXISTS promo_banners (
  id UUID PRIMARY KEY,
  campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL,
  placement VARCHAR(32) NOT NULL DEFAULT 'TOPBAR_ANNOUNCEMENT' CHECK (
    placement IN ('TOPBAR_ANNOUNCEMENT', 'HERO_POPUP', 'COLLECTION_RIBBON')
  ),
  title VARCHAR(255) NOT NULL,
  subtitle TEXT NULL,
  badge_text VARCHAR(64) NULL,
  cta_label VARCHAR(120) NULL,
  cta_url VARCHAR(500) NULL,
  image_url TEXT NULL,
  theme_variant VARCHAR(32) NOT NULL DEFAULT 'ATELIER_GOLD',
  priority INT NOT NULL DEFAULT 10,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '90 days'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_promo_banners_active_window
  ON promo_banners (placement, is_active, starts_at, ends_at, priority ASC);

-- 5. Single-Use Voucher Code Pools
CREATE TABLE IF NOT EXISTS voucher_code_pools (
  id UUID PRIMARY KEY,
  promotion_id UUID NOT NULL REFERENCES promotions(id) ON DELETE CASCADE,
  code VARCHAR(64) UNIQUE NOT NULL,
  batch_ref VARCHAR(64) NULL,
  assigned_user_id VARCHAR(128) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'AVAILABLE' CHECK (
    status IN ('AVAILABLE', 'LOCKED', 'REDEEMED', 'EXPIRED', 'REVOKED')
  ),
  redeemed_order_id UUID NULL,
  redeemed_by_user_id VARCHAR(128) NULL,
  redeemed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_voucher_code_pools_promo_status
  ON voucher_code_pools (promotion_id, status, created_at DESC);

ALTER TABLE voucher_code_pools ADD COLUMN IF NOT EXISTS offer_kind VARCHAR(24) NOT NULL DEFAULT 'PUBLIC';
ALTER TABLE voucher_code_pools ADD COLUMN IF NOT EXISTS cycle_year INT NULL;
ALTER TABLE voucher_code_pools ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NULL;
ALTER TABLE voucher_code_pools ADD COLUMN IF NOT EXISTS source_order_id UUID NULL;

DO $$
BEGIN
  ALTER TABLE voucher_code_pools DROP CONSTRAINT IF EXISTS voucher_code_pools_offer_kind_check;
  ALTER TABLE voucher_code_pools
    ADD CONSTRAINT voucher_code_pools_offer_kind_check
    CHECK (offer_kind IN ('PUBLIC', 'BIRTHDAY', 'CASHBACK', 'CAMPAIGN'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_voucher_code_pools_assigned_user
  ON voucher_code_pools (assigned_user_id, status, created_at DESC)
  WHERE assigned_user_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_voucher_code_pools_user_offer_cycle
  ON voucher_code_pools (assigned_user_id, offer_kind, cycle_year)
  WHERE assigned_user_id IS NOT NULL AND cycle_year IS NOT NULL;

-- 6. KOL & Affiliates Directory
CREATE TABLE IF NOT EXISTS kol_affiliates (
  id UUID PRIMARY KEY,
  code VARCHAR(40) UNIQUE NOT NULL,
  display_name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NULL,
  phone VARCHAR(32) NULL,
  user_id VARCHAR(128) NULL,
  channel_type VARCHAR(32) NOT NULL DEFAULT 'TIKTOK' CHECK (
    channel_type IN ('TIKTOK', 'INSTAGRAM', 'YOUTUBE', 'FACEBOOK', 'CUSTOMER_REFERRAL')
  ),
  social_handle VARCHAR(160) NULL,
  commission_rate_bps INT NOT NULL DEFAULT 800 CHECK (commission_rate_bps >= 0 AND commission_rate_bps <= 5000),
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (
    status IN ('ACTIVE', 'PAUSED', 'SUSPENDED')
  ),
  payout_bank_name VARCHAR(120) NULL,
  payout_bank_account VARCHAR(80) NULL,
  payout_account_holder VARCHAR(180) NULL,
  notes TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kol_affiliates_status_channel
  ON kol_affiliates (status, channel_type);

-- 7. Referral & UTM Click Attribution
CREATE TABLE IF NOT EXISTS referral_clicks (
  id UUID PRIMARY KEY,
  affiliate_id UUID NULL REFERENCES kol_affiliates(id) ON DELETE SET NULL,
  affiliate_code VARCHAR(40) NULL,
  referral_code VARCHAR(40) NULL,
  utm_source VARCHAR(80) NULL,
  utm_medium VARCHAR(80) NULL,
  utm_campaign VARCHAR(120) NULL,
  utm_content VARCHAR(120) NULL,
  landing_path TEXT NULL,
  visitor_hash VARCHAR(128) NULL,
  user_id VARCHAR(128) NULL,
  user_agent TEXT NULL,
  clicked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_referral_clicks_affiliate_clicked
  ON referral_clicks (affiliate_code, clicked_at DESC);

CREATE INDEX IF NOT EXISTS idx_referral_clicks_utm_clicked
  ON referral_clicks (utm_source, utm_campaign, clicked_at DESC);

-- 8. Affiliate Commission Ledger (14-Day Unlock & RMA Clawback)
CREATE TABLE IF NOT EXISTS affiliate_commission_ledger (
  id UUID PRIMARY KEY,
  affiliate_id UUID NOT NULL REFERENCES kol_affiliates(id) ON DELETE CASCADE,
  affiliate_code VARCHAR(40) NOT NULL,
  order_id UUID NOT NULL,
  order_code VARCHAR(32) NOT NULL,
  customer_id VARCHAR(128) NULL,
  utm_source VARCHAR(80) NULL,
  utm_medium VARCHAR(80) NULL,
  utm_campaign VARCHAR(120) NULL,
  utm_content VARCHAR(120) NULL,
  net_order_basis_vnd BIGINT NOT NULL CHECK (net_order_basis_vnd >= 0),
  rma_clawback_basis_vnd BIGINT NOT NULL DEFAULT 0 CHECK (rma_clawback_basis_vnd >= 0),
  commission_rate_bps INT NOT NULL CHECK (commission_rate_bps >= 0 AND commission_rate_bps <= 5000),
  original_commission_vnd BIGINT NOT NULL CHECK (original_commission_vnd >= 0),
  commission_vnd BIGINT NOT NULL CHECK (commission_vnd >= 0),
  clawback_vnd BIGINT NOT NULL DEFAULT 0 CHECK (clawback_vnd >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'APPROVED', 'PAID', 'CLAWBACK_RMA', 'CANCELLED')
  ),
  delivered_at TIMESTAMPTZ NULL,
  unlock_after_at TIMESTAMPTZ NULL,
  approved_at TIMESTAMPTZ NULL,
  paid_at TIMESTAMPTZ NULL,
  payout_batch_ref VARCHAR(120) NULL,
  rma_id UUID NULL,
  clawback_reason TEXT NULL,
  clawback_events_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (affiliate_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_affiliate_ledger_status_unlock
  ON affiliate_commission_ledger (status, unlock_after_at);

CREATE INDEX IF NOT EXISTS idx_affiliate_ledger_order_id
  ON affiliate_commission_ledger (order_id);

CREATE INDEX IF NOT EXISTS idx_affiliate_ledger_order_code
  ON affiliate_commission_ledger (order_code);

CREATE INDEX IF NOT EXISTS idx_affiliate_ledger_utm
  ON affiliate_commission_ledger (utm_source, utm_campaign, created_at DESC);

-- ============================================================================
-- Stage 8 (MKT-8): Dynamic Hero Stage, Master Campaign Backbone (campaign_id),
-- HITL Margin Guard, Social Posts Kit & 4-Tier KOL Ecosystem + True Net ROAS
-- 100% Idempotent PostgreSQL 16 DDL — ZERO Prisma ORM
-- ============================================================================

-- 1. Dynamic Hero Stage Slots (0s latency takeover + immutable DEFAULT_FALLBACK)
CREATE TABLE IF NOT EXISTS hero_stage_slots (
  id UUID PRIMARY KEY,
  slot_kind VARCHAR(24) NOT NULL DEFAULT 'CAMPAIGN_TAKEOVER' CHECK (
    slot_kind IN ('CAMPAIGN_TAKEOVER', 'DEFAULT_FALLBACK')
  ),
  campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL,
  display_mode VARCHAR(24) NOT NULL DEFAULT 'EXCLUSIVE_TAKEOVER' CHECK (
    display_mode IN ('EXCLUSIVE_TAKEOVER', 'CAROUSEL_SLIDE')
  ),
  priority INT NOT NULL DEFAULT 10,
  eyebrow_text VARCHAR(255) NULL,
  headline_vi VARCHAR(300) NOT NULL,
  subheadline_vi TEXT NULL,
  primary_cta_label VARCHAR(120) NULL,
  primary_cta_url VARCHAR(500) NULL,
  secondary_cta_label VARCHAR(120) NULL,
  secondary_cta_url VARCHAR(500) NULL,
  video_desktop_asset_id VARCHAR(128) NULL,
  video_desktop_url TEXT NULL,
  video_mobile_asset_id VARCHAR(128) NULL,
  video_mobile_url TEXT NULL,
  poster_image_asset_id VARCHAR(128) NULL,
  poster_image_url TEXT NULL,
  mood_overlay_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  hotspots_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  show_countdown BOOLEAN NOT NULL DEFAULT FALSE,
  on_video_missing_policy VARCHAR(32) NOT NULL DEFAULT 'FALLBACK_TO_POSTER' CHECK (
    on_video_missing_policy IN ('AUTO_UNPUBLISH_HERO', 'FALLBACK_TO_POSTER')
  ),
  teaser_starts_at TIMESTAMPTZ NULL,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '3650 days'),
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'EXPIRED')
  ),
  updated_by VARCHAR(180) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS poster_image_asset_id VARCHAR(128) NULL;

-- Brand & Product Line Hero Merchandising extensions (100% idempotent)
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS target_scope VARCHAR(32) NOT NULL DEFAULT 'BRAND_PRODUCT_LINE';
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS target_brand_id UUID NULL;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS target_brand_slug VARCHAR(120) NULL;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS target_brand_name VARCHAR(160) NULL;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS target_product_line_id UUID NULL;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS target_product_line_slug VARCHAR(140) NULL;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS target_product_line_name VARCHAR(180) NULL;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS target_collection_slug VARCHAR(140) NULL;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS enable_hero_filmstrip BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS enable_tryon_line_cta BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS featured_line_items_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  ALTER TABLE hero_stage_slots DROP CONSTRAINT IF EXISTS hero_stage_slots_target_scope_check;
  ALTER TABLE hero_stage_slots
    ADD CONSTRAINT hero_stage_slots_target_scope_check
    CHECK (target_scope IN ('BRAND_PRODUCT_LINE', 'SEASONAL_COLLECTION', 'FLASH_SALE_CAMPAIGN', 'CUSTOM_URL'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_hero_stage_slots_active_window
  ON hero_stage_slots (status, slot_kind, priority DESC, starts_at, ends_at);

CREATE INDEX IF NOT EXISTS idx_hero_stage_slots_campaign_id
  ON hero_stage_slots (campaign_id)
  WHERE campaign_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_hero_stage_slots_video_desktop_asset
  ON hero_stage_slots (video_desktop_asset_id)
  WHERE video_desktop_asset_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_hero_stage_slots_video_mobile_asset
  ON hero_stage_slots (video_mobile_asset_id)
  WHERE video_mobile_asset_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_hero_stage_slots_poster_asset
  ON hero_stage_slots (poster_image_asset_id)
  WHERE poster_image_asset_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_hero_stage_slots_target_line
  ON hero_stage_slots (target_product_line_id)
  WHERE target_product_line_id IS NOT NULL;

-- Daily atomic engagement metrics per Hero Stage Slot
CREATE TABLE IF NOT EXISTS hero_stage_metrics (
  slot_id UUID NOT NULL REFERENCES hero_stage_slots(id) ON DELETE CASCADE,
  metric_date DATE NOT NULL DEFAULT CURRENT_DATE,
  product_line_id UUID NULL,
  impressions BIGINT NOT NULL DEFAULT 0,
  filmstrip_opens BIGINT NOT NULL DEFAULT 0,
  line_cta_clicks BIGINT NOT NULL DEFAULT 0,
  tryon_launches BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (slot_id, metric_date)
);

CREATE INDEX IF NOT EXISTS idx_hero_stage_metrics_line
  ON hero_stage_metrics (product_line_id)
  WHERE product_line_id IS NOT NULL;

-- 2. Master Campaign Backbone (campaign_id) + HITL Margin Guard + KOL Voucher Attribution
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS linked_affiliate_id UUID NULL REFERENCES kol_affiliates(id) ON DELETE SET NULL;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS affiliate_code VARCHAR(40) NULL;
ALTER TABLE promotions ADD COLUMN IF NOT EXISTS approval_audit_log_id VARCHAR(128) NULL;
ALTER TABLE promotions ALTER COLUMN min_margin_guard_pct SET DEFAULT 15;

DO $$
BEGIN
  ALTER TABLE promotions DROP CONSTRAINT IF EXISTS promotions_status_check;
  ALTER TABLE promotions
    ADD CONSTRAINT promotions_status_check
    CHECK (status IN ('NHAP_AI', 'PENDING_HITL_APPROVAL', 'ACTIVE', 'INACTIVE', 'PAUSED', 'EXPIRED', 'ARCHIVED'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_promotions_campaign_id
  ON promotions (campaign_id)
  WHERE campaign_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_promotions_linked_affiliate_id
  ON promotions (linked_affiliate_id)
  WHERE linked_affiliate_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_promotions_affiliate_code
  ON promotions (affiliate_code)
  WHERE affiliate_code IS NOT NULL;

ALTER TABLE flash_sale_events ADD COLUMN IF NOT EXISTS campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL;
ALTER TABLE flash_sale_events ADD COLUMN IF NOT EXISTS approval_audit_log_id VARCHAR(128) NULL;
ALTER TABLE flash_sale_events ADD COLUMN IF NOT EXISTS approved_by VARCHAR(180) NULL;
ALTER TABLE flash_sale_events ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ NULL;

DO $$
BEGIN
  ALTER TABLE flash_sale_events DROP CONSTRAINT IF EXISTS flash_sale_events_status_check;
  ALTER TABLE flash_sale_events
    ADD CONSTRAINT flash_sale_events_status_check
    CHECK (status IN ('SCHEDULED', 'PENDING_HITL_APPROVAL', 'ACTIVE', 'ENDED', 'CANCELLED'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS idx_flash_sale_events_campaign_id
  ON flash_sale_events (campaign_id)
  WHERE campaign_id IS NOT NULL;

ALTER TABLE promo_banners ADD COLUMN IF NOT EXISTS campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_promo_banners_campaign_id
  ON promo_banners (campaign_id)
  WHERE campaign_id IS NOT NULL;

-- 3. Social Posts Kit & Multi-Channel Dispatch (DOWNLOAD_KIT / WEBHOOK_DISPATCH / META_PAGE_DIRECT)
CREATE TABLE IF NOT EXISTS social_posts (
  id UUID PRIMARY KEY,
  campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL,
  platform VARCHAR(32) NOT NULL DEFAULT 'FACEBOOK_PAGE' CHECK (
    platform IN ('FACEBOOK_PAGE', 'TIKTOK', 'INSTAGRAM', 'ZALO_OA', 'WEBHOOK_CUSTOM')
  ),
  publish_mode VARCHAR(32) NOT NULL DEFAULT 'DOWNLOAD_KIT' CHECK (
    publish_mode IN ('DOWNLOAD_KIT', 'WEBHOOK_DISPATCH', 'META_PAGE_DIRECT')
  ),
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'SCHEDULED', 'PUBLISHED', 'KIT_EXPORTED', 'FAILED')
  ),
  title VARCHAR(255) NOT NULL,
  caption_vi TEXT NOT NULL DEFAULT '',
  hashtags_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  media_urls_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  poster_asset_id VARCHAR(128) NULL,
  poster_image_url TEXT NULL,
  target_url TEXT NULL,
  utm_url TEXT NULL,
  voucher_code VARCHAR(64) NULL,
  webhook_target_url TEXT NULL,
  webhook_secret VARCHAR(255) NULL,
  scheduled_at TIMESTAMPTZ NULL,
  published_at TIMESTAMPTZ NULL,
  external_post_id VARCHAR(180) NULL,
  external_post_url TEXT NULL,
  is_sandbox BOOLEAN NOT NULL DEFAULT FALSE,
  last_error TEXT NULL,
  meta_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by VARCHAR(180) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_social_posts_campaign_created
  ON social_posts (campaign_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_social_posts_status_scheduled
  ON social_posts (status, scheduled_at)
  WHERE status = 'SCHEDULED';

-- 4. 4-Tier KOL Compensation Ecosystem (kol_affiliates ext, assignments, seedings, settlements)
ALTER TABLE kol_affiliates ADD COLUMN IF NOT EXISTS tier_level VARCHAR(24) NOT NULL DEFAULT 'MICRO';
ALTER TABLE kol_affiliates ADD COLUMN IF NOT EXISTS fixed_casting_fee_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE kol_affiliates ADD COLUMN IF NOT EXISTS commission_tiers_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE kol_affiliates ADD COLUMN IF NOT EXISTS bank_bin VARCHAR(16) NULL;
ALTER TABLE kol_affiliates ADD COLUMN IF NOT EXISTS tax_code_or_cccd VARCHAR(32) NULL;
ALTER TABLE kol_affiliates ADD COLUMN IF NOT EXISTS pit_withholding_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE kol_affiliates ADD COLUMN IF NOT EXISTS vip_diamond_granted BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  ALTER TABLE kol_affiliates DROP CONSTRAINT IF EXISTS kol_affiliates_tier_level_check;
  ALTER TABLE kol_affiliates
    ADD CONSTRAINT kol_affiliates_tier_level_check
    CHECK (tier_level IN ('NANO', 'MICRO', 'MACRO', 'AMBASSADOR'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE affiliate_commission_ledger ADD COLUMN IF NOT EXISTS campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL;
ALTER TABLE affiliate_commission_ledger ADD COLUMN IF NOT EXISTS kpi_bonus_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE affiliate_commission_ledger ADD COLUMN IF NOT EXISTS settlement_id UUID NULL;
ALTER TABLE affiliate_commission_ledger ADD COLUMN IF NOT EXISTS attribution_source VARCHAR(32) NOT NULL DEFAULT 'REF_LINK';
ALTER TABLE affiliate_commission_ledger ADD COLUMN IF NOT EXISTS applied_tier_label VARCHAR(64) NULL;

CREATE INDEX IF NOT EXISTS idx_affiliate_ledger_campaign_id
  ON affiliate_commission_ledger (campaign_id)
  WHERE campaign_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_affiliate_ledger_settlement_id
  ON affiliate_commission_ledger (settlement_id)
  WHERE settlement_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS kol_campaign_assignments (
  id UUID PRIMARY KEY,
  campaign_id UUID NOT NULL REFERENCES marketing_campaigns(id) ON DELETE CASCADE,
  affiliate_id UUID NOT NULL REFERENCES kol_affiliates(id) ON DELETE CASCADE,
  affiliate_code VARCHAR(40) NOT NULL,
  tracking_url TEXT NOT NULL,
  promotion_id UUID NULL REFERENCES promotions(id) ON DELETE SET NULL,
  voucher_code VARCHAR(64) NULL,
  casting_fee_vnd BIGINT NOT NULL DEFAULT 0 CHECK (casting_fee_vnd >= 0),
  notes TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (campaign_id, affiliate_id)
);

CREATE INDEX IF NOT EXISTS idx_kol_campaign_assignments_campaign
  ON kol_campaign_assignments (campaign_id, created_at DESC);

CREATE TABLE IF NOT EXISTS kol_seeding_shipments (
  id UUID PRIMARY KEY,
  affiliate_id UUID NOT NULL REFERENCES kol_affiliates(id) ON DELETE CASCADE,
  campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL,
  order_id UUID NULL,
  order_code VARCHAR(64) NULL,
  order_channel VARCHAR(32) NOT NULL DEFAULT 'KOL_SEEDING',
  items_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  seeding_cogs_vnd BIGINT NOT NULL DEFAULT 0 CHECK (seeding_cogs_vnd >= 0),
  shipping_address TEXT NULL,
  recipient_name VARCHAR(255) NULL,
  recipient_phone VARCHAR(32) NULL,
  content_deliverable_url TEXT NULL,
  deliverable_status VARCHAR(24) NOT NULL DEFAULT 'SENT_SAMPLE' CHECK (
    deliverable_status IN ('SENT_SAMPLE', 'CONTENT_POSTED', 'OVERDUE')
  ),
  due_date TIMESTAMPTZ NULL,
  posted_at TIMESTAMPTZ NULL,
  notes TEXT NULL,
  created_by VARCHAR(180) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kol_seeding_affiliate
  ON kol_seeding_shipments (affiliate_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kol_seeding_campaign
  ON kol_seeding_shipments (campaign_id, created_at DESC)
  WHERE campaign_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS kol_payout_settlements (
  id UUID PRIMARY KEY,
  settlement_code VARCHAR(64) UNIQUE NOT NULL,
  affiliate_id UUID NOT NULL REFERENCES kol_affiliates(id) ON DELETE CASCADE,
  campaign_id UUID NULL REFERENCES marketing_campaigns(id) ON DELETE SET NULL,
  period_from TIMESTAMPTZ NULL,
  period_to TIMESTAMPTZ NULL,
  commission_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  commission_approved_vnd BIGINT NOT NULL DEFAULT 0 CHECK (commission_approved_vnd >= 0),
  casting_fee_vnd BIGINT NOT NULL DEFAULT 0 CHECK (casting_fee_vnd >= 0),
  kpi_bonus_vnd BIGINT NOT NULL DEFAULT 0 CHECK (kpi_bonus_vnd >= 0),
  gross_payout_vnd BIGINT NOT NULL DEFAULT 0 CHECK (gross_payout_vnd >= 0),
  pit_withholding_applied BOOLEAN NOT NULL DEFAULT FALSE,
  pit_tax_withheld_vnd BIGINT NOT NULL DEFAULT 0 CHECK (pit_tax_withheld_vnd >= 0),
  net_payout_vnd BIGINT NOT NULL DEFAULT 0 CHECK (net_payout_vnd >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT' CHECK (
    status IN ('DRAFT', 'APPROVED', 'PAID')
  ),
  bank_bin VARCHAR(16) NULL,
  bank_name VARCHAR(120) NULL,
  bank_account_no VARCHAR(80) NULL,
  bank_account_holder VARCHAR(180) NULL,
  vietqr_payload TEXT NULL,
  vietqr_image_url TEXT NULL,
  bank_ref_code VARCHAR(128) NULL,
  payment_advice_url TEXT NULL,
  approved_by VARCHAR(180) NULL,
  approved_at TIMESTAMPTZ NULL,
  paid_by VARCHAR(180) NULL,
  paid_at TIMESTAMPTZ NULL,
  note TEXT NULL,
  created_by VARCHAR(180) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kol_settlements_affiliate
  ON kol_payout_settlements (affiliate_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kol_settlements_campaign
  ON kol_payout_settlements (campaign_id, created_at DESC)
  WHERE campaign_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kol_settlements_status
  ON kol_payout_settlements (status, created_at DESC);

-- ============================================================================
-- Compact Purchase Reference Functional Indexes (Hyphenless Normalization)
-- Supports O(log N) lookup via UPPER(REPLACE(..., '-', '')) and REGEXP_REPLACE
-- on both PostgreSQL 16 and PGlite.
-- ============================================================================
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_indexes
    WHERE schemaname = current_schema()
      AND indexname = 'idx_payment_receipts_compact_order_code'
      AND indexdef ILIKE '%regexp_replace%'
  ) THEN
    DROP INDEX IF EXISTS idx_payment_receipts_compact_order_code;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_payment_receipts_compact_receipt_no
  ON payment_receipts (UPPER(REPLACE(receipt_number, '-', '')));

CREATE INDEX IF NOT EXISTS idx_payment_receipts_compact_order_code
  ON payment_receipts (UPPER(REPLACE(order_code, '-', '')));

CREATE INDEX IF NOT EXISTS idx_payment_receipts_compact_number
  ON payment_receipts (REGEXP_REPLACE(UPPER(receipt_number), '[^A-Z0-9]', '', 'g'));

CREATE INDEX IF NOT EXISTS idx_payment_receipts_compact_alnum_order_code
  ON payment_receipts (REGEXP_REPLACE(UPPER(order_code), '[^A-Z0-9]', '', 'g'));

CREATE INDEX IF NOT EXISTS idx_einvoices_compact_symbol_num
  ON einvoices (REGEXP_REPLACE(UPPER(symbol || COALESCE(invoice_number, '')), '[^A-Z0-9]', '', 'g'));

-- ============================================================================
-- Dual-Zone 5-Second Multi-Campaign Sliding Showcase Extensions (100% Idempotent)
-- ============================================================================
ALTER TABLE hero_stage_slots ALTER COLUMN display_mode TYPE VARCHAR(32);
ALTER TABLE hero_stage_slots ALTER COLUMN display_mode SET DEFAULT 'CAROUSEL_SLIDE';
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS auto_slide_interval_ms INT NOT NULL DEFAULT 5000;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS include_fallback_in_carousel BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE hero_stage_slots ADD COLUMN IF NOT EXISTS category_pill_label VARCHAR(64) NULL;

ALTER TABLE marketing_campaigns ADD COLUMN IF NOT EXISTS display_mode VARCHAR(32) NOT NULL DEFAULT 'CAROUSEL_SLIDE';
ALTER TABLE marketing_campaigns ADD COLUMN IF NOT EXISTS auto_slide_interval_ms INT NOT NULL DEFAULT 5000;
ALTER TABLE marketing_campaigns ADD COLUMN IF NOT EXISTS category_pill_label VARCHAR(64) NULL;

-- ============================================================================
-- Operating Cashflow Vouchers (Manual Cash In / Cash Out Ledger — payment_db)
-- ============================================================================
CREATE TABLE IF NOT EXISTS cashflow_vouchers (
  id UUID PRIMARY KEY,
  voucher_code VARCHAR(40) UNIQUE NOT NULL,
  direction VARCHAR(8) NOT NULL CHECK (direction IN ('IN', 'OUT')),
  category VARCHAR(80) NOT NULL,
  amount_vnd BIGINT NOT NULL CHECK (amount_vnd > 0),
  payment_method VARCHAR(48) NOT NULL DEFAULT 'VIETQR',
  title VARCHAR(280) NOT NULL,
  note TEXT NULL,
  reference_code VARCHAR(80) NULL,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by VARCHAR(180) NOT NULL DEFAULT 'system',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cashflow_vouchers_occurred_at
  ON cashflow_vouchers (occurred_at DESC, direction);

-- ============================================================================
-- Stage 2 & Stage 3 KOL Product Volume KPIs, 7-14d Escrow, Video View Rewards
-- & SHA-256 Public KOL Portal Tokens (100% Idempotent, 0 Fake Seed Rows)
-- ============================================================================
DO $$
BEGIN
  ALTER TABLE affiliate_commission_ledger
    DROP CONSTRAINT IF EXISTS affiliate_commission_ledger_attribution_source_check;
  ALTER TABLE affiliate_commission_ledger
    ADD CONSTRAINT affiliate_commission_ledger_attribution_source_check
    CHECK (
      attribution_source IN (
        'REF_LINK',
        'VOUCHER',
        'VOUCHER_CODE',
        'SHORTLINK_UTM',
        'MARKETPLACE_CREATOR',
        'TIKTOK_CREATOR',
        'SHOPEE_AFFILIATE'
      )
    );
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE kol_payout_settlements ADD COLUMN IF NOT EXISTS view_bonus_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE kol_payout_settlements ADD COLUMN IF NOT EXISTS kpi_contract_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE kol_payout_settlements ADD COLUMN IF NOT EXISTS video_submission_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS kol_product_kpi_contracts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contract_code VARCHAR(48) NOT NULL UNIQUE,
  affiliate_id UUID NOT NULL REFERENCES kol_affiliates(id) ON DELETE CASCADE,
  campaign_id UUID,
  title_vi VARCHAR(200) NOT NULL,
  scope_type VARCHAR(24) NOT NULL DEFAULT 'PRODUCT' CHECK (
    scope_type IN ('PRODUCT', 'CATEGORY', 'ALL_CATALOG')
  ),
  target_product_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  target_product_names_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  target_category_slug VARCHAR(120),
  milestones_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  return_escrow_days INT NOT NULL DEFAULT 14 CHECK (return_escrow_days BETWEEN 0 AND 60),
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ,
  pending_escrow_qty INT NOT NULL DEFAULT 0,
  cancelled_or_rma_qty INT NOT NULL DEFAULT 0,
  qualified_net_qty INT NOT NULL DEFAULT 0,
  unlocked_bonus_vnd BIGINT NOT NULL DEFAULT 0,
  settled_bonus_vnd BIGINT NOT NULL DEFAULT 0,
  unlocked_tiers_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  fraud_hold BOOLEAN NOT NULL DEFAULT FALSE,
  fraud_hold_reason_vi TEXT,
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (
    status IN ('ACTIVE', 'PAUSED', 'COMPLETED', 'EXPIRED', 'CANCELLED')
  ),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kol_product_kpi_contracts_affiliate_status
  ON kol_product_kpi_contracts (affiliate_id, status);

CREATE TABLE IF NOT EXISTS kol_order_item_attributions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  affiliate_id UUID NOT NULL REFERENCES kol_affiliates(id) ON DELETE CASCADE,
  affiliate_code VARCHAR(40) NOT NULL,
  order_id UUID NOT NULL,
  order_code VARCHAR(48) NOT NULL,
  order_item_id VARCHAR(80) NOT NULL,
  order_channel VARCHAR(32) NOT NULL DEFAULT 'STOREFRONT',
  attribution_source VARCHAR(32) NOT NULL CHECK (
    attribution_source IN ('MARKETPLACE_CREATOR', 'VOUCHER_CODE', 'SHORTLINK_UTM')
  ),
  product_id UUID,
  sku_id UUID,
  sku_code VARCHAR(64),
  product_name VARCHAR(255),
  ordered_qty INT NOT NULL CHECK (ordered_qty > 0),
  cancelled_qty INT NOT NULL DEFAULT 0 CHECK (cancelled_qty >= 0),
  rma_returned_qty INT NOT NULL DEFAULT 0 CHECK (rma_returned_qty >= 0),
  unit_price_vnd BIGINT NOT NULL DEFAULT 0,
  buyer_fingerprint VARCHAR(128),
  escrow_status VARCHAR(28) NOT NULL DEFAULT 'PENDING_DELIVERY' CHECK (
    escrow_status IN (
      'PENDING_DELIVERY',
      'ESCROW_HOLD',
      'QUALIFIED',
      'VOIDED_CANCEL_RMA',
      'FLAGGED_SUSPICIOUS'
    )
  ),
  delivered_at TIMESTAMPTZ,
  qualifies_after_at TIMESTAMPTZ,
  qualified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (affiliate_id, order_id, order_item_id)
);

CREATE INDEX IF NOT EXISTS idx_kol_order_item_attr_aff_prod_escrow
  ON kol_order_item_attributions (affiliate_id, product_id, escrow_status);

CREATE INDEX IF NOT EXISTS idx_kol_order_item_attr_order_id
  ON kol_order_item_attributions (order_id);

CREATE INDEX IF NOT EXISTS idx_kol_order_item_attr_buyer_fp_created
  ON kol_order_item_attributions (buyer_fingerprint, created_at DESC);

CREATE TABLE IF NOT EXISTS kol_portal_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  affiliate_id UUID NOT NULL REFERENCES kol_affiliates(id) ON DELETE CASCADE,
  token_hash VARCHAR(128) NOT NULL UNIQUE,
  token_prefix VARCHAR(24) NOT NULL,
  label_vi VARCHAR(160),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  issued_by_user_id UUID,
  issued_by_email VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_kol_portal_tokens_affiliate_revoked
  ON kol_portal_tokens (affiliate_id, revoked_at);

CREATE TABLE IF NOT EXISTS kol_creator_oauth_connections (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  affiliate_id UUID NOT NULL REFERENCES kol_affiliates(id) ON DELETE CASCADE,
  platform VARCHAR(24) NOT NULL CHECK (
    platform IN ('TIKTOK', 'FACEBOOK_REELS', 'INSTAGRAM_REELS', 'YOUTUBE_SHORTS')
  ),
  creator_open_id VARCHAR(160),
  creator_handle VARCHAR(160),
  creator_display_name VARCHAR(200),
  encrypted_tokens_payload TEXT,
  payload_iv VARCHAR(64),
  payload_auth_tag VARCHAR(64),
  token_expires_at TIMESTAMPTZ,
  scopes_text TEXT,
  status VARCHAR(24) NOT NULL DEFAULT 'CONNECTED' CHECK (
    status IN ('CONNECTED', 'EXPIRED', 'REVOKED')
  ),
  connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (affiliate_id, platform)
);

CREATE TABLE IF NOT EXISTS kol_view_reward_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  rule_code VARCHAR(48) NOT NULL UNIQUE,
  campaign_id UUID,
  title_vi VARCHAR(200) NOT NULL,
  required_hashtags_jsonb JSONB NOT NULL DEFAULT '["#tryvibe"]'::jsonb,
  min_public_days INT NOT NULL DEFAULT 7 CHECK (min_public_days BETWEEN 0 AND 90),
  min_engagement_rate_bps INT NOT NULL DEFAULT 100 CHECK (
    min_engagement_rate_bps BETWEEN 0 AND 10000
  ),
  min_shortlink_clicks INT NOT NULL DEFAULT 5 CHECK (min_shortlink_clicks >= 0),
  min_attributed_orders INT NOT NULL DEFAULT 0 CHECK (min_attributed_orders >= 0),
  max_reward_cap_per_video_vnd BIGINT NOT NULL DEFAULT 5000000 CHECK (
    max_reward_cap_per_video_vnd >= 0
  ),
  view_tiers_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  starts_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ends_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS kol_video_submissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  affiliate_id UUID NOT NULL REFERENCES kol_affiliates(id) ON DELETE CASCADE,
  rule_id UUID REFERENCES kol_view_reward_rules(id) ON DELETE SET NULL,
  campaign_id UUID,
  product_id UUID,
  platform VARCHAR(24) NOT NULL CHECK (
    platform IN ('TIKTOK', 'FACEBOOK_REELS', 'INSTAGRAM_REELS', 'YOUTUBE_SHORTS')
  ),
  video_url TEXT NOT NULL,
  external_video_id VARCHAR(160) NOT NULL,
  verification_method VARCHAR(24) NOT NULL DEFAULT 'PORTAL_SUBMIT' CHECK (
    verification_method IN ('CREATOR_OAUTH', 'PORTAL_SUBMIT', 'ADMIN_MANUAL')
  ),
  caption_text TEXT NOT NULL DEFAULT '',
  detected_hashtags_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  hashtag_matched BOOLEAN NOT NULL DEFAULT FALSE,
  is_public BOOLEAN NOT NULL DEFAULT TRUE,
  published_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  public_days_count INT NOT NULL DEFAULT 0,
  views_count BIGINT NOT NULL DEFAULT 0,
  likes_count BIGINT NOT NULL DEFAULT 0,
  comments_count BIGINT NOT NULL DEFAULT 0,
  shares_count BIGINT NOT NULL DEFAULT 0,
  engagement_rate_bps INT NOT NULL DEFAULT 0,
  attributed_clicks_count INT NOT NULL DEFAULT 0,
  attributed_orders_count INT NOT NULL DEFAULT 0,
  calculated_view_reward_vnd BIGINT NOT NULL DEFAULT 0,
  capped_view_reward_vnd BIGINT NOT NULL DEFAULT 0,
  anomaly_flag BOOLEAN NOT NULL DEFAULT FALSE,
  anomaly_reason_vi TEXT,
  payout_status VARCHAR(28) NOT NULL DEFAULT 'PENDING_HOLD' CHECK (
    payout_status IN (
      'PENDING_HOLD',
      'ANOMALY_REVIEW',
      'APPROVED_FOR_PAYOUT',
      'SETTLED',
      'REJECTED'
    )
  ),
  reviewed_by_email VARCHAR(255),
  review_note_vi TEXT,
  reviewed_at TIMESTAMPTZ,
  settlement_id UUID,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (platform, external_video_id)
);

CREATE INDEX IF NOT EXISTS idx_kol_video_submissions_affiliate_payout
  ON kol_video_submissions (affiliate_id, payout_status);

CREATE INDEX IF NOT EXISTS idx_kol_video_submissions_rule_id
  ON kol_video_submissions (rule_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_payment') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      kol_product_kpi_contracts,
      kol_order_item_attributions,
      kol_portal_tokens,
      kol_creator_oauth_connections,
      kol_view_reward_rules,
      kol_video_submissions
    TO svc_payment;
  END IF;
END $$;

