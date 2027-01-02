# Production Docker Secrets Provisioning (`infra/secrets/`)

`infra/docker-compose.prod.yml` intentionally contains **ZERO hardcoded default passwords**.
All production credentials are supplied via Docker `secrets:` mounted read-only under `/run/secrets/*` plus required environment variables in `.env.prod`.

> **SECURITY WARNING**: Never commit real secret files into Git! Only `.gitkeep` and this `README.md` are tracked; all other files in `infra/secrets/` are excluded from Docker build contexts via `.dockerignore`.

## Required Secret Files

Provision the following 7 files inside `infra/secrets/` (or point `ATELIER_SECRETS_DIR` to an encrypted host directory with `chmod 600` permissions):

| Secret Name | File Path | Purpose |
| --- | --- | --- |
| `postgres_password` | `infra/secrets/postgres_password.txt` | PostgreSQL 16 superuser password (`POSTGRES_PASSWORD_FILE`) |
| `redis_password` | `infra/secrets/redis_password.txt` | Redis 7 `requirepass` & Socket.io Redis Adapter auth |
| `rabbitmq_password` | `infra/secrets/rabbitmq_password.txt` | RabbitMQ AMQP broker password (`atelier_mq`) |
| `minio_secret_key` | `infra/secrets/minio_secret_key.txt` | MinIO S3 root password / secret key (`MINIO_ROOT_PASSWORD_FILE`) |
| `internal_service_secret` | `infra/secrets/internal_service_secret.txt` | Shared HMAC/internal header secret (`x-internal-secret`) across BFF & microservices |
| `meilisearch_master_key` | `infra/secrets/meilisearch_master_key.txt` | Meilisearch v1.11 master key (`MEILI_MASTER_KEY`, >= 16 bytes) |
| `jwt_private_key` | `infra/secrets/jwt_private_key.pem` | RS256/ES256 private signing key (PEM) for Auth & BFF JWT issuance |

## Quick Provisioning Example (Staging / Production Host)

```bash
umask 077
mkdir -p infra/secrets

openssl rand -base64 32 | tr -d '\n' > infra/secrets/postgres_password.txt
openssl rand -base64 32 | tr -d '\n' > infra/secrets/redis_password.txt
openssl rand -base64 32 | tr -d '\n' > infra/secrets/rabbitmq_password.txt
openssl rand -base64 32 | tr -d '\n' > infra/secrets/minio_secret_key.txt
openssl rand -base64 48 | tr -d '\n' > infra/secrets/internal_service_secret.txt
openssl rand -hex 32    | tr -d '\n' > infra/secrets/meilisearch_master_key.txt
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out infra/secrets/jwt_private_key.pem

chmod 600 infra/secrets/*.txt infra/secrets/*.pem
# Grant read-only group access to non-root `atelier` container user (UID/GID 1001) for Docker Compose file-secrets:
chgrp 1001 infra/secrets/*.txt infra/secrets/*.pem && chmod 640 infra/secrets/*.txt infra/secrets/*.pem

# Pre-create persistent bind-mount directories with matching container UIDs so `cap_drop: [ALL]` services never hit EACCES:
mkdir -p \
  .project-data/volumes/{atelier_pgdata,atelier_redisdata,atelier_meilidata,atelier_rmqdata/mnesia,atelier_miniodata,atelier_grafana,atelier_prometheus,atelier_loki,atelier_tempo} \
  .project-data/ai-models \
  .project-data/tmp/{ai-tryon-api,ai-tryon-worker,ai-tryon-gpu-worker}
chown -R 1001:1001 .project-data/tmp/{ai-tryon-api,ai-tryon-worker,ai-tryon-gpu-worker} .project-data/ai-models
chown -R 472:472   .project-data/volumes/atelier_grafana
chown -R 65534:65534 .project-data/volumes/atelier_prometheus
chown -R 10001:10001 .project-data/volumes/{atelier_loki,atelier_tempo}
```

## Isolated Per-Service PostgreSQL Passwords (Least-Privilege Rotation)

`infra/docker-compose.prod.yml` enforces strict Database-per-Service credential isolation:
- The PostgreSQL superuser secret (`postgres_password`) is mounted **ONLY** on `atelier-postgres` and never exposed to application containers.
- Each of the 10 isolated `svc_*` roles authenticates with its own mandatory `*_DB_PASSWORD` variable from `.env.prod`:

| Env Variable (`.env.prod`) | PostgreSQL Role | Isolated Database | Consumer Service(s) |
| --- | --- | --- | --- |
| `AUTH_DB_PASSWORD` | `svc_auth` | `auth_db` | `auth-customer` |
| `CATALOG_DB_PASSWORD` | `svc_catalog` | `catalog_db` | `catalog-lookbook` |
| `MEDIA_DB_PASSWORD` | `svc_media` | `media_db` | `media-pipeline` |
| `INVENTORY_DB_PASSWORD` | `svc_inventory` | `inventory_db` | `inventory` |
| `CART_DB_PASSWORD` | `svc_cart` | `cart_db` | `cart-outfit` |
| `ORDER_DB_PASSWORD` | `svc_order` | `order_db` | `order-rma` |
| `PAYMENT_DB_PASSWORD` | `svc_payment` | `payment_db` | `payment-promo` |
| `NOTIFY_DB_PASSWORD` | `svc_notify` | `notify_db` | `notify-review` |
| `TRYON_DB_PASSWORD` | `svc_tryon` | `tryon_db` | `ai-tryon-api`, `ai-tryon-worker` |
| `RAG_DB_PASSWORD` | `svc_rag` | `rag_vector_db` | `mcp-copilot`, `catalog-lookbook` (RAG) |

### 1. Generate 10 Unique URL-Safe Service Passwords into `.env.prod`

```bash
umask 077
for var in \
  AUTH_DB_PASSWORD \
  CATALOG_DB_PASSWORD \
  MEDIA_DB_PASSWORD \
  INVENTORY_DB_PASSWORD \
  CART_DB_PASSWORD \
  ORDER_DB_PASSWORD \
  PAYMENT_DB_PASSWORD \
  NOTIFY_DB_PASSWORD \
  TRYON_DB_PASSWORD \
  RAG_DB_PASSWORD; do
  printf '%s=%s\n' "$var" "$(openssl rand -hex 24)" >> .env.prod
done
chmod 600 .env.prod
```

### 1b. Populate Mandatory Production Application & Security Variables in `.env.prod`

In addition to the 10 `*_DB_PASSWORD` variables above, `infra/docker-compose.prod.yml` fails closed unless `.env.prod` explicitly defines non-default values for:

- **Infrastructure & Broker**: `POSTGRES_USER`, `REDIS_PASSWORD`, `RABBITMQ_USER`, `RABBITMQ_PASSWORD`, `MINIO_ROOT_USER`, `MINIO_SECRET_KEY`, `MEILISEARCH_MASTER_KEY`, `INTERNAL_SERVICE_SECRET`, `GRAFANA_ADMIN_PASSWORD` (when `--profile observability` is active).
- **Auth, JWT, MFA & Origins**: `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET` (distinct secrets), `MFA_ENCRYPTION_KEY`, `CORS_ALLOWED_ORIGINS` (e.g. `https://tryvibe.vn,https://admin.tryvibe.vn`), `PUBLIC_STOREFRONT_URL` (e.g. `https://tryvibe.vn`), `REVALIDATE_SECRET`, `GUEST_ORDER_TOKEN_SECRET`, `SMTP_HOST` (+ `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`).
- **Payments, Shipping & Vault**: `SEPAY_WEBHOOK_API_KEY`, `VIETQR_WEBHOOK_SECRET`, `VNPAY_WEBHOOK_SECRET`, `MOMO_WEBHOOK_SECRET`, `RECEIPT_HMAC_SECRET`, `HERO_PREVIEW_HMAC_SECRET`, `AGENCY_VAULT_ENCRYPTION_KEY` (>= 32 bytes), `GHN_WEBHOOK_SECRET`, `GHTK_WEBHOOK_SECRET`, `AHAMOVE_WEBHOOK_SECRET`, `VIETTELPOST_WEBHOOK_SECRET`.
- **AI Try-On & Chat Crypto**: `LOCAL_VTON_WORKER_SECRET`, `TRYON_TEMP_ENCRYPTION_KEY` (>= 32 bytes), `CHAT_PII_ENCRYPTION_KEY`, `CHAT_STORAGE_MASTER_KEY`, `CHAT_INTEGRITY_HMAC_SECRET`, `CHAT_BLIND_INDEX_SECRET` (each >= 32 bytes).

### 2. Rotate `svc_*` Role Passwords on Production Bootstrap

`infra/sql/init-isolated-dbs.sql` provisions all 10 databases, roles, and `REVOKE PUBLIC` locks with local dev defaults. Immediately after starting `atelier-postgres` on a fresh volume (before starting app containers), rotate every `svc_*` role to match `.env.prod`:

```bash
# Start PostgreSQL first so 01-init-isolated-dbs.sql completes
docker compose --env-file .env.prod -f infra/docker-compose.prod.yml up -d atelier-postgres

# Load .env.prod in a subshell and rotate all 10 isolated roles via psql format(%I, %L)
(
  set -a
  # shellcheck disable=SC1091
  source .env.prod
  set +a

  rotate_role() {
    role="$1"
    pw="$2"
    docker exec -i atelier-postgres psql -v ON_ERROR_STOP=1 -U "${POSTGRES_USER}" -d postgres \
      -v role="$role" -v pw="$pw" \
      -c "SELECT format('ALTER ROLE %I WITH PASSWORD %L', :'role', :'pw') \gexec"
  }

  rotate_role svc_auth      "$AUTH_DB_PASSWORD"
  rotate_role svc_catalog   "$CATALOG_DB_PASSWORD"
  rotate_role svc_media     "$MEDIA_DB_PASSWORD"
  rotate_role svc_inventory "$INVENTORY_DB_PASSWORD"
  rotate_role svc_cart      "$CART_DB_PASSWORD"
  rotate_role svc_order     "$ORDER_DB_PASSWORD"
  rotate_role svc_payment   "$PAYMENT_DB_PASSWORD"
  rotate_role svc_notify    "$NOTIFY_DB_PASSWORD"
  rotate_role svc_tryon     "$TRYON_DB_PASSWORD"
  rotate_role svc_rag       "$RAG_DB_PASSWORD"
)
```

## Launching the Production Stack

```bash
# Core production stack (15 app containers + 7 infra containers + NGINX TLS)
docker compose --env-file .env.prod -f infra/docker-compose.prod.yml up -d --build

# Production stack + Centralized Observability (OTel Collector, Tempo, Prometheus, Grafana)
docker compose --env-file .env.prod -f infra/docker-compose.prod.yml --profile observability up -d
```
