#!/bin/sh
# =============================================================================
# Fashion Atelier AI Platform (v9.0) - Production Secrets PostgreSQL Init Script
# Engine: PostgreSQL 16 (pgvector/pgvector:pg16)
# Mount at /docker-entrypoint-initdb.d/01-init-isolated-dbs.sh (production/Vault)
#
# Security guarantees:
#   - ZERO hardcoded default passwords anywhere in this script.
#   - Reads per-service DB passwords strictly from:
#       1) <SVC>_DB_PASSWORD_FILE (Vault / Docker secret file override)
#       2) ${ATELIER_RUN_SECRETS_DIR:-/run/secrets}/<svc>_db_password
#       3) Required environment variable <SVC>_DB_PASSWORD
#   - Fails closed (non-zero exit) BEFORE modifying PostgreSQL if ANY of the
#     10 required per-service credentials is missing or empty.
#   - Uses psql format(%I, %L) via bound variables (-v role=... -v pw=...) so
#     passwords with special characters are safely quoted and never echoed.
#   - Creates all 10 isolated logical databases, 10 least-privilege svc_* roles
#     (NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT), REVOKE PUBLIC locks on
#     every database & public schema, pgvector extensions, and rag_documents
#     schema/indexes matching infra/sql/init-isolated-dbs.sql.
# =============================================================================

set -eu

SECRETS_DIR="${ATELIER_RUN_SECRETS_DIR:-/run/secrets}"
PG_SUPERUSER="${POSTGRES_USER:-postgres}"
PG_INIT_DB="${POSTGRES_DB:-postgres}"

read_required_secret() {
  var_name="$1"
  file_var_name="$2"
  default_secret_filename="$3"

  eval "explicit_file=\${${file_var_name}:-}"
  secret_val=""

  if [ -n "$explicit_file" ]; then
    if [ ! -r "$explicit_file" ]; then
      printf '[FATAL] Secret file configured via %s is not readable: %s\n' "$file_var_name" "$explicit_file" >&2
      exit 1
    fi
    secret_val="$(tr -d '\r\n' < "$explicit_file")"
  elif [ -r "${SECRETS_DIR}/${default_secret_filename}" ]; then
    secret_val="$(tr -d '\r\n' < "${SECRETS_DIR}/${default_secret_filename}")"
  else
    eval "secret_val=\${${var_name}:-}"
  fi

  if [ -z "$secret_val" ]; then
    printf '[FATAL] Missing required DB secret for %s: provide %s, %s/%s, or env %s (hardcoded defaults are forbidden).\n' \
      "$var_name" "$file_var_name" "$SECRETS_DIR" "$default_secret_filename" "$var_name" >&2
    exit 1
  fi

  printf '%s' "$secret_val"
}

run_psql() {
  target_db="$1"
  shift
  psql -v ON_ERROR_STOP=1 --username "$PG_SUPERUSER" --dbname "$target_db" "$@"
}

# -----------------------------------------------------------------------------
# 0. Fail-closed validation: resolve ALL 10 per-service DB secrets upfront
# -----------------------------------------------------------------------------
AUTH_PW="$(read_required_secret AUTH_DB_PASSWORD AUTH_DB_PASSWORD_FILE auth_db_password)"
CATALOG_PW="$(read_required_secret CATALOG_DB_PASSWORD CATALOG_DB_PASSWORD_FILE catalog_db_password)"
MEDIA_PW="$(read_required_secret MEDIA_DB_PASSWORD MEDIA_DB_PASSWORD_FILE media_db_password)"
INVENTORY_PW="$(read_required_secret INVENTORY_DB_PASSWORD INVENTORY_DB_PASSWORD_FILE inventory_db_password)"
CART_PW="$(read_required_secret CART_DB_PASSWORD CART_DB_PASSWORD_FILE cart_db_password)"
ORDER_PW="$(read_required_secret ORDER_DB_PASSWORD ORDER_DB_PASSWORD_FILE order_db_password)"
PAYMENT_PW="$(read_required_secret PAYMENT_DB_PASSWORD PAYMENT_DB_PASSWORD_FILE payment_db_password)"
NOTIFY_PW="$(read_required_secret NOTIFY_DB_PASSWORD NOTIFY_DB_PASSWORD_FILE notify_db_password)"
TRYON_PW="$(read_required_secret TRYON_DB_PASSWORD TRYON_DB_PASSWORD_FILE tryon_db_password)"
RAG_PW="$(read_required_secret RAG_DB_PASSWORD RAG_DB_PASSWORD_FILE rag_db_password)"

# -----------------------------------------------------------------------------
# 1. Provision 10 least-privilege svc_* roles idempotently (safe %I/%L quoting)
# -----------------------------------------------------------------------------
provision_role() {
  role_name="$1"
  role_pw="$2"

  run_psql "$PG_INIT_DB" -v role="$role_name" -v pw="$role_pw" <<'SQL'
SELECT format(
  CASE
    WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role')
      THEN 'ALTER ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT'
    ELSE 'CREATE ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT'
  END,
  :'role',
  :'pw'
) \gexec
SQL
}

provision_role svc_auth      "$AUTH_PW"
provision_role svc_catalog   "$CATALOG_PW"
provision_role svc_media     "$MEDIA_PW"
provision_role svc_inventory "$INVENTORY_PW"
provision_role svc_cart      "$CART_PW"
provision_role svc_order     "$ORDER_PW"
provision_role svc_payment   "$PAYMENT_PW"
provision_role svc_notify    "$NOTIFY_PW"
provision_role svc_tryon     "$TRYON_PW"
provision_role svc_rag       "$RAG_PW"

# Clear plaintext secret variables from shell memory as soon as roles are set
unset AUTH_PW CATALOG_PW MEDIA_PW INVENTORY_PW CART_PW ORDER_PW PAYMENT_PW NOTIFY_PW TRYON_PW RAG_PW

# -----------------------------------------------------------------------------
# 2. Provision 10 isolated logical databases + strict DB & schema isolation
# -----------------------------------------------------------------------------
run_psql "$PG_INIT_DB" -c "REVOKE ALL ON DATABASE postgres FROM PUBLIC;"

provision_isolated_db() {
  db_name="$1"
  owner_role="$2"
  install_pgvector="$3"

  run_psql "$PG_INIT_DB" -v db="$db_name" -v role="$owner_role" <<'SQL'
SELECT format('CREATE DATABASE %I OWNER %I ENCODING ''UTF8''', :'db', :'role')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec

SELECT format('ALTER DATABASE %I OWNER TO %I', :'db', :'role') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SELECT format('GRANT CONNECT, TEMP ON DATABASE %I TO %I', :'db', :'role') \gexec
SQL

  if [ "$install_pgvector" = "yes" ]; then
    run_psql "$db_name" -c "CREATE EXTENSION IF NOT EXISTS vector;"
  fi

  run_psql "$db_name" -v role="$owner_role" <<'SQL'
REVOKE ALL ON SCHEMA public FROM PUBLIC;
SELECT format('ALTER SCHEMA public OWNER TO %I', :'role') \gexec
SELECT format('GRANT ALL ON SCHEMA public TO %I', :'role') \gexec
SELECT format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC', :'role') \gexec
SQL
}

provision_isolated_db auth_db       svc_auth      no
provision_isolated_db catalog_db    svc_catalog   yes
provision_isolated_db media_db      svc_media     no
provision_isolated_db inventory_db  svc_inventory no
provision_isolated_db cart_db       svc_cart      no
provision_isolated_db order_db      svc_order     no
provision_isolated_db payment_db    svc_payment   no
provision_isolated_db notify_db     svc_notify    no
provision_isolated_db tryon_db      svc_tryon     no
provision_isolated_db rag_vector_db svc_rag       yes

# -----------------------------------------------------------------------------
# 3. Provision rag_vector_db HNSW & Versioning Schema (parity with SQL init)
# -----------------------------------------------------------------------------
run_psql rag_vector_db <<'SQL'
SET ROLE svc_rag;

CREATE TABLE IF NOT EXISTS rag_documents (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL DEFAULT 'general',
  category TEXT NOT NULL DEFAULT 'general',
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_uri TEXT NOT NULL DEFAULT '',
  metadata_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  embedding vector(768) NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by TEXT NOT NULL DEFAULT 'system',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  parent_doc_id TEXT,
  chunk_index INTEGER NOT NULL DEFAULT 0,
  embedding_status TEXT NOT NULL DEFAULT 'EMBEDDED',
  embedding_model TEXT NOT NULL DEFAULT 'nomic-embed-text'
);

ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'general';
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS version INTEGER DEFAULT 1;
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE;
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS updated_by TEXT DEFAULT 'system';
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS parent_doc_id TEXT;
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS chunk_index INTEGER DEFAULT 0;
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS embedding_status TEXT DEFAULT 'EMBEDDED';
ALTER TABLE rag_documents ADD COLUMN IF NOT EXISTS embedding_model TEXT DEFAULT 'nomic-embed-text';

CREATE INDEX IF NOT EXISTS idx_rag_documents_active_category
  ON rag_documents (is_active, category, domain);

CREATE INDEX IF NOT EXISTS idx_rag_documents_parent_chunk
  ON rag_documents (parent_doc_id, chunk_index);

CREATE INDEX IF NOT EXISTS idx_rag_documents_embedding_hnsw
  ON rag_documents
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_rag_documents_fts_simple
  ON rag_documents
  USING gin (to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(content, '')));

RESET ROLE;
SQL

printf '[OK] Provisioned 10 isolated PostgreSQL databases and least-privilege svc_* roles from Vault/Docker secrets.\n'
