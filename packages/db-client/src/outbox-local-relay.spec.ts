import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ATELIER_EVENTS_EXCHANGE,
  AmqpEventBusClient,
  DEFAULT_LOCAL_HTTP_OUTBOX_TIMEOUT_MS,
  LOCAL_HTTP_OUTBOX_HEADERS,
  LOCAL_HTTP_OUTBOX_RELAY_MODE,
  OutboxRelayRunner,
  buildLocalHttpOutboxEnvelope,
  buildLocalHttpOutboxHeaders,
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  findRepoRoot,
  insertOutboxEvent,
  isLocalDevHarnessEnv,
  matchesOutboxRoutePattern,
  resolveLocalHttpOutboxTargets,
  type AmqpChannelLike,
  type AmqpModuleLike,
  type AtelierDbClient,
  type LocalHttpOutboxDispatchContext,
  type LocalHttpOutboxEnvelope,
  type OutboxPublishMessage,
} from './index';

const openClients: AtelierDbClient[] = [];
const tempDirs: string[] = [];
const openServers: http.Server[] = [];

async function createTestPgliteDb(label: string): Promise<AtelierDbClient> {
  const repoRoot = findRepoRoot();
  const rootTmp = path.join(repoRoot, '.project-data', 'tmp', 'db-client-local-relay-spec');
  fs.mkdirSync(rootTmp, { recursive: true });
  const runDir = path.join(rootTmp, `${label}-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(runDir, { recursive: true });
  tempDirs.push(runDir);

  const db = await createIsolatedPgClient({
    databaseUrl: 'postgres://unused:unused@127.0.0.1:1/unused',
    dbName: label,
    dataDirRoot: runDir,
    forcePglite: true,
  });
  openClients.push(db);
  return db;
}

interface CapturedHttpRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  bodyJson: LocalHttpOutboxEnvelope | null;
}

async function startTestHttpServer(
  handler: (
    req: CapturedHttpRequest,
    res: http.ServerResponse,
  ) => void | Promise<void>,
): Promise<{ baseUrl: string; requests: CapturedHttpRequest[] }> {
  const requests: CapturedHttpRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let bodyJson: LocalHttpOutboxEnvelope | null = null;
      try {
        bodyJson = bodyText ? (JSON.parse(bodyText) as LocalHttpOutboxEnvelope) : null;
      } catch {
        bodyJson = null;
      }
      const captured: CapturedHttpRequest = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        bodyText,
        bodyJson,
      };
      requests.push(captured);
      Promise.resolve(handler(captured, res)).catch((err) => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end(err instanceof Error ? err.message : String(err));
        }
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  openServers.push(server);

  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}`, requests };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
  while (openClients.length > 0) {
    const client = openClients.pop();
    if (client) {
      await client.close().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@atelier/db-client — Local HTTP Outbox Fallback Relay', () => {
  it('matches exact, prefix wildcard, and catch-all route patterns accurately and deduplicates targets', () => {
    expect(matchesOutboxRoutePattern('order.reserved_in_store', 'order.reserved_in_store')).toBe(true);
    expect(matchesOutboxRoutePattern('ORDER.RESERVED_IN_STORE', 'order.reserved_in_store')).toBe(true);
    expect(matchesOutboxRoutePattern('order.reserved_in_store', 'order.confirmed')).toBe(false);

    expect(matchesOutboxRoutePattern('order.*', 'order.reserved_in_store')).toBe(true);
    expect(matchesOutboxRoutePattern('order.*', 'order.confirmed')).toBe(true);
    expect(matchesOutboxRoutePattern('order.*', 'order.item.cancelled')).toBe(true);
    expect(matchesOutboxRoutePattern('order.*', 'order')).toBe(false);
    expect(matchesOutboxRoutePattern('order.*', 'order.')).toBe(false);
    expect(matchesOutboxRoutePattern('order.*', 'orders.confirmed')).toBe(false);

    expect(matchesOutboxRoutePattern('inventory.#', 'inventory.stock_changed')).toBe(true);
    expect(matchesOutboxRoutePattern('*', 'payment.succeeded')).toBe(true);
    expect(matchesOutboxRoutePattern('#', 'payment.succeeded')).toBe(true);
    expect(matchesOutboxRoutePattern('', 'order.confirmed')).toBe(false);

    const routes = {
      'order.*': [
        'http://127.0.0.1:4008/internal/outbox',
        'http://127.0.0.1:4002/internal/outbox',
      ],
      'order.reserved_in_store': [
        'http://127.0.0.1:4008/internal/outbox-reserved',
        'http://127.0.0.1:4008/internal/outbox',
      ],
      'inventory.*': 'http://127.0.0.1:4002/internal/inventory-sync',
    };

    // Exact match targets appear first; duplicates across exact + wildcard are deduplicated
    expect(resolveLocalHttpOutboxTargets('order.reserved_in_store', routes)).toEqual([
      'http://127.0.0.1:4008/internal/outbox-reserved',
      'http://127.0.0.1:4008/internal/outbox',
      'http://127.0.0.1:4002/internal/outbox',
    ]);
    expect(resolveLocalHttpOutboxTargets('order.confirmed', routes)).toEqual([
      'http://127.0.0.1:4008/internal/outbox',
      'http://127.0.0.1:4002/internal/outbox',
    ]);
    expect(resolveLocalHttpOutboxTargets('inventory.stock_changed', routes)).toEqual([
      'http://127.0.0.1:4002/internal/inventory-sync',
    ]);
    expect(resolveLocalHttpOutboxTargets('payment.succeeded', routes)).toEqual([]);

    expect(isLocalDevHarnessEnv({ INFRA_MODE: 'LOCAL_DEV_HARNESS' })).toBe(true);
    expect(isLocalDevHarnessEnv({ LOCAL_DEV_HARNESS: 'true' })).toBe(true);
    expect(isLocalDevHarnessEnv({ LOCAL_DEV_HARNESS: '1' })).toBe(true);
    expect(isLocalDevHarnessEnv({ INFRA_MODE: 'DOCKER_COMPOSE' })).toBe(false);
    expect(isLocalDevHarnessEnv({})).toBe(false);
  });

  it('builds canonical envelope and signed headers without allowing custom headers to clobber security/idempotency headers', () => {
    const sampleMsg: OutboxPublishMessage = {
      id: crypto.randomUUID(),
      eventId: 'evt-hdr-001',
      aggregateType: 'order',
      aggregateId: 'ord-rsv-001',
      eventType: 'order.reserved_in_store',
      routingKey: 'order.reserved_in_store',
      correlationId: 'corr-hdr-001',
      payload: { orderCode: 'ORD-RSV-001', depositVnd: 0 },
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      retryCount: 1,
      createdAt: '2026-12-24T06:00:00.000Z',
    };

    const envelope = buildLocalHttpOutboxEnvelope(sampleMsg);
    expect(envelope).toEqual({
      eventId: 'evt-hdr-001',
      eventName: 'order.reserved_in_store',
      eventType: 'order.reserved_in_store',
      routingKey: 'order.reserved_in_store',
      aggregateType: 'order',
      aggregateId: 'ord-rsv-001',
      correlationId: 'corr-hdr-001',
      occurredAt: '2026-12-24T06:00:00.000Z',
      traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      retryCount: 1,
      payload: { orderCode: 'ORD-RSV-001', depositVnd: 0 },
    });

    const headers = buildLocalHttpOutboxHeaders(sampleMsg, {
      internalServiceSecret: 'super-secret-local-dev',
      headers: {
        'X-Custom-Source': 'order-rma',
        'x-outbox-relay-mode': 'tampered-mode',
        'x-internal-service-secret': 'tampered-secret',
      },
    });

    expect(headers['x-custom-source']).toBe('order-rma');
    expect(headers[LOCAL_HTTP_OUTBOX_HEADERS.INTERNAL_SERVICE_SECRET]).toBe(
      'super-secret-local-dev',
    );
    expect(headers[LOCAL_HTTP_OUTBOX_HEADERS.INTERNAL_SECRET_COMPAT]).toBe(
      'super-secret-local-dev',
    );
    expect(headers[LOCAL_HTTP_OUTBOX_HEADERS.EVENT_ID]).toBe('evt-hdr-001');
    expect(headers[LOCAL_HTTP_OUTBOX_HEADERS.ROUTING_KEY]).toBe('order.reserved_in_store');
    expect(headers[LOCAL_HTTP_OUTBOX_HEADERS.RELAY_MODE]).toBe(LOCAL_HTTP_OUTBOX_RELAY_MODE);
    expect(headers[LOCAL_HTTP_OUTBOX_HEADERS.CORRELATION_ID]).toBe('corr-hdr-001');
    expect(headers[LOCAL_HTTP_OUTBOX_HEADERS.TRACEPARENT]).toBe(sampleMsg.traceparent);
    expect(headers['content-type']).toBe('application/json');
  });

  it('dispatches via signed local HTTP POST when AMQP is offline (exact + wildcard routes) and marks rows PUBLISHED', async () => {
    const db = await createTestPgliteDb('local-http-happy');
    await ensureOutboxAndProcessedEventsSchema(db);

    const { baseUrl, requests } = await startTestHttpServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
    });

    const traceparent = '00-11112222333344445555666677778888-9999aaaabbbbcccc-01';
    const orderEvt = await insertOutboxEvent(db, {
      aggregateType: 'order',
      aggregateId: 'ord-rsv-100',
      eventType: 'order.reserved_in_store',
      routingKey: 'order.reserved_in_store',
      payload: { orderCode: 'ORD-RSV-100', showroomCode: 'HCM-Q1', depositVnd: 0 },
      traceparent,
    });
    const invEvt = await insertOutboxEvent(db, {
      aggregateType: 'inventory',
      aggregateId: 'sku-polo-nam-01',
      eventType: 'inventory.stock_changed',
      routingKey: 'inventory.stock_changed',
      payload: { skuId: 'sku-polo-nam-01', availableQty: 4 },
    });

    const offlineAmqp = new AmqpEventBusClient({ url: '' });
    const hookCalls: Array<{ eventId: string; targets: string[]; mode: string }> = [];

    const relay = new OutboxRelayRunner({
      db,
      amqpClient: offlineAmqp,
      localHttpRelay: {
        internalServiceSecret: 'local-relay-secret-2026',
        routes: {
          'order.reserved_in_store': `${baseUrl}/notify/order-card`,
          'order.*': [
            `${baseUrl}/notify/order-card`, // intentional duplicate with exact match -> must dedup
            `${baseUrl}/analytics/order-audit`,
          ],
          'inventory.*': `${baseUrl}/catalog/stock-sync`,
        },
        onFallbackDispatched: (msg, meta) => {
          hookCalls.push({ eventId: msg.eventId, targets: meta.targets, mode: meta.mode });
        },
      },
    });

    expect(relay.hasLocalHttpRelay()).toBe(true);

    const flush = await relay.flushOnce();
    expect(flush).toEqual({ claimed: 2, published: 2, retried: 0, deadLettered: 0 });
    expect(relay.getLocalHttpFallbackCount()).toBe(2);

    // Expect 2 requests for order.reserved_in_store (deduped) + 1 for inventory.stock_changed = 3
    expect(requests).toHaveLength(3);

    const notifyReq = requests.find((r) => r.url === '/notify/order-card');
    const auditReq = requests.find((r) => r.url === '/analytics/order-audit');
    const stockReq = requests.find((r) => r.url === '/catalog/stock-sync');

    expect(notifyReq).toBeDefined();
    expect(auditReq).toBeDefined();
    expect(stockReq).toBeDefined();

    for (const req of [notifyReq!, auditReq!]) {
      expect(req.method).toBe('POST');
      expect(req.headers['x-internal-service-secret']).toBe('local-relay-secret-2026');
      expect(req.headers['x-internal-secret']).toBe('local-relay-secret-2026');
      expect(req.headers['x-outbox-event-id']).toBe(orderEvt.eventId);
      expect(req.headers['x-outbox-routing-key']).toBe('order.reserved_in_store');
      expect(req.headers['x-outbox-relay-mode']).toBe('local-http-fallback');
      expect(req.headers.traceparent).toBe(traceparent);
      expect(req.bodyJson?.eventId).toBe(orderEvt.eventId);
      expect(req.bodyJson?.routingKey).toBe('order.reserved_in_store');
      expect(req.bodyJson?.payload).toEqual({
        orderCode: 'ORD-RSV-100',
        showroomCode: 'HCM-Q1',
        depositVnd: 0,
      });
    }

    expect(stockReq!.headers['x-outbox-event-id']).toBe(invEvt.eventId);
    expect(stockReq!.headers['x-outbox-routing-key']).toBe('inventory.stock_changed');
    expect(stockReq!.headers['x-outbox-relay-mode']).toBe('local-http-fallback');
    expect(stockReq!.bodyJson?.payload).toEqual({ skuId: 'sku-polo-nam-01', availableQty: 4 });

    expect(hookCalls).toHaveLength(2);
    expect(hookCalls[0]).toEqual({
      eventId: orderEvt.eventId,
      targets: [`${baseUrl}/notify/order-card`, `${baseUrl}/analytics/order-audit`],
      mode: 'http',
    });

    // Verify DB rows marked PUBLISHED
    const dbRows = await db.query<{
      event_id: string;
      published: boolean;
      published_at: string | null;
      last_error: string | null;
    }>(
      `SELECT event_id, published, published_at, last_error FROM outbox_events ORDER BY created_at ASC`,
    );
    expect(dbRows.rows).toHaveLength(2);
    for (const row of dbRows.rows) {
      expect(row.published).toBe(true);
      expect(row.published_at).not.toBeNull();
      expect(row.last_error).toBeNull();
    }

    await offlineAmqp.close();
  });

  it('preserves retry/backoff semantics on HTTP 500 (including partial multi-target failure) and publishes on recovery', async () => {
    const db = await createTestPgliteDb('local-http-retry-500');
    await ensureOutboxAndProcessedEventsSchema(db);

    let failSecondTarget = true;
    const { baseUrl, requests } = await startTestHttpServer((req, res) => {
      if (req.url === '/target-b' && failSecondTarget) {
        res.statusCode = 500;
        res.end('downstream service unavailable');
        return;
      }
      res.statusCode = 202;
      res.end('accepted');
    });

    let fakeNow = Date.parse('2026-12-24T06:00:00.000Z');
    const inserted = await insertOutboxEvent(db, {
      aggregateType: 'order',
      aggregateId: 'ord-conf-500',
      eventType: 'order.confirmed',
      routingKey: 'order.confirmed',
      payload: { orderId: 'ord-conf-500' },
      nextRetryAt: new Date(fakeNow),
    });

    const relay = new OutboxRelayRunner({
      db,
      amqpClient: new AmqpEventBusClient({ url: '' }),
      nowFn: () => fakeNow,
      backoffScheduleMs: [2_000, 10_000],
      maxRetries: 4,
      localHttpRelay: {
        internalServiceSecret: 'retry-secret',
        routes: {
          'order.*': [`${baseUrl}/target-a`, `${baseUrl}/target-b`],
        },
      },
    });

    // Attempt 1: target-a returns 202, target-b returns 500 -> row MUST NOT be marked PUBLISHED
    const flush1 = await relay.flushOnce();
    expect(flush1).toEqual({ claimed: 1, published: 0, retried: 1, deadLettered: 0 });
    expect(relay.getLocalHttpFallbackCount()).toBe(0);

    const rowAfterFail = await db.query<{
      published: boolean;
      published_at: string | null;
      retry_count: number;
      last_error: string | null;
    }>(
      `SELECT published, published_at, retry_count, last_error FROM outbox_events WHERE id = $1::uuid`,
      [inserted.id],
    );
    expect(rowAfterFail.rows[0]?.published).toBe(false);
    expect(rowAfterFail.rows[0]?.published_at).toBeNull();
    expect(rowAfterFail.rows[0]?.retry_count).toBe(1);
    expect(rowAfterFail.rows[0]?.last_error).toContain('HTTP 500');
    expect(rowAfterFail.rows[0]?.last_error).toContain('downstream service unavailable');

    // Before backoff expires (+1s): not claimed
    fakeNow += 1_000;
    expect((await relay.flushOnce()).claimed).toBe(0);

    // Target B recovers -> advance past 2s backoff -> retry succeeds and marks row PUBLISHED
    failSecondTarget = false;
    fakeNow += 1_500;
    const flush2 = await relay.flushOnce();
    expect(flush2).toEqual({ claimed: 1, published: 1, retried: 0, deadLettered: 0 });
    expect(relay.getLocalHttpFallbackCount()).toBe(1);

    // Same x-outbox-event-id sent across both attempts for idempotent receiver dedup
    const eventIdsSeen = requests.map((r) => r.headers['x-outbox-event-id']);
    expect(eventIdsSeen).toEqual([
      inserted.eventId,
      inserted.eventId,
      inserted.eventId,
      inserted.eventId,
    ]);

    const rowAfterRecovery = await db.query<{
      published: boolean;
      published_at: string | null;
      last_error: string | null;
    }>(`SELECT published, published_at, last_error FROM outbox_events WHERE id = $1::uuid`, [
      inserted.id,
    ]);
    expect(rowAfterRecovery.rows[0]?.published).toBe(true);
    expect(rowAfterRecovery.rows[0]?.published_at).not.toBeNull();
    expect(rowAfterRecovery.rows[0]?.last_error).toBeNull();
  });

  it('enforces AbortSignal.timeout on slow targets and routes permanent HTTP failures to DLQ after maxRetries', async () => {
    const db = await createTestPgliteDb('local-http-timeout-dlq');
    await ensureOutboxAndProcessedEventsSchema(db);

    const { baseUrl } = await startTestHttpServer((_req, res) => {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.statusCode = 200;
          res.end('too late');
        }
      }, 400);
      res.on('close', () => clearTimeout(timer));
    });

    let fakeNow = Date.parse('2026-12-24T07:00:00.000Z');
    const inserted = await insertOutboxEvent(db, {
      aggregateType: 'order',
      aggregateId: 'ord-slow-1',
      eventType: 'order.reserved_in_store',
      routingKey: 'order.reserved_in_store',
      payload: { orderId: 'ord-slow-1' },
      nextRetryAt: new Date(fakeNow),
    });

    const dlqCalls: Array<{ queue: string; eventId: string; err: string }> = [];
    const relay = new OutboxRelayRunner({
      db,
      amqpClient: null,
      nowFn: () => fakeNow,
      backoffScheduleMs: [2_000],
      maxRetries: 2,
      dlqPublishFn: async (queue, msg, err) => {
        dlqCalls.push({ queue, eventId: msg.eventId, err });
      },
      localHttpRelay: {
        internalServiceSecret: 'timeout-secret',
        timeoutMs: 60,
        routes: {
          'order.reserved_in_store': `${baseUrl}/slow-receiver`,
        },
      },
    });

    // Attempt 1 times out -> retried (NOT published)
    const flush1 = await relay.flushOnce();
    expect(flush1).toEqual({ claimed: 1, published: 0, retried: 1, deadLettered: 0 });

    const midRow = await db.query<{
      published: boolean;
      retry_count: number;
      last_error: string | null;
      dead_lettered_at: string | null;
    }>(
      `SELECT published, retry_count, last_error, dead_lettered_at FROM outbox_events WHERE id = $1::uuid`,
      [inserted.id],
    );
    expect(midRow.rows[0]?.published).toBe(false);
    expect(midRow.rows[0]?.retry_count).toBe(1);
    expect(midRow.rows[0]?.dead_lettered_at).toBeNull();
    expect(midRow.rows[0]?.last_error).toMatch(/abort|timeout/i);

    // Attempt 2 times out -> hits maxRetries=2 -> dead-lettered cleanly
    fakeNow += 2_500;
    const flush2 = await relay.flushOnce();
    expect(flush2).toEqual({ claimed: 1, published: 0, retried: 0, deadLettered: 1 });
    expect(dlqCalls).toHaveLength(1);
    expect(dlqCalls[0]?.queue).toBe('order.saga.dlq');
    expect(dlqCalls[0]?.eventId).toBe(inserted.eventId);

    const finalRow = await db.query<{
      published: boolean;
      dead_lettered_at: string | null;
    }>(`SELECT published, dead_lettered_at FROM outbox_events WHERE id = $1::uuid`, [
      inserted.id,
    ]);
    expect(finalRow.rows[0]?.published).toBe(false);
    expect(finalRow.rows[0]?.dead_lettered_at).not.toBeNull();
  });

  it('enforces AMQP-first priority (never double-dispatches via HTTP when AMQP succeeds) and fails over when AMQP goes down', async () => {
    const db = await createTestPgliteDb('local-http-amqp-first');
    await ensureOutboxAndProcessedEventsSchema(db);

    let amqpOnline = true;
    const amqpPublishSpy = vi.fn(() => {
      if (!amqpOnline) {
        throw new Error('channel closed');
      }
      return true;
    });

    const mockChannel: AmqpChannelLike = {
      assertExchange: vi.fn(async () => ({})),
      assertQueue: vi.fn(async () => ({})),
      bindQueue: vi.fn(async () => ({})),
      prefetch: vi.fn(async () => ({})),
      publish: amqpPublishSpy,
      sendToQueue: vi.fn(() => true),
      consume: vi.fn(async () => ({ consumerTag: 'ctag-1' })),
      cancel: vi.fn(async () => undefined),
      ack: vi.fn(),
      nack: vi.fn(),
      close: vi.fn(async () => undefined),
    };

    const mockAmqpModule: AmqpModuleLike = {
      connect: vi.fn(async () => {
        if (!amqpOnline) {
          throw new Error('ECONNREFUSED');
        }
        return {
          createChannel: vi.fn(async () => mockChannel),
          close: vi.fn(async () => undefined),
        };
      }),
    };

    const amqpClient = new AmqpEventBusClient({
      url: 'amqp://mock-broker:5672',
      amqpModule: mockAmqpModule,
    });

    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return { ok: true, status: 200, text: async () => 'ok' };
    });

    const relay = new OutboxRelayRunner({
      db,
      amqpClient,
      localHttpRelay: {
        internalServiceSecret: 'amqp-first-secret',
        routes: {
          'order.*': 'http://127.0.0.1:4008/internal/outbox-events',
        },
        fetchFn: fetchSpy,
      },
    });

    // 1. AMQP is healthy -> publishes ONLY via AMQP, zero HTTP fallback calls
    const evt1 = await insertOutboxEvent(db, {
      aggregateType: 'order',
      aggregateId: 'ord-amqp-1',
      eventType: 'order.confirmed',
      routingKey: 'order.confirmed',
      payload: { orderId: 'ord-amqp-1' },
    });

    expect(await relay.flushOnce()).toEqual({
      claimed: 1,
      published: 1,
      retried: 0,
      deadLettered: 0,
    });
    expect(amqpPublishSpy).toHaveBeenCalledTimes(1);
    expect(amqpPublishSpy).toHaveBeenCalledWith(
      ATELIER_EVENTS_EXCHANGE,
      'order.confirmed',
      expect.any(Buffer),
      expect.objectContaining({ messageId: evt1.eventId }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(relay.getLocalHttpFallbackCount()).toBe(0);

    // 2. AMQP drops offline -> next event seamlessly fails over to local HTTP relay
    amqpOnline = false;
    const evt2 = await insertOutboxEvent(db, {
      aggregateType: 'order',
      aggregateId: 'ord-fallback-2',
      eventType: 'order.reserved_in_store',
      routingKey: 'order.reserved_in_store',
      payload: { orderId: 'ord-fallback-2' },
    });

    expect(await relay.flushOnce()).toEqual({
      claimed: 1,
      published: 1,
      retried: 0,
      deadLettered: 0,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://127.0.0.1:4008/internal/outbox-events',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        headers: expect.objectContaining({
          'x-internal-service-secret': 'amqp-first-secret',
          'x-outbox-event-id': evt2.eventId,
          'x-outbox-routing-key': 'order.reserved_in_store',
          'x-outbox-relay-mode': 'local-http-fallback',
        }),
      }),
    );
    expect(relay.getLocalHttpFallbackCount()).toBe(1);

    await amqpClient.close();
  });

  it('supports custom dispatchFn, rejects unmatched routes without marking PUBLISHED, and honors requireLocalDevHarnessEnv / enabled', async () => {
    const db = await createTestPgliteDb('local-http-dispatchfn-gating');
    await ensureOutboxAndProcessedEventsSchema(db);

    const dispatched: Array<{ msg: OutboxPublishMessage; ctx: LocalHttpOutboxDispatchContext }> = [];
    const customRelay = new OutboxRelayRunner({
      db,
      amqpClient: new AmqpEventBusClient({ url: '' }),
      localHttpRelay: {
        internalServiceSecret: 'custom-secret',
        dispatchFn: async (msg, ctx) => {
          dispatched.push({ msg, ctx });
        },
      },
    });

    const evt1 = await insertOutboxEvent(db, {
      aggregateType: 'order',
      aggregateId: 'ord-custom-1',
      eventType: 'order.reserved_in_store',
      routingKey: 'order.reserved_in_store',
      payload: { orderId: 'ord-custom-1' },
    });

    expect(await customRelay.flushOnce()).toEqual({
      claimed: 1,
      published: 1,
      retried: 0,
      deadLettered: 0,
    });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.msg.eventId).toBe(evt1.eventId);
    expect(dispatched[0]?.ctx.timeoutMs).toBe(DEFAULT_LOCAL_HTTP_OUTBOX_TIMEOUT_MS);
    expect(dispatched[0]?.ctx.headers['x-internal-service-secret']).toBe('custom-secret');
    expect(dispatched[0]?.ctx.headers['x-outbox-relay-mode']).toBe('local-http-fallback');

    // Unmatched routing key MUST NOT be marked PUBLISHED
    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    const scopedRelay = new OutboxRelayRunner({
      db,
      amqpClient: new AmqpEventBusClient({ url: '' }),
      localHttpRelay: {
        routes: { 'order.*': 'http://127.0.0.1:4008/internal/outbox' },
        fetchFn: fetchSpy,
      },
    });

    const unmatchedEvt = await insertOutboxEvent(db, {
      aggregateType: 'payment',
      aggregateId: 'pay-unmatched-1',
      eventType: 'payment.succeeded',
      routingKey: 'payment.succeeded',
      payload: { paymentId: 'pay-unmatched-1' },
    });

    expect(await scopedRelay.flushOnce()).toEqual({
      claimed: 1,
      published: 0,
      retried: 1,
      deadLettered: 0,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const unmatchedRow = await db.query<{ published: boolean; last_error: string | null }>(
      `SELECT published, last_error FROM outbox_events WHERE id = $1::uuid`,
      [unmatchedEvt.id],
    );
    expect(unmatchedRow.rows[0]?.published).toBe(false);
    expect(unmatchedRow.rows[0]?.last_error).toContain('no matching localHttpRelay route');

    // requireLocalDevHarnessEnv & enabled:false gating
    const prevInfraMode = process.env.INFRA_MODE;
    const prevLocalHarness = process.env.LOCAL_DEV_HARNESS;
    try {
      delete process.env.INFRA_MODE;
      delete process.env.LOCAL_DEV_HARNESS;

      const gatedRelay = new OutboxRelayRunner({
        db,
        amqpClient: new AmqpEventBusClient({ url: '' }),
        localHttpRelay: {
          requireLocalDevHarnessEnv: true,
          routes: { 'order.*': 'http://127.0.0.1:4008/internal/outbox' },
          fetchFn: fetchSpy,
        },
      });
      expect(gatedRelay.hasLocalHttpRelay()).toBe(false);

      process.env.INFRA_MODE = 'LOCAL_DEV_HARNESS';
      expect(gatedRelay.hasLocalHttpRelay()).toBe(true);

      const disabledRelay = new OutboxRelayRunner({
        db,
        amqpClient: new AmqpEventBusClient({ url: '' }),
        localHttpRelay: {
          enabled: false,
          routes: { 'order.*': 'http://127.0.0.1:4008/internal/outbox' },
          fetchFn: fetchSpy,
        },
      });
      expect(disabledRelay.hasLocalHttpRelay()).toBe(false);
    } finally {
      if (prevInfraMode === undefined) {
        delete process.env.INFRA_MODE;
      } else {
        process.env.INFRA_MODE = prevInfraMode;
      }
      if (prevLocalHarness === undefined) {
        delete process.env.LOCAL_DEV_HARNESS;
      } else {
        process.env.LOCAL_DEV_HARNESS = prevLocalHarness;
      }
    }
  });

  it('acts as a pure no-op when localHttpRelay is unconfigured (100% backward compatibility)', async () => {
    const db = await createTestPgliteDb('local-http-noop-compat');
    await ensureOutboxAndProcessedEventsSchema(db);

    const inserted = await insertOutboxEvent(db, {
      aggregateType: 'order',
      aggregateId: 'ord-compat-1',
      eventType: 'order.confirmed',
      routingKey: 'order.confirmed',
      payload: { orderId: 'ord-compat-1' },
    });

    const fetchGlobalSpy = vi.spyOn(globalThis, 'fetch');
    const offlineAmqp = new AmqpEventBusClient({ url: '' });

    const relay = new OutboxRelayRunner({
      db,
      amqpClient: offlineAmqp,
    });

    expect(relay.hasLocalHttpRelay()).toBe(false);

    const flush = await relay.flushOnce();
    expect(flush).toEqual({ claimed: 1, published: 0, retried: 1, deadLettered: 0 });
    expect(fetchGlobalSpy).not.toHaveBeenCalled();

    const row = await db.query<{
      published: boolean;
      retry_count: number;
      last_error: string | null;
    }>(`SELECT published, retry_count, last_error FROM outbox_events WHERE id = $1::uuid`, [
      inserted.id,
    ]);
    expect(row.rows[0]?.published).toBe(false);
    expect(row.rows[0]?.retry_count).toBe(1);
    expect(row.rows[0]?.last_error).toContain('RabbitMQ publish failed or broker unreachable');

    await offlineAmqp.close();
  });

  it('R2-L07d: rejects credentialed target URLs in localHttpRelay without dispatching or leaking password into last_error', async () => {
    const db = await createTestPgliteDb('local-http-reject-creds');
    await ensureOutboxAndProcessedEventsSchema(db);

    const inserted = await insertOutboxEvent(db, {
      aggregateType: 'order',
      aggregateId: 'ord-cred-1',
      eventType: 'order.confirmed',
      routingKey: 'order.confirmed',
      payload: { orderId: 'ord-cred-1' },
    });

    const fetchSpy = vi.fn(async () => ({ ok: true, status: 200 }));
    const relay = new OutboxRelayRunner({
      db,
      amqpClient: new AmqpEventBusClient({ url: '' }),
      localHttpRelay: {
        routes: {
          'order.*': 'http://relayUser:SuperSecretPw99@127.0.0.1:4008/internal/outbox',
        },
        fetchFn: fetchSpy,
      },
    });

    const flush = await relay.flushOnce();
    expect(flush).toEqual({ claimed: 1, published: 0, retried: 1, deadLettered: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();

    const row = await db.query<{ published: boolean; last_error: string | null }>(
      `SELECT published, last_error FROM outbox_events WHERE id = $1::uuid`,
      [inserted.id],
    );
    expect(row.rows[0]?.published).toBe(false);
    expect(row.rows[0]?.last_error).toContain('Embedded credentials are not allowed');
    expect(row.rows[0]?.last_error).not.toContain('SuperSecretPw99');
  });
});
