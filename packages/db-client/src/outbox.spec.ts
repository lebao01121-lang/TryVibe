import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ATELIER_EVENTS_EXCHANGE,
  AmqpEventBusClient,
  DEFAULT_DLQ_QUEUES,
  OUTBOX_AND_PROCESSED_EVENTS_DDL_SQL,
  OutboxRelayRunner,
  consumeEventIdempotently,
  createIsolatedPgClient,
  ensureOutboxAndProcessedEventsSchema,
  findRepoRoot,
  insertOutboxEvent,
  resolveDefaultDlqQueue,
  tryClaimProcessedEvent,
  type AmqpChannelLike,
  type AmqpConsumeMessageLike,
  type AmqpModuleLike,
  type AtelierDbClient,
  type OutboxPublishMessage,
} from './index';

const openClients: AtelierDbClient[] = [];
const tempDirs: string[] = [];

async function createTestPgliteDb(label: string): Promise<AtelierDbClient> {
  const repoRoot = findRepoRoot();
  const rootTmp = path.join(repoRoot, '.project-data', 'tmp', 'db-client-spec');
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

afterEach(async () => {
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

describe('@atelier/db-client — Transactional Outbox Relay & Idempotent Consumer Toolkit', () => {
  it('runs OUTBOX_AND_PROCESSED_EVENTS_DDL_SQL idempotently on fresh DB AND upgrades legacy schemas cleanly', async () => {
    const db = await createTestPgliteDb('ddl-upgrade');

    // Simulate legacy inventory_db / payment_db schema before Stage 5
    await db.exec(`
      CREATE TABLE outbox_events (
        id UUID PRIMARY KEY,
        event_name VARCHAR(120) NOT NULL,
        payload_jsonb JSONB NOT NULL,
        published BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE processed_events (
        event_id VARCHAR(128) PRIMARY KEY,
        processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const legacyId = crypto.randomUUID();
    await db.query(
      `INSERT INTO outbox_events (id, event_name, payload_jsonb, published)
       VALUES ($1::uuid, 'order.created', '{"legacy":true}'::jsonb, TRUE)`,
      [legacyId],
    );
    await db.query(`INSERT INTO processed_events (event_id) VALUES ('evt-legacy-1')`);

    // Apply Stage 5 DDL twice to guarantee strict idempotency
    await ensureOutboxAndProcessedEventsSchema(db);
    await db.exec(OUTBOX_AND_PROCESSED_EVENTS_DDL_SQL);

    const legacyOutbox = await db.query<{
      event_id: string;
      routing_key: string;
      published_at: string | null;
    }>(`SELECT event_id, routing_key, published_at FROM outbox_events WHERE id = $1::uuid`, [
      legacyId,
    ]);
    expect(legacyOutbox.rows[0]?.event_id).toBe(legacyId);
    expect(legacyOutbox.rows[0]?.routing_key).toBe('order.created');
    expect(legacyOutbox.rows[0]?.published_at).not.toBeNull();

    // Composite PK (consumer_group, event_id) must now allow same event_id in a different consumer_group
    const claimDefaultDup = await tryClaimProcessedEvent(db, 'default', 'evt-legacy-1');
    const claimOtherGroup = await tryClaimProcessedEvent(db, 'inventory-consumer', 'evt-legacy-1');
    expect(claimDefaultDup).toBe(false);
    expect(claimOtherGroup).toBe(true);
  });

  it('inserts outbox events atomically inside caller transaction and publishes via OutboxRelayRunner with traceparent', async () => {
    const db = await createTestPgliteDb('outbox-happy');
    await ensureOutboxAndProcessedEventsSchema(db);
    await db.exec(`CREATE TABLE orders_demo (id TEXT PRIMARY KEY, status TEXT NOT NULL)`);

    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';

    // Rolled-back transaction must NOT leave orphan outbox rows
    await expect(
      db.transaction(async (tx) => {
        await tx.query(`INSERT INTO orders_demo (id, status) VALUES ('ord-fail', 'CONFIRMED')`);
        await insertOutboxEvent(tx, {
          aggregateType: 'order',
          aggregateId: 'ord-fail',
          eventType: 'order.shipped',
          routingKey: 'order.shipped',
          payload: { orderId: 'ord-fail' },
          traceparent,
        });
        throw new Error('simulated rollback');
      }),
    ).rejects.toThrow('simulated rollback');

    const afterRollback = await db.query(`SELECT * FROM outbox_events`);
    expect(afterRollback.rows).toHaveLength(0);

    // Committed transaction atomically persists state + outbox row
    const inserted = await db.transaction(async (tx) => {
      await tx.query(`INSERT INTO orders_demo (id, status) VALUES ('ord-ok', 'SHIPPED')`);
      return insertOutboxEvent(tx, {
        aggregateType: 'order',
        aggregateId: 'ord-ok',
        eventType: 'order.shipped',
        routingKey: 'order.shipped',
        payload: { orderId: 'ord-ok', shippedQty: 2 },
        traceparent,
      });
    });

    const delivered: Array<{ msg: OutboxPublishMessage; exchange: string; routingKey: string }> = [];
    const relay = new OutboxRelayRunner({
      db,
      publishFn: async (msg, opts) => {
        delivered.push({ msg, exchange: opts.exchange, routingKey: opts.routingKey });
      },
    });

    const flush1 = await relay.flushOnce();
    expect(flush1).toEqual({ claimed: 1, published: 1, retried: 0, deadLettered: 0 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.exchange).toBe(ATELIER_EVENTS_EXCHANGE);
    expect(delivered[0]?.routingKey).toBe('order.shipped');
    expect(delivered[0]?.msg.eventId).toBe(inserted.eventId);
    expect(delivered[0]?.msg.traceparent).toBe(traceparent);
    expect(delivered[0]?.msg.payload).toEqual({ orderId: 'ord-ok', shippedQty: 2 });

    // Second flush claims 0 rows
    const flush2 = await relay.flushOnce();
    expect(flush2).toEqual({ claimed: 0, published: 0, retried: 0, deadLettered: 0 });
  });

  it('retries transient failures with exponential backoff (2s -> 10s -> 30s) and routes permanent failures to matching *.dlq', async () => {
    const db = await createTestPgliteDb('outbox-backoff-dlq');
    await ensureOutboxAndProcessedEventsSchema(db);

    let fakeNow = Date.parse('2026-12-01T12:00:00.000Z');
    const inserted = await insertOutboxEvent(db, {
      aggregateType: 'payment',
      aggregateId: 'pay-001',
      eventType: 'payment.succeeded',
      routingKey: 'payment.succeeded',
      payload: { paymentId: 'pay-001', orderId: 'ord-001', amountVnd: 1_500_000 },
      nextRetryAt: new Date(fakeNow),
    });

    const dlqCalls: Array<{ queue: string; msg: OutboxPublishMessage; err: string }> = [];
    const relay = new OutboxRelayRunner({
      db,
      maxRetries: 4,
      backoffScheduleMs: [2_000, 10_000, 30_000],
      nowFn: () => fakeNow,
      publishFn: async () => {
        throw new Error('upstream broker timeout');
      },
      dlqPublishFn: async (queue, msg, err) => {
        dlqCalls.push({ queue, msg, err });
      },
    });

    // Attempt 1 fails -> backoff 2s
    expect(await relay.flushOnce()).toEqual({
      claimed: 1,
      published: 0,
      retried: 1,
      deadLettered: 0,
    });
    // Not due yet at +1s
    fakeNow += 1_000;
    expect((await relay.flushOnce()).claimed).toBe(0);

    // Attempt 2 fails at +2s -> backoff 10s
    fakeNow += 1_000;
    expect(await relay.flushOnce()).toEqual({
      claimed: 1,
      published: 0,
      retried: 1,
      deadLettered: 0,
    });
    // Not due yet at +5s
    fakeNow += 5_000;
    expect((await relay.flushOnce()).claimed).toBe(0);

    // Attempt 3 fails at +10s -> backoff 30s
    fakeNow += 5_000;
    expect(await relay.flushOnce()).toEqual({
      claimed: 1,
      published: 0,
      retried: 1,
      deadLettered: 0,
    });
    // Not due yet at +20s
    fakeNow += 20_000;
    expect((await relay.flushOnce()).claimed).toBe(0);

    // Attempt 4 (reaches maxRetries=4) -> dead-lettered to payment.webhook.dlq!
    fakeNow += 10_000;
    expect(await relay.flushOnce()).toEqual({
      claimed: 1,
      published: 0,
      retried: 0,
      deadLettered: 1,
    });

    expect(dlqCalls).toHaveLength(1);
    expect(dlqCalls[0]?.queue).toBe(DEFAULT_DLQ_QUEUES.PAYMENT_WEBHOOK);
    expect(dlqCalls[0]?.msg.eventId).toBe(inserted.eventId);
    expect(dlqCalls[0]?.msg.retryCount).toBe(4);
    expect(dlqCalls[0]?.err).toContain('upstream broker timeout');

    // Never re-claimed after dead-lettering
    fakeNow += 120_000;
    expect((await relay.flushOnce()).claimed).toBe(0);

    // Verify default DLQ queue mapping for all 4 queues on AiOpsHealthTab
    expect(resolveDefaultDlqQueue('payment.late_succeeded')).toBe('payment.webhook.dlq');
    expect(resolveDefaultDlqQueue('order.shipped')).toBe('order.saga.dlq');
    expect(resolveDefaultDlqQueue('inventory.wac.updated')).toBe('order.saga.dlq');
    expect(resolveDefaultDlqQueue('rma.qc_completed')).toBe('order.saga.dlq');
    expect(resolveDefaultDlqQueue('notify.order_confirmed')).toBe('notify.zns.dlq');
    expect(resolveDefaultDlqQueue('tryon.job.failed')).toBe('tryon.jobs.dlq');
  });

  it('by default keeps trying for most of a day, without holding newer events back', async () => {
    const db = await createTestPgliteDb('outbox-long-outage');
    await ensureOutboxAndProcessedEventsSchema(db);

    const startedAt = Date.parse('2026-12-01T12:00:00.000Z');
    let fakeNow = startedAt;
    let paymentServiceUp = false;
    const delivered: string[] = [];
    const add = (routingKey: string, dueAt: number) =>
      insertOutboxEvent(db, {
        aggregateType: 'order',
        aggregateId: 'ord-001',
        eventType: routingKey,
        routingKey,
        payload: { orderId: 'ord-001' },
        nextRetryAt: new Date(dueAt),
      });
    const relay = new OutboxRelayRunner({
      db,
      batchSize: 1,
      nowFn: () => fakeNow,
      publishFn: async ({ routingKey }) => {
        if (routingKey === 'order.cancelled_paid' && !paymentServiceUp) {
          throw new Error('ECONNREFUSED');
        }
        delivered.push(routingKey);
      },
    });

    await add('order.cancelled_paid', fakeNow);
    while (fakeNow - startedAt < 20 * 3_600_000) {
      expect(await relay.flushOnce()).toMatchObject({ retried: 1, deadLettered: 0 });
      const due = await db.query<{ next_retry_at: string }>('SELECT next_retry_at FROM outbox_events');
      fakeNow = new Date(due.rows[0]!.next_retry_at).getTime();
    }

    // The refund event is due again, but an event that has waited longer goes first.
    await add('order.confirmed', fakeNow - 1_000);
    await relay.flushOnce();
    expect(delivered).toEqual(['order.confirmed']);

    paymentServiceUp = true;
    await relay.flushOnce();
    expect(delivered).toEqual(['order.confirmed', 'order.cancelled_paid']);
  });

  it('starts and stops OutboxRelayRunner cleanly with zero leaked timers', async () => {
    const db = await createTestPgliteDb('outbox-lifecycle');
    await ensureOutboxAndProcessedEventsSchema(db);
    await insertOutboxEvent(db, {
      aggregateType: 'inventory',
      aggregateId: 'sku-001',
      eventType: 'inventory.wac.updated',
      routingKey: 'inventory.wac.updated',
      payload: { skuId: 'sku-001', weightedAvgCostVnd: 450_000 },
    });

    const publishedIds: string[] = [];
    const relay = new OutboxRelayRunner({
      db,
      pollIntervalMs: 50,
      publishFn: async (msg) => {
        publishedIds.push(msg.eventId);
      },
    });

    relay.start();
    expect(relay.isRunning()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 140));
    await relay.stop();
    expect(relay.isRunning()).toBe(false);
    expect(publishedIds).toHaveLength(1);
  });

  it('guarantees strict transactional exactly-once processing in consumeEventIdempotently', async () => {
    const db = await createTestPgliteDb('idempotent-consumer');
    await ensureOutboxAndProcessedEventsSchema(db);
    await db.exec(`CREATE TABLE ledger_hits (id SERIAL PRIMARY KEY, note TEXT NOT NULL)`);

    // 1. Failing handler MUST roll back processed_events claim so retry succeeds
    await expect(
      consumeEventIdempotently(db, 'payment-refund-consumer', 'evt-100', async (tx) => {
        await tx.query(`INSERT INTO ledger_hits (note) VALUES ('should-rollback')`);
        throw new Error('transient DB error');
      }),
    ).rejects.toThrow('transient DB error');

    const rowsAfterFail = await db.query(`SELECT * FROM ledger_hits`);
    expect(rowsAfterFail.rows).toHaveLength(0);

    // 2. First successful delivery executes handler once
    const first = await consumeEventIdempotently(
      db,
      'payment-refund-consumer',
      'evt-100',
      async (tx) => {
        await tx.query(`INSERT INTO ledger_hits (note) VALUES ('refund-created')`);
        return { refunded: true };
      },
    );
    expect(first).toEqual({ processed: true, duplicate: false, result: { refunded: true } });

    // 3. Duplicate delivery for SAME consumer group is suppressed
    const handlerSpy = vi.fn(async () => ({ refunded: true }));
    const dup = await consumeEventIdempotently(
      db,
      'payment-refund-consumer',
      'evt-100',
      handlerSpy,
    );
    expect(dup).toEqual({ processed: false, duplicate: true });
    expect(handlerSpy).not.toHaveBeenCalled();

    // 4. Different consumer group processes the same eventId independently
    const secondGroup = await consumeEventIdempotently(
      db,
      'notify-refund-consumer',
      'evt-100',
      async (tx) => {
        await tx.query(`INSERT INTO ledger_hits (note) VALUES ('notify-sent')`);
        return 'notified';
      },
    );
    expect(secondGroup).toEqual({ processed: true, duplicate: false, result: 'notified' });

    const finalRows = await db.query<{ note: string }>(`SELECT note FROM ledger_hits ORDER BY id`);
    expect(finalRows.rows.map((r) => r.note)).toEqual(['refund-created', 'notify-sent']);
  });

  it('AmqpEventBusClient falls back gracefully when offline and publishes/subscribes cleanly with injected AMQP module', async () => {
    // 1. Unconfigured URL -> graceful offline mode, zero errors
    const offlineClient = new AmqpEventBusClient({ url: '' });
    expect(await offlineClient.connect()).toBe(false);
    expect(await offlineClient.publish('order.shipped', { orderId: 'o1' })).toBe(false);
    await offlineClient.close();

    // 2. Mock AMQP module verifies exchange/queue topology, messageId/traceparent headers, subscribe & clean close
    let consumeCallback: ((msg: AmqpConsumeMessageLike | null) => void) | null = null;
    const ackSpy = vi.fn();
    const nackSpy = vi.fn();
    const publishSpy = vi.fn(() => true);
    const sendToQueueSpy = vi.fn(() => true);
    const cancelSpy = vi.fn(async () => undefined);
    const chCloseSpy = vi.fn(async () => undefined);
    const connCloseSpy = vi.fn(async () => undefined);

    const mockChannel: AmqpChannelLike = {
      assertExchange: vi.fn(async () => ({})),
      assertQueue: vi.fn(async () => ({})),
      bindQueue: vi.fn(async () => ({})),
      prefetch: vi.fn(async () => ({})),
      publish: publishSpy,
      sendToQueue: sendToQueueSpy,
      consume: vi.fn(async (_q, cb) => {
        consumeCallback = cb;
        return { consumerTag: 'ctag-1' };
      }),
      cancel: cancelSpy,
      ack: ackSpy,
      nack: nackSpy,
      close: chCloseSpy,
    };

    const mockAmqp: AmqpModuleLike = {
      connect: vi.fn(async () => ({
        createChannel: vi.fn(async () => mockChannel),
        close: connCloseSpy,
      })),
    };

    const bus = new AmqpEventBusClient({
      url: 'amqp://mock-broker:5672',
      amqpModule: mockAmqp,
    });

    const pubOk = await bus.publish(
      'inventory.wac.updated',
      { skuId: 'sku-1', weightedAvgCostVnd: 510_000 },
      {
        messageId: 'evt-wac-1',
        correlationId: 'corr-1',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
    );
    expect(pubOk).toBe(true);
    expect(publishSpy).toHaveBeenCalledWith(
      ATELIER_EVENTS_EXCHANGE,
      'inventory.wac.updated',
      expect.any(Buffer),
      expect.objectContaining({
        persistent: true,
        messageId: 'evt-wac-1',
        correlationId: 'corr-1',
        headers: expect.objectContaining({
          traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
        }),
      }),
    );

    const receivedEvents: string[] = [];
    const subOk = await bus.subscribe({
      queueName: 'catalog.wac.sync',
      routingKeys: ['inventory.wac.updated'],
      onMessage: async (evt) => {
        receivedEvents.push(`${evt.eventId}:${evt.routingKey}`);
      },
    });
    expect(subOk).toBe(true);
    expect(consumeCallback).not.toBeNull();

    const incomingMsg: AmqpConsumeMessageLike = {
      content: Buffer.from(JSON.stringify({ skuId: 'sku-1', weightedAvgCostVnd: 510_000 })),
      fields: {
        deliveryTag: 1,
        redelivered: false,
        exchange: ATELIER_EVENTS_EXCHANGE,
        routingKey: 'inventory.wac.updated',
      },
      properties: {
        messageId: 'evt-wac-1',
        correlationId: 'corr-1',
        headers: {},
      },
    };
    consumeCallback!(incomingMsg);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(receivedEvents).toEqual(['evt-wac-1:inventory.wac.updated']);
    expect(ackSpy).toHaveBeenCalledWith(incomingMsg);

    await bus.close();
    expect(cancelSpy).toHaveBeenCalledWith('ctag-1');
    expect(chCloseSpy).toHaveBeenCalled();
    expect(connCloseSpy).toHaveBeenCalled();
    expect(bus.isConnected()).toBe(false);
  });

  it('decouples broker publish from open DB transactions (allows DB queries during publishFn without deadlock)', async () => {
    const db = await createTestPgliteDb('outbox-decoupled-tx');
    await ensureOutboxAndProcessedEventsSchema(db);
    const inserted = await insertOutboxEvent(db, {
      aggregateType: 'order',
      aggregateId: 'ord-decoupled',
      eventType: 'order.shipped',
      routingKey: 'order.shipped',
      payload: { orderId: 'ord-decoupled' },
    });

    let queriedDuringPublish = false;
    const relay = new OutboxRelayRunner({
      db,
      publishFn: async (msg) => {
        // On PGlite, this query would deadlock forever if OutboxRelayRunner held the DB TX open!
        const check = await db.query<{ published_at: string | null }>(
          `SELECT published_at FROM outbox_events WHERE id = $1::uuid`,
          [msg.id],
        );
        expect(check.rows[0]?.published_at).toBeNull();
        queriedDuringPublish = true;
      },
    });

    const flush = await relay.flushOnce();
    expect(queriedDuringPublish).toBe(true);
    expect(flush).toEqual({ claimed: 1, published: 1, retried: 0, deadLettered: 0 });

    const finalRow = await db.query<{ published: boolean; published_at: string | null }>(
      `SELECT published, published_at FROM outbox_events WHERE id = $1::uuid`,
      [inserted.id],
    );
    expect(finalRow.rows[0]?.published).toBe(true);
    expect(finalRow.rows[0]?.published_at).not.toBeNull();
  });

  it('backs off gently when idle (flushed === 0 && failed === 0), preserves crisp <1000ms test defaults, and wakes up immediately on notifyNewEvent()', async () => {
    const db = await createTestPgliteDb('outbox-idle-backoff-wakeup');
    await ensureOutboxAndProcessedEventsSchema(db);

    // 1. Default maxIdlePollIntervalMs rules: >=1000ms -> 8000ms; <1000ms -> stays crisp at pollIntervalMs
    const prodRelay = new OutboxRelayRunner({
      db,
      pollIntervalMs: 1_000,
      publishFn: async () => undefined,
    });
    expect(prodRelay.getMaxIdlePollIntervalMs()).toBe(8_000);

    const crispTestRelay = new OutboxRelayRunner({
      db,
      pollIntervalMs: 60,
      publishFn: async () => undefined,
    });
    expect(crispTestRelay.getMaxIdlePollIntervalMs()).toBe(60);

    // 2. Adaptive idle backoff progression + instant reset on flush or notifyNewEvent()
    const publishedIds: string[] = [];
    const relay = new OutboxRelayRunner({
      db,
      pollIntervalMs: 50,
      maxIdlePollIntervalMs: 400,
      publishFn: async (msg) => {
        publishedIds.push(msg.eventId);
      },
    });

    expect(relay.getCurrentPollIntervalMs()).toBe(50);

    // Empty flushes back off: 50 -> 100 -> 200 -> 400 -> 400 (clamped at maxIdlePollIntervalMs)
    await relay.flushOnce();
    expect(relay.getCurrentPollIntervalMs()).toBe(100);
    await relay.flushOnce();
    expect(relay.getCurrentPollIntervalMs()).toBe(200);
    await relay.flushOnce();
    expect(relay.getCurrentPollIntervalMs()).toBe(400);
    await relay.flushOnce();
    expect(relay.getCurrentPollIntervalMs()).toBe(400);

    // Flushing an event immediately resets currentPollIntervalMs back to base 50ms
    const first = await insertOutboxEvent(db, {
      aggregateType: 'procurement',
      aggregateId: 'ap-1',
      eventType: 'procurement.payable.paid',
      routingKey: 'procurement.payable.paid',
      payload: { payableId: 'ap-1' },
    });
    const flushedRes = await relay.flushOnce();
    expect(flushedRes.published).toBe(1);
    expect(relay.getCurrentPollIntervalMs()).toBe(50);
    expect(publishedIds).toEqual([first.eventId]);

    // 3. Running relay parked on a long idle backoff wakes up immediately when notifyNewEvent() is called
    const liveRelay = new OutboxRelayRunner({
      db,
      pollIntervalMs: 50,
      maxIdlePollIntervalMs: 5_000,
      publishFn: async (msg) => {
        publishedIds.push(msg.eventId);
      },
    });

    liveRelay.start();
    // Wait for first idle tick at ~50ms so it parks on a longer backoff timer
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(liveRelay.getCurrentPollIntervalMs()).toBeGreaterThan(50);

    const second = await insertOutboxEvent(db, {
      aggregateType: 'procurement',
      aggregateId: 'ap-2',
      eventType: 'procurement.payable.paid',
      routingKey: 'procurement.payable.paid',
      payload: { payableId: 'ap-2' },
    });

    // Wake up immediately instead of waiting through the idle backoff delay
    liveRelay.notifyNewEvent();
    expect(liveRelay.getCurrentPollIntervalMs()).toBe(50);

    await new Promise((resolve) => setTimeout(resolve, 75));
    await liveRelay.stop();
    expect(liveRelay.isRunning()).toBe(false);
    expect(publishedIds).toEqual([first.eventId, second.eventId]);
  });
});
