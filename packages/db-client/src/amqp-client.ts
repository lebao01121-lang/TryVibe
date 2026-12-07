import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { findRepoRoot } from './env';
import { isTcpReachable } from './pg-client';

export const ATELIER_EVENTS_EXCHANGE = 'atelier.events' as const;

export const DEFAULT_DLQ_QUEUES = {
  ORDER_SAGA: 'order.saga.dlq',
  PAYMENT_WEBHOOK: 'payment.webhook.dlq',
  NOTIFY_ZNS: 'notify.zns.dlq',
  TRYON_JOBS: 'tryon.jobs.dlq',
} as const;

/**
 * Resolves the canonical RabbitMQ DLQ queue shown on Admin Portal `AiOpsHealthTab`
 * for a given domain event routing key.
 */
export function resolveDefaultDlqQueue(routingKey: string): string {
  const normalized = (routingKey ?? '').trim().toLowerCase();
  if (normalized.startsWith('payment.')) {
    return DEFAULT_DLQ_QUEUES.PAYMENT_WEBHOOK;
  }
  if (
    normalized.startsWith('notify.') ||
    normalized.startsWith('notification.') ||
    normalized.startsWith('receipt.') ||
    normalized.startsWith('einvoice.') ||
    normalized.startsWith('review.')
  ) {
    return DEFAULT_DLQ_QUEUES.NOTIFY_ZNS;
  }
  if (normalized.startsWith('tryon.')) {
    return DEFAULT_DLQ_QUEUES.TRYON_JOBS;
  }
  return DEFAULT_DLQ_QUEUES.ORDER_SAGA;
}

export interface AmqpConsumeMessageLike {
  content: Buffer;
  fields: {
    deliveryTag: number;
    redelivered: boolean;
    exchange: string;
    routingKey: string;
  };
  properties: {
    messageId?: string;
    correlationId?: string;
    contentType?: string;
    timestamp?: number;
    headers?: Record<string, unknown>;
  };
}

export interface AmqpChannelLike {
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  assertExchange(
    exchange: string,
    type: string,
    options?: { durable?: boolean },
  ): Promise<unknown>;
  assertQueue(
    queue: string,
    options?: { durable?: boolean; arguments?: Record<string, unknown> },
  ): Promise<unknown>;
  bindQueue(queue: string, source: string, pattern: string): Promise<unknown>;
  prefetch?(count: number): Promise<unknown> | unknown;
  publish(
    exchange: string,
    routingKey: string,
    content: Buffer,
    options?: Record<string, unknown>,
  ): boolean;
  sendToQueue(
    queue: string,
    content: Buffer,
    options?: Record<string, unknown>,
  ): boolean;
  consume(
    queue: string,
    onMessage: (msg: AmqpConsumeMessageLike | null) => void,
    options?: { noAck?: boolean },
  ): Promise<{ consumerTag: string }>;
  cancel?(consumerTag: string): Promise<unknown>;
  ack(message: AmqpConsumeMessageLike, allUpTo?: boolean): void;
  nack(message: AmqpConsumeMessageLike, allUpTo?: boolean, requeue?: boolean): void;
  close(): Promise<void>;
}

export interface AmqpConnectionLike {
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  createChannel(): Promise<AmqpChannelLike>;
  close(): Promise<void>;
}

export interface AmqpModuleLike {
  connect(
    url: string,
    socketOptions?: Record<string, unknown>,
  ): Promise<AmqpConnectionLike>;
}

export interface AmqpEventBusClientOptions {
  /** RabbitMQ connection URL. Falls back to `process.env.RABBITMQ_URL`. If empty, operates in offline no-op mode. */
  url?: string;
  /** Topic exchange name. Defaults to `'atelier.events'`. */
  exchange?: string;
  /** TCP reachability & AMQP socket connect timeout in ms. Defaults to 1000ms. */
  connectTimeoutMs?: number;
  /** Cooldown after a failed broker connection attempt to avoid log/socket spam. Defaults to 5000ms. */
  reconnectCooldownMs?: number;
  /** Optional injected `amqplib` module (for services or deterministic unit tests). */
  amqpModule?: AmqpModuleLike;
  /** Optional error hook for structured logging. */
  onError?: (error: unknown, context: string) => void;
}

export interface AmqpPublishOptions {
  exchange?: string;
  messageId?: string;
  correlationId?: string;
  traceparent?: string | null;
  headers?: Record<string, unknown>;
  persistent?: boolean;
}

export interface AmqpDlqPublishOptions {
  messageId?: string;
  correlationId?: string;
  traceparent?: string | null;
  originRoutingKey?: string;
  failureReason?: string;
  retryCount?: number;
  headers?: Record<string, unknown>;
}

export interface AmqpReceivedEvent {
  eventId: string;
  routingKey: string;
  correlationId?: string;
  traceparent?: string;
  headers: Record<string, unknown>;
  payload: unknown;
  rawMessage: AmqpConsumeMessageLike;
}

export interface AmqpSubscribeOptions {
  queueName: string;
  routingKeys: readonly string[];
  exchange?: string;
  prefetch?: number;
  dlqQueue?: string;
  requeueOnError?: boolean;
  onMessage: (event: AmqpReceivedEvent) => Promise<void>;
}

function parseAmqpHostPort(rawUrl: string): { host: string; port: number } {
  try {
    const parsed = new URL(rawUrl);
    return {
      host: parsed.hostname || '127.0.0.1',
      port: parsed.port ? Number.parseInt(parsed.port, 10) : 5672,
    };
  } catch {
    return { host: '127.0.0.1', port: 5672 };
  }
}

function tryLoadAmqpModule(injected?: AmqpModuleLike): AmqpModuleLike | null {
  if (injected) {
    return injected;
  }

  const candidateBases: string[] = [];
  try {
    candidateBases.push(path.join(process.cwd(), 'package.json'));
  } catch {
    // ignore
  }
  try {
    const repoRoot = findRepoRoot();
    candidateBases.push(
      path.join(repoRoot, 'package.json'),
      path.join(repoRoot, 'services', 'inventory', 'package.json'),
      path.join(repoRoot, 'services', 'order-rma', 'package.json'),
      path.join(repoRoot, 'services', 'payment-promo', 'package.json'),
    );
  } catch {
    // ignore
  }

  for (const base of candidateBases) {
    try {
      const req = createRequire(base);
      const loaded = req('amqplib') as Partial<AmqpModuleLike> & { default?: Partial<AmqpModuleLike> };
      const resolved = typeof loaded.connect === 'function' ? loaded : loaded.default;
      if (resolved && typeof resolved.connect === 'function') {
        return resolved as AmqpModuleLike;
      }
    } catch {
      // Try next resolution root
    }
  }

  return null;
}

/**
 * Lightweight, zero-leak RabbitMQ event bus client for Atelier microservices.
 * - Gracefully returns `false` (no thrown unhandled errors, no lingering sockets) when
 *   `RABBITMQ_URL` is omitted or unreachable (e.g. unit tests / local offline dev).
 * - Guarantees clean consumer cancellation and channel/connection teardown on `close()`.
 */
export class AmqpEventBusClient {
  private readonly url: string;
  private readonly defaultExchange: string;
  private readonly connectTimeoutMs: number;
  private readonly reconnectCooldownMs: number;
  private readonly injectedAmqpModule?: AmqpModuleLike;
  private readonly onError?: (error: unknown, context: string) => void;

  private connection: AmqpConnectionLike | null = null;
  private channel: AmqpChannelLike | null = null;
  private readonly assertedExchanges = new Set<string>();
  private readonly consumerTags: string[] = [];
  private lastFailedAttemptAt = 0;
  private closed = false;

  constructor(options: AmqpEventBusClientOptions = {}) {
    this.url = (options.url ?? process.env.RABBITMQ_URL ?? '').trim();
    this.defaultExchange = options.exchange ?? ATELIER_EVENTS_EXCHANGE;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 1000;
    this.reconnectCooldownMs = options.reconnectCooldownMs ?? 5000;
    this.injectedAmqpModule = options.amqpModule;
    this.onError = options.onError;
  }

  public isConfigured(): boolean {
    return this.url.length > 0;
  }

  public isConnected(): boolean {
    return !this.closed && this.connection !== null && this.channel !== null;
  }

  public getExchange(): string {
    return this.defaultExchange;
  }

  public async connect(): Promise<boolean> {
    if (this.closed) {
      return false;
    }
    if (this.channel && this.connection) {
      return true;
    }
    if (!this.isConfigured()) {
      return false;
    }
    if (
      this.lastFailedAttemptAt > 0 &&
      Date.now() - this.lastFailedAttemptAt < this.reconnectCooldownMs
    ) {
      return false;
    }

    const amqpModule = tryLoadAmqpModule(this.injectedAmqpModule);
    if (!amqpModule) {
      this.lastFailedAttemptAt = Date.now();
      return false;
    }

    // Skip TCP probe when a fake/mock amqpModule is injected for deterministic unit tests
    if (!this.injectedAmqpModule) {
      const { host, port } = parseAmqpHostPort(this.url);
      const reachable = await isTcpReachable(host, port, this.connectTimeoutMs);
      if (!reachable) {
        this.lastFailedAttemptAt = Date.now();
        return false;
      }
    }

    try {
      const conn = await amqpModule.connect(this.url, { timeout: this.connectTimeoutMs });
      if (this.closed) {
        await conn.close().catch(() => undefined);
        return false;
      }

      conn.on?.('error', (err) => {
        this.onError?.(err, 'amqp.connection.error');
        this.resetHandles();
      });
      conn.on?.('close', () => {
        this.resetHandles();
      });

      const ch = await conn.createChannel();
      ch.on?.('error', (err) => {
        this.onError?.(err, 'amqp.channel.error');
        this.channel = null;
        this.assertedExchanges.clear();
      });
      ch.on?.('close', () => {
        this.channel = null;
        this.assertedExchanges.clear();
      });

      await ch.assertExchange(this.defaultExchange, 'topic', { durable: true });
      this.assertedExchanges.add(this.defaultExchange);
      this.connection = conn;
      this.channel = ch;
      this.lastFailedAttemptAt = 0;
      return true;
    } catch (error) {
      this.lastFailedAttemptAt = Date.now();
      this.onError?.(error, 'amqp.connect');
      this.resetHandles();
      return false;
    }
  }

  public async publish(
    routingKey: string,
    payload: unknown,
    options: AmqpPublishOptions = {},
  ): Promise<boolean> {
    const connected = await this.connect();
    if (!connected || !this.channel) {
      return false;
    }

    const exchange = options.exchange ?? this.defaultExchange;
    try {
      if (!this.assertedExchanges.has(exchange)) {
        await this.channel.assertExchange(exchange, 'topic', { durable: true });
        this.assertedExchanges.add(exchange);
      }

      const headers: Record<string, unknown> = {
        ...(options.headers ?? {}),
      };
      if (options.traceparent) {
        headers.traceparent = options.traceparent;
      }
      if (options.correlationId && !headers['x-correlation-id']) {
        headers['x-correlation-id'] = options.correlationId;
      }

      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      this.channel.publish(exchange, routingKey, body, {
        persistent: options.persistent ?? true,
        contentType: 'application/json',
        messageId: options.messageId,
        correlationId: options.correlationId,
        timestamp: Date.now(),
        headers,
      });
      return true;
    } catch (error) {
      this.onError?.(error, `amqp.publish:${routingKey}`);
      this.channel = null;
      this.assertedExchanges.clear();
      return false;
    }
  }

  public async publishToDlq(
    dlqQueue: string,
    payload: unknown,
    options: AmqpDlqPublishOptions = {},
  ): Promise<boolean> {
    const connected = await this.connect();
    if (!connected || !this.channel) {
      return false;
    }

    try {
      await this.channel.assertQueue(dlqQueue, { durable: true });
      const headers: Record<string, unknown> = {
        ...(options.headers ?? {}),
      };
      if (options.traceparent) {
        headers.traceparent = options.traceparent;
      }
      if (options.originRoutingKey) {
        headers['x-origin-routing-key'] = options.originRoutingKey;
      }
      if (options.failureReason) {
        headers['x-failure-reason'] = options.failureReason;
      }
      if (typeof options.retryCount === 'number') {
        headers['x-retry-count'] = options.retryCount;
      }

      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      this.channel.sendToQueue(dlqQueue, body, {
        persistent: true,
        contentType: 'application/json',
        messageId: options.messageId,
        correlationId: options.correlationId,
        timestamp: Date.now(),
        headers,
      });
      return true;
    } catch (error) {
      this.onError?.(error, `amqp.publishToDlq:${dlqQueue}`);
      return false;
    }
  }

  public async subscribe(options: AmqpSubscribeOptions): Promise<boolean> {
    const connected = await this.connect();
    if (!connected || !this.channel) {
      return false;
    }

    const ch = this.channel;
    const exchange = options.exchange ?? this.defaultExchange;

    try {
      if (!this.assertedExchanges.has(exchange)) {
        await ch.assertExchange(exchange, 'topic', { durable: true });
        this.assertedExchanges.add(exchange);
      }

      await ch.assertQueue(options.queueName, { durable: true });
      for (const routingKey of options.routingKeys) {
        await ch.bindQueue(options.queueName, exchange, routingKey);
      }
      if (typeof ch.prefetch === 'function') {
        await ch.prefetch(options.prefetch ?? 10);
      }

      const { consumerTag } = await ch.consume(
        options.queueName,
        (msg) => {
          if (!msg) {
            return;
          }
          void this.handleIncomingMessage(ch, msg, options);
        },
        { noAck: false },
      );

      if (consumerTag) {
        this.consumerTags.push(consumerTag);
      }
      return true;
    } catch (error) {
      this.onError?.(error, `amqp.subscribe:${options.queueName}`);
      return false;
    }
  }

  private async handleIncomingMessage(
    ch: AmqpChannelLike,
    msg: AmqpConsumeMessageLike,
    options: AmqpSubscribeOptions,
  ): Promise<void> {
    let parsedPayload: unknown = null;
    try {
      const rawText = msg.content.toString('utf8');
      parsedPayload = rawText ? (JSON.parse(rawText) as unknown) : {};
    } catch (parseErr) {
      this.onError?.(parseErr, `amqp.consume.parse:${options.queueName}`);
      ch.nack(msg, false, false);
      return;
    }

    const payloadObj =
      parsedPayload && typeof parsedPayload === 'object' && !Array.isArray(parsedPayload)
        ? (parsedPayload as Record<string, unknown>)
        : {};
    const headers = msg.properties.headers ?? {};
    const rawEventId =
      msg.properties.messageId ??
      (typeof payloadObj.eventId === 'string' ? payloadObj.eventId : undefined) ??
      (typeof payloadObj.id === 'string' ? payloadObj.id : undefined) ??
      crypto.randomUUID();
    const traceparent =
      typeof headers.traceparent === 'string' ? headers.traceparent : undefined;

    const received: AmqpReceivedEvent = {
      eventId: String(rawEventId),
      routingKey: msg.fields.routingKey,
      correlationId: msg.properties.correlationId,
      traceparent,
      headers,
      payload: parsedPayload,
      rawMessage: msg,
    };

    try {
      await options.onMessage(received);
      ch.ack(msg);
    } catch (error) {
      this.onError?.(error, `amqp.consume.handler:${options.queueName}`);
      if (options.dlqQueue && !options.requeueOnError) {
        await this.publishToDlq(options.dlqQueue, parsedPayload, {
          messageId: received.eventId,
          correlationId: received.correlationId,
          traceparent: received.traceparent,
          originRoutingKey: received.routingKey,
          failureReason: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
      }
      ch.nack(msg, false, options.requeueOnError ?? false);
    }
  }

  public async close(): Promise<void> {
    this.closed = true;
    const ch = this.channel;
    const conn = this.connection;
    const tags = this.consumerTags.splice(0, this.consumerTags.length);
    this.resetHandles();

    if (ch) {
      for (const tag of tags) {
        if (typeof ch.cancel === 'function') {
          await ch.cancel(tag).catch(() => undefined);
        }
      }
      await ch.close().catch(() => undefined);
    }
    if (conn) {
      await conn.close().catch(() => undefined);
    }
  }

  private resetHandles(): void {
    this.channel = null;
    this.connection = null;
    this.assertedExchanges.clear();
  }
}

export function createAmqpEventBusClient(
  options: AmqpEventBusClientOptions = {},
): AmqpEventBusClient {
  return new AmqpEventBusClient(options);
}
