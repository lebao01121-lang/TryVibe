-- ==============================================================================
-- Fashion Atelier AI Platform (v3.0) — Auth & Customer Service Isolated Schema
-- Database: auth_db (svc_auth)
-- Idempotent migration script (PostgreSQL 16 / PGlite compatible)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  phone VARCHAR(32) UNIQUE,
  password_hash TEXT NOT NULL,
  full_name VARCHAR(160) NOT NULL,
  avatar_url TEXT,
  status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE'
    CHECK (status IN ('ACTIVE', 'LOCKED', 'PENDING')),
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  permission_version INTEGER NOT NULL DEFAULT 1,
  loyalty_tier VARCHAR(24) NOT NULL DEFAULT 'MEMBER'
    CHECK (loyalty_tier IN ('SLEEPING', 'MEMBER', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'DIAMOND')),
  cod_trust_score INTEGER NOT NULL DEFAULT 100,
  supplier_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_provider VARCHAR(24) NOT NULL DEFAULT 'LOCAL';
ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth DATE NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code VARCHAR(32) NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by_user_id UUID NULL;
ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_email_opt_in BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_zns_opt_in BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_referral_code_unique
  ON users (referral_code)
  WHERE referral_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS user_oauth_accounts (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider VARCHAR(24) NOT NULL CHECK (provider IN ('GOOGLE', 'GITHUB')),
  provider_account_id VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  avatar_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (provider, provider_account_id),
  UNIQUE (user_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_user_oauth_accounts_user_provider
  ON user_oauth_accounts (user_id, provider);

CREATE TABLE IF NOT EXISTS roles (
  id UUID PRIMARY KEY,
  code VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(120) NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS permissions (
  id UUID PRIMARY KEY,
  code VARCHAR(120) NOT NULL UNIQUE,
  domain VARCHAR(64) NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id UUID NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS user_roles (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, role_id)
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_token_hash VARCHAR(64) NOT NULL UNIQUE,
  token_family_id UUID NOT NULL,
  csrf_token VARCHAR(128),
  last_access_jti VARCHAR(128),
  device_info TEXT,
  ip_address VARCHAR(64),
  mfa_verified BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS csrf_token VARCHAR(128);
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS last_access_jti VARCHAR(128);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_revoked_exp
  ON auth_sessions (user_id, revoked, expires_at);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_family
  ON auth_sessions (token_family_id);

CREATE TABLE IF NOT EXISTS two_factor_auth (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  method VARCHAR(24) NOT NULL CHECK (method IN ('TOTP', 'EMAIL_OTP')),
  totp_secret_encrypted TEXT,
  recovery_codes_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  verified_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS customer_addresses (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_name VARCHAR(120) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  province_code VARCHAR(32) NOT NULL,
  province_name VARCHAR(120) NOT NULL,
  district_code VARCHAR(32) NOT NULL,
  district_name VARCHAR(120) NOT NULL,
  ward_code VARCHAR(32) NOT NULL,
  ward_name VARCHAR(120) NOT NULL,
  street_line VARCHAR(255) NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_customer_addresses_user
  ON customer_addresses (user_id, is_default DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS customer_body_profiles (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  height_cm DOUBLE PRECISION NOT NULL,
  weight_kg DOUBLE PRECISION NOT NULL,
  bust_cm DOUBLE PRECISION,
  waist_cm DOUBLE PRECISION,
  hip_cm DOUBLE PRECISION,
  shoulder_cm DOUBLE PRECISION,
  fit_preference VARCHAR(24) NOT NULL DEFAULT 'REGULAR'
    CHECK (fit_preference IN ('SLIM', 'REGULAR', 'RELAXED')),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE customer_body_profiles ADD COLUMN IF NOT EXISTS chest_cm DOUBLE PRECISION;
ALTER TABLE customer_body_profiles ADD COLUMN IF NOT EXISTS foot_length_cm DOUBLE PRECISION;

CREATE TABLE IF NOT EXISTS tryon_quotas (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  daily_limit INTEGER NOT NULL DEFAULT 5,
  used_today INTEGER NOT NULL DEFAULT 0,
  reset_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '1 day')
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY,
  actor_id UUID,
  actor_email VARCHAR(255),
  actor_type VARCHAR(24) NOT NULL CHECK (actor_type IN ('USER', 'AI_COPILOT', 'SYSTEM')),
  action VARCHAR(120) NOT NULL,
  resource_type VARCHAR(120) NOT NULL,
  resource_id VARCHAR(128),
  before_jsonb JSONB,
  after_jsonb JSONB,
  metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  correlation_id VARCHAR(128),
  ip_address VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_type VARCHAR(32) NOT NULL DEFAULT 'USER';
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_email VARCHAR(255);
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_actor_action
  ON audit_logs (created_at DESC, actor_type, action);

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS chain_seq BIGINT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS prev_hash VARCHAR(64);
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS entry_hash VARCHAR(64);
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS hash_version SMALLINT NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS idx_audit_logs_chain_seq
  ON audit_logs (chain_seq)
  WHERE chain_seq IS NOT NULL;

CREATE TABLE IF NOT EXISTS audit_log_chain_head (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  last_seq BIGINT NOT NULL DEFAULT 0,
  last_hash VARCHAR(64) NOT NULL
);

INSERT INTO audit_log_chain_head (id, last_seq, last_hash)
VALUES (1, 0, '0000000000000000000000000000000000000000000000000000000000000000')
ON CONFLICT (id) DO NOTHING;

CREATE OR REPLACE FUNCTION prevent_audit_logs_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is strictly append-only (UPDATE/DELETE forbidden)';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_logs_append_only ON audit_logs;
CREATE TRIGGER trg_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_logs_mutation();

-- ==============================================================================
-- Stage 8 (P1): Loyalty Wallet, Point Ledger, RFM Segmentation & Server Wishlist
-- ==============================================================================

CREATE TABLE IF NOT EXISTS loyalty_wallets (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  available_points INTEGER NOT NULL DEFAULT 0 CHECK (available_points >= 0),
  pending_points INTEGER NOT NULL DEFAULT 0 CHECK (pending_points >= 0),
  lifetime_earned_points INTEGER NOT NULL DEFAULT 0 CHECK (lifetime_earned_points >= 0),
  lifetime_spent_points INTEGER NOT NULL DEFAULT 0 CHECK (lifetime_spent_points >= 0),
  lifetime_spend_vnd BIGINT NOT NULL DEFAULT 0 CHECK (lifetime_spend_vnd >= 0),
  rolling_12m_spend_vnd BIGINT NOT NULL DEFAULT 0 CHECK (rolling_12m_spend_vnd >= 0),
  vip_discount_pct INTEGER NOT NULL DEFAULT 5 CHECK (vip_discount_pct BETWEEN 5 AND 15),
  current_tier VARCHAR(24) NOT NULL DEFAULT 'MEMBER'
    CHECK (current_tier IN ('SLEEPING', 'MEMBER', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'DIAMOND')),
  tier_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  birthday_voucher_year INTEGER NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE loyalty_wallets ADD COLUMN IF NOT EXISTS rolling_12m_spend_vnd BIGINT NOT NULL DEFAULT 0;
ALTER TABLE loyalty_wallets ADD COLUMN IF NOT EXISTS vip_discount_pct INTEGER NOT NULL DEFAULT 5;
ALTER TABLE users ALTER COLUMN loyalty_tier SET DEFAULT 'MEMBER';
ALTER TABLE loyalty_wallets ALTER COLUMN current_tier SET DEFAULT 'MEMBER';

DO $$
BEGIN
  ALTER TABLE users DROP CONSTRAINT IF EXISTS users_loyalty_tier_check;
  UPDATE users SET loyalty_tier = 'MEMBER' WHERE loyalty_tier = 'BRONZE';
  ALTER TABLE users ADD CONSTRAINT users_loyalty_tier_check
    CHECK (loyalty_tier IN ('SLEEPING', 'MEMBER', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'DIAMOND'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$
BEGIN
  ALTER TABLE loyalty_wallets DROP CONSTRAINT IF EXISTS loyalty_wallets_current_tier_check;
  UPDATE loyalty_wallets SET current_tier = 'MEMBER' WHERE current_tier = 'BRONZE';
  ALTER TABLE loyalty_wallets ADD CONSTRAINT loyalty_wallets_current_tier_check
    CHECK (current_tier IN ('SLEEPING', 'MEMBER', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'DIAMOND'));
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS loyalty_point_ledger (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tx_type VARCHAR(32) NOT NULL
    CHECK (tx_type IN (
      'EARN_ORDER',
      'EARN_REVIEW',
      'EARN_REFERRAL',
      'REDEEM_CHECKOUT',
      'CLAWBACK_RMA',
      'EXPIRE',
      'ADMIN_ADJUST'
    )),
  points_delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  order_id UUID NULL,
  order_code VARCHAR(64) NULL,
  reference_id VARCHAR(128) NULL,
  idempotency_key VARCHAR(160) NOT NULL UNIQUE,
  note TEXT NULL,
  metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  expires_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_loyalty_point_ledger_user_created
  ON loyalty_point_ledger (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_loyalty_point_ledger_order_code
  ON loyalty_point_ledger (order_code)
  WHERE order_code IS NOT NULL;

CREATE OR REPLACE FUNCTION prevent_loyalty_point_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'loyalty_point_ledger is strictly append-only (UPDATE/DELETE forbidden)';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_loyalty_point_ledger_append_only ON loyalty_point_ledger;
CREATE TRIGGER trg_loyalty_point_ledger_append_only
  BEFORE UPDATE OR DELETE ON loyalty_point_ledger
  FOR EACH ROW
  EXECUTE FUNCTION prevent_loyalty_point_ledger_mutation();

CREATE TABLE IF NOT EXISTS customer_rfm_snapshots (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  recency_days INTEGER NOT NULL DEFAULT 999 CHECK (recency_days >= 0),
  frequency_count INTEGER NOT NULL DEFAULT 0 CHECK (frequency_count >= 0),
  monetary_vnd BIGINT NOT NULL DEFAULT 0 CHECK (monetary_vnd >= 0),
  r_score SMALLINT NOT NULL CHECK (r_score BETWEEN 1 AND 5),
  f_score SMALLINT NOT NULL CHECK (f_score BETWEEN 1 AND 5),
  m_score SMALLINT NOT NULL CHECK (m_score BETWEEN 1 AND 5),
  rfm_segment VARCHAR(32) NOT NULL
    CHECK (rfm_segment IN ('CHAMPIONS', 'LOYAL', 'POTENTIAL', 'AT_RISK', 'HIBERNATING', 'NEW_VIP')),
  last_order_at TIMESTAMPTZ NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_customer_rfm_snapshots_segment
  ON customer_rfm_snapshots (rfm_segment, monetary_vnd DESC);

CREATE TABLE IF NOT EXISTS customer_wishlists (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id UUID NOT NULL,
  preferred_sku_id UUID NULL,
  price_at_save_vnd BIGINT NOT NULL DEFAULT 0 CHECK (price_at_save_vnd >= 0),
  product_name VARCHAR(255) NULL,
  product_slug VARCHAR(255) NULL,
  image_url TEXT NULL,
  price_drop_alert_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, product_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_wishlists_user_created
  ON customer_wishlists (user_id, created_at DESC);

-- ==============================================================================
-- No-Code Agency Account & Integration Hub (AES-256-GCM Vault & Staff Handover)
-- ==============================================================================

ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ NULL;

CREATE TABLE IF NOT EXISTS agency_system_settings (
  setting_group VARCHAR(64) PRIMARY KEY,
  encrypted_payload TEXT NOT NULL,
  payload_iv VARCHAR(64) NOT NULL,
  payload_auth_tag VARCHAR(64) NOT NULL,
  key_salt VARCHAR(64) NOT NULL,
  key_version SMALLINT NOT NULL DEFAULT 1,
  public_summary_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_verified_at TIMESTAMPTZ NULL,
  last_verify_ok BOOLEAN NULL,
  updated_by_user_id UUID NULL REFERENCES users(id) ON DELETE SET NULL,
  updated_by_email VARCHAR(255) NULL,
  version_seq BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE OR REPLACE VIEW agency_runtime_configs AS
SELECT * FROM agency_system_settings;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'svc_auth') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON agency_runtime_configs TO svc_auth;
  END IF;
END $$;
