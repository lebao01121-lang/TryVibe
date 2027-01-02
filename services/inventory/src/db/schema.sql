-- ==============================================================================
-- Fashion Atelier AI Platform (v8.1 Stage 5) — Inventory Microservice Schema
-- Database: inventory_db (svc_inventory)
-- Pure PostgreSQL 16 / PGlite compatible idempotent migration script (NO Prisma)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS warehouses (
  id UUID PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  type VARCHAR(24) NOT NULL CHECK (type IN ('CENTRAL', 'SHOWROOM')),
  province_code VARCHAR(32) NOT NULL,
  city VARCHAR(120) NOT NULL DEFAULT '',
  address TEXT,
  supports_2h_delivery BOOLEAN NOT NULL DEFAULT FALSE,
  priority INTEGER NOT NULL DEFAULT 10,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS stock_levels (
  sku_id UUID NOT NULL,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  product_id UUID NOT NULL,
  sku_code VARCHAR(64),
  available_qty INTEGER NOT NULL CHECK (available_qty >= 0),
  reserved_qty INTEGER NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
  committed_qty INTEGER NOT NULL DEFAULT 0 CHECK (committed_qty >= 0),
  in_transit_qty INTEGER NOT NULL DEFAULT 0 CHECK (in_transit_qty >= 0),
  damaged_qty INTEGER NOT NULL DEFAULT 0 CHECK (damaged_qty >= 0),
  safety_threshold INTEGER NOT NULL DEFAULT 3 CHECK (safety_threshold >= 0),
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sku_id, warehouse_id)
);

ALTER TABLE stock_levels ADD COLUMN IF NOT EXISTS sku_code VARCHAR(64);
ALTER TABLE stock_levels ADD COLUMN IF NOT EXISTS in_transit_qty INTEGER NOT NULL DEFAULT 0 CHECK (in_transit_qty >= 0);
ALTER TABLE stock_levels ADD COLUMN IF NOT EXISTS damaged_qty INTEGER NOT NULL DEFAULT 0 CHECK (damaged_qty >= 0);

CREATE INDEX IF NOT EXISTS idx_stock_levels_sku
  ON stock_levels (sku_id);

CREATE INDEX IF NOT EXISTS idx_stock_levels_product
  ON stock_levels (product_id);

CREATE INDEX IF NOT EXISTS idx_stock_levels_warehouse
  ON stock_levels (warehouse_id);

CREATE TABLE IF NOT EXISTS stock_reservations (
  id UUID PRIMARY KEY,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  reservation_type VARCHAR(32) NOT NULL
    CHECK (reservation_type IN ('CHECKOUT', 'SIZE_EXCHANGE')),
  reference_id VARCHAR(128) NOT NULL,
  status VARCHAR(24) NOT NULL
    CHECK (status IN ('ACTIVE', 'COMMITTED', 'RELEASED', 'EXPIRED')),
  expires_at TIMESTAMPTZ NOT NULL,
  committed_at TIMESTAMPTZ,
  shipped_at TIMESTAMPTZ,
  released_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE stock_reservations ADD COLUMN IF NOT EXISTS committed_at TIMESTAMPTZ;
ALTER TABLE stock_reservations ADD COLUMN IF NOT EXISTS shipped_at TIMESTAMPTZ;
ALTER TABLE stock_reservations ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_stock_res_active_exp
  ON stock_reservations (status, expires_at)
  WHERE status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_stock_res_reference
  ON stock_reservations (reference_id);

CREATE TABLE IF NOT EXISTS stock_reservation_items (
  id UUID PRIMARY KEY,
  reservation_id UUID NOT NULL REFERENCES stock_reservations(id) ON DELETE CASCADE,
  sku_id UUID NOT NULL,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  qty INTEGER NOT NULL CHECK (qty > 0)
);

CREATE INDEX IF NOT EXISTS idx_stock_res_items_reservation
  ON stock_reservation_items (reservation_id);

CREATE INDEX IF NOT EXISTS idx_stock_res_items_sku
  ON stock_reservation_items (sku_id);

-- Idempotent OUTBOUND_SHIP records shared across HTTP & RabbitMQ order.shipped
CREATE TABLE IF NOT EXISTS inventory_outbound_shipments (
  idempotency_key VARCHAR(160) PRIMARY KEY,
  order_id VARCHAR(128) NOT NULL,
  shipment_id VARCHAR(128),
  response_jsonb JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbound_shipments_order
  ON inventory_outbound_shipments (order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS inventory_ledger (
  id UUID PRIMARY KEY,
  sku_id UUID NOT NULL,
  warehouse_id UUID NOT NULL,
  delta_available INTEGER NOT NULL DEFAULT 0,
  delta_reserved INTEGER NOT NULL DEFAULT 0,
  delta_committed INTEGER NOT NULL DEFAULT 0,
  delta_damaged INTEGER NOT NULL DEFAULT 0,
  delta_in_transit INTEGER NOT NULL DEFAULT 0,
  balance_available_after INTEGER NOT NULL,
  before_qty INTEGER,
  after_qty INTEGER,
  unit_cost_vnd BIGINT NOT NULL DEFAULT 0,
  total_value_vnd BIGINT NOT NULL DEFAULT 0,
  wac_after_vnd BIGINT NOT NULL DEFAULT 0,
  batch_code VARCHAR(64),
  reason VARCHAR(32) NOT NULL
    CHECK (
      reason IN (
        'INITIAL_SEED',
        'RESERVE',
        'COMMIT',
        'OUTBOUND_SHIP',
        'RELEASE_EXPIRED',
        'CANCEL_RELEASE',
        'GRN_INBOUND',
        'RMA_RESTOCK',
        'OUTBOUND_RTV',
        'SHRINKAGE_WRITE_OFF',
        'ADJUSTMENT',
        'TRANSFER_IN_TRANSIT',
        'TRANSFER_OUT',
        'TRANSFER_IN',
        'IN_STORE_RESERVE_HOLD',
        'IN_STORE_RESERVE_RELEASE'
      )
    ),
  reason_code VARCHAR(64),
  reference_type VARCHAR(48),
  reference_id VARCHAR(128),
  transfer_ref VARCHAR(128),
  actor_id VARCHAR(128),
  actor_email VARCHAR(255),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS delta_committed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS delta_damaged INTEGER NOT NULL DEFAULT 0;
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS delta_in_transit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS before_qty INTEGER;
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS after_qty INTEGER;
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS unit_cost_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS total_value_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS wac_after_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS batch_code VARCHAR(64);
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS reason_code VARCHAR(64);
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS reference_type VARCHAR(48);
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS transfer_ref VARCHAR(128);
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS actor_id VARCHAR(128);
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS actor_email VARCHAR(255);
ALTER TABLE inventory_ledger ADD COLUMN IF NOT EXISTS note TEXT;

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'inventory_ledger'::regclass
      AND contype = 'c'
      AND (conname = 'inventory_ledger_reason_check' OR pg_get_constraintdef(oid) ILIKE '%INITIAL_SEED%')
  LOOP
    EXECUTE format('ALTER TABLE inventory_ledger DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
  ALTER TABLE inventory_ledger
    ADD CONSTRAINT inventory_ledger_reason_check CHECK (
      reason IN (
        'INITIAL_SEED',
        'RESERVE',
        'COMMIT',
        'OUTBOUND_SHIP',
        'RELEASE_EXPIRED',
        'CANCEL_RELEASE',
        'GRN_INBOUND',
        'RMA_RESTOCK',
        'OUTBOUND_RTV',
        'SHRINKAGE_WRITE_OFF',
        'ADJUSTMENT',
        'TRANSFER_IN_TRANSIT',
        'TRANSFER_OUT',
        'TRANSFER_IN',
        'IN_STORE_RESERVE_HOLD',
        'IN_STORE_RESERVE_RELEASE'
      )
    );
END $$;

CREATE INDEX IF NOT EXISTS idx_inventory_ledger_created
  ON inventory_ledger (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_ledger_bi_watermark_created_at
  ON inventory_ledger (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_ledger_sku
  ON inventory_ledger (sku_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_ledger_sku_wh_asc
  ON inventory_ledger (sku_id, warehouse_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_inventory_ledger_warehouse
  ON inventory_ledger (warehouse_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_ledger_reason
  ON inventory_ledger (reason, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inventory_ledger_transfer_ref
  ON inventory_ledger (transfer_ref);

-- ==============================================================================
-- Transactional Outbox & Composite-PK Idempotent Consumer Registry (Stage 5)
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

UPDATE outbox_events
SET
  event_id = COALESCE(event_id, id::text),
  event_type = COALESCE(event_type, event_name),
  routing_key = COALESCE(routing_key, event_name),
  published_at = CASE
    WHEN published = TRUE AND published_at IS NULL THEN COALESCE(created_at, NOW())
    ELSE published_at
  END
WHERE event_id IS NULL
   OR event_type IS NULL
   OR routing_key IS NULL
   OR (published = TRUE AND published_at IS NULL);

CREATE INDEX IF NOT EXISTS idx_outbox_events_unpublished
  ON outbox_events (published, created_at ASC)
  WHERE published = FALSE;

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
-- Phase 5 / Stage 5: B2B Procurement (Suppliers -> PO -> GRN + Landed Cost -> AP)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS suppliers (
  id UUID PRIMARY KEY,
  code VARCHAR(32) NOT NULL UNIQUE,
  name VARCHAR(160) NOT NULL,
  contact_name VARCHAR(160),
  contact_email VARCHAR(255) NOT NULL,
  contact_phone VARCHAR(64),
  address TEXT,
  lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days > 0),
  payment_terms_days INTEGER NOT NULL DEFAULT 30 CHECK (payment_terms_days >= 0),
  defect_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (defect_rate_pct >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_name VARCHAR(160);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(64);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS payment_terms_days INTEGER NOT NULL DEFAULT 30 CHECK (payment_terms_days >= 0);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
-- Stage 6 B2B KYC / Tax / Bank / Contract / SLA extensions & v9.0 Internal-Led Inbound ERP
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS supplier_tax_type VARCHAR(32) NOT NULL DEFAULT 'HOUSEHOLD_WORKSHOP';
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS legal_name VARCHAR(255);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS tax_code VARCHAR(32);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS zalo_phone VARCHAR(32);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS kyc_status VARCHAR(24) NOT NULL DEFAULT 'PENDING';
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS kyc_docs_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bank_bin VARCHAR(16);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bank_name VARCHAR(160);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bank_branch VARCHAR(160);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bank_account_no VARCHAR(64);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS bank_account_holder VARCHAR(160);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contract_no VARCHAR(80);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contract_valid_from VARCHAR(32);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS contract_valid_until VARCHAR(32);
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS payment_term_code VARCHAR(32) NOT NULL DEFAULT 'COD_B2B';
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS otif_target_pct NUMERIC(5,2) NOT NULL DEFAULT 95.00;
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS sla_tier VARCHAR(8) NOT NULL DEFAULT 'B';

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'suppliers'::regclass
      AND contype = 'c'
      AND conname IN ('suppliers_kyc_status_check', 'suppliers_sla_tier_check', 'suppliers_tax_type_check')
  LOOP
    EXECUTE format('ALTER TABLE suppliers DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;

  ALTER TABLE suppliers
    ADD CONSTRAINT suppliers_kyc_status_check CHECK (
      kyc_status IN ('PENDING', 'SUBMITTED', 'VERIFIED', 'REJECTED', 'SUSPENDED')
    );
  ALTER TABLE suppliers
    ADD CONSTRAINT suppliers_sla_tier_check CHECK (
      sla_tier IN ('A', 'B', 'C', 'D')
    );
  ALTER TABLE suppliers
    ADD CONSTRAINT suppliers_tax_type_check CHECK (
      supplier_tax_type IN ('VAT_ENTERPRISE', 'HOUSEHOLD_WORKSHOP')
    );
END $$;

CREATE TABLE IF NOT EXISTS purchase_orders (
  id UUID PRIMARY KEY,
  po_number VARCHAR(32) NOT NULL UNIQUE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  rfq_id UUID NULL,
  revision_no INTEGER NOT NULL DEFAULT 1 CHECK (revision_no > 0),
  payment_term_code VARCHAR(32) NOT NULL DEFAULT 'NET_30',
  status VARCHAR(32) NOT NULL
    CHECK (
      status IN (
        'NHAP_AI',
        'CHO_NCC_XAC_NHAN',
        'NEGOTIATING',
        'PO_CONFIRMED',
        'NCC_DA_XAC_NHAN',
        'SUPPLIER_REJECTED',
        'PARTIALLY_SHIPPED',
        'IN_TRANSIT',
        'HOAN_TAT_MOT_PHAN',
        'HOAN_TAT',
        'MATCHING_3WAY',
        'AP_APPROVED',
        'VARIANCE_HOLD',
        'CANCELLED'
      )
    ),
  created_source VARCHAR(24) NOT NULL DEFAULT 'USER'
    CHECK (created_source IN ('USER', 'AI_COPILOT')),
  expected_delivery_date VARCHAR(32) NOT NULL,
  confirmed_delivery_date VARCHAR(32),
  supplier_note TEXT,
  total_amount_vnd BIGINT NOT NULL DEFAULT 0,
  notes TEXT,
  rationale TEXT,
  created_by VARCHAR(64),
  approved_by VARCHAR(64),
  approved_at TIMESTAMPTZ,
  confirmed_by VARCHAR(64),
  confirmed_at TIMESTAMPTZ,
  cancel_reason TEXT,
  cancelled_by VARCHAR(64),
  cancelled_at TIMESTAMPTZ,
  supplier_rejection_reason TEXT,
  proposed_delivery_date VARCHAR(32),
  rejected_by VARCHAR(64),
  rejected_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS cancelled_by VARCHAR(64);
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_rejection_reason TEXT;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS proposed_delivery_date VARCHAR(32);
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS rejected_by VARCHAR(64);
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS rejected_at TIMESTAMPTZ;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS rfq_id UUID NULL;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS inbound_mode VARCHAR(24) NOT NULL DEFAULT 'PLANNED_PO';
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS revision_no INTEGER NOT NULL DEFAULT 1;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_term_code VARCHAR(32) NOT NULL DEFAULT 'NET_30';
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS deposit_paid_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS carrier_tracking_note TEXT;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS zalo_confirm_proof_url TEXT;

-- Unify legacy PO status DA_HUY -> CANCELLED safely and expand to full Stage 6 v9.0 internal + backward-compat enum
DO $$
DECLARE
  c RECORD;
BEGIN
  UPDATE purchase_orders
  SET status = 'CANCELLED', updated_at = NOW()
  WHERE status = 'DA_HUY';

  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'purchase_orders'::regclass
      AND contype = 'c'
      AND (conname IN ('purchase_orders_status_check', 'purchase_orders_inbound_mode_check') OR pg_get_constraintdef(oid) ILIKE '%NHAP_AI%')
  LOOP
    EXECUTE format('ALTER TABLE purchase_orders DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;

  ALTER TABLE purchase_orders
    ADD CONSTRAINT purchase_orders_inbound_mode_check CHECK (
      inbound_mode IN ('PLANNED_PO', 'DIRECT_GRN')
    );

  ALTER TABLE purchase_orders
    ADD CONSTRAINT purchase_orders_status_check CHECK (
      status IN (
        'NHAP_AI',
        'PO_DRAFT',
        'PO_SENT_ZALO',
        'CHO_NCC_XAC_NHAN',
        'NEGOTIATING',
        'PO_CONFIRMED',
        'NCC_DA_XAC_NHAN',
        'SUPPLIER_REJECTED',
        'PARTIALLY_SHIPPED',
        'IN_TRANSIT',
        'PARTIAL_GRN',
        'HOAN_TAT_MOT_PHAN',
        'COMPLETED',
        'HOAN_TAT',
        'MATCHING_3WAY',
        'AP_APPROVED',
        'VARIANCE_HOLD',
        'CANCELLED'
      )
    );
END $$;

CREATE INDEX IF NOT EXISTS idx_purchase_orders_supplier_status
  ON purchase_orders (supplier_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_rfq
  ON purchase_orders (rfq_id)
  WHERE rfq_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id UUID PRIMARY KEY,
  po_id UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL,
  product_id UUID NOT NULL,
  product_name VARCHAR(255),
  ordered_qty INTEGER NOT NULL CHECK (ordered_qty > 0),
  received_qty INTEGER NOT NULL DEFAULT 0 CHECK (received_qty >= 0),
  received_accepted_qty INTEGER NOT NULL DEFAULT 0 CHECK (received_accepted_qty >= 0),
  rejected_defect_qty INTEGER NOT NULL DEFAULT 0 CHECK (rejected_defect_qty >= 0),
  unit_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (unit_cost_vnd >= 0)
);

ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_po_items_po
  ON purchase_order_items (po_id);

CREATE TABLE IF NOT EXISTS goods_receipts (
  id UUID PRIMARY KEY,
  grn_number VARCHAR(32) NOT NULL UNIQUE,
  po_id UUID NOT NULL REFERENCES purchase_orders(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  asn_id UUID NULL,
  inspected_by VARCHAR(64),
  notes TEXT,
  freight_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (freight_cost_vnd >= 0),
  import_duty_vnd BIGINT NOT NULL DEFAULT 0 CHECK (import_duty_vnd >= 0),
  packaging_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (packaging_cost_vnd >= 0),
  other_landed_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (other_landed_cost_vnd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE goods_receipts ADD COLUMN IF NOT EXISTS asn_id UUID NULL;
ALTER TABLE goods_receipts ADD COLUMN IF NOT EXISTS carrier_receipt_photo_url TEXT;
ALTER TABLE goods_receipts ADD COLUMN IF NOT EXISTS freight_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (freight_cost_vnd >= 0);
ALTER TABLE goods_receipts ADD COLUMN IF NOT EXISTS import_duty_vnd BIGINT NOT NULL DEFAULT 0 CHECK (import_duty_vnd >= 0);
ALTER TABLE goods_receipts ADD COLUMN IF NOT EXISTS packaging_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (packaging_cost_vnd >= 0);
ALTER TABLE goods_receipts ADD COLUMN IF NOT EXISTS other_landed_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (other_landed_cost_vnd >= 0);

CREATE INDEX IF NOT EXISTS idx_goods_receipts_po
  ON goods_receipts (po_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_goods_receipts_asn
  ON goods_receipts (asn_id)
  WHERE asn_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS goods_receipt_items (
  id UUID PRIMARY KEY,
  grn_id UUID NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
  po_item_id UUID NOT NULL REFERENCES purchase_order_items(id),
  sku_id UUID NOT NULL,
  received_qty INTEGER NOT NULL CHECK (received_qty > 0),
  accepted_qty INTEGER NOT NULL CHECK (accepted_qty >= 0),
  rejected_defect_qty INTEGER NOT NULL CHECK (rejected_defect_qty >= 0),
  batch_code VARCHAR(64) NOT NULL,
  defect_reason_code VARCHAR(64),
  qc_photos_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb
);

ALTER TABLE goods_receipt_items ADD COLUMN IF NOT EXISTS defect_reason_code VARCHAR(64);
ALTER TABLE goods_receipt_items ADD COLUMN IF NOT EXISTS qc_photos_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE goods_receipt_items ADD COLUMN IF NOT EXISTS landed_unit_cost_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE goods_receipt_items ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_grn_items_grn
  ON goods_receipt_items (grn_id);

-- ==============================================================================
-- Stage 5: Moving WAC Valuations & FIFO Cost Lots (Batch Traceability & Aging)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS sku_valuations (
  sku_id UUID NOT NULL,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  on_hand_qty INTEGER NOT NULL DEFAULT 0 CHECK (on_hand_qty >= 0),
  weighted_avg_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (weighted_avg_cost_vnd >= 0),
  total_inventory_value_vnd BIGINT NOT NULL DEFAULT 0 CHECK (total_inventory_value_vnd >= 0),
  last_grn_unit_cost_vnd BIGINT NULL CHECK (last_grn_unit_cost_vnd IS NULL OR last_grn_unit_cost_vnd >= 0),
  first_inbound_at TIMESTAMPTZ NULL,
  last_inbound_at TIMESTAMPTZ NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sku_id, warehouse_id)
);

CREATE INDEX IF NOT EXISTS idx_sku_valuations_sku
  ON sku_valuations (sku_id);

CREATE INDEX IF NOT EXISTS idx_sku_valuations_warehouse
  ON sku_valuations (warehouse_id);

CREATE TABLE IF NOT EXISTS inventory_cost_lots (
  lot_id UUID PRIMARY KEY,
  sku_id UUID NOT NULL,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id) ON DELETE CASCADE,
  grn_item_id UUID NULL REFERENCES goods_receipt_items(id) ON DELETE SET NULL,
  supplier_id UUID NULL REFERENCES suppliers(id) ON DELETE SET NULL,
  batch_code VARCHAR(64) NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  initial_qty INTEGER NOT NULL CHECK (initial_qty >= 0),
  remaining_qty INTEGER NOT NULL CHECK (remaining_qty >= 0),
  landed_unit_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (landed_unit_cost_vnd >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_inventory_cost_lots_fifo_open
  ON inventory_cost_lots (sku_id, warehouse_id, received_at ASC)
  WHERE remaining_qty > 0;

CREATE INDEX IF NOT EXISTS idx_inventory_cost_lots_sku
  ON inventory_cost_lots (sku_id, received_at ASC);

CREATE TABLE IF NOT EXISTS supplier_payables (
  id UUID PRIMARY KEY,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  grn_id UUID NOT NULL REFERENCES goods_receipts(id),
  po_id UUID NOT NULL REFERENCES purchase_orders(id),
  invoice_id UUID NULL,
  amount_payable_vnd BIGINT NOT NULL DEFAULT 0 CHECK (amount_payable_vnd >= 0),
  debit_offset_vnd BIGINT NOT NULL DEFAULT 0 CHECK (debit_offset_vnd >= 0),
  paid_amount_vnd BIGINT NOT NULL DEFAULT 0 CHECK (paid_amount_vnd >= 0),
  balance_due_vnd BIGINT NOT NULL DEFAULT 0 CHECK (balance_due_vnd >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'UNPAID'
    CHECK (
      status IN (
        'UNPAID',
        'PENDING_MATCH',
        'AP_APPROVED',
        'APPROVED',
        'VARIANCE_HOLD',
        'PARTIALLY_PAID',
        'OVERDUE',
        'DISPUTED',
        'PAID'
      )
    ),
  due_date VARCHAR(32) NOT NULL,
  bank_reference VARCHAR(160),
  paid_at TIMESTAMPTZ,
  paid_by VARCHAR(128),
  settlement_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS invoice_id UUID NULL;
ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS deposit_deducted_vnd BIGINT NOT NULL DEFAULT 0 CHECK (deposit_deducted_vnd >= 0);
ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS debit_offset_vnd BIGINT NOT NULL DEFAULT 0 CHECK (debit_offset_vnd >= 0);
ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS paid_amount_vnd BIGINT NOT NULL DEFAULT 0 CHECK (paid_amount_vnd >= 0);
ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS balance_due_vnd BIGINT NOT NULL DEFAULT 0 CHECK (balance_due_vnd >= 0);
ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS bank_reference VARCHAR(160);
ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS paid_by VARCHAR(128);
ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS settlement_note TEXT;
ALTER TABLE supplier_payables ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'supplier_payables'::regclass
      AND contype = 'c'
      AND (conname = 'supplier_payables_status_check' OR pg_get_constraintdef(oid) ILIKE '%UNPAID%')
  LOOP
    EXECUTE format('ALTER TABLE supplier_payables DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;

  ALTER TABLE supplier_payables
    ADD CONSTRAINT supplier_payables_status_check CHECK (
      status IN (
        'UNPAID',
        'PENDING_RECONCILE',
        'PENDING_MATCH',
        'AP_APPROVED',
        'APPROVED',
        'VARIANCE_HOLD',
        'PARTIALLY_PAID',
        'OVERDUE',
        'DISPUTED',
        'PAID'
      )
    );
END $$;

UPDATE supplier_payables
SET paid_amount_vnd = GREATEST(0, amount_payable_vnd - deposit_deducted_vnd - debit_offset_vnd),
    balance_due_vnd = 0
WHERE status = 'PAID'
  AND paid_amount_vnd = 0
  AND amount_payable_vnd > 0;

UPDATE supplier_payables
SET balance_due_vnd = GREATEST(0, amount_payable_vnd - deposit_deducted_vnd - debit_offset_vnd - paid_amount_vnd)
WHERE status <> 'PAID'
  AND balance_due_vnd <> GREATEST(0, amount_payable_vnd - deposit_deducted_vnd - debit_offset_vnd - paid_amount_vnd);

CREATE INDEX IF NOT EXISTS idx_supplier_payables_supplier
  ON supplier_payables (supplier_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_supplier_payables_invoice
  ON supplier_payables (invoice_id)
  WHERE invoice_id IS NOT NULL;

-- ==============================================================================
-- Stage 6.2: 2-Step Warehouse Transfer Orders (DRAFT -> APPROVED -> IN_TRANSIT -> COMPLETED)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS warehouse_transfer_orders (
  id UUID PRIMARY KEY,
  transfer_code VARCHAR(40) NOT NULL UNIQUE,
  from_warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  to_warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'APPROVED', 'IN_TRANSIT', 'RECEIVED_PARTIAL', 'COMPLETED', 'CANCELLED')),
  expected_arrival_date VARCHAR(32),
  note TEXT,
  created_by VARCHAR(128),
  approved_by VARCHAR(128),
  approved_at TIMESTAMPTZ,
  dispatched_by VARCHAR(128),
  dispatched_at TIMESTAMPTZ,
  received_by VARCHAR(128),
  received_at TIMESTAMPTZ,
  cancelled_by VARCHAR(128),
  cancelled_at TIMESTAMPTZ,
  cancel_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (from_warehouse_id <> to_warehouse_id)
);

CREATE INDEX IF NOT EXISTS idx_warehouse_transfer_orders_status
  ON warehouse_transfer_orders (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_warehouse_transfer_orders_warehouses
  ON warehouse_transfer_orders (from_warehouse_id, to_warehouse_id, created_at DESC);

CREATE TABLE IF NOT EXISTS warehouse_transfer_items (
  id UUID PRIMARY KEY,
  transfer_order_id UUID NOT NULL REFERENCES warehouse_transfer_orders(id) ON DELETE CASCADE,
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL,
  product_id UUID NOT NULL,
  requested_qty INTEGER NOT NULL CHECK (requested_qty > 0),
  dispatched_qty INTEGER NOT NULL DEFAULT 0 CHECK (dispatched_qty >= 0),
  received_accepted_qty INTEGER NOT NULL DEFAULT 0 CHECK (received_accepted_qty >= 0),
  received_damaged_qty INTEGER NOT NULL DEFAULT 0 CHECK (received_damaged_qty >= 0),
  unit_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (unit_cost_vnd >= 0),
  batch_code VARCHAR(64),
  lot_allocations_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_warehouse_transfer_items_order
  ON warehouse_transfer_items (transfer_order_id, sku_id);

-- ==============================================================================
-- Stage 6.3: 16 B2B Procure-to-Pay Tables (Catalog/MOQ, RFQ, Revisions, ASN,
-- 3-Way Match Invoices, RTV, Debit Notes, AP Installments, Statements, SLA)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS supplier_sku_catalog (
  id UUID PRIMARY KEY,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL,
  product_id UUID,
  supplier_sku_code VARCHAR(80),
  moq INTEGER NOT NULL DEFAULT 1 CHECK (moq > 0),
  base_unit_cost_vnd BIGINT NOT NULL CHECK (base_unit_cost_vnd >= 0),
  lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days > 0),
  is_preferred BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (supplier_id, sku_id)
);

CREATE INDEX IF NOT EXISTS idx_supplier_sku_catalog_supplier
  ON supplier_sku_catalog (supplier_id, is_active, sku_code);

CREATE INDEX IF NOT EXISTS idx_supplier_sku_catalog_sku
  ON supplier_sku_catalog (sku_id, is_preferred DESC);

CREATE TABLE IF NOT EXISTS supplier_price_tiers (
  id UUID PRIMARY KEY,
  catalog_item_id UUID NOT NULL REFERENCES supplier_sku_catalog(id) ON DELETE CASCADE,
  min_qty INTEGER NOT NULL CHECK (min_qty > 0),
  max_qty INTEGER NULL CHECK (max_qty IS NULL OR max_qty >= min_qty),
  unit_cost_vnd BIGINT NOT NULL CHECK (unit_cost_vnd >= 0),
  valid_from VARCHAR(32),
  valid_until VARCHAR(32),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (catalog_item_id, min_qty)
);

CREATE INDEX IF NOT EXISTS idx_supplier_price_tiers_catalog
  ON supplier_price_tiers (catalog_item_id, min_qty ASC);

CREATE TABLE IF NOT EXISTS rfq_requests (
  id UUID PRIMARY KEY,
  rfq_number VARCHAR(32) NOT NULL UNIQUE,
  title VARCHAR(255) NOT NULL,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'RFQ_OPEN', 'QUOTING', 'RFQ_AWARDED', 'CLOSED', 'CANCELLED')),
  target_supplier_ids_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  response_deadline TIMESTAMPTZ,
  expected_delivery_date VARCHAR(32),
  payment_term_code VARCHAR(32) NOT NULL DEFAULT 'NET_30',
  notes TEXT,
  awarded_quote_id UUID NULL,
  awarded_po_id UUID NULL,
  created_by VARCHAR(128),
  published_at TIMESTAMPTZ,
  awarded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rfq_requests_status
  ON rfq_requests (status, created_at DESC);

CREATE TABLE IF NOT EXISTS rfq_items (
  id UUID PRIMARY KEY,
  rfq_id UUID NOT NULL REFERENCES rfq_requests(id) ON DELETE CASCADE,
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL,
  product_id UUID,
  product_name VARCHAR(255),
  requested_qty INTEGER NOT NULL CHECK (requested_qty > 0),
  target_unit_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (target_unit_cost_vnd >= 0),
  specs_note TEXT
);

CREATE INDEX IF NOT EXISTS idx_rfq_items_rfq
  ON rfq_items (rfq_id, sku_code);

CREATE TABLE IF NOT EXISTS rfq_quotes (
  id UUID PRIMARY KEY,
  rfq_id UUID NOT NULL REFERENCES rfq_requests(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  quote_number VARCHAR(40) NOT NULL UNIQUE,
  status VARCHAR(24) NOT NULL DEFAULT 'SUBMITTED'
    CHECK (status IN ('SUBMITTED', 'SHORTLISTED', 'AWARDED', 'REJECTED', 'WITHDRAWN')),
  total_quoted_vnd BIGINT NOT NULL DEFAULT 0 CHECK (total_quoted_vnd >= 0),
  lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days > 0),
  proposed_delivery_date VARCHAR(32),
  valid_until VARCHAR(32),
  payment_term_code VARCHAR(32),
  supplier_note TEXT,
  submitted_by VARCHAR(128),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (rfq_id, supplier_id)
);

CREATE INDEX IF NOT EXISTS idx_rfq_quotes_rfq
  ON rfq_quotes (rfq_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_rfq_quotes_supplier
  ON rfq_quotes (supplier_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS rfq_quote_items (
  id UUID PRIMARY KEY,
  quote_id UUID NOT NULL REFERENCES rfq_quotes(id) ON DELETE CASCADE,
  rfq_item_id UUID NOT NULL REFERENCES rfq_items(id) ON DELETE CASCADE,
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL,
  quoted_qty INTEGER NOT NULL CHECK (quoted_qty > 0),
  moq INTEGER NOT NULL DEFAULT 1 CHECK (moq > 0),
  unit_cost_vnd BIGINT NOT NULL CHECK (unit_cost_vnd >= 0),
  lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days > 0),
  note TEXT
);

CREATE INDEX IF NOT EXISTS idx_rfq_quote_items_quote
  ON rfq_quote_items (quote_id);

CREATE TABLE IF NOT EXISTS po_revisions (
  id UUID PRIMARY KEY,
  po_id UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  revision_no INTEGER NOT NULL CHECK (revision_no > 0),
  proposed_by_role VARCHAR(24) NOT NULL CHECK (proposed_by_role IN ('ADMIN', 'SUPPLIER')),
  proposed_by_id VARCHAR(128),
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'ACCEPTED', 'COUNTERED', 'REJECTED')),
  proposed_delivery_date VARCHAR(32),
  proposed_payment_term_code VARCHAR(32),
  proposed_items_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  proposed_total_vnd BIGINT NOT NULL DEFAULT 0 CHECK (proposed_total_vnd >= 0),
  reason TEXT,
  decision_note TEXT,
  decided_by VARCHAR(128),
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (po_id, revision_no)
);

CREATE INDEX IF NOT EXISTS idx_po_revisions_po
  ON po_revisions (po_id, revision_no DESC);

ALTER TABLE po_revisions ADD COLUMN IF NOT EXISTS before_jsonb JSONB NULL;
ALTER TABLE po_revisions ADD COLUMN IF NOT EXISTS after_jsonb JSONB NULL;
ALTER TABLE po_revisions ADD COLUMN IF NOT EXISTS proof_url TEXT NULL;

CREATE TABLE IF NOT EXISTS supplier_shipments (
  id UUID PRIMARY KEY,
  asn_number VARCHAR(40) NOT NULL UNIQUE,
  po_id UUID NOT NULL REFERENCES purchase_orders(id),
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'DISPATCHED', 'IN_TRANSIT', 'ARRIVED', 'RECEIVED', 'CANCELLED')),
  carrier_name VARCHAR(120),
  vehicle_or_tracking VARCHAR(120),
  driver_phone VARCHAR(32),
  carton_count INTEGER NOT NULL DEFAULT 1 CHECK (carton_count > 0),
  packing_list_url TEXT,
  eta_date VARCHAR(32),
  dispatched_at TIMESTAMPTZ,
  arrived_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ,
  notes TEXT,
  created_by VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_supplier_shipments_po
  ON supplier_shipments (po_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_supplier_shipments_supplier
  ON supplier_shipments (supplier_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS supplier_shipment_items (
  id UUID PRIMARY KEY,
  asn_id UUID NOT NULL REFERENCES supplier_shipments(id) ON DELETE CASCADE,
  po_item_id UUID NOT NULL REFERENCES purchase_order_items(id),
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL,
  shipped_qty INTEGER NOT NULL CHECK (shipped_qty > 0),
  batch_code VARCHAR(64) NOT NULL,
  carton_label_code VARCHAR(80),
  manufacture_date VARCHAR(32)
);

CREATE INDEX IF NOT EXISTS idx_supplier_shipment_items_asn
  ON supplier_shipment_items (asn_id);

CREATE TABLE IF NOT EXISTS supplier_invoices (
  id UUID PRIMARY KEY,
  invoice_number VARCHAR(64) NOT NULL,
  invoice_symbol VARCHAR(32),
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  po_id UUID NOT NULL REFERENCES purchase_orders(id),
  grn_id UUID NULL REFERENCES goods_receipts(id),
  invoice_date VARCHAR(32) NOT NULL,
  due_date VARCHAR(32),
  tax_code VARCHAR(32),
  subtotal_vnd BIGINT NOT NULL CHECK (subtotal_vnd >= 0),
  vat_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 8.00 CHECK (vat_rate_pct >= 0),
  vat_amount_vnd BIGINT NOT NULL DEFAULT 0 CHECK (vat_amount_vnd >= 0),
  total_amount_vnd BIGINT NOT NULL CHECK (total_amount_vnd >= 0),
  xml_url TEXT,
  pdf_url TEXT,
  xml_validation_status VARCHAR(24) NOT NULL DEFAULT 'NOT_PROVIDED',
  xml_validation_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  items_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  match_status VARCHAR(24) NOT NULL DEFAULT 'PENDING_MATCH'
    CHECK (match_status IN ('PENDING_MATCH', 'MATCHED', 'VARIANCE_HOLD', 'AP_APPROVED', 'APPROVED', 'REJECTED')),
  match_variance_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  matched_by VARCHAR(128),
  matched_at TIMESTAMPTZ,
  approved_by VARCHAR(128),
  approved_at TIMESTAMPTZ,
  notes TEXT,
  submitted_by VARCHAR(128),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (supplier_id, invoice_number)
);

CREATE INDEX IF NOT EXISTS idx_supplier_invoices_supplier
  ON supplier_invoices (supplier_id, match_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_supplier_invoices_po
  ON supplier_invoices (po_id, created_at DESC);

ALTER TABLE supplier_invoices
  ADD COLUMN IF NOT EXISTS doc_type VARCHAR(32) NOT NULL DEFAULT 'VAT_INVOICE';
ALTER TABLE supplier_invoices
  ADD COLUMN IF NOT EXISTS xml_validation_status VARCHAR(24) NOT NULL DEFAULT 'NOT_PROVIDED';
ALTER TABLE supplier_invoices
  ADD COLUMN IF NOT EXISTS xml_validation_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'supplier_invoices'::regclass
      AND contype = 'c'
      AND conname = 'supplier_invoices_doc_type_check'
  LOOP
    EXECUTE format('ALTER TABLE supplier_invoices DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
  ALTER TABLE supplier_invoices
    ADD CONSTRAINT supplier_invoices_doc_type_check CHECK (
      doc_type IN ('VAT_INVOICE', 'INTERNAL_STATEMENT')
    );
END $$;

CREATE TABLE IF NOT EXISTS return_to_vendor_orders (
  id UUID PRIMARY KEY,
  rtv_number VARCHAR(40) NOT NULL UNIQUE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  po_id UUID NULL REFERENCES purchase_orders(id),
  grn_id UUID NULL REFERENCES goods_receipts(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'APPROVED', 'SHIPPED', 'SUPPLIER_ACKNOWLEDGED', 'SETTLED', 'CLOSED', 'CANCELLED')),
  reason_code VARCHAR(64) NOT NULL DEFAULT 'GRN_DEFECT',
  notes TEXT,
  total_return_qty INTEGER NOT NULL DEFAULT 0 CHECK (total_return_qty >= 0),
  total_return_value_vnd BIGINT NOT NULL DEFAULT 0 CHECK (total_return_value_vnd >= 0),
  carrier_name VARCHAR(120),
  tracking_code VARCHAR(120),
  created_by VARCHAR(128),
  approved_by VARCHAR(128),
  approved_at TIMESTAMPTZ,
  shipped_by VARCHAR(128),
  shipped_at TIMESTAMPTZ,
  acknowledged_by VARCHAR(128),
  acknowledged_at TIMESTAMPTZ,
  supplier_ack_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rtv_orders_supplier
  ON return_to_vendor_orders (supplier_id, status, created_at DESC);

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'return_to_vendor_orders'::regclass
      AND contype = 'c'
      AND (conname = 'return_to_vendor_orders_status_check' OR pg_get_constraintdef(oid) ILIKE '%SUPPLIER_ACKNOWLEDGED%')
  LOOP
    EXECUTE format('ALTER TABLE return_to_vendor_orders DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
  ALTER TABLE return_to_vendor_orders
    ADD CONSTRAINT return_to_vendor_orders_status_check CHECK (
      status IN ('DRAFT', 'APPROVED', 'SHIPPED', 'SHIPPED_TO_VENDOR', 'SUPPLIER_ACKNOWLEDGED', 'CREDITED', 'SETTLED', 'CLOSED', 'CANCELLED')
    );
END $$;

CREATE TABLE IF NOT EXISTS rtv_items (
  id UUID PRIMARY KEY,
  rtv_id UUID NOT NULL REFERENCES return_to_vendor_orders(id) ON DELETE CASCADE,
  grn_item_id UUID NULL,
  sku_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL,
  batch_code VARCHAR(64),
  return_qty INTEGER NOT NULL CHECK (return_qty > 0),
  unit_cost_vnd BIGINT NOT NULL DEFAULT 0 CHECK (unit_cost_vnd >= 0),
  line_value_vnd BIGINT NOT NULL DEFAULT 0 CHECK (line_value_vnd >= 0),
  defect_reason_code VARCHAR(64),
  note TEXT,
  evidence_photo_urls_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  source_rma_id UUID NULL
);

CREATE INDEX IF NOT EXISTS idx_rtv_items_rtv
  ON rtv_items (rtv_id);

CREATE TABLE IF NOT EXISTS supplier_debit_notes (
  id UUID PRIMARY KEY,
  debit_note_number VARCHAR(40) NOT NULL UNIQUE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  rtv_id UUID NULL REFERENCES return_to_vendor_orders(id),
  payable_id UUID NULL REFERENCES supplier_payables(id),
  po_id UUID NULL REFERENCES purchase_orders(id),
  amount_vnd BIGINT NOT NULL CHECK (amount_vnd >= 0),
  status VARCHAR(24) NOT NULL DEFAULT 'ISSUED'
    CHECK (status IN ('ISSUED', 'APPLIED_TO_AP', 'DISPUTED', 'CANCELLED', 'VOID')),
  reason TEXT,
  issued_by VARCHAR(128),
  applied_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_supplier_debit_notes_supplier
  ON supplier_debit_notes (supplier_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS supplier_payment_installments (
  id UUID PRIMARY KEY,
  payable_id UUID NOT NULL REFERENCES supplier_payables(id) ON DELETE CASCADE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  installment_no INTEGER NOT NULL CHECK (installment_no > 0),
  amount_vnd BIGINT NOT NULL CHECK (amount_vnd > 0),
  payment_method VARCHAR(32) NOT NULL DEFAULT 'BANK_TRANSFER',
  bank_reference VARCHAR(160) NOT NULL,
  payment_advice_url TEXT,
  payment_proof_image_url TEXT,
  payment_proof_object_key TEXT,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_by VARCHAR(128),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (payable_id, installment_no)
);

CREATE INDEX IF NOT EXISTS idx_supplier_payment_installments_payable
  ON supplier_payment_installments (payable_id, installment_no ASC);

ALTER TABLE supplier_payment_installments
  ADD COLUMN IF NOT EXISTS payment_type VARCHAR(24) NOT NULL DEFAULT 'INSTALLMENT';
ALTER TABLE supplier_payment_installments
  ADD COLUMN IF NOT EXISTS payment_proof_image_url TEXT;
ALTER TABLE supplier_payment_installments
  ADD COLUMN IF NOT EXISTS payment_proof_object_key TEXT;

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'supplier_payment_installments'::regclass
      AND contype = 'c'
      AND conname = 'supplier_payment_installments_type_check'
  LOOP
    EXECUTE format('ALTER TABLE supplier_payment_installments DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
  ALTER TABLE supplier_payment_installments
    ADD CONSTRAINT supplier_payment_installments_type_check CHECK (
      payment_type IN ('DEPOSIT', 'INSTALLMENT', 'FINAL_SETTLEMENT')
    );
END $$;

CREATE TABLE IF NOT EXISTS supplier_statements (
  id UUID PRIMARY KEY,
  statement_number VARCHAR(40) NOT NULL UNIQUE,
  supplier_id UUID NOT NULL REFERENCES suppliers(id),
  period_ym VARCHAR(7) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'ISSUED'
    CHECK (status IN ('DRAFT', 'ISSUED', 'SUPPLIER_CONFIRMED', 'DISPUTED', 'CLOSED')),
  opening_balance_vnd BIGINT NOT NULL DEFAULT 0,
  total_invoiced_vnd BIGINT NOT NULL DEFAULT 0,
  total_debit_notes_vnd BIGINT NOT NULL DEFAULT 0,
  total_paid_vnd BIGINT NOT NULL DEFAULT 0,
  closing_balance_vnd BIGINT NOT NULL DEFAULT 0,
  summary_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  dispute_reason TEXT,
  supplier_note TEXT,
  generated_by VARCHAR(128),
  confirmed_by VARCHAR(128),
  confirmed_at TIMESTAMPTZ,
  disputed_by VARCHAR(128),
  disputed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (supplier_id, period_ym)
);

CREATE INDEX IF NOT EXISTS idx_supplier_statements_supplier
  ON supplier_statements (supplier_id, period_ym DESC);

CREATE TABLE IF NOT EXISTS supplier_sla_snapshots (
  id UUID PRIMARY KEY,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  period_ym VARCHAR(7) NOT NULL,
  total_pos_evaluated INTEGER NOT NULL DEFAULT 0,
  on_time_pos INTEGER NOT NULL DEFAULT 0,
  in_full_pos INTEGER NOT NULL DEFAULT 0,
  otif_pos INTEGER NOT NULL DEFAULT 0,
  on_time_in_full_pct NUMERIC(5,2) NOT NULL DEFAULT 100.00,
  fill_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 100.00,
  defect_rate_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00,
  post_sale_rma_defect_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00,
  avg_lead_time_days NUMERIC(6,2) NOT NULL DEFAULT 0.00,
  lead_time_variance_days NUMERIC(6,2) NOT NULL DEFAULT 0.00,
  computed_tier VARCHAR(8) NOT NULL DEFAULT 'B'
    CHECK (computed_tier IN ('A', 'B', 'C', 'D')),
  metrics_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (supplier_id, period_ym)
);

CREATE INDEX IF NOT EXISTS idx_supplier_sla_snapshots_supplier
  ON supplier_sla_snapshots (supplier_id, period_ym DESC);

-- ==============================================================================
-- Stage 9B (P2): Inventory Health 6-KPI Fact Table, Supplier Profitability Fact
-- Table & PostgreSQL 16 Materialized Views (UNIQUE INDEX for CONCURRENTLY)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS bi_sku_inventory_health_facts (
  sku_id UUID NOT NULL,
  warehouse_code VARCHAR(64) NOT NULL,
  warehouse_id UUID NOT NULL,
  sku_code VARCHAR(64) NOT NULL DEFAULT '',
  product_id UUID NOT NULL,
  preferred_supplier_id UUID NULL,
  available_qty INTEGER NOT NULL DEFAULT 0,
  reserved_qty INTEGER NOT NULL DEFAULT 0,
  committed_qty INTEGER NOT NULL DEFAULT 0,
  in_transit_qty INTEGER NOT NULL DEFAULT 0,
  damaged_qty INTEGER NOT NULL DEFAULT 0,
  ending_on_hand_qty INTEGER NOT NULL DEFAULT 0,
  open_po_qty INTEGER NOT NULL DEFAULT 0,
  weighted_avg_cost_vnd BIGINT NOT NULL DEFAULT 0,
  last_grn_unit_cost_vnd BIGINT NULL,
  ending_inventory_value_vnd BIGINT NOT NULL DEFAULT 0,
  avg_inventory_value_vnd BIGINT NOT NULL DEFAULT 0,
  units_sold_7d INTEGER NOT NULL DEFAULT 0,
  units_sold_14d INTEGER NOT NULL DEFAULT 0,
  net_units_sold_30d INTEGER NOT NULL DEFAULT 0,
  avg_daily_sales NUMERIC(12,4) NOT NULL DEFAULT 0,
  sigma_daily_demand NUMERIC(12,4) NOT NULL DEFAULT 0,
  lead_time_days NUMERIC(8,2) NOT NULL DEFAULT 7,
  z_score NUMERIC(4,2) NOT NULL DEFAULT 1.65,
  net_revenue_30d_vnd BIGINT NOT NULL DEFAULT 0,
  realized_cogs_30d_vnd BIGINT NOT NULL DEFAULT 0,
  annualized_cogs_vnd BIGINT NOT NULL DEFAULT 0,
  gross_profit_30d_vnd BIGINT NOT NULL DEFAULT 0,
  str_pct NUMERIC(8,2) NOT NULL DEFAULT 0,
  str_band VARCHAR(16) NOT NULL DEFAULT 'LOW_LT_30',
  inventory_turnover NUMERIC(10,2) NOT NULL DEFAULT 0,
  doi_days NUMERIC(10,2) NULL,
  aging_qty_0_30 INTEGER NOT NULL DEFAULT 0,
  aging_value_0_30_vnd BIGINT NOT NULL DEFAULT 0,
  aging_qty_31_60 INTEGER NOT NULL DEFAULT 0,
  aging_value_31_60_vnd BIGINT NOT NULL DEFAULT 0,
  aging_qty_61_90 INTEGER NOT NULL DEFAULT 0,
  aging_value_61_90_vnd BIGINT NOT NULL DEFAULT 0,
  aging_qty_90_plus INTEGER NOT NULL DEFAULT 0,
  aging_value_90_plus_vnd BIGINT NOT NULL DEFAULT 0,
  dominant_aging_bucket VARCHAR(16) NOT NULL DEFAULT '0_30',
  gmroi NUMERIC(10,2) NOT NULL DEFAULT 0,
  gmroi_band VARCHAR(16) NOT NULL DEFAULT 'LOW',
  capital_priority BOOLEAN NOT NULL DEFAULT FALSE,
  rop_units INTEGER NOT NULL DEFAULT 0,
  below_rop BOOLEAN NOT NULL DEFAULT FALSE,
  dead_stock_clearance_candidate BOOLEAN NOT NULL DEFAULT FALSE,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (sku_id, warehouse_code)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bi_sku_inventory_health_facts_sku_wh
  ON bi_sku_inventory_health_facts (sku_id, warehouse_code);

CREATE INDEX IF NOT EXISTS idx_bi_sku_inventory_health_supplier
  ON bi_sku_inventory_health_facts (preferred_supplier_id)
  WHERE preferred_supplier_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_bi_sku_inventory_health_alerts
  ON bi_sku_inventory_health_facts (below_rop, dead_stock_clearance_candidate, capital_priority);

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_bi_sku_inventory_health AS
SELECT
  sku_id,
  warehouse_code,
  warehouse_id,
  sku_code,
  product_id,
  preferred_supplier_id,
  available_qty,
  reserved_qty,
  committed_qty,
  in_transit_qty,
  damaged_qty,
  ending_on_hand_qty,
  open_po_qty,
  weighted_avg_cost_vnd,
  last_grn_unit_cost_vnd,
  ending_inventory_value_vnd,
  avg_inventory_value_vnd,
  units_sold_7d,
  units_sold_14d,
  net_units_sold_30d,
  avg_daily_sales,
  sigma_daily_demand,
  lead_time_days,
  z_score,
  net_revenue_30d_vnd,
  realized_cogs_30d_vnd,
  annualized_cogs_vnd,
  gross_profit_30d_vnd,
  str_pct,
  str_band,
  inventory_turnover,
  doi_days,
  aging_qty_0_30,
  aging_value_0_30_vnd,
  aging_qty_31_60,
  aging_value_31_60_vnd,
  aging_qty_61_90,
  aging_value_61_90_vnd,
  aging_qty_90_plus,
  aging_value_90_plus_vnd,
  dominant_aging_bucket,
  gmroi,
  gmroi_band,
  capital_priority,
  rop_units,
  below_rop,
  dead_stock_clearance_candidate,
  refreshed_at
FROM bi_sku_inventory_health_facts;

CREATE UNIQUE INDEX IF NOT EXISTS uq_mv_bi_sku_inventory_health_sku_wh
  ON mv_bi_sku_inventory_health (sku_id, warehouse_code);

CREATE TABLE IF NOT EXISTS bi_supplier_profitability_facts (
  supplier_id UUID PRIMARY KEY REFERENCES suppliers(id) ON DELETE CASCADE,
  supplier_code VARCHAR(32) NOT NULL,
  supplier_name VARCHAR(160) NOT NULL,
  sla_tier VARCHAR(8) NOT NULL DEFAULT 'B',
  po_count INTEGER NOT NULL DEFAULT 0,
  total_po_value_vnd BIGINT NOT NULL DEFAULT 0,
  grn_count INTEGER NOT NULL DEFAULT 0,
  total_grn_value_vnd BIGINT NOT NULL DEFAULT 0,
  total_landed_cost_vnd BIGINT NOT NULL DEFAULT 0,
  total_received_qty INTEGER NOT NULL DEFAULT 0,
  total_rejected_defect_qty INTEGER NOT NULL DEFAULT 0,
  qc_defect_rate_pct NUMERIC(6,2) NOT NULL DEFAULT 0,
  rtv_count INTEGER NOT NULL DEFAULT 0,
  total_rtv_value_vnd BIGINT NOT NULL DEFAULT 0,
  debit_note_total_vnd BIGINT NOT NULL DEFAULT 0,
  sla_otif_pct NUMERIC(6,2) NOT NULL DEFAULT 100.00,
  avg_lead_time_days NUMERIC(6,2) NOT NULL DEFAULT 7.00,
  ap_total_payable_vnd BIGINT NOT NULL DEFAULT 0,
  ap_paid_vnd BIGINT NOT NULL DEFAULT 0,
  ap_balance_due_vnd BIGINT NOT NULL DEFAULT 0,
  ending_inventory_value_vnd BIGINT NOT NULL DEFAULT 0,
  avg_inventory_value_vnd BIGINT NOT NULL DEFAULT 0,
  net_revenue_vnd BIGINT NOT NULL DEFAULT 0,
  realized_cogs_vnd BIGINT NOT NULL DEFAULT 0,
  gross_profit_vnd BIGINT NOT NULL DEFAULT 0,
  supplier_gmroi NUMERIC(10,2) NOT NULL DEFAULT 0,
  gmroi_band VARCHAR(16) NOT NULL DEFAULT 'LOW',
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_bi_supplier_profitability_facts_supplier
  ON bi_supplier_profitability_facts (supplier_id);

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_bi_supplier_profitability AS
SELECT
  supplier_id,
  supplier_code,
  supplier_name,
  sla_tier,
  po_count,
  total_po_value_vnd,
  grn_count,
  total_grn_value_vnd,
  total_landed_cost_vnd,
  total_received_qty,
  total_rejected_defect_qty,
  qc_defect_rate_pct,
  rtv_count,
  total_rtv_value_vnd,
  debit_note_total_vnd,
  sla_otif_pct,
  avg_lead_time_days,
  ap_total_payable_vnd,
  ap_paid_vnd,
  ap_balance_due_vnd,
  ending_inventory_value_vnd,
  avg_inventory_value_vnd,
  net_revenue_vnd,
  realized_cogs_vnd,
  gross_profit_vnd,
  supplier_gmroi,
  gmroi_band,
  refreshed_at
FROM bi_supplier_profitability_facts;

CREATE UNIQUE INDEX IF NOT EXISTS uq_mv_bi_supplier_profitability_supplier
  ON mv_bi_supplier_profitability (supplier_id);

-- ==============================================================================
-- TryVibe v10.0 (Phase 2B — UPG-01 & UPG-02):
-- Showroom Geo Metadata (Haversine Geo-Fallback) & In-Store Reservation Ledger
-- ==============================================================================

ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS is_public_showroom BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS province_city VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS district_name VARCHAR(120) NOT NULL DEFAULT '';
ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS street_address TEXT NULL;
ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS google_maps_url TEXT NULL;
ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION NULL;
ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION NULL;
ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS opening_hours_vi VARCHAR(160) NULL DEFAULT '09:00 – 21:30 hằng ngày';
ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS hotline VARCHAR(32) NULL;

CREATE INDEX IF NOT EXISTS idx_warehouses_public_showroom_geo
  ON warehouses (is_public_showroom, is_active, province_city);

-- Idempotent O2O showroom geo backfill for legacy SHOWROOM warehouses (HN_ATELIER, HCM_SHOWROOM, etc.)
-- Only updates rows still at unmigrated defaults (is_public_showroom = FALSE and missing geo/address fields)
-- and coalesces any existing non-empty values so customized showroom metadata is never overwritten.
UPDATE warehouses
SET
  is_public_showroom = TRUE,
  province_city = COALESCE(
    NULLIF(TRIM(province_city), ''),
    NULLIF(TRIM(city), ''),
    CASE
      WHEN code = 'HN_ATELIER' OR UPPER(province_code) = 'HN' THEN 'Hà Nội'
      WHEN code = 'HCM_SHOWROOM' OR UPPER(province_code) = 'HCM' THEN 'TP. Hồ Chí Minh'
      ELSE province_code
    END
  ),
  district_name = COALESCE(
    NULLIF(TRIM(district_name), ''),
    CASE
      WHEN code = 'HN_ATELIER' THEN 'Quận Hoàn Kiếm'
      WHEN code = 'HCM_SHOWROOM' THEN 'TP. Thủ Đức'
      ELSE ''
    END
  ),
  street_address = COALESCE(
    NULLIF(TRIM(street_address), ''),
    NULLIF(TRIM(address), ''),
    CASE
      WHEN code = 'HN_ATELIER' THEN '28 Phố Tràng Tiền, Quận Hoàn Kiếm, Hà Nội'
      WHEN code = 'HCM_SHOWROOM' THEN '14 Xuân Thủy, Thảo Điền, TP. Thủ Đức, TP.HCM'
      ELSE NULL
    END
  ),
  latitude = COALESCE(
    latitude,
    CASE
      WHEN code = 'HN_ATELIER' THEN 21.0245
      WHEN code = 'HCM_SHOWROOM' THEN 10.8049
      ELSE NULL
    END
  ),
  longitude = COALESCE(
    longitude,
    CASE
      WHEN code = 'HN_ATELIER' THEN 105.8565
      WHEN code = 'HCM_SHOWROOM' THEN 106.7347
      ELSE NULL
    END
  ),
  opening_hours_vi = COALESCE(
    NULLIF(TRIM(opening_hours_vi), ''),
    '09:00 – 21:30 hằng ngày'
  ),
  hotline = COALESCE(
    NULLIF(TRIM(hotline), ''),
    CASE
      WHEN code = 'HN_ATELIER' THEN '024 3939 6868'
      WHEN code = 'HCM_SHOWROOM' THEN '028 3899 6868'
      ELSE NULL
    END
  ),
  google_maps_url = COALESCE(
    NULLIF(TRIM(google_maps_url), ''),
    CASE
      WHEN code = 'HN_ATELIER' THEN 'https://maps.google.com/?q=21.0245,105.8565'
      WHEN code = 'HCM_SHOWROOM' THEN 'https://maps.google.com/?q=10.8049,106.7347'
      ELSE NULL
    END
  ),
  updated_at = NOW()
WHERE type = 'SHOWROOM'
  AND is_public_showroom = FALSE
  AND (
    latitude IS NULL
    OR longitude IS NULL
    OR TRIM(province_city) = ''
    OR TRIM(district_name) = ''
  );

DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'inventory_ledger'::regclass
      AND contype = 'c'
      AND (conname = 'inventory_ledger_reason_check' OR pg_get_constraintdef(oid) ILIKE '%INITIAL_SEED%')
  LOOP
    EXECUTE format('ALTER TABLE inventory_ledger DROP CONSTRAINT IF EXISTS %I', c.conname);
  END LOOP;
  ALTER TABLE inventory_ledger
    ADD CONSTRAINT inventory_ledger_reason_check CHECK (
      reason IN (
        'INITIAL_SEED',
        'RESERVE',
        'COMMIT',
        'OUTBOUND_SHIP',
        'RELEASE_EXPIRED',
        'CANCEL_RELEASE',
        'GRN_INBOUND',
        'RMA_RESTOCK',
        'OUTBOUND_RTV',
        'SHRINKAGE_WRITE_OFF',
        'ADJUSTMENT',
        'TRANSFER_IN_TRANSIT',
        'TRANSFER_OUT',
        'TRANSFER_IN',
        'IN_STORE_RESERVE_HOLD',
        'IN_STORE_RESERVE_RELEASE'
      )
    );
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_ledger_in_store_op
  ON inventory_ledger (warehouse_id, sku_id, reference_id, reason)
  WHERE reason IN ('IN_STORE_RESERVE_HOLD', 'IN_STORE_RESERVE_RELEASE')
    AND reference_id IS NOT NULL;

-- ==============================================================================
-- TryVibe Supplier Magic-Link Onboarding & Sample Proposals (100% Idempotent, 0 Seed Rows)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS supplier_portal_tokens (
  id UUID PRIMARY KEY,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  token_hash VARCHAR(128) UNIQUE NOT NULL,
  token_prefix VARCHAR(24) NOT NULL,
  expires_at TIMESTAMPTZ NULL,
  revoked_at TIMESTAMPTZ NULL,
  last_used_at TIMESTAMPTZ NULL,
  created_by VARCHAR(180) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_supplier_portal_tokens_supplier_revoked
  ON supplier_portal_tokens (supplier_id, revoked_at);

CREATE TABLE IF NOT EXISTS supplier_product_proposals (
  id UUID PRIMARY KEY,
  proposal_code VARCHAR(40) UNIQUE NOT NULL,
  supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  product_name VARCHAR(200) NOT NULL,
  category_id UUID NULL,
  category_slug VARCHAR(80) NOT NULL,
  fabric_composition VARCHAR(300) NULL,
  supplier_sku_code VARCHAR(80) NULL,
  proposed_unit_cost_vnd BIGINT NOT NULL CHECK (proposed_unit_cost_vnd > 0),
  moq INTEGER NOT NULL DEFAULT 10 CHECK (moq > 0),
  ready_stock_qty INTEGER NOT NULL DEFAULT 0 CHECK (ready_stock_qty >= 0),
  lead_time_days INTEGER NOT NULL DEFAULT 7 CHECK (lead_time_days > 0),
  price_tiers_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  colors_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  sizes_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  primary_image_url TEXT NULL,
  supplier_note TEXT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING_REVIEW'
    CHECK (status IN ('PENDING_REVIEW', 'APPROVED', 'REJECTED')),
  approved_product_id UUID NULL,
  review_note TEXT NULL,
  reviewed_by VARCHAR(180) NULL,
  reviewed_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_supplier_product_proposals_status_created
  ON supplier_product_proposals (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_supplier_product_proposals_supplier_created
  ON supplier_product_proposals (supplier_id, created_at DESC);

-- Clean legacy English "YaMe ... Partner A/C" supplier display names idempotently
UPDATE suppliers
SET name = 'Công ty TNHH Dệt Lụa Tơ Tằm Bảo Lộc Atelier (Dệt Kim Coolmax & Pique)',
    updated_at = NOW()
WHERE code = 'SUP-A-SILK'
  AND name LIKE 'YaMe %';

UPDATE suppliers
SET name = 'Công ty TNHH Thời Trang Dệt Kim Couture Sài Gòn (Giày Da, Phụ Kiện & Nước Hoa)',
    updated_at = NOW()
WHERE code = 'SUP-C-ATELIER'
  AND name LIKE 'YaMe %';

-- Backfill supplier_sku_catalog.product_id from stock_levels idempotently
UPDATE supplier_sku_catalog c
SET product_id = sl.product_id
FROM (
  SELECT DISTINCT ON (sku_id) sku_id, product_id
  FROM stock_levels
  WHERE product_id IS NOT NULL
) sl
WHERE c.sku_id = sl.sku_id
  AND c.product_id IS NULL;

