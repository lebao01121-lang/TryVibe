import crypto from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  ATELIER_EVENTS_EXCHANGE,
  AmqpEventBusClient,
  resolveDefaultDlqQueue,
} from './amqp-client';
import type { AtelierDbClient, AtelierDbExecutor, AtelierQueryResult } from './pg-client';

export const DEFAULT_OUTBOX_BACKOFF_MS: readonly number[] = [2_000, 10_000, 30_000] as const;
export const DEFAULT_OUTBOX_MAX_RETRIES = 5 as const;

/**
 * Standard idempotent PostgreSQL 16 + PGlite DDL for transactional `outbox_events`
 * and composite-key `processed_events (consumer_group, event_id)`.
 *
 * Safe to run repeatedly on BOTH brand-new databases AND pre-existing `.local-pgdata`
 * service databases (automatically upgrades legacy `outbox_events` and single-column
 * `processed_events(event_id)` primary keys without losing existing rows).
 */
export const OUTBOX_AND_PROCESSED_EVENTS_DDL_SQL = `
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
`;

export interface SqlQueryable {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: unknown[]; rowCount?: number | null }>;
}

export type OutboxDbLike =
  | AtelierDbClient
  | Pick<Pool, 'query' | 'connect'>
  | {
      query(
        sql: string,
        params?: unknown[],
      ): Promise<{ rows: unknown[]; rowCount?: number | null }>;
      exec?(sql: string): Promise<void>;
      transaction<T>(fn: (tx: AtelierDbExecutor) => Promise<T>): Promise<T>;
    };

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

function toDbExecutor(client: PoolClient): AtelierDbExecutor {
  return {
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: unknown[],
    ): Promise<AtelierQueryResult<T>> {
      const res = await client.query(sql, params);
      const rows = res.rows as T[];
      return { rows, rowCount: res.rowCount ?? rows.length };
    },
    async exec(sql: string): Promise<void> {
      await client.query(sql);
    },
  };
}

async function runInTransaction<T>(
  db: OutboxDbLike,
  fn: (tx: AtelierDbExecutor) => Promise<T>,
): Promise<T> {
  if ('transaction' in db && typeof db.transaction === 'function') {
    return db.transaction(fn);
  }
  if ('connect' in db && typeof db.connect === 'function') {
    const client = await db.connect();
    let releaseError: Error | undefined;
    try {
      await client.query('BEGIN');
      const result = await fn(toDbExecutor(client));
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackErr) {
        releaseError =
          rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }
  throw new Error(
    'Unsupported database handle: expected AtelierDbClient (with transaction()) or pg.Pool (with connect()).',
  );
}

/**
 * Executes `OUTBOX_AND_PROCESSED_EVENTS_DDL_SQL` idempotently on either an `AtelierDbClient`
 * (Postgres / PGlite) or a raw `pg.Pool`.
 */
export async function ensureOutboxAndProcessedEventsSchema(db: OutboxDbLike): Promise<void> {
  if ('exec' in db && typeof db.exec === 'function') {
    await db.exec(OUTBOX_AND_PROCESSED_EVENTS_DDL_SQL);
    return;
  }
  await (db as SqlQueryable).query(OUTBOX_AND_PROCESSED_EVENTS_DDL_SQL);
}

export interface InsertOutboxEventInput {
  eventId?: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  routingKey: string;
  payload: Record<string, unknown>;
  correlationId?: string;
  traceparent?: string | null;
  nextRetryAt?: Date | string;
}

export interface InsertedOutboxEvent {
  id: string;
  eventId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  routingKey: string;
  correlationId: string;
  traceparent: string | null;
}

/**
 * Inserts a domain event into `outbox_events` inside the caller's existing SQL transaction.
 * Guarantees atomicity between business state mutations and asynchronous event dispatch.
 */
export async function insertOutboxEvent(
  queryable: SqlQueryable,
  input: InsertOutboxEventInput,
): Promise<InsertedOutboxEvent> {
  const providedEventId = input.eventId?.trim();
  const id = providedEventId && isUuid(providedEventId) ? providedEventId : crypto.randomUUID();
  const eventId = providedEventId && providedEventId.length > 0 ? providedEventId : id;
  const correlationId = input.correlationId?.trim() || eventId;
  const traceparent = input.traceparent?.trim() || null;
  const nextRetryAtIso =
    input.nextRetryAt instanceof Date
      ? input.nextRetryAt.toISOString()
      : typeof input.nextRetryAt === 'string' && input.nextRetryAt.trim().length > 0
        ? input.nextRetryAt.trim()
        : null;

  const payloadJson = JSON.stringify(input.payload ?? {});

  if (nextRetryAtIso) {
    await queryable.query(
      `INSERT INTO outbox_events (
         id, event_id, event_name, event_type, routing_key,
         aggregate_type, aggregate_id, correlation_id,
         payload_jsonb, published, published_at, retry_count,
         next_retry_at, traceparent
       )
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, FALSE, NULL, 0, $10::timestamptz, $11)`,
      [
        id,
        eventId,
        input.eventType,
        input.eventType,
        input.routingKey,
        input.aggregateType,
        input.aggregateId,
        correlationId,
        payloadJson,
        nextRetryAtIso,
        traceparent,
      ],
    );
  } else {
    await queryable.query(
      `INSERT INTO outbox_events (
         id, event_id, event_name, event_type, routing_key,
         aggregate_type, aggregate_id, correlation_id,
         payload_jsonb, published, published_at, retry_count,
         next_retry_at, traceparent
       )
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, FALSE, NULL, 0, NOW(), $10)`,
      [
        id,
        eventId,
        input.eventType,
        input.eventType,
        input.routingKey,
        input.aggregateType,
        input.aggregateId,
        correlationId,
        payloadJson,
        traceparent,
      ],
    );
  }

  return {
    id,
    eventId,
    aggregateType: input.aggregateType,
    aggregateId: input.aggregateId,
    eventType: input.eventType,
    routingKey: input.routingKey,
    correlationId,
    traceparent,
  };
}

/**
 * Attempts to claim `(consumerGroup, eventId)` in `processed_events` inside the caller's
 * active SQL transaction.
 *
 * Returns `true` on first claim (caller should execute side-effects), or `false` if already
 * processed (caller must skip to guarantee strict idempotency).
 */
export async function tryClaimProcessedEvent(
  client: SqlQueryable,
  consumerGroup: string,
  eventId: string,
): Promise<boolean> {
  const res = await client.query(
    `INSERT INTO processed_events (consumer_group, event_id)
     VALUES ($1, $2)
     ON CONFLICT (consumer_group, event_id) DO NOTHING
     RETURNING event_id`,
    [consumerGroup, eventId],
  );
  return Array.isArray(res.rows) && res.rows.length > 0;
}

export interface IdempotentConsumeResult<T> {
  processed: boolean;
  duplicate: boolean;
  result?: T;
}

/**
 * Runs `tryClaimProcessedEvent` and `handler(tx)` inside a SINGLE PostgreSQL transaction:
 * - Duplicate deliveries return `{ processed: false, duplicate: true }` without invoking `handler`.
 * - Errors thrown by `handler` roll back both business writes AND the `processed_events` claim
 *   so the broker can safely retry without losing the event.
 */
export async function consumeEventIdempotently<T = void>(
  pool: OutboxDbLike,
  consumerGroup: string,
  eventId: string,
  handler: (tx: AtelierDbExecutor) => Promise<T>,
): Promise<IdempotentConsumeResult<T>> {
  return runInTransaction(pool, async (tx) => {
    const claimed = await tryClaimProcessedEvent(tx, consumerGroup, eventId);
    if (!claimed) {
      return { processed: false, duplicate: true };
    }
    const result = await handler(tx);
    return { processed: true, duplicate: false, result };
  });
}

export interface OutboxPublishMessage {
  id: string;
  eventId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  routingKey: string;
  correlationId: string;
  payload: Record<string, unknown>;
  traceparent: string | null;
  retryCount: number;
  createdAt: string;
}

export type OutboxPublishFn = (
  message: OutboxPublishMessage,
  options: { exchange: string; routingKey: string },
) => Promise<void>;

export type OutboxDlqPublishFn = (
  dlqQueue: string,
  message: OutboxPublishMessage,
  errorMessage: string,
) => Promise<void>;

export interface OutboxFlushResult {
  claimed: number;
  published: number;
  retried: number;
  deadLettered: number;
}

export interface OutboxRelayRunnerOptions {
  db: OutboxDbLike;
  amqpClient?: AmqpEventBusClient | null;
  /** Pluggable publisher for deterministic unit/integration testing without requiring live RabbitMQ. */
  publishFn?: OutboxPublishFn;
  /** Optional DLQ publisher override for deterministic testing of permanent failures. */
  dlqPublishFn?: OutboxDlqPublishFn;
  /** RabbitMQ Topic Exchange name. Defaults to `'atelier.events'`. */
  exchange?: string;
  /** Polling interval in milliseconds. Defaults to 1000ms. */
  pollIntervalMs?: number;
  /** Max rows claimed per flush batch. Defaults to 25. */
  batchSize?: number;
  /** Max delivery attempts before routing permanently failed events to `*.dlq`. Defaults to 5. */
  maxRetries?: number;
  /** Exponential backoff schedule in milliseconds. Defaults to `[2000, 10000, 30000]`. */
  backoffScheduleMs?: readonly number[];
  /** Custom DLQ queue resolver; defaults to `resolveDefaultDlqQueue(message.routingKey)`. */
  resolveDlqQueue?: (message: OutboxPublishMessage) => string;
  /** Optional clock provider for deterministic backoff tests. */
  nowFn?: () => number;
  /** Optional error hook for structured logging. */
  onError?: (error: unknown, context: string) => void;
  /** If true, calls `ensureOutboxAndProcessedEventsSchema` once on first flush. Default `false`. */
  autoEnsureSchema?: boolean;
  /** Lease duration (ms) applied when claiming rows before out-of-TX broker publish. Default 30000ms. */
  leaseDurationMs?: number;
}

interface OutboxRow {
  id: string;
  event_id: string | null;
  event_name: string;
  event_type: string | null;
  routing_key: string | null;
  aggregate_type: string | null;
  aggregate_id: string | null;
  correlation_id: string | null;
  payload_jsonb: unknown;
  retry_count: number | string | null;
  traceparent: string | null;
  created_at: Date | string;
}

function parsePayloadObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return { raw };
    }
  }
  return {};
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.slice(0, 1000);
  }
  return String(error).slice(0, 1000);
}

function isSkipLockedUnsupportedError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    msg.includes('skip locked') ||
    msg.includes('for update') ||
    msg.includes('syntax error')
  );
}

/**
 * In-process Transactional Outbox Relay Worker.
 *
 * Claims pending rows with `SELECT ... FOR UPDATE SKIP LOCKED` (with safe fallback when
 * an embedded/mock engine does not support `SKIP LOCKED`), publishes to RabbitMQ Topic
 * Exchange `atelier.events` with `messageId = event_id` and W3C `traceparent`, retries with
 * exponential backoff (`2s -> 10s -> 30s`), and routes permanently failed events (after
 * `maxRetries`, default 5) to the matching `*.dlq` queue visible on `AiOpsHealthTab`.
 */
export class OutboxRelayRunner {
  private readonly db: OutboxDbLike;
  private readonly amqpClient: AmqpEventBusClient | null;
  private readonly publishFn?: OutboxPublishFn;
  private readonly dlqPublishFn?: OutboxDlqPublishFn;
  private readonly exchange: string;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly maxRetries: number;
  private readonly backoffScheduleMs: readonly number[];
  private readonly resolveDlqQueueFn: (message: OutboxPublishMessage) => string;
  private readonly nowFn: () => number;
  private readonly onError?: (error: unknown, context: string) => void;
  private readonly autoEnsureSchema: boolean;
  private readonly leaseDurationMs: number;

  private schemaEnsured = false;
  private skipLockedSupported = true;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private inFlightFlush: Promise<OutboxFlushResult> | null = null;

  constructor(options: OutboxRelayRunnerOptions) {
    this.db = options.db;
    this.amqpClient = options.amqpClient ?? null;
    this.publishFn = options.publishFn;
    this.dlqPublishFn = options.dlqPublishFn;
    this.exchange = options.exchange ?? ATELIER_EVENTS_EXCHANGE;
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1000);
    this.batchSize = Math.max(1, Math.min(200, options.batchSize ?? 25));
    this.maxRetries = Math.max(1, options.maxRetries ?? DEFAULT_OUTBOX_MAX_RETRIES);
    this.backoffScheduleMs =
      options.backoffScheduleMs && options.backoffScheduleMs.length > 0
        ? options.backoffScheduleMs
        : DEFAULT_OUTBOX_BACKOFF_MS;
    this.resolveDlqQueueFn =
      options.resolveDlqQueue ?? ((msg) => resolveDefaultDlqQueue(msg.routingKey));
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.onError = options.onError;
    this.autoEnsureSchema = options.autoEnsureSchema ?? false;
    this.leaseDurationMs = Math.max(5_000, options.leaseDurationMs ?? 30_000);
  }

  public isRunning(): boolean {
    return this.running;
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.timer = setInterval(() => {
      if (!this.running || this.inFlightFlush) {
        return;
      }
      void this.flushOnce().catch((error) => {
        this.onError?.(error, 'outbox.relay.poll');
      });
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlightFlush) {
      await this.inFlightFlush.catch(() => undefined);
    }
  }

  public async flushOnce(): Promise<OutboxFlushResult> {
    if (this.inFlightFlush) {
      return this.inFlightFlush;
    }

    const promise = this.executeFlushBatch();
    this.inFlightFlush = promise;
    try {
      return await promise;
    } finally {
      if (this.inFlightFlush === promise) {
        this.inFlightFlush = null;
      }
    }
  }

  private async executeFlushBatch(): Promise<OutboxFlushResult> {
    if (this.autoEnsureSchema && !this.schemaEnsured) {
      await ensureOutboxAndProcessedEventsSchema(this.db);
      this.schemaEnsured = true;
    }

    const summary: OutboxFlushResult = {
      claimed: 0,
      published: 0,
      retried: 0,
      deadLettered: 0,
    };

    const nowMs = this.nowFn();
    const nowIso = new Date(nowMs).toISOString();
    const leaseUntilIso = new Date(nowMs + this.leaseDurationMs).toISOString();

    // Phase 1: Short DB TX — claim pending rows with FOR UPDATE SKIP LOCKED and set a lease
    // on `next_retry_at` so concurrent relays skip these rows while Phase 2 performs network I/O.
    const claimWithLease = async (): Promise<OutboxRow[]> =>
      runInTransaction(this.db, async (tx) => {
        const claimedRows = await this.claimPendingRows(tx, nowIso);
        if (claimedRows.length > 0) {
          const idPlaceholders = claimedRows.map((_, idx) => `$${idx + 2}::uuid`).join(', ');
          await tx.query(
            `UPDATE outbox_events
             SET next_retry_at = $1::timestamptz
             WHERE id IN (${idPlaceholders})
               AND published_at IS NULL
               AND dead_lettered_at IS NULL`,
            [leaseUntilIso, ...claimedRows.map((r) => r.id)],
          );
        }
        return claimedRows;
      });

    let rows: OutboxRow[];
    try {
      rows = await claimWithLease();
    } catch (error) {
      if (this.skipLockedSupported && isSkipLockedUnsupportedError(error)) {
        this.skipLockedSupported = false;
        rows = await claimWithLease();
      } else {
        throw error;
      }
    }

    summary.claimed = rows.length;
    if (rows.length === 0) {
      return summary;
    }

    // Phase 2 & 3: Publish outside any open DB transaction/lock, then persist per-row outcome
    // via a short statement so DB locks and PGlite mutex are never held across AMQP network I/O.
    const queryable = this.db as SqlQueryable;
    for (const row of rows) {
      const message = this.mapRowToMessage(row);
      try {
        await this.dispatchMessage(message);
        await queryable.query(
          `UPDATE outbox_events
           SET published = TRUE,
               published_at = NOW(),
               last_error = NULL
           WHERE id = $1::uuid
             AND published_at IS NULL`,
          [row.id],
        );
        summary.published += 1;
      } catch (error) {
        const errorMsg = formatErrorMessage(error);
        const nextRetryCount = message.retryCount + 1;

        if (nextRetryCount >= this.maxRetries) {
          const dlqQueue = this.resolveDlqQueueFn(message);
          await this.dispatchToDlq(
            dlqQueue,
            { ...message, retryCount: nextRetryCount },
            errorMsg,
          );
          await queryable.query(
            `UPDATE outbox_events
             SET retry_count = $2,
                 last_error = $3,
                 dead_lettered_at = NOW()
             WHERE id = $1::uuid
               AND published_at IS NULL`,
            [row.id, nextRetryCount, errorMsg],
          );
          summary.deadLettered += 1;
        } else {
          const backoffIdx = Math.min(nextRetryCount - 1, this.backoffScheduleMs.length - 1);
          const delayMs = this.backoffScheduleMs[backoffIdx] ?? 30_000;
          const nextRetryIso = new Date(this.nowFn() + delayMs).toISOString();
          await queryable.query(
            `UPDATE outbox_events
             SET retry_count = $2,
                 next_retry_at = $3::timestamptz,
                 last_error = $4
             WHERE id = $1::uuid
               AND published_at IS NULL
               AND dead_lettered_at IS NULL`,
            [row.id, nextRetryCount, nextRetryIso, errorMsg],
          );
          summary.retried += 1;
        }
      }
    }

    return summary;
  }

  private async claimPendingRows(
    tx: AtelierDbExecutor,
    nowIso: string,
  ): Promise<OutboxRow[]> {
    const baseSelect = `
      SELECT id, event_id, event_name, event_type, routing_key,
             aggregate_type, aggregate_id, correlation_id,
             payload_jsonb, retry_count, traceparent, created_at
      FROM outbox_events
      WHERE published_at IS NULL
        AND dead_lettered_at IS NULL
        AND next_retry_at <= $1::timestamptz
      ORDER BY created_at ASC
      LIMIT $2`;

    if (!this.skipLockedSupported) {
      const res = await tx.query<OutboxRow>(baseSelect, [nowIso, this.batchSize]);
      return res.rows;
    }

    // Do NOT catch and re-query inside an already-aborted PG transaction (25P02);
    // let executeFlushBatch roll back cleanly, disable skipLockedSupported, and start a fresh TX.
    const res = await tx.query<OutboxRow>(`${baseSelect} FOR UPDATE SKIP LOCKED`, [
      nowIso,
      this.batchSize,
    ]);
    return res.rows;
  }

  private mapRowToMessage(row: OutboxRow): OutboxPublishMessage {
    const eventType = row.event_type || row.event_name;
    const routingKey = row.routing_key || row.event_name;
    const createdAt =
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at ?? new Date(this.nowFn()).toISOString());

    return {
      id: String(row.id),
      eventId: row.event_id ? String(row.event_id) : String(row.id),
      aggregateType: row.aggregate_type || 'domain',
      aggregateId: row.aggregate_id || '',
      eventType,
      routingKey,
      correlationId: row.correlation_id || String(row.event_id ?? row.id),
      payload: parsePayloadObject(row.payload_jsonb),
      traceparent: row.traceparent ?? null,
      retryCount: Number(row.retry_count ?? 0) || 0,
      createdAt,
    };
  }

  private async dispatchMessage(message: OutboxPublishMessage): Promise<void> {
    if (this.publishFn) {
      await this.publishFn(message, {
        exchange: this.exchange,
        routingKey: message.routingKey,
      });
      return;
    }

    if (!this.amqpClient) {
      throw new Error(
        'OutboxRelayRunner requires either publishFn or amqpClient to publish outbox events.',
      );
    }

    const ok = await this.amqpClient.publish(
      message.routingKey,
      {
        eventId: message.eventId,
        eventName: message.eventType,
        routingKey: message.routingKey,
        aggregateType: message.aggregateType,
        aggregateId: message.aggregateId,
        correlationId: message.correlationId,
        occurredAt: message.createdAt,
        payload: message.payload,
      },
      {
        exchange: this.exchange,
        messageId: message.eventId,
        correlationId: message.correlationId,
        traceparent: message.traceparent,
        headers: {
          'x-event-type': message.eventType,
          'x-aggregate-type': message.aggregateType,
          'x-aggregate-id': message.aggregateId,
          'x-retry-count': message.retryCount,
        },
      },
    );

    if (!ok) {
      throw new Error(
        `RabbitMQ publish failed or broker unreachable for exchange="${this.exchange}" routingKey="${message.routingKey}"`,
      );
    }
  }

  private async dispatchToDlq(
    dlqQueue: string,
    message: OutboxPublishMessage,
    errorMessage: string,
  ): Promise<void> {
    try {
      if (this.dlqPublishFn) {
        await this.dlqPublishFn(dlqQueue, message, errorMessage);
        return;
      }
      if (this.amqpClient) {
        await this.amqpClient.publishToDlq(
          dlqQueue,
          {
            eventId: message.eventId,
            eventType: message.eventType,
            routingKey: message.routingKey,
            aggregateType: message.aggregateType,
            aggregateId: message.aggregateId,
            correlationId: message.correlationId,
            payload: message.payload,
            retryCount: message.retryCount,
            failureReason: errorMessage,
            deadLetteredAt: new Date(this.nowFn()).toISOString(),
          },
          {
            messageId: message.eventId,
            correlationId: message.correlationId,
            traceparent: message.traceparent,
            originRoutingKey: message.routingKey,
            failureReason: errorMessage,
            retryCount: message.retryCount,
          },
        );
      }
    } catch (dlqError) {
      this.onError?.(dlqError, `outbox.relay.dlq:${dlqQueue}`);
    }
  }
}
