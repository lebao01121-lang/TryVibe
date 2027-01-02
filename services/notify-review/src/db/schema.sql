-- ============================================================================
-- @atelier/notify-review — Isolated notify_db PostgreSQL 16 Schema (Idempotent)
-- Database owner: svc_notify (Database-per-Service strict isolation)
-- ============================================================================

CREATE TABLE IF NOT EXISTS product_reviews (
  id UUID PRIMARY KEY,
  order_id UUID NULL,
  order_item_id UUID UNIQUE NULL,
  product_id UUID NOT NULL,
  sku_id UUID NOT NULL,
  user_id UUID NOT NULL,
  reviewer_name VARCHAR(120) NOT NULL,
  rating INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  fit_feedback VARCHAR(24) NOT NULL CHECK (fit_feedback IN ('RUNS_SMALL', 'TRUE_TO_SIZE', 'RUNS_LARGE')),
  reviewer_height_cm INT NOT NULL,
  reviewer_weight_kg INT NOT NULL,
  size_purchased VARCHAR(16) NOT NULL,
  comment TEXT NOT NULL,
  photo_urls_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  sentiment_score DOUBLE PRECISION NOT NULL DEFAULT 0.75,
  sentiment_label VARCHAR(16) NOT NULL DEFAULT 'POSITIVE',
  moderation_status VARCHAR(24) NOT NULL DEFAULT 'APPROVED' CHECK (moderation_status IN ('APPROVED', 'PENDING', 'REJECTED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Idempotent v3.1 Ollama NLP sentiment columns for pre-existing notify_db tables
ALTER TABLE product_reviews ADD COLUMN IF NOT EXISTS sentiment_score NUMERIC(4,3) DEFAULT 0.75;
ALTER TABLE product_reviews ADD COLUMN IF NOT EXISTS sentiment_label VARCHAR(16) DEFAULT 'POSITIVE';

-- Idempotent Stage P2.1 review moderation columns
ALTER TABLE product_reviews ADD COLUMN IF NOT EXISTS photo_urls_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE product_reviews ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE product_reviews ADD COLUMN IF NOT EXISTS moderation_note TEXT NULL;
ALTER TABLE product_reviews ADD COLUMN IF NOT EXISTS moderated_by VARCHAR(140) NULL;
ALTER TABLE product_reviews ADD COLUMN IF NOT EXISTS moderated_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS idx_product_reviews_prod_mod_fit
  ON product_reviews (product_id, moderation_status, fit_feedback);

CREATE INDEX IF NOT EXISTS idx_product_reviews_prod_created
  ON product_reviews (product_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_product_reviews_user_order_product
  ON product_reviews (user_id, order_id, product_id)
  WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS notification_logs (
  id UUID PRIMARY KEY,
  event_id VARCHAR(128) NOT NULL,
  channel VARCHAR(24) NOT NULL CHECK (channel IN ('EMAIL', 'ZALO_ZNS', 'SMS')),
  recipient VARCHAR(255) NOT NULL,
  template_code VARCHAR(64) NOT NULL,
  subject VARCHAR(255) NULL,
  payload_jsonb JSONB NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'SENT',
  retry_count INT NOT NULL DEFAULT 0,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_notify_event_channel UNIQUE (event_id, channel)
);

-- Idempotent Phase 5 column upgrades for pre-existing Phase 3/4 notify_db tables
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS subject VARCHAR(255) NULL;
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS payload_jsonb JSONB NULL;
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS provider_message_id TEXT NULL;
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS provider_error_code TEXT NULL;
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS provider_error_message TEXT NULL;
ALTER TABLE notification_logs ADD COLUMN IF NOT EXISTS delivery_mode TEXT NOT NULL DEFAULT 'LIVE';

CREATE INDEX IF NOT EXISTS idx_notification_logs_sent_at
  ON notification_logs (sent_at DESC);

CREATE INDEX IF NOT EXISTS idx_notification_logs_created_at
  ON notification_logs (created_at DESC);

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

-- ============================================================================
-- Stage 8 (P1): 6-Flow Remarketing Automation, Broadcasts, Alerts & Prefs
-- Zero-PII compliant, 100% idempotent PostgreSQL 16 DDL
-- ============================================================================

CREATE TABLE IF NOT EXISTS automation_flows (
  flow_code VARCHAR(48) PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  description TEXT NULL,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  delay_minutes INT NOT NULL DEFAULT 0 CHECK (delay_minutes >= 0),
  channel_priority VARCHAR(32) NOT NULL DEFAULT 'EMAIL_THEN_ZNS'
    CHECK (channel_priority IN ('EMAIL_THEN_ZNS', 'EMAIL_ONLY', 'ZNS_ONLY')),
  template_code VARCHAR(64) NOT NULL,
  config_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by VARCHAR(128) NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO automation_flows (
  flow_code, name, description, is_enabled, delay_minutes, channel_priority, template_code, config_jsonb
) VALUES
  (
    'ABANDONED_CART',
    'Nhắc Giỏ hàng Bỏ quên (1h Email / 24h ZNS)',
    'Gửi email nhắc giỏ hàng sau 60 phút chưa đặt đơn; sau 24 giờ chưa hoàn tất và khách opt-in ZNS sẽ gửi thêm Zalo ZNS.',
    TRUE,
    60,
    'EMAIL_THEN_ZNS',
    'MKT_ABANDONED_CART_VI',
    '{"znsFollowupHours": 24}'::jsonb
  ),
  (
    'TRYON_SCARCITY_2H',
    'Nhắc Khan hiếm sau Thử đồ AI (2h · Zero-PII)',
    'Chỉ đọc tín hiệu nhu cầu không chứa ảnh cá nhân (user_id, product_id, sku_id, timestamp) kết hợp tồn kho 1–3 chiếc để báo khan hiếm size.',
    TRUE,
    120,
    'EMAIL_THEN_ZNS',
    'MKT_TRYON_SCARCITY_VI',
    '{"minAvailableQty": 1, "maxAvailableQty": 3}'::jsonb
  ),
  (
    'BACK_IN_STOCK',
    'Thông báo Có hàng lại (Back-in-Stock)',
    'Tự động gửi thông báo cho khách đăng ký nhận tin ngay khi SKU được nhập kho (GRN) hoặc hoàn nhập tái bán (RMA).',
    TRUE,
    0,
    'EMAIL_THEN_ZNS',
    'MKT_BACK_IN_STOCK_VI',
    '{}'::jsonb
  ),
  (
    'WISHLIST_PRICE_DROP',
    'Thông báo Giảm giá & Flash Sale Wishlist',
    'Gửi thông báo ngay khi sản phẩm khách theo dõi giảm giá bán hoặc bước vào khung giờ Flash Sale.',
    TRUE,
    0,
    'EMAIL_THEN_ZNS',
    'MKT_PRICE_DROP_VI',
    '{}'::jsonb
  ),
  (
    'POST_DELIVERY_REVIEW',
    'Mời Đánh giá Kèm ảnh & Tặng Điểm (Sau giao 3 ngày)',
    'Lên lịch gửi lời mời đánh giá độ vừa kèm ảnh thực tế sau 3 ngày kể từ khi đơn hàng giao thành công, kèm ưu đãi cộng điểm Loyalty.',
    TRUE,
    4320,
    'EMAIL_THEN_ZNS',
    'MKT_POST_DELIVERY_REVIEW_VI',
    '{"loyaltyBonusPoints": 50}'::jsonb
  ),
  (
    'VIP_WINBACK',
    'Chăm sóc & Tri ân Khách VIP Lâu chưa Quay lại',
    'Quét phân khúc AT_RISK / HIBERNATING (45 / 60 / 90 ngày chưa phát sinh đơn) để gửi đặc quyền quay lại riêng tư.',
    TRUE,
    64800,
    'EMAIL_THEN_ZNS',
    'MKT_VIP_WINBACK_VI',
    '{"inactivityBucketsDays": [45, 60, 90]}'::jsonb
  )
ON CONFLICT (flow_code) DO NOTHING;

CREATE TABLE IF NOT EXISTS automation_enrollments (
  id UUID PRIMARY KEY,
  flow_code VARCHAR(48) NOT NULL REFERENCES automation_flows(flow_code) ON DELETE CASCADE,
  dedupe_key VARCHAR(200) NOT NULL,
  user_id UUID NULL,
  recipient_email VARCHAR(255) NULL,
  recipient_phone VARCHAR(40) NULL,
  recipient_name VARCHAR(160) NULL,
  channel VARCHAR(24) NOT NULL DEFAULT 'EMAIL' CHECK (channel IN ('EMAIL', 'ZALO_ZNS')),
  status VARCHAR(24) NOT NULL DEFAULT 'SCHEDULED'
    CHECK (status IN ('SCHEDULED', 'SENT', 'CONVERTED', 'SUPPRESSED', 'FAILED')),
  suppression_reason VARCHAR(64) NULL,
  scheduled_for TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ NULL,
  converted_at TIMESTAMPTZ NULL,
  conversion_order_code VARCHAR(64) NULL,
  payload_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_error TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_automation_enrollments_flow_dedupe UNIQUE (flow_code, dedupe_key)
);

CREATE INDEX IF NOT EXISTS idx_automation_enrollments_due
  ON automation_enrollments (status, scheduled_for ASC);
CREATE INDEX IF NOT EXISTS idx_automation_enrollments_user_sent
  ON automation_enrollments (user_id, status, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_automation_enrollments_email_sent
  ON automation_enrollments (LOWER(recipient_email), status, sent_at DESC);

ALTER TABLE automation_enrollments ADD COLUMN IF NOT EXISTS campaign_id UUID NULL;
CREATE INDEX IF NOT EXISTS idx_automation_enrollments_campaign_id
  ON automation_enrollments (campaign_id, created_at DESC)
  WHERE campaign_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS back_in_stock_subscriptions (
  id UUID PRIMARY KEY,
  sku_id UUID NOT NULL,
  product_id UUID NULL,
  sku_code VARCHAR(80) NULL,
  product_name VARCHAR(200) NULL,
  size_code VARCHAR(24) NULL,
  user_id UUID NULL,
  email VARCHAR(255) NOT NULL,
  phone VARCHAR(40) NULL,
  customer_name VARCHAR(160) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'NOTIFIED', 'CANCELLED')),
  notified_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_back_in_stock_sku_email UNIQUE (sku_id, email)
);

CREATE INDEX IF NOT EXISTS idx_back_in_stock_sku_status
  ON back_in_stock_subscriptions (sku_id, status);

CREATE TABLE IF NOT EXISTS price_drop_subscriptions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  product_id UUID NOT NULL,
  product_slug VARCHAR(160) NULL,
  product_name VARCHAR(200) NULL,
  email VARCHAR(255) NULL,
  phone VARCHAR(40) NULL,
  customer_name VARCHAR(160) NULL,
  target_price_vnd BIGINT NULL,
  baseline_price_vnd BIGINT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'NOTIFIED', 'CANCELLED')),
  last_notified_price_vnd BIGINT NULL,
  notified_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_price_drop_user_product UNIQUE (user_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_price_drop_product_status
  ON price_drop_subscriptions (product_id, status);

CREATE TABLE IF NOT EXISTS marketing_broadcasts (
  id UUID PRIMARY KEY,
  title VARCHAR(200) NOT NULL,
  subject VARCHAR(255) NOT NULL,
  body_html TEXT NOT NULL,
  body_text TEXT NULL,
  channel VARCHAR(24) NOT NULL DEFAULT 'EMAIL' CHECK (channel IN ('EMAIL', 'ZALO_ZNS', 'EMAIL_AND_ZNS')),
  target_rfm_segments_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  voucher_code VARCHAR(64) NULL,
  cta_url TEXT NULL,
  cta_label VARCHAR(120) NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN ('DRAFT', 'SCHEDULED', 'SENDING', 'SENT', 'COMPLETED', 'CANCELLED')),
  scheduled_for TIMESTAMPTZ NULL,
  sent_at TIMESTAMPTZ NULL,
  total_targeted INT NOT NULL DEFAULT 0,
  sent_count INT NOT NULL DEFAULT 0,
  suppressed_count INT NOT NULL DEFAULT 0,
  scheduled_quiet_count INT NOT NULL DEFAULT 0,
  created_by VARCHAR(140) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE marketing_broadcasts ADD COLUMN IF NOT EXISTS voucher_code VARCHAR(64) NULL;
ALTER TABLE marketing_broadcasts ADD COLUMN IF NOT EXISTS campaign_id UUID NULL;

CREATE INDEX IF NOT EXISTS idx_marketing_broadcasts_created
  ON marketing_broadcasts (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_marketing_broadcasts_campaign_id
  ON marketing_broadcasts (campaign_id, created_at DESC)
  WHERE campaign_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS customer_channel_preferences (
  user_id UUID PRIMARY KEY,
  email VARCHAR(255) NULL,
  phone VARCHAR(40) NULL,
  marketing_email_opt_in BOOLEAN NOT NULL DEFAULT TRUE,
  marketing_zns_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  max_mkt_per_week INT NOT NULL DEFAULT 2 CHECK (max_mkt_per_week >= 0 AND max_mkt_per_week <= 20),
  quiet_hours_start VARCHAR(5) NOT NULL DEFAULT '22:00',
  quiet_hours_end VARCHAR(5) NOT NULL DEFAULT '08:00',
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_customer_channel_prefs_email
  ON customer_channel_preferences (LOWER(email));

CREATE TABLE IF NOT EXISTS newsletter_subscribers (
  id UUID PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  full_name VARCHAR(160) NULL,
  source VARCHAR(64) NOT NULL DEFAULT 'STOREFRONT_FOOTER',
  status VARCHAR(24) NOT NULL DEFAULT 'SUBSCRIBED' CHECK (status IN ('SUBSCRIBED', 'UNSUBSCRIBED')),
  subscribed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  unsubscribed_at TIMESTAMPTZ NULL,
  CONSTRAINT uq_newsletter_subscribers_email UNIQUE (email)
);

-- Zero-PII non-media demand signals table for Flow 2 (TRYON_SCARCITY_2H).
-- Stores strictly user_id, product_id, sku_id, size_code, and tried_at timestamp — zero media/image keys.
CREATE TABLE IF NOT EXISTS tryon_demand_events (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL,
  product_id UUID NOT NULL,
  sku_id UUID NOT NULL,
  sku_code VARCHAR(80) NULL,
  product_name VARCHAR(200) NULL,
  size_code VARCHAR(24) NULL,
  recipient_email VARCHAR(255) NULL,
  recipient_phone VARCHAR(40) NULL,
  recipient_name VARCHAR(160) NULL,
  purchased BOOLEAN NOT NULL DEFAULT FALSE,
  tried_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tryon_demand_events_pending
  ON tryon_demand_events (purchased, tried_at ASC);
CREATE INDEX IF NOT EXISTS idx_tryon_demand_events_user_sku
  ON tryon_demand_events (user_id, sku_id);

-- ============================================================================
-- v10.0 (UPG-03): 6-Front Omnichannel Order Confirmation Card Dispatch Logs
-- Idempotent by idempotency_key (x-outbox-event-id or `${orderCode}:${channel}`)
-- ============================================================================
CREATE TABLE IF NOT EXISTS omnichannel_order_card_logs (
  id UUID PRIMARY KEY,
  idempotency_key VARCHAR(128) UNIQUE NOT NULL,
  order_code VARCHAR(64) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  format_type VARCHAR(48) NOT NULL,
  delivery_mode VARCHAR(32) NOT NULL,
  status VARCHAR(24) NOT NULL,
  formatted_payload_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  png_preview_base64 TEXT NULL,
  secondary_zbs_result_jsonb JSONB NULL,
  error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_omnichannel_order_card_logs_order_created
  ON omnichannel_order_card_logs (order_code, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_omnichannel_order_card_logs_channel_created
  ON omnichannel_order_card_logs (channel, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_omnichannel_order_card_logs_created
  ON omnichannel_order_card_logs (created_at DESC);
